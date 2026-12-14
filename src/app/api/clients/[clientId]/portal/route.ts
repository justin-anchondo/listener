import { requireSession } from "@/lib/auth/session";
import { loadConfig } from "@/lib/config";
import { getPortalLink, setPortalLink } from "@/lib/db/portal";
import { handle, json, readJson } from "@/lib/http";
import { LimitError } from "@/lib/policy/limits";
import { cleanPortalSlug } from "@/lib/policy/portal";
import { assertClientScope } from "@/lib/policy/scope";
import { portalConfigured } from "@/lib/portal/share";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ clientId: string }> };

/** This client's portal link (SPEC 6.7), and whether sending is set up on the server. */
export async function GET(_request: Request, ctx: Ctx) {
  return handle("portal.get", async () => {
    await requireSession();
    const clientId = assertClientScope((await ctx.params).clientId);
    const link = await getPortalLink(clientId);
    return json({ configured: portalConfigured(loadConfig()), ...link });
  });
}

/** Links or unlinks the client, and turns automatic sending on or off. */
export async function PUT(request: Request, ctx: Ctx) {
  return handle("portal.set", async () => {
    await requireSession();
    const clientId = assertClientScope((await ctx.params).clientId);
    const body = await readJson(request);
    const update: { slug?: string | null; auto?: boolean } = {};
    if ("slug" in body) update.slug = cleanPortalSlug(body.slug);
    if ("auto" in body) {
      if (typeof body.auto !== "boolean") throw new LimitError("auto");
      update.auto = body.auto;
    }
    const link = await setPortalLink(clientId, update);
    return json({ configured: portalConfigured(loadConfig()), ...link });
  });
}
