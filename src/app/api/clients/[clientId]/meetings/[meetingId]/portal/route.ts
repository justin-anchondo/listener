import { requireSession } from "@/lib/auth/session";
import { loadConfig } from "@/lib/config";
import { handle, json, readJson } from "@/lib/http";
import { cleanShareChoice } from "@/lib/policy/portal";
import { portalErrorResponse } from "@/lib/portal/errors";
import { shareMeeting } from "@/lib/portal/share";
import { routeIds } from "@/lib/routeIds";

export const dynamic = "force-dynamic";

/** Shares this meeting to the client's portal: its time, plus the summary, decisions, and action items picked (SPEC 6.7). */
export async function POST(request: Request, ctx: { params: Promise<{ clientId: string; meetingId: string }> }) {
  return handle("portal.share", async () => {
    await requireSession();
    const { clientId, meetingId } = routeIds(await ctx.params, "meetingId");
    const body = await readJson(request);
    try {
      return json(await shareMeeting(loadConfig(), clientId, meetingId, (items) => cleanShareChoice(body, items)));
    } catch (err) {
      return portalErrorResponse(err);
    }
  });
}
