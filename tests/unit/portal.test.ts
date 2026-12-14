import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "@/lib/config";
import { LimitError } from "@/lib/policy/limits";
import {
  type MeetingForPortal, cleanFeedRange, cleanPortalSlug, feedMeeting, portalRequestOk, portalSecretOk, shareableSummaryText, signPortalRequest,
} from "@/lib/policy/portal";

const db = vi.hoisted(() => ({ findClientByPortalSlug: vi.fn(), loadMeetingsForPortal: vi.fn() }));
vi.mock("@/lib/db/portal", () => db);

const config = parseConfig(readFileSync("config.yaml", "utf8"));
const SECRET = "s".repeat(40);

// A full summary as stored, with markers in every field that must never leave.
const stored = {
  title: "T&A working session",
  purpose: "Review pay rules",
  summary: "We walked through overtime.",
  main_points: ["Overtime rules differ by province"],
  decisions: ["ADP is the system of record for pay only", "Weekly check-ins on Tuesdays"],
  key_quotes: [{ quote: "SECRET_QUOTE", speaker: "Speaker 1", at_ms: 10 }],
  feedback: { went_well: ["SECRET_FEEDBACK"], suggestions: ["SECRET_FEEDBACK"], not_covered: [], commitments_by_me: [], open_questions: [] },
  free_tags: ["SECRET_TAG"],
  participants: ["SECRET_PARTICIPANT"],
  others_commitments: ["SECRET_OTHERS"],
  stats: { talk: "SECRET_STATS" },
};

const meeting = (over: Partial<MeetingForPortal> = {}): MeetingForPortal => ({
  id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  startedAt: new Date("2026-12-08T16:00:00Z"),
  endedAt: new Date("2026-12-08T17:30:00Z"),
  typeName: "Working session",
  projectName: "Time and Attendance",
  // As db/portal.ts builds it; the cast proves extra fields wouldn't leak even if passed.
  summary: stored as unknown as MeetingForPortal["summary"],
  ...over,
});

describe("portal: what may leave (SPEC 6.7)", () => {
  it("never returns transcript-derived extras: quotes, feedback, stats, participants, others' commitments, tags", () => {
    const m = feedMeeting(meeting())!;
    const text = JSON.stringify(m);
    expect(text).not.toMatch(/SECRET_/);
    expect(Object.keys(m).sort()).toEqual(["decisions", "endedAt", "id", "meetingType", "project", "startedAt", "summary", "title"]);
    expect(m).toMatchObject({
      startedAt: "2026-12-08T16:00:00.000Z", endedAt: "2026-12-08T17:30:00.000Z", meetingType: "Working session",
      project: "Time and Attendance", title: "T&A working session", decisions: stored.decisions,
    });
  });

  it("builds the summary from purpose, summary, main points, and decisions only", () => {
    const md = shareableSummaryText(stored);
    expect(md).toContain("_Review pay rules_");
    expect(md).toContain("Overtime rules differ by province");
    expect(md).toContain("**Decisions**\n\n- ADP is the system of record for pay only");
    expect(md).not.toMatch(/SECRET_/);
  });

  it("returns nothing for a meeting that hasn't ended, and a plain title before a summary", () => {
    expect(feedMeeting(meeting({ endedAt: null }))).toBeNull();
    expect(feedMeeting(meeting({ endedAt: new Date("2026-12-08T16:00:00Z") }))).toBeNull();
    expect(feedMeeting(meeting({ summary: null }))).toMatchObject({ title: "Working session meeting", summary: null, decisions: [] });
  });
});

