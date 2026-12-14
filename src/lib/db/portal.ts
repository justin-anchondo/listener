import type { SummaryContentT } from "@/lib/assist/schema";
import { decryptField, encryptField } from "@/lib/crypto/keys";
import { audit } from "@/lib/db/audit";
import { NotFoundError, clientKey } from "@/lib/db/keyring";
import { defaultTypeName, getMeetingType } from "@/lib/db/meetingTypes";
import { withClient, withDirectory } from "@/lib/db/scoped";
import type { MeetingForPortal } from "@/lib/policy/portal";

// SPEC 6.7: the client portal link and the meeting data the portal may read.
// Every read and write of client data is scoped to one client.

const PORTAL_SLUG = "clients.portal_slug";
const PROJECT_NAME = "projects.name";
const SUMMARY = "summaries.content";

export type PortalLink = { slug: string | null };

export async function getPortalLink(clientId: string): Promise<PortalLink> {
  return withClient(clientId, async (tx, id) => {
    const [row] = await tx<{ portal_slug_enc: string | null }[]>`select portal_slug_enc from clients where id = ${id}`;
    if (!row) throw new NotFoundError("client");
    if (!row.portal_slug_enc) return { slug: null };
    const dek = await clientKey(tx, id);
    return { slug: decryptField(dek, { clientId: id, column: PORTAL_SLUG, rowId: id }, row.portal_slug_enc) };
  });
}

/** Links (or with null, unlinks) the client. A slug linked to another client is refused, so one portal client reads one Listener client. */
export async function setPortalLink(clientId: string, slug: string | null): Promise<PortalLink> {
  if (slug) {
    const other = await findClientByPortalSlug(slug);
    if (other && other !== clientId) throw new SlugTakenError();
  }
  return withClient(clientId, async (tx, id) => {
    const [row] = await tx<{ id: string }[]>`select id from clients where id = ${id}`;
    if (!row) throw new NotFoundError("client");
    const enc = slug ? encryptField(await clientKey(tx, id), { clientId: id, column: PORTAL_SLUG, rowId: id }, slug) : null;
    await tx`update clients set portal_slug_enc = ${enc} where id = ${id}`;
    await audit(tx, slug ? "portal.linked" : "portal.unlinked", { clientId: id, objectId: id });
    return { slug };
  });
}

export class SlugTakenError extends Error {
  constructor() {
    super("portal slug linked to another client");
    this.name = "SlugTakenError";
  }
}

/** The Listener client linked to this portal slug, or null. Slugs are encrypted per client, so each linked client's is checked in its own scope. */
export async function findClientByPortalSlug(slug: string): Promise<string | null> {
  const linked = await withDirectory((tx) => tx<{ id: string }[]>`select id from clients where portal_slug_enc is not null order by id`);
  for (const { id } of linked) {
    const { slug: s } = await getPortalLink(id);
    if (s === slug) return id;
  }
  return null;
}

type Row = {
  id: string; started_at: Date; ended_at: Date | null; template: string;
  project_id: string; project_name: string; summary_id: string | null; content_enc: string | null;
};

/**
 * One client's ended meetings that started in [from, to), newest first, with
 * only the shareable summary fields. Records an audit row with the count.
 */
export async function loadMeetingsForPortal(clientId: string, from: Date, to: Date, limit: number): Promise<MeetingForPortal[]> {
  const rows = await withClient(clientId, async (tx, id) => {
    const found = await tx<Row[]>`
      select m.id, m.started_at, m.ended_at, m.template, p.id as project_id, p.name_enc as project_name,
             s.id as summary_id, s.content_enc
      from meetings m join projects p on p.id = m.project_id
      left join lateral (select id, content_enc from summaries where meeting_id = m.id order by version desc limit 1) s on true
      where m.ended_at is not null and m.started_at >= ${from} and m.started_at < ${to}
      order by m.started_at desc limit ${limit}`;
    await audit(tx, "portal.read", { clientId: id, count: found.length });
    if (found.length === 0) return [];
    const dek = await clientKey(tx, id);
    return found.map((r) => {
      const content = r.content_enc && r.summary_id
        ? (JSON.parse(decryptField(dek, { clientId: id, column: SUMMARY, rowId: r.summary_id }, r.content_enc)) as SummaryContentT)
        : null;
      return {
        id: r.id,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        template: r.template,
        projectName: decryptField(dek, { clientId: id, column: PROJECT_NAME, rowId: r.project_id }, r.project_name),
        // Only the shareable fields are kept from here on.
        summary: content
          ? { title: content.title, purpose: content.purpose, summary: content.summary, main_points: content.main_points, decisions: content.decisions }
          : null,
      };
    });
  });
  const names = new Map<string, string>();
  for (const r of rows) {
    if (!names.has(r.template)) names.set(r.template, (await getMeetingType(r.template))?.name ?? defaultTypeName(r.template));
  }
  return rows.map(({ template, ...r }) => ({ ...r, typeName: names.get(template)! }));
}
