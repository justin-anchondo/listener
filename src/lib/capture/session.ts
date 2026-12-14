// Browser only. Owns the mic, the transcription socket, the wake lock, and
// recovery from drops and stalls. Transcript text lives in memory only: it is
// handed to callbacks and never written to storage or logs (CLAUDE.md rules 1, 2).

import type { CaptureSettings } from "@/lib/config";
import { Downsampler, rms } from "@/lib/audio/downsampler";
import { buildListenUrl, listenProtocols } from "@/lib/stt/listen-url";
import { parseResult } from "@/lib/stt/results";
import { CaptureError, micErrorCode, tokenErrorCode } from "@/lib/capture/errors";
import { autoResumeStep, isStalled, median, reconnectDelayMs, transcriptLagMs } from "@/lib/stt/timing";

export type CaptureStatus = "idle" | "starting" | "live" | "reconnecting" | "stalled" | "stopped" | "error";

/** Detail sent with the "stalled" status: still retrying on its own, or waiting for a tap. */
export type StallDetail = "auto" | "manual";

export type TranscriptEntry =
  | { kind: "segment"; id: number; speaker: number | null; text: string; atSec: number; endSec: number }
  | { kind: "gap"; id: number; atSec: number; seconds: number; reason: "reconnect" | "stall" };

export type Diagnostics = {
  lastLagMs: number | null;
  medianLagMs: number | null;
  maxLagMs: number | null;
  reconnects: number;
  level: number;
  inputSampleRate: number | null;
  audioState: string;
  wakeLock: "on" | "off" | "unsupported";
};

export type CaptureCallbacks = {
  onStatus(status: CaptureStatus, detail?: string): void;
  onEntry(entry: TranscriptEntry): void;
  onInterim(text: string | null): void;
  onDiagnostics(diag: Diagnostics): void;
  /** Mic level per audio frame (0 to 1), for a waveform. Called often: don't set React state here. */
  onLevel?(level: number): void;
};

const LAG_SAMPLES_KEPT = 200;

export class CaptureSession {
  private status: CaptureStatus = "idle";
  private stopping = false;
  private nextId = 1;

  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private worklet: AudioWorkletNode | null = null;
  private downsampler: Downsampler | null = null;
  private pending: Int16Array[] = [];
  private pendingSamples = 0;

  private ws: WebSocket | null = null;
  private socketOffsetSec: number | null = null; // meeting time when this socket got its first audio
  private socketSamplesSent = 0;
  private reconnectAttempt = 0;
  private reconnects = 0;
  private gapStartedAtSec: number | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private meetingStartMs = 0;
  private lastFrameAtMs = 0;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private stallStartedAtSec: number | null = null;
  private autoResumeAttempt = 0;
  private autoResumeTimer: ReturnType<typeof setTimeout> | null = null;
  private autoResuming = false;
  private audioGen = 0; // bumps on every audio start or stop, so a slow restart can't overwrite a newer one

  private wakeLock: WakeLockSentinel | null = null;
  private wakeLockState: Diagnostics["wakeLock"] = "off";
  private lags: number[] = [];
  private level = 0;

  constructor(
    private readonly settings: CaptureSettings,
    private readonly cb: CaptureCallbacks,
  ) {}

  async start(): Promise<void> {
    this.stopping = false;
    this.setStatus("starting");
    this.meetingStartMs = performance.now();
    try {
      await this.startAudio();
      await this.acquireWakeLock();
      document.addEventListener("visibilitychange", this.onVisibility);
      this.stallTimer = setInterval(this.checkStall, 1000);
      await this.connect();
    } catch (err) {
      this.teardown();
      this.setStatus("error", err instanceof CaptureError ? err.code : "unknown");
      throw err;
    }
  }

