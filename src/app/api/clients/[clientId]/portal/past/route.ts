import { requireSession } from "@/lib/auth/session";
import { loadConfig } from "@/lib/config";
import { handle, json } from "@/lib/http";
import { assertClientScope } from "@/lib/policy/scope";
import { portalErrorResponse } from "@/lib/portal/errors";
import { sendPastMeetings } from "@/lib/portal/share";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Sends every ended meeting of this client to the portal's backstage (SPEC 6.7). */
export async function POST(_request: Request, ctx: { params: Promise<{ clientId: string }> }) {
  return handle("portal.past", async () => {
    await requireSession();
    const clientId = assertClientScope((await ctx.params).clientId);
    try {
      return json(await sendPastMeetings(loadConfig(), clientId));
    } catch (err) {
      return portalErrorResponse(err);
    }
  });
}
