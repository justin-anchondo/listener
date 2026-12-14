import { loadConfig } from "@/lib/config";
import { findClientByPortalSlug, loadMeetingsForPortal } from "@/lib/db/portal";
import { handle, json } from "@/lib/http";
import { logInfo } from "@/lib/log";
import { LimitError } from "@/lib/policy/limits";
import { cleanFeedRange, cleanPortalSlug, feedMeeting, portalRequestOk, type FeedMeeting } from "@/lib/policy/portal";

export const dynamic = "force-dynamic";

/**
 * The client portal reads a linked client's meetings here (SPEC 6.7): times,
 * meeting type, project, title, and the shareable summary. No session: the
 * portal signs each request with LISTENER_PORTAL_SECRET. Nothing is written
 * except an audit row with the count.
 *
 * GET /api/portal/feed?slug=<portal slug>&from=<ISO>&to=<ISO>
 */
export async function GET(request: Request) {
  return handle("portal.feed", async () => {
    const config = loadConfig();
    const url = new URL(request.url);
    const ok = config.portal.enabled && portalRequestOk(
      process.env.LISTENER_PORTAL_SECRET,
      request.headers.get("x-portal-timestamp"),
      request.headers.get("x-portal-signature"),
      "GET",
      url.pathname + url.search,
      config.portal.request_max_age_seconds,
    );
    if (!ok) return json({ error: "unauthorized" }, 401);

    const slug = cleanPortalSlug(url.searchParams.get("slug"));
    if (!slug) throw new LimitError("slug");
    const { from, to } = cleanFeedRange(url.searchParams.get("from"), url.searchParams.get("to"), config.portal.max_range_days);

    const clientId = await findClientByPortalSlug(slug);
    if (!clientId) return json({ error: "not_linked" }, 404);
    const meetings = (await loadMeetingsForPortal(clientId, from, to, config.portal.max_meetings))
      .map(feedMeeting)
      .filter((m): m is FeedMeeting => m !== null);
    logInfo("portal.read", { clientId, count: meetings.length });
    return json({ meetings });
  });
}