  /** User tapped Resume after an interruption. Must run inside a user gesture on iOS. */
  async resume(): Promise<void> {
    this.stopping = false;
    this.clearAutoResume();
    try {
      await this.recoverAudio();
      this.lastFrameAtMs = performance.now();
      // Re-arm anything a failed start tore down.
      if (!this.stallTimer) this.stallTimer = setInterval(this.checkStall, 1000);
      document.addEventListener("visibilitychange", this.onVisibility);
      if (this.wakeLockState !== "on") await this.acquireWakeLock();
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
        this.reconnectAttempt = 0;
        this.setStatus("starting");
        await this.connect();
      }
    } catch (err) {
      this.setStatus("error", err instanceof CaptureError ? err.code : "unknown");
    }
  }

  stop(): void {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.clearAutoResume();
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      this.flush(true);
      ws.send(JSON.stringify({ type: "CloseStream" }));
      // Let the vendor return the last finals, then force close.
      setTimeout(() => ws.readyState !== WebSocket.CLOSED && ws.close(), 3000);
    } else {
      ws?.close();
    }
    this.teardown();
    this.cb.onInterim(null);
    this.setStatus("stopped");
  }

  private nowSec(): number {
    return (performance.now() - this.meetingStartMs) / 1000;
  }

  private setStatus(status: CaptureStatus, detail?: string): void {
    this.status = status;
    this.cb.onStatus(status, detail);
  }

  // ---- audio ----

  private async startAudio(): Promise<void> {
    const { capture } = this.settings;
    // iOS only lets audio start inside the tap that triggered it, so the
    // context is created and resumed before the first await.
    const gen = ++this.audioGen;
    let ctx: AudioContext;
    try {
      ctx = new AudioContext();
    } catch {
      throw new CaptureError("audio_engine");
    }
    const resumed = ctx.resume();
    let stream: MediaStream | null = null;
    const discard = () => {
      stream?.getTracks().forEach((t) => t.stop());
      void ctx.close().catch(() => undefined);
    };

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: capture.echo_cancellation,
          noiseSuppression: capture.noise_suppression,
          autoGainControl: capture.auto_gain_control,
        },
      });
    } catch (err) {
      discard();
      throw new CaptureError(micErrorCode(err));
    }

    let worklet: AudioWorkletNode;
    try {
      await ctx.audioWorklet.addModule("/pcm-worklet.js");
      const source = ctx.createMediaStreamSource(stream);
      worklet = new AudioWorkletNode(ctx, "pcm-capture");
      const mute = ctx.createGain();
      mute.gain.value = 0; // keeps the graph pulling audio without playing it back
      source.connect(worklet).connect(mute).connect(ctx.destination);
      await resumed;
      if (ctx.state !== "running") await ctx.resume();
    } catch {
      discard();
      throw new CaptureError("audio_engine");
    }
    if (gen !== this.audioGen) {
      // A newer start (or a stop) happened while this one waited.
      discard();
      return;
    }
    this.ctx = ctx;
    this.stream = stream;
    this.worklet = worklet;
    this.downsampler = new Downsampler(ctx.sampleRate, capture.sample_rate_hz);
    worklet.port.onmessage = (e: MessageEvent<Float32Array>) => this.onFrame(e.data);
    ctx.onstatechange = this.onAudioState;
    stream.getAudioTracks()[0]?.addEventListener("unmute", this.onAudioState);
    this.lastFrameAtMs = performance.now();
    this.emitDiagnostics();
  }

  /** Gets frames flowing again: resume the context, or restart the mic if iOS ended the track. */
  private async recoverAudio(): Promise<void> {
    const track = this.stream?.getAudioTracks()[0];
    if (!track || track.readyState === "ended" || !this.ctx || this.ctx.state === "closed") {
      this.stopAudio();
      await this.startAudio();
    } else {
      await this.ctx.resume();
    }
  }

  private stopAudio(): void {
    this.audioGen += 1;
    if (this.ctx) this.ctx.onstatechange = null;
    this.stream?.getAudioTracks()[0]?.removeEventListener("unmute", this.onAudioState);
    if (this.worklet) this.worklet.port.onmessage = null;
    this.worklet?.disconnect();
    this.worklet = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.pending = [];
    this.pendingSamples = 0;
  }

  private onFrame(frame: Float32Array): void {
    this.lastFrameAtMs = performance.now();
    this.level = rms(frame);
    this.cb.onLevel?.(this.level);
    if (!this.downsampler) return;
    const pcm = this.downsampler.process(frame);
    this.pending.push(pcm);
    this.pendingSamples += pcm.length;
    this.flush(false);
  }

  private flush(force: boolean): void {
    const { capture } = this.settings;
    const chunkSamples = (capture.sample_rate_hz * capture.chunk_ms) / 1000;
    if (!force && this.pendingSamples < chunkSamples) return;
    if (this.pendingSamples === 0) return;
    const chunk = new Int16Array(this.pendingSamples);
    let at = 0;
    for (const p of this.pending) {
      chunk.set(p, at);
      at += p.length;
    }
    this.pending = [];
    this.pendingSamples = 0;
    // While disconnected, audio is dropped (not buffered) and the gap is marked.
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    if (this.socketOffsetSec === null) this.socketOffsetSec = this.nowSec();
    this.ws.send(chunk.buffer);
    this.socketSamplesSent += chunk.length;
  }

  private checkStall = (): void => {
    if (this.status === "stopped" || this.status === "error") return;
    const stalled = isStalled(this.lastFrameAtMs, performance.now(), this.settings.capture.stall_alert_seconds);
    if (stalled && this.status !== "stalled") {
      this.stallStartedAtSec = this.nowSec();
      this.autoResumeAttempt = 0;
      this.setStatus("stalled", this.settings.capture.auto_resume_max_attempts > 0 ? "auto" : "manual");
      this.scheduleAutoResume();
    } else if (!stalled && this.status === "stalled") {
      this.clearAutoResume();
      this.markGap(this.stallStartedAtSec, "stall");
      this.stallStartedAtSec = null;
      this.setStatus(this.ws?.readyState === WebSocket.OPEN ? "live" : "reconnecting");
    }
    this.emitDiagnostics();
  };

  // ---- automatic resume ----

  private scheduleAutoResume(): void {
    if (this.autoResumeTimer || this.autoResuming) return;
    const { capture } = this.settings;
    const delay = reconnectDelayMs(this.autoResumeAttempt, capture.auto_resume_max_attempts, capture.auto_resume_backoff_ms);
    if (delay === null) return;
    this.autoResumeTimer = setTimeout(() => {
      this.autoResumeTimer = null;
      void this.tryAutoResume();
    }, delay);
  }

  private clearAutoResume(): void {
    if (this.autoResumeTimer) clearTimeout(this.autoResumeTimer);
    this.autoResumeTimer = null;
  }

  private async tryAutoResume(): Promise<void> {
    if (this.autoResuming) return;
    const { capture } = this.settings;
    const step = autoResumeStep({
      stalled: this.status === "stalled",
      stopping: this.stopping,
      visible: document.visibilityState === "visible",
      attempt: this.autoResumeAttempt,
      maxAttempts: capture.auto_resume_max_attempts,
    });
    if (step === "skip" || step === "wait_visible") return; // onVisibility tries again when the page is back
    if (step === "give_up") {
      this.setStatus("stalled", "manual");
      return;
    }
    this.autoResumeAttempt += 1;
    this.autoResuming = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), capture.auto_resume_timeout_ms);
      });
      const attempt = this.recoverAudio();
      attempt.catch(() => undefined); // may settle after the timeout
      await Promise.race([attempt, timeout]);
    } catch {
      // Not back yet. The next tick tries again, or the owner taps Resume.
    } finally {
      clearTimeout(timer);
      this.autoResuming = false;
    }
    if (this.status !== "stalled" || this.stopping) return;
    if (this.autoResumeAttempt >= capture.auto_resume_max_attempts) {
      this.setStatus("stalled", "manual");
      return;
    }
    this.scheduleAutoResume();
  }

  /** The audio context or mic track changed state: if we're stalled, try to resume now. */
  private onAudioState = (): void => {
    this.emitDiagnostics();
    if (this.status === "stalled" && !this.stopping) {
      this.clearAutoResume();
      void this.tryAutoResume();
    }
  };

  // ---- socket ----

  private async fetchToken(): Promise<string> {
    let res: Response;
    try {
      res = await fetch("/api/stt/token", { method: "POST", cache: "no-store" });
    } catch {
      throw new CaptureError("network");
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { upstreamStatus?: unknown };
      const upstream = typeof body.upstreamStatus === "number" ? body.upstreamStatus : undefined;
      throw new CaptureError(tokenErrorCode(res.status, upstream));
    }
    const body = (await res.json()) as { accessToken: string };
    return body.accessToken;
  }

  private async connect(): Promise<void> {
    const token = await this.fetchToken();
    if (this.stopping) return;
    const ws = new WebSocket(buildListenUrl(this.settings), listenProtocols(token));
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.socketOffsetSec = null;
    this.socketSamplesSent = 0;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      if (this.gapStartedAtSec !== null) {
        this.markGap(this.gapStartedAtSec, "reconnect");
        this.gapStartedAtSec = null;
      }
      if (this.status !== "stalled") this.setStatus("live");
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws || typeof e.data !== "string") return;
      this.onMessage(e.data);
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.stopping) return;
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    const { capture } = this.settings;
    if (this.gapStartedAtSec === null) this.gapStartedAtSec = this.nowSec();
    this.cb.onInterim(null);
    const delay = reconnectDelayMs(this.reconnectAttempt, capture.reconnect_max_attempts, capture.reconnect_backoff_ms);
    if (delay === null) {
      this.setStatus("error", "reconnect");
      return;
    }
    this.reconnectAttempt += 1;
    this.reconnects += 1;
    this.setStatus("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.connect().catch((err) => {
        if (err instanceof CaptureError && (err.code === "session" || err.code.startsWith("token_"))) {
          this.setStatus("error", err.code);
          return;
        }
        this.scheduleReconnect();
      });
    }, delay);
    this.emitDiagnostics();
  }

  private onMessage(raw: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const result = parseResult(msg);
    if (!result) return;

    if (!result.isFinal) {
      this.cb.onInterim(result.segments.map((s) => s.text).join(" ") || null);
      return;
    }
    const sentSec = this.socketSamplesSent / this.settings.capture.sample_rate_hz;
    if (result.segments.length > 0) {
      this.lags.push(transcriptLagMs(sentSec, result.audioEndSec));
      if (this.lags.length > LAG_SAMPLES_KEPT) this.lags.shift();
    }
    const offset = this.socketOffsetSec ?? 0;
    for (const seg of result.segments) {
      this.cb.onEntry({ kind: "segment", id: this.nextId++, speaker: seg.speaker, text: seg.text, atSec: offset + seg.startSec, endSec: offset + seg.endSec });
    }
    this.cb.onInterim(null);
    this.emitDiagnostics();
  }

  private markGap(startSec: number | null, reason: "reconnect" | "stall"): void {
    if (startSec === null) return;
    const seconds = Math.round(this.nowSec() - startSec);
    if (seconds < 1) return;
    this.cb.onEntry({ kind: "gap", id: this.nextId++, atSec: startSec, seconds, reason });
  }

  // ---- wake lock ----

  private async acquireWakeLock(): Promise<void> {
    if (!("wakeLock" in navigator)) {
      this.wakeLockState = "unsupported";
      return;
    }
    try {
      this.wakeLock = await navigator.wakeLock.request("screen");
      this.wakeLockState = "on";
      this.wakeLock.addEventListener("release", () => {
        this.wakeLockState = "off";
        this.emitDiagnostics();
      });
    } catch {
      this.wakeLockState = "off";
    }
  }

  private onVisibility = (): void => {
    if (document.visibilityState !== "visible" || this.stopping) return;
    if (this.wakeLockState !== "on") void this.acquireWakeLock().then(() => this.emitDiagnostics());
    // Back from a phone call or another app: try the mic right away.
    if (this.status === "stalled") {
      this.clearAutoResume();
      void this.tryAutoResume();
    }
  };

  // ---- shared ----

  private teardown(): void {
    this.clearAutoResume();
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = null;
    document.removeEventListener("visibilitychange", this.onVisibility);
    void this.wakeLock?.release().catch(() => undefined);
    this.wakeLock = null;
    this.stopAudio();
  }

  private emitDiagnostics(): void {
    this.cb.onDiagnostics({
      lastLagMs: this.lags.length ? this.lags[this.lags.length - 1] : null,
      medianLagMs: median(this.lags),
      maxLagMs: this.lags.length ? Math.max(...this.lags) : null,
      reconnects: this.reconnects,
      level: this.level,
      inputSampleRate: this.ctx?.sampleRate ?? null,
      audioState: this.ctx?.state ?? "closed",
      wakeLock: this.wakeLockState,
    });
  }
}
