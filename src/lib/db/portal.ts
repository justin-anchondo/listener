import type { SummaryContentT } from "@/lib/assist/schema";
import { decryptField, encryptField } from "@/lib/crypto/keys";
import { audit } from "@/lib/db/audit";
import { NotFoundError, clientKey } from "@/lib/db/keyring";
import { defaultTypeName, getMeetingType } from "@/lib/db/meetingTypes";
import { withClient } from "@/lib/db/scoped";
import type { MeetingForPortal, ShareableItem } from "@/lib/policy/portal";

// SPEC 6.7: the client portal link and the meeting data a send needs. Every
// read and write is scoped to one client.

const PORTAL_SLUG = "clients.portal_slug";
const PROJECT_NAME = "projects.name";
const SUMMARY = "summaries.content";
const ITEM_TITLE = "action_items.title";
const ITEM_OWNER = "action_items.owner";

export type PortalLink = { slug: string | null; auto: boolean };

export async function getPortalLink(clientId: string): Promise<PortalLink> {
  return withClient(clientId, async (tx, id) => {
    const [row] = await tx<{ portal_slug_enc: string | null; portal_auto: boolean }[]>`
      select portal_slug_enc, portal_auto from clients where id = ${id}`;
    if (!row) throw new NotFoundError("client");
    if (!row.portal_slug_enc) return { slug: null, auto: false };
    const dek = await clientKey(tx, id);
    return { slug: decryptField(dek, { clientId: id, column: PORTAL_SLUG, rowId: id }, row.portal_slug_enc), auto: row.portal_auto };
  });
}

/** Links (or with slug null, unlinks) the client. Unlinking also turns automatic sending off. */
export async function setPortalLink(clientId: string, update: { slug?: string | null; auto?: boolean }): Promise<PortalLink> {
  return withClient(clientId, async (tx, id) => {
    const [row] = await tx<{ portal_slug_enc: string | null }[]>`select portal_slug_enc from clients where id = ${id}`;
    if (!row) throw new NotFoundError("client");
    const dek = await clientKey(tx, id);
    if (update.slug !== undefined) {
      const enc = update.slug ? encryptField(dek, { clientId: id, column: PORTAL_SLUG, rowId: id }, update.slug) : null;
      await tx`update clients set portal_slug_enc = ${enc} where id = ${id}`;
      if (!update.slug) await tx`update clients set portal_auto = false where id = ${id}`;
      await audit(tx, update.slug ? "portal.linked" : "portal.unlinked", { clientId: id, objectId: id });
    }
    if (update.auto !== undefined) {
      const linked = update.slug !== undefined ? !!update.slug : !!row.portal_slug_enc;
      await tx`update clients set portal_auto = ${update.auto && linked} where id = ${id}`;
    }
    const [now] = await tx<{ portal_slug_enc: string | null; portal_auto: boolean }[]>`select portal_slug_enc, portal_auto from clients where id = ${id}`;
    return {
      slug: now.portal_slug_enc ? decryptField(dek, { clientId: id, column: PORTAL_SLUG, rowId: id }, now.portal_slug_enc) : null,
      auto: now.portal_auto,
    };
  });
}

/** When the meeting was last sent, or null (also null on a database without migration 0010). */
export async function portalSentAt(clientId: string, meetingId: string): Promise<Date | null> {
  return withClient(clientId, async (tx) => {
    const [row] = await tx<{ portal_sent_at: Date | null }[]>`select portal_sent_at from meetings where id = ${meetingId}`;
    return row?.portal_sent_at ?? null;
  }).catch(() => null);
}

type Row = {
  id: string; started_at: Date; ended_at: Date | null; template: string;
  project_id: string; project_name: string; summary_id: string | null; content_enc: string | null;
};

/** One client's meetings with what a send may include. Only ended meetings, newest first. */
async function loadMeetings(clientId: string, meetingId: string | null, limit: number): Promise<MeetingForPortal[]> {
  const rows = await withClient(clientId, async (tx, id) => {
    const found = await tx<Row[]>`
      select m.id, m.started_at, m.ended_at, m.template, p.id as project_id, p.name_enc as project_name,
             s.id as summary_id, s.content_enc
      from meetings m join projects p on p.id = m.project_id
      left join lateral (select id, content_enc from summaries where meeting_id = m.id order by version desc limit 1) s on true
      where m.ended_at is not null and (${meetingId}::uuid is null or m.id = ${meetingId}::uuid)
      order by m.started_at desc limit ${limit}`;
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

export async function loadMeetingForPortal(clientId: string, meetingId: string): Promise<MeetingForPortal> {
  const [m] = await loadMeetings(clientId, meetingId, 1);
  if (!m) throw new NotFoundError("meeting");
  return m;
}

export function loadPastMeetingsForPortal(clientId: string, limit: number): Promise<MeetingForPortal[]> {
  return loadMeetings(clientId, null, limit);
}

/** The meeting's action items, with only the fields a share may send. */
export async function shareableItems(clientId: string, meetingId: string): Promise<ShareableItem[]> {
  return withClient(clientId, async (tx, id) => {
    const rows = await tx<{ id: string; title_enc: string; owner_enc: string | null; due_date: string | null }[]>`
      select id, title_enc, owner_enc, to_char(due_date, 'YYYY-MM-DD') as due_date from action_items
      where meeting_id = ${meetingId} order by created_at, id`;
    if (rows.length === 0) return [];
    const dek = await clientKey(tx, id);
    return rows.map((r) => ({
      id: r.id,
      title: decryptField(dek, { clientId: id, column: ITEM_TITLE, rowId: r.id }, r.title_enc),
      owner: r.owner_enc ? decryptField(dek, { clientId: id, column: ITEM_OWNER, rowId: r.id }, r.owner_enc) : null,
      dueDate: r.due_date,
    }));
  });
}

/** Records a send: when, on each meeting, and an audit row with the item count only. */
export async function markPortalSent(clientId: string, meetingIds: string[], items: number, event: string): Promise<void> {
  if (meetingIds.length === 0) return;
  await withClient(clientId, async (tx, id) => {
    await tx`update meetings set portal_sent_at = now() where id = any(${meetingIds}::uuid[])`;
    await audit(tx, event, { clientId: id, objectId: meetingIds.length === 1 ? meetingIds[0] : undefined, count: items });
  });
}
