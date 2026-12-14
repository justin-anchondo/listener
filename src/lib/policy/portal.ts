import { createHmac, timingSafeEqual } from "node:crypto";
import { LimitError } from "@/lib/policy/limits";

// SPEC 6.7: what the owner's client portal may read from Listener, and how
// its requests are checked. Every response is built here and nowhere else,
// from an explicit list of fields. Transcripts, key quotes, feedback, talk
// stats, pinned tips, speaker names, briefs, and action items are never read
// by these functions, so they can't leave.

/** The only summary fields the portal may read. */
export type ShareableSummary = {
  title: string;
  purpose: string;
  summary: string;
  main_points: string[];
  decisions: string[];
};

export type MeetingForPortal = {
  id: string;
  startedAt: Date;
  endedAt: Date | null;
  typeName: string;
  projectName: string;
  summary: ShareableSummary | null;
};

/** One meeting as the portal receives it. */
export type FeedMeeting = {
  id: string;
  startedAt: string;
  endedAt: string;
  meetingType: string;
  project: string;
  title: string;
  /** Purpose, summary, main points, and decisions as Markdown, or null before a summary exists. */
  summary: string | null;
  decisions: string[];
};

const MAX_TITLE = 200;
const MAX_BODY = 40000;
const MAX_DECISION = 500;
const SLUG = /^[a-z0-9-]{3,60}$/;

/** A portal client slug, or null to unlink. Anything else is refused. */
export function cleanPortalSlug(value: unknown): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new LimitError("portalSlug");
  const slug = value.trim().toLowerCase();
  if (!SLUG.test(slug)) throw new LimitError("portalSlug");
  return slug;
}

/** The shared secret must be long enough to be worth signing with (the portal requires 32+). */
export function portalSecretOk(secret: string | undefined): secret is string {
  return typeof secret === "string" && secret.length >= 32;
}

/** Hex HMAC-SHA256 of `${timestamp}.${METHOD}.${pathAndQuery}`: what the portal signs. */
export function signPortalRequest(secret: string, timestamp: number, method: string, pathAndQuery: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${method.toUpperCase()}.${pathAndQuery}`).digest("hex");
}

/**
 * Whether a portal request is genuine: signed with the shared secret over
 * this exact method, path, and query, and no older (or newer) than maxAge.
 */
export function portalRequestOk(
  secret: string | undefined,
  timestamp: string | null,
  signature: string | null,
  method: string,
  pathAndQuery: string,
  maxAgeSeconds: number,
  nowMs: number = Date.now(),
): boolean {
  if (!portalSecretOk(secret) || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const ts = Number(timestamp);
  if (Math.abs(nowMs / 1000 - ts) > maxAgeSeconds) return false;
  const want = Buffer.from(signPortalRequest(secret, ts, method, pathAndQuery), "hex");
  const got = Buffer.from(signature, "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The requested date range: two ISO instants, from before to, at most maxDays apart. */
export function cleanFeedRange(from: string | null, to: string | null, maxDays: number): { from: Date; to: Date } {
  const iso = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;
  if (!from || !to || !iso.test(from) || !iso.test(to)) throw new LimitError("range");
  const f = new Date(from);
  const t = new Date(to);
  if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime()) || t <= f) throw new LimitError("range");
  if (t.getTime() - f.getTime() > maxDays * 86400000) throw new LimitError("range");
  return { from: f, to: t };
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const bullets = (title: string, list: string[]) => (list.length ? `**${title}**\n\n${list.map((x) => `- ${x}`).join("\n")}` : "");

/** The shareable summary as Markdown: purpose, summary, main points, decisions. Nothing else. */
export function shareableSummaryText(s: ShareableSummary): string {
  const parts = [s.purpose && `_${s.purpose.trim()}_`, s.summary.trim(), bullets("Main points", s.main_points), bullets("Decisions", s.decisions)];
  return clip(parts.filter(Boolean).join("\n\n"), MAX_BODY);
}

/** One meeting for the portal, or null if it hasn't ended (no length yet). */
export function feedMeeting(m: MeetingForPortal): FeedMeeting | null {
  if (!m.endedAt || m.endedAt.getTime() <= m.startedAt.getTime()) return null;
  return {
    id: m.id,
    startedAt: m.startedAt.toISOString(),
    endedAt: m.endedAt.toISOString(),
    meetingType: clip(m.typeName, 80),
    project: clip(m.projectName, MAX_TITLE),
    title: clip(m.summary?.title.trim() || `${m.typeName} meeting`, MAX_TITLE),
    summary: m.summary ? shareableSummaryText(m.summary) : null,
    decisions: (m.summary?.decisions ?? []).map((d) => clip(d.trim(), MAX_DECISION)).filter(Boolean),
  };
}