describe("portal: requests (SPEC 6.7)", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  const ts = String(now / 1000);
  const path = "/api/portal/feed?slug=coulson-aviation&from=2026-12-07T00:00:00Z&to=2026-12-14T00:00:00Z";
  const sig = signPortalRequest(SECRET, Number(ts), "GET", path);

  it("signs `${timestamp}.${METHOD}.${pathAndQuery}` with HMAC-SHA256", () => {
    expect(sig).toBe(createHmac("sha256", SECRET).update(`${ts}.GET.${path}`).digest("hex"));
  });

  it("accepts only a fresh request signed over this exact path and query", () => {
    expect(portalRequestOk(SECRET, ts, sig, "GET", path, 300, now)).toBe(true);
    expect(portalRequestOk(SECRET, ts, sig, "GET", path.replace("coulson-aviation", "spire"), 300, now)).toBe(false);
    expect(portalRequestOk(SECRET, ts, sig, "POST", path, 300, now)).toBe(false);
    expect(portalRequestOk(SECRET, ts, sig, "GET", path, 300, now + 301000)).toBe(false);
    expect(portalRequestOk(SECRET, ts, sig, "GET", path, 300, now - 301000)).toBe(false);
    expect(portalRequestOk("t".repeat(40), ts, sig, "GET", path, 300, now)).toBe(false);
    expect(portalRequestOk(SECRET, ts, sig.slice(0, 63), "GET", path, 300, now)).toBe(false);
    expect(portalRequestOk(SECRET, null, sig, "GET", path, 300, now)).toBe(false);
    expect(portalRequestOk(SECRET, "12.5", sig, "GET", path, 300, now)).toBe(false);
  });

  it("refuses to work with a missing or short secret", () => {
    expect(portalSecretOk(undefined)).toBe(false);
    expect(portalSecretOk("x".repeat(31))).toBe(false);
    expect(portalSecretOk(SECRET)).toBe(true);
    expect(portalRequestOk("short", ts, signPortalRequest("short", Number(ts), "GET", path), "GET", path, 300, now)).toBe(false);
  });

  it("accepts portal slugs only in the portal's format", () => {
    expect(cleanPortalSlug(" Coulson-Aviation ")).toBe("coulson-aviation");
    expect(cleanPortalSlug("")).toBeNull();
    expect(cleanPortalSlug(null)).toBeNull();
    for (const bad of ["ab", "a b c", "x/../y", "a".repeat(61), 5]) expect(() => cleanPortalSlug(bad)).toThrow(LimitError);
  });

  it("accepts a bounded date range only", () => {
    expect(cleanFeedRange("2026-12-07", "2026-12-14", 400).from.toISOString()).toBe("2026-12-07T00:00:00.000Z");
    expect(cleanFeedRange("2026-12-07T00:00:00-07:00", "2026-12-14T00:00:00Z", 400).from.toISOString()).toBe("2026-12-07T07:00:00.000Z");
    for (const [f, t] of [[null, "2026-12-14"], ["2026-12-14", "2026-12-07"], ["2026-12-07", "2026-12-07"], ["yesterday", "2026-12-14"], ["2025-01-01", "2026-12-14"]]) {
      expect(() => cleanFeedRange(f, t, 400)).toThrow(LimitError);
    }
  });
});

describe("portal: feed route", () => {
  const meetingId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const path = "/api/portal/feed?slug=coulson-aviation&from=2026-12-07T00:00:00Z&to=2026-12-14T00:00:00Z";
  const signed = (p = path, secret = SECRET) => {
    const ts = Math.floor(Date.now() / 1000);
    return new Request(`https://listener.example${p}`, { headers: { "x-portal-timestamp": String(ts), "x-portal-signature": signPortalRequest(secret, ts, "GET", p) } });
  };

  beforeEach(() => {
    process.env.LISTENER_PORTAL_SECRET = SECRET;
    db.findClientByPortalSlug.mockReset();
    db.loadMeetingsForPortal.mockReset();
  });

  it("refuses unsigned or wrongly signed requests before touching the database", async () => {
    const { GET } = await import("@/app/api/portal/feed/route");
    expect((await GET(new Request(`https://listener.example${path}`))).status).toBe(401);
    expect((await GET(signed(path, "t".repeat(40)))).status).toBe(401);
    delete process.env.LISTENER_PORTAL_SECRET;
    expect((await GET(signed())).status).toBe(401);
    expect(db.findClientByPortalSlug).not.toHaveBeenCalled();
  });

  it("says not linked for an unknown slug, and refuses bad ranges", async () => {
    const { GET } = await import("@/app/api/portal/feed/route");
    db.findClientByPortalSlug.mockResolvedValue(null);
    expect((await GET(signed())).status).toBe(404);
    expect((await GET(signed("/api/portal/feed?slug=coulson-aviation&from=2020-01-01&to=2026-12-14"))).status).toBe(400);
    expect(db.loadMeetingsForPortal).not.toHaveBeenCalled();
  });

  it("returns the linked client's ended meetings as feed meetings only", async () => {
    const { GET } = await import("@/app/api/portal/feed/route");
    db.findClientByPortalSlug.mockResolvedValue("11111111-2222-4333-8444-555555555555");
    db.loadMeetingsForPortal.mockResolvedValue([meeting({ id: meetingId }), meeting({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", endedAt: null })]);
    const res = await GET(signed());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.meetings.map((m: { id: string }) => m.id)).toEqual([meetingId]);
    expect(JSON.stringify(body)).not.toMatch(/SECRET_/);
    expect(db.loadMeetingsForPortal).toHaveBeenCalledWith(
      "11111111-2222-4333-8444-555555555555", new Date("2026-12-07T00:00:00Z"), new Date("2026-12-14T00:00:00Z"), config.portal.max_meetings,
    );
  });
});
