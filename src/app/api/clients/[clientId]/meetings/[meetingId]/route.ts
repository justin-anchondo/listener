import { requireSession } from "@/lib/auth/session";
import { listAmendments } from "@/lib/db/amendments";
import { deleteMeeting } from "@/lib/db/meetings";
import { loadMeetingContext, getMeetingMeta, latestSummary, listMeetingItems } from "@/lib/db/summaries";
import { getPortalLink, portalSentAt } from "@/lib/db/portal";
import { handle, json } from "@/lib/http";
import { loadConfig } from "@/lib/config";
import { portalConfigured } from "@/lib/portal/share";
import { routeIds } from "@/lib/routeIds";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ clientId: string; meetingId: string }> };

/** Everything the meeting screen shows, for one meeting of one client. */
export async function GET(_request: Request, ctx: Ctx) {
  return handle("meetings.get", async () => {
    await requireSession();
    const { clientId, meetingId } = routeIds(await ctx.params, "meetingId");
    const [context, meta, summary, items, link, sentAt] = await Promise.all([
      loadMeetingContext(clientId, meetingId),
      getMeetingMeta(clientId, meetingId),
      latestSummary(clientId, meetingId),
      listMeetingItems(clientId, meetingId),
      // Before migration 0010 there's no link to read: the share button just stays hidden.
      getPortalLink(clientId).catch(() => ({ slug: null, auto: false })),
      portalSentAt(clientId, meetingId),
    ]);
    const briefUpdates = (await listAmendments(clientId, context.projectId)).filter((a) => a.meetingId === meetingId);
    const speakers = [...new Set(context.segments.map((s) => s.speaker).filter((s): s is number => s !== null))].sort((a, b) => a - b);
    return json({
      meeting: {
        clientName: context.clientName,
        projectId: context.projectId,
        projectName: context.projectName,
        template: context.template,
        startedAt: meta.startedAt,
        endedAt: meta.endedAt,
        transcriptExpiresAt: meta.transcriptExpiresAt,
      },
      speakerMap: context.speakerMap,
      speakers,
      transcript: context.segments,
      summary,
      items,
      briefUpdates: briefUpdates.map((a) => ({ id: a.id, text: a.text, dismissed: a.dismissed })),
      portal: { linked: !!link.slug && portalConfigured(loadConfig()), auto: link.auto, sentAt },
    });
  });
}

/** Deletes the meeting with its transcript, summaries, action items, brief notes, and live cards. */
export async function DELETE(_request: Request, ctx: Ctx) {
  return handle("meetings.delete", async () => {
    await requireSession();
    const { clientId, meetingId } = routeIds(await ctx.params, "meetingId");
    await deleteMeeting(clientId, meetingId);
    return json({ ok: true });
  });
}
