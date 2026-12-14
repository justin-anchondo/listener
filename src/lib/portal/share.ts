import type { Config } from "@/lib/config";
import {
  getPortalLink, loadMeetingForPortal, loadPastMeetingsForPortal, markPortalSent, shareableItems,
} from "@/lib/db/portal";
import { logError, logInfo } from "@/lib/log";
import {
  type PortalItem, type ShareChoice, type ShareableItem, backstageMeetingItems, batches, cleanIngestUrl, meetingItems, portalSecretOk, signPortalBody,
} from "@/lib/policy/portal";

// SPEC 6.7: sends meeting data to the owner's client portal. Payloads come
// only from src/lib/policy/portal.ts. Logs carry ids, codes, and counts.

export type PortalErrorCode = "not_configured" | "not_linked" | "not_ended" | "unreachable" | "rejected" | "not_found" | "portal_error";

export class PortalError extends Error {
  constructor(public code: PortalErrorCode, public upstreamStatus?: number) {
    super(`portal ${code}`);
    this.name = "PortalError";
  }
}

/** Whether sending is possible at all (config switch, address, and secret). Never says why to the browser beyond this. */
export function portalConfigured(config: Config, env: Record<string, string | undefined> = process.env): boolean {
  return config.portal.enabled && !!cleanIngestUrl(env.PORTAL_INGEST_URL) && portalSecretOk(env.LISTENER_PORTAL_SECRET);
}

/** Signs and posts items in batches. Throws PortalError; every batch before a failure is already saved by the portal. */
export async function postToPortal(
  config: Config,
  clientId: string,
  slug: string,
  items: PortalItem[],
  doFetch: typeof fetch = fetch,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  const url = cleanIngestUrl(env.PORTAL_INGEST_URL);
  const secret = env.LISTENER_PORTAL_SECRET;
  if (!config.portal.enabled || !url || !portalSecretOk(secret)) throw new PortalError("not_configured");
  let sent = 0;
  for (const batch of batches(items, config.portal.items_per_request)) {
    const body = JSON.stringify({ listenerClientId: clientId, portalSlug: slug, items: batch });
    const ts = Math.floor(Date.now() / 1000);
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Listener-Timestamp": String(ts),
          "X-Listener-Signature": signPortalBody(secret, ts, body),
        },
        body,
        signal: AbortSignal.timeout(config.portal.request_timeout_seconds * 1000),
        cache: "no-store",
      });
    } catch {
      throw new PortalError("unreachable");
    }
    if (!res.ok) {
      const code: PortalErrorCode = res.status === 404 ? "not_found" : res.status === 400 || res.status === 401 || res.status === 413 ? "rejected" : "portal_error";
      throw new PortalError(code, res.status);
    }
    sent += batch.length;
  }
  return sent;
}

async function linkedSlug(clientId: string): Promise<{ slug: string; auto: boolean }> {
  const link = await getPortalLink(clientId);
  if (!link.slug) throw new PortalError("not_linked");
  return { slug: link.slug, auto: link.auto };
}

/** Share from the meeting page: the meeting plus what the owner picked. */
export async function shareMeeting(config: Config, clientId: string, meetingId: string, choose: (items: Map<string, ShareableItem>) => ShareChoice) {
  if (!portalConfigured(config)) throw new PortalError("not_configured");
  const { slug } = await linkedSlug(clientId);
  const [meeting, actionItems] = await Promise.all([loadMeetingForPortal(clientId, meetingId), shareableItems(clientId, meetingId)]);
  const choice = choose(new Map(actionItems.map((a) => [a.id, a])));
  const items = meetingItems(meeting, choice, config.owner.names);
  if (items.length === 0) throw new PortalError("not_ended");
  const sent = await postToPortal(config, clientId, slug, items);
  await markPortalSent(clientId, [meetingId], sent, "portal.shared");
  logInfo("portal.shared", { clientId, meetingId, count: sent });
  return { items: sent };
}

/** After a summary is made: send the meeting to the portal's backstage if this client has automatic sending on. */
export async function autoSendMeeting(config: Config, clientId: string, meetingId: string): Promise<void> {
  try {
    if (!portalConfigured(config)) return;
    const link = await getPortalLink(clientId);
    if (!link.slug || !link.auto) return;
    const items = backstageMeetingItems(await loadMeetingForPortal(clientId, meetingId), config.owner.names);
    if (items.length === 0) return;
    const sent = await postToPortal(config, clientId, link.slug, items);
    await markPortalSent(clientId, [meetingId], sent, "portal.auto_sent");
    logInfo("portal.auto_sent", { clientId, meetingId, count: sent });
  } catch (err) {
    // Never fails the summary; the owner can send again from the meeting page.
    logError("portal.auto_failed", { clientId, meetingId, code: err instanceof PortalError ? err.code : "error", upstreamStatus: err instanceof PortalError ? (err.upstreamStatus ?? null) : null });
  }
}

/** Sends every ended meeting (times, type, title, summary) to the portal's backstage, newest first. */
export async function sendPastMeetings(config: Config, clientId: string): Promise<{ meetings: number; items: number }> {
  if (!portalConfigured(config)) throw new PortalError("not_configured");
  const { slug } = await linkedSlug(clientId);
  const meetings = await loadPastMeetingsForPortal(clientId, config.portal.max_past_meetings);
  const withItems = meetings.map((m) => ({ id: m.id, items: backstageMeetingItems(m, config.owner.names) })).filter((m) => m.items.length);
  const sent = await postToPortal(config, clientId, slug, withItems.flatMap((m) => m.items));
  await markPortalSent(clientId, withItems.map((m) => m.id), sent, "portal.past_sent");
  logInfo("portal.past_sent", { clientId, count: sent });
  return { meetings: withItems.length, items: sent };
}
