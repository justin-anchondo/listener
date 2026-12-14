import { createHash, createHmac } from "node:crypto";
import { isMine } from "@/lib/owner";
import { LimitError } from "@/lib/policy/limits";

// SPEC 6.7: what may leave Listener for the owner's client portal, and how
// requests are signed. Everything sent is built here and nowhere else, from
// an explicit list of fields. Transcripts, key quotes, feedback, talk stats,
// pinned tips, speaker names, briefs, and other people's commitments are
// never read by these functions, so they can't be sent.

export type PortalVisibility = "client" | "backstage";

/** One item in a portal ingest request (the portal's /api/portal/ingest format). */
export type PortalItem = {
  kind: "meeting" | "decision" | "action_item";
  ref: string;
  title: string;
  body?: string;
  startedAt?: string;
  endedAt?: string;
  meetingType?: string;
  workstream?: string;
  ownerName?: string;
  dueDate?: string;
  visibility: PortalVisibility;
};

export type PortalPayload = { listenerClientId: string; portalSlug: string; items: PortalItem[] };

/** The only summary fields that may be shared. */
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

export type ShareableItem = { id: string; title: string; owner: string | null; dueDate: string | null };

export type ShareChoice = {
  /** Send the summary (purpose, summary, main points, decisions) with the meeting. */
  summary: boolean;
  /** Decisions to send as their own items, by text. */
  decisions: string[];
  actionItems: ShareableItem[];
  visibility: PortalVisibility;
};

const MAX_TITLE = 200;
const MAX_ITEM_TITLE = 300;
const MAX_BODY = 40000;
const SLUG = /^[a-z0-9-]{3,60}$/;

/** A portal client slug, or null to unlink. Anything else is refused. */
export function cleanPortalSlug(value: unknown): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new LimitError("portalSlug");
  const slug = value.trim().toLowerCase();
  if (!SLUG.test(slug)) throw new LimitError("portalSlug");
  return slug;
}

/** The portal's ingest address: https only (plain http only for this machine). */
export function cleanIngestUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
    if (url.username || url.password || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

/** The shared secret must be long enough to be worth signing with (the portal requires 32+). */
export function portalSecretOk(secret: string | undefined): secret is string {
  return typeof secret === "string" && secret.length >= 32;
}

/** Hex HMAC-SHA256 of `${timestamp}.${body}`, as the portal verifies it. */
export function signPortalBody(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const bullets = (title: string, list: string[]) => (list.length ? `**${title}**\n\n${list.map((x) => `- ${x}`).join("\n")}` : "");

/** The shareable summary as Markdown: purpose, summary, main points, decisions. Nothing else. */
export function shareableSummaryText(s: ShareableSummary): string {
  const parts = [s.purpose && `_${s.purpose.trim()}_`, s.summary.trim(), bullets("Main points", s.main_points), bullets("Decisions", s.decisions)];
  return clip(parts.filter(Boolean).join("\n\n"), MAX_BODY);
}

/** A stable reference for a decision, so sharing it again updates it. */
export function decisionRef(meetingId: string, text: string): string {
  const h = createHash("sha256").update(text.trim().toLowerCase()).digest("hex").slice(0, 16);
  return `meeting:${meetingId}:decision:${h}`;
}

/**
 * The items for one meeting. The meeting itself (its times, for hours) is
 * always included; the summary, decisions, and action items only as chosen.
 * A meeting that hasn't ended has no length, so nothing is sent.
 */
export function meetingItems(m: MeetingForPortal, choice: ShareChoice, ownerNames: string[]): PortalItem[] {
  if (!m.endedAt || m.endedAt.getTime() <= m.startedAt.getTime()) return [];
  const startedAt = m.startedAt.toISOString();
  const workstream = m.projectName ? clip(m.projectName, MAX_TITLE) : undefined;
  const items: PortalItem[] = [
    {
      kind: "meeting",
      ref: `meeting:${m.id}`,
      title: clip(m.summary?.title.trim() || `${m.typeName} meeting`, MAX_TITLE),
      startedAt,
      endedAt: m.endedAt.toISOString(),
      meetingType: clip(m.typeName, 80),
      workstream,
      ...(choice.summary && m.summary ? { body: shareableSummaryText(m.summary) } : {}),
      visibility: choice.visibility,
    },
  ];
  // Only decisions that are really in this meeting's summary.
  const known = new Set((m.summary?.decisions ?? []).map((d) => d.trim()));
  for (const d of new Set(choice.decisions.map((x) => x.trim()))) {
    if (!d || !known.has(d)) continue;
    items.push({ kind: "decision", ref: decisionRef(m.id, d), title: clip(d, MAX_TITLE), startedAt, workstream, visibility: choice.visibility });
  }
  for (const a of choice.actionItems) {
    if (!a.title.trim()) continue;
    // "Me" means nothing to the client: show the owner's name instead.
    const owner = a.owner?.trim() ? (isMine(a.owner, ownerNames) ? (ownerNames[0] ?? a.owner) : a.owner) : undefined;
    items.push({
      kind: "action_item",
      ref: `action:${a.id}`,
      title: clip(a.title.trim(), MAX_ITEM_TITLE),
      ...(owner ? { ownerName: clip(owner, 120) } : {}),
      ...(a.dueDate ? { dueDate: a.dueDate } : {}),
      workstream,
      visibility: choice.visibility,
    });
  }
  return items;
}

/** Automatic and past-meeting sends: the meeting and its summary, to the owner's backstage only. */
export function backstageMeetingItems(m: MeetingForPortal, ownerNames: string[]): PortalItem[] {
  return meetingItems(m, { summary: true, decisions: [], actionItems: [], visibility: "backstage" }, ownerNames);
}

/** Splits items into requests of at most n. */
export function batches<T>(items: T[], n: number): T[][] {
  const size = Math.max(1, Math.floor(n));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Cleans a share request from the meeting page. Action items are matched to the meeting's own items by id. */
export function cleanShareChoice(body: Record<string, unknown>, meetingItemsById: Map<string, ShareableItem>): ShareChoice {
  const visibility = body.visibility === "client" ? "client" : body.visibility === "backstage" ? "backstage" : null;
  if (!visibility) throw new LimitError("visibility");
  const list = (v: unknown, field: string) => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > 100 || v.some((x) => typeof x !== "string")) throw new LimitError(field);
    return v as string[];
  };
  const actionItems = list(body.actionItemIds, "actionItemIds").map((id) => {
    const item = meetingItemsById.get(id.toLowerCase());
    if (!item) throw new LimitError("actionItemIds");
    return item;
  });
  return { summary: body.summary === true, decisions: list(body.decisions, "decisions"), actionItems, visibility };
}
