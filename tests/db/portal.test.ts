// SPEC 6.7 against a real Postgres (see isolation.test.ts for the settings).
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createClient, createProject } from "@/lib/db/directory";
import { endMeeting, saveSegments, startMeeting } from "@/lib/db/meetings";
import { setDbForTests } from "@/lib/db/pool";
import {
  getPortalLink, loadMeetingForPortal, loadPastMeetingsForPortal, markPortalSent, portalSentAt, setPortalLink, shareableItems,
} from "@/lib/db/portal";
import { saveGeneratedSummary } from "@/lib/db/summaries";

const appUrl = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;

describe.skipIf(!(appUrl && adminUrl))("client portal link and sends", () => {
  let app: postgres.Sql;
  let admin: postgres.Sql;

  beforeAll(() => {
    process.env.LISTENER_MASTER_KEY = randomBytes(32).toString("base64");
    app = postgres(appUrl!, { prepare: false, max: 2 });
    admin = postgres(adminUrl!, { max: 1, onnotice: () => undefined, connection: { search_path: "listener" } });
    setDbForTests(app);
  });
  afterAll(async () => {
    setDbForTests(undefined);
    await app.end();
    await admin.end();
  });
  beforeEach(async () => {
    await admin`truncate clients, projects, meetings, transcript_segments, audit_log, summaries, action_items, brief_amendments, meeting_types cascade`;
  });

  async function endedMeeting(name: string) {
    const c = await createClient(name);
    const p = await createProject(c, `${name} project`);
    const m = await startMeeting(c, p, "status_update");
    await saveSegments(c, m, [{ seq: 0, speaker: 0, startMs: 0, endMs: 900, text: "hello" }], 30);
    await endMeeting(c, m, 30);
    return { c, p, m };
  }

  it("stores the slug encrypted, and unlinking turns automatic sending off", async () => {
    const { c } = await endedMeeting("Acme");
    expect(await getPortalLink(c)).toEqual({ slug: null, auto: false });
    // Automatic sending can't be on for an unlinked client.
    expect(await setPortalLink(c, { auto: true })).toEqual({ slug: null, auto: false });
    expect(await setPortalLink(c, { slug: "acme-corp", auto: true })).toEqual({ slug: "acme-corp", auto: true });
    const raw = JSON.stringify(await admin`select portal_slug_enc from clients`);
    expect(raw).not.toContain("acme-corp");
    expect(await setPortalLink(c, { slug: null })).toEqual({ slug: null, auto: false });
    const events = (await admin`select event from audit_log where event like 'portal.%' order by id`).map((r) => r.event);
    expect(events).toEqual(["portal.linked", "portal.unlinked"]);
  });

  it("loads only the shareable summary fields, for one client's ended meetings", async () => {
    const a = await endedMeeting("Acme");
    const b = await endedMeeting("Bravo");
    await saveGeneratedSummary(a.c, a.m, "test", {
      title: "Pay rules", purpose: "p", summary: "s", main_points: ["mp"], decisions: ["d"],
      key_quotes: [{ quote: "SECRET_QUOTE", speaker: "S1", at_ms: 0 }],
      feedback: { went_well: ["SECRET_FEEDBACK"], suggestions: [], not_covered: [], commitments_by_me: [], open_questions: [] },
      free_tags: [], participants: ["SECRET_PERSON"], others_commitments: ["SECRET_OTHERS"],
    }, [], [{ title: "Send sample", owner: "Me", dueDate: "2026-12-11", sourceQuote: "SECRET_SOURCE", sourceMs: 0 }]);
    await startMeeting(a.c, a.p, "general"); // still running: never sent

    const m = await loadMeetingForPortal(a.c, a.m);
    expect(m).toMatchObject({ id: a.m, typeName: "Status update", projectName: "Acme project", summary: { title: "Pay rules", decisions: ["d"] } });
    expect(JSON.stringify(m)).not.toMatch(/SECRET_/);
    const items = await shareableItems(a.c, a.m);
    expect(items).toEqual([{ id: expect.any(String), title: "Send sample", owner: "Me", dueDate: "2026-12-11" }]);
    expect(JSON.stringify(items)).not.toMatch(/SECRET_/);

    const past = await loadPastMeetingsForPortal(a.c, 50);
    expect(past.map((x) => x.id)).toEqual([a.m]);
    // Client A's scope can't load client B's meeting.
    await expect(loadMeetingForPortal(a.c, b.m)).rejects.toThrow(/not found/);
  });

  it("records sends with a count and no content", async () => {
    const { c, m } = await endedMeeting("Acme");
    expect(await portalSentAt(c, m)).toBeNull();
    await markPortalSent(c, [m], 3, "portal.shared");
    expect(await portalSentAt(c, m)).toBeInstanceOf(Date);
    const [row] = await admin`select event, client_id, object_id, count from audit_log where event = 'portal.shared'`;
    expect(row).toMatchObject({ event: "portal.shared", client_id: c, object_id: m, count: 3 });
  });
});
