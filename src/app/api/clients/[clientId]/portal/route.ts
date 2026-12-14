import { requireSession } from "@/lib/auth/session";
import { loadConfig } from "@/lib/config";
import { SlugTakenError, getPortalLink, setPortalLink } from "@/lib/db/portal";
import { handle, json, readJson } from "@/lib/http";
import { cleanPortalSlug, portalSecretOk } from "@/lib/policy/portal";
import { assertClientScope } from "@/lib/policy/scope";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ clientId: string }> };

const configured = () => loadConfig().portal.enabled && portalSecretOk(process.env.LISTENER_PORTAL_SECRET);

/** Which portal client may read this client's meetings (SPEC 6.7), and whether the server is set up for it. */
export async function GET(_request: Request, ctx: Ctx) {
  return handle("portal.get", async () => {
    await requireSession();
    const clientId = assertClientScope((await ctx.params).clientId);
    return json({ configured: configured(), ...(await getPortalLink(clientId)) });
  });
}

/** Links or (with slug null) unlinks the client. */
export async function PUT(request: Request, ctx: Ctx) {
  return handle("portal.set", async () => {
    await requireSession();
    const clientId = assertClientScope((await ctx.params).clientId);
    const slug = cleanPortalSlug((await readJson(request)).slug);
    try {
      return json({ configured: configured(), ...(await setPortalLink(clientId, slug)) });
    } catch (err) {
      if (err instanceof SlugTakenError) return json({ error: "taken" }, 409);
      throw err;
    }
  });
}
