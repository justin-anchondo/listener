import { json } from "@/lib/http";
import { PortalError } from "@/lib/portal/share";

const STATUS: Record<PortalError["code"], number> = {
  not_configured: 503, not_linked: 409, not_ended: 409, unreachable: 502, rejected: 502, not_found: 409, portal_error: 502,
};

/** Maps a portal send failure to a short code for the browser; anything else is rethrown. */
export function portalErrorResponse(err: unknown) {
  if (err instanceof PortalError) return json({ error: err.code, upstreamStatus: err.upstreamStatus ?? null }, STATUS[err.code]);
  throw err;
}
