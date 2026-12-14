// SPEC 6.7 against a real Postgres (see isolation.test.ts for the settings).
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createClient, createProject } from "@/lib/db/directory";
import { endMeeting, saveSegments, startMeeting } from "@/lib/db/meetings";
import { setDbForTests } from "@/lib/db/pool";
import { SlugTakenError, findClientByPortalSlug, getPortalLink, loadMeetingsForPortal, setPortalLink } from "@/lib/db/portal";
import { saveGeneratedSummary } from "@/lib/db/summaries";

const appUrl = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;

describe.skipIf(!(appUrl && adminUrl))("client portal link and reads", () => {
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

  const from = new Date("2000-01-01T00:00:00Z");
  const to = new Date("2100-01-01T00:00:00Z");

  it("stores the slug encrypted, finds the client by it, and audits link changes", async () => {
    const { c } = await endedMeeting("Acme");
    const other = await endedMeeting("Bravo");
    expect(await getPortalLink(c)).toEqual({ slug: null });
    expect(await findClientByPortalSlug("acme-corp")).toBeNull();
    expect(await setPortalLink(c, "acme-corp")).toEqual({ slug: "acme-corp" });
    const raw = JSON.stringify(await admin`select portal_slug_enc from clients`);
    expect(raw).not.toContain("acme-corp");
    expect(await findClientByPortalSlug("acme-corp")).toBe(c);
    // One portal client reads one Listener client.
    await expect(setPortalLink(other.c, "acme-corp")).rejects.toBeInstanceOf(SlugTakenError);
    expect(await setPortalLink(c, "acme-corp")).toEqual({ slug: "acme-corp" });
    expect(await setPortalLink(c, null)).toEqual({ slug: null });
    expect(await findClientByPortalSlug("acme-corp")).toBeNull();
    const events = (await admin`select event from audit_log where event like 'portal.%' order by id`).map((r) => r.event);
    expect(events).toEqual(["portal.linked", "portal.linked", "portal.unlinked"]);
  });

  it("reads only the shareable summary fields, for one client's ended meetings in range", async () => {
    const a = await endedMeeting("Acme");
    const b = await endedMeeting("Bravo");
    await saveGeneratedSummary(a.c, a.m, "test", {
      title: "Pay rules", purpose: "p", summary: "s", main_points: ["mp"], decisions: ["d"],
      key_quotes: [{ quote: "SECRET_QUOTE", speaker: "S1", at_ms: 0 }],
      feedback: { went_well: ["SECRET_FEEDBACK"], suggestions: [], not_covered: [], commitments_by_me: [], open_questions: [] },
      free_tags: [], participants: ["SECRET_PERSON"], others_commitments: ["SECRET_OTHERS"],
    }, [], [{ title: "SECRET_ITEM", owner: "Me", dueDate: "2026-12-11", sourceQuote: "SECRET_SOURCE", sourceMs: 0 }]);
    await startMeeting(a.c, a.p, "general"); // still running: never read

    const list = await loadMeetingsForPortal(a.c, from, to, 50);
    expect(list.map((x) => x.id)).toEqual([a.m]);
    expect(list[0]).toMatchObject({ id: a.m, typeName: "Status update", projectName: "Acme project", summary: { title: "Pay rules", decisions: ["d"] } });
    expect(JSON.stringify(list)).not.toMatch(/SECRET_/);
    expect(list.some((x) => x.id === b.m)).toBe(false);

    // Outside the range: nothing.
    expect(await loadMeetingsForPortal(a.c, new Date("2000-01-01T00:00:00Z"), new Date("2000-02-01T00:00:00Z"), 50)).toEqual([]);

    const rows = await admin`select event, client_id, count from audit_log where event = 'portal.read' order by id`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { event: "portal.read", client_id: a.c, count: 1 },
      { event: "portal.read", client_id: a.c, count: 0 },
    ]);
  });
});
