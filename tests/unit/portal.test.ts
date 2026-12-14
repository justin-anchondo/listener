import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseConfig } from "@/lib/config";
import { readFileSync } from "node:fs";
import { LimitError } from "@/lib/policy/limits";
import {
  type MeetingForPortal, backstageMeetingItems, batches, cleanIngestUrl, cleanPortalSlug, cleanShareChoice, decisionRef,
  meetingItems, portalSecretOk, shareableSummaryText, signPortalBody,
} from "@/lib/policy/portal";
import { PortalError, portalConfigured, postToPortal } from "@/lib/portal/share";

const config = parseConfig(readFileSync("config.yaml", "utf8"));
const SECRET = "s".repeat(40);
const env = { PORTAL_INGEST_URL: "https://portal.example/api/portal/ingest", LISTENER_PORTAL_SECRET: SECRET };
const clientId = "11111111-2222-4333-8444-555555555555";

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
const items = [{ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", title: "Send the export sample", owner: "Me", dueDate: "2026-12-11" }];

describe("portal: what may leave (SPEC 6.7)", () => {
  it("never sends transcript-derived extras: quotes, feedback, stats, participants, others' commitments, tags", () => {
    const all = meetingItems(meeting(), { summary: true, decisions: stored.decisions, actionItems: items, visibility: "client" }, ["Justin"]);
    const text = JSON.stringify(all);
    expect(text).not.toMatch(/SECRET_/);
    expect(text).toContain("Overtime rules differ by province");
    expect(all.map((i) => i.kind)).toEqual(["meeting", "decision", "decision", "action_item"]);
  });

  it("builds the summary from purpose, summary, main points, and decisions only", () => {
    const md = shareableSummaryText(stored);
    expect(md).toContain("_Review pay rules_");
    expect(md).toContain("**Decisions**\n\n- ADP is the system of record for pay only");
    expect(md).not.toMatch(/SECRET_/);
  });

  it("always sends the meeting's times and type, and the summary only when chosen", () => {
    const [m] = meetingItems(meeting(), { summary: false, decisions: [], actionItems: [], visibility: "client" }, []);
    expect(m).toMatchObject({
      kind: "meeting", ref: "meeting:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", title: "T&A working session",
      startedAt: "2026-12-08T16:00:00.000Z", endedAt: "2026-12-08T17:30:00.000Z", meetingType: "Working session", workstream: "Time and Attendance",
    });
    expect(m.body).toBeUndefined();
  });

  it("sends nothing for a meeting that hasn't ended", () => {
    expect(meetingItems(meeting({ endedAt: null }), { summary: true, decisions: [], actionItems: [], visibility: "client" }, [])).toEqual([]);
  });

  it("sends only decisions that are in the summary, once each, with stable refs", () => {
    const out = meetingItems(meeting(), { summary: false, decisions: ["Made up decision", stored.decisions[0], ` ${stored.decisions[0]} `], actionItems: [], visibility: "client" }, []);
    expect(out.filter((i) => i.kind === "decision").map((i) => i.title)).toEqual([stored.decisions[0]]);
    expect(decisionRef("m", "ADP is X")).toBe(decisionRef("m", " adp is x "));
  });

  it("names the owner instead of Me on shared action items", () => {
    const out = meetingItems(meeting(), { summary: false, decisions: [], actionItems: items, visibility: "client" }, ["Justin"]);
    expect(out[1]).toMatchObject({ kind: "action_item", ref: "action:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", ownerName: "Justin", dueDate: "2026-12-11" });
  });

  it("automatic and past-meeting sends go to the backstage, with the summary and nothing else", () => {
    const out = backstageMeetingItems(meeting(), ["Justin"]);
    expect(out).toHaveLength(1);
    expect(out[0].visibility).toBe("backstage");
    expect(out[0].body).toContain("We walked through overtime.");
  });

  it("accepts only action items that belong to the meeting, and an explicit visibility", () => {
    const own = new Map(items.map((i) => [i.id, i]));
    expect(cleanShareChoice({ visibility: "client", summary: true, actionItemIds: [items[0].id.toUpperCase()] }, own).actionItems).toEqual(items);
    expect(() => cleanShareChoice({ visibility: "client", actionItemIds: ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"] }, own)).toThrow(LimitError);
    expect(() => cleanShareChoice({ summary: true }, own)).toThrow(LimitError);
    expect(() => cleanShareChoice({ visibility: "client", decisions: "x" }, own)).toThrow(LimitError);
  });
});

describe("portal: link and transport", () => {
  it("accepts portal slugs only in the portal's format", () => {
    expect(cleanPortalSlug(" Coulson-Aviation ")).toBe("coulson-aviation");
    expect(cleanPortalSlug("")).toBeNull();
    expect(cleanPortalSlug(null)).toBeNull();
    for (const bad of ["ab", "a b c", "x/../y", "a".repeat(61), 5]) expect(() => cleanPortalSlug(bad)).toThrow(LimitError);
  });

  it("sends only over https (or http to this machine)", () => {
    expect(cleanIngestUrl("https://portal.example/api/portal/ingest")?.host).toBe("portal.example");
    expect(cleanIngestUrl("http://localhost:3000/api/portal/ingest")).not.toBeNull();
    for (const bad of ["http://portal.example/x", "https://u:p@portal.example/x", "ftp://x", "not a url", undefined]) expect(cleanIngestUrl(bad)).toBeNull();
  });

  it("signs `${timestamp}.${body}` with HMAC-SHA256, as the portal verifies it", () => {
    expect(signPortalBody(SECRET, 123, "{}")).toBe(createHmac("sha256", SECRET).update("123.{}").digest("hex"));
    expect(portalSecretOk("short")).toBe(false);
    expect(portalSecretOk(SECRET)).toBe(true);
  });

  it("is off without the address, the secret, or the config switch", () => {
    expect(portalConfigured(config, env)).toBe(true);
    expect(portalConfigured(config, { ...env, PORTAL_INGEST_URL: undefined })).toBe(false);
    expect(portalConfigured(config, { ...env, LISTENER_PORTAL_SECRET: "short" })).toBe(false);
    expect(portalConfigured({ ...config, portal: { ...config.portal, enabled: false } }, env)).toBe(false);
  });

  it("posts signed batches and maps failures to short codes", async () => {
    const calls: { headers: Record<string, string>; body: string }[] = [];
    const ok = (async (_url: string, init: RequestInit) => {
      calls.push({ headers: init.headers as Record<string, string>, body: init.body as string });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const many = batches(Array.from({ length: 30 }, (_, i) => i), 25);
    expect(many.map((b) => b.length)).toEqual([25, 5]);
    const out = backstageMeetingItems(meeting(), []);
    const sent = await postToPortal({ ...config, portal: { ...config.portal, items_per_request: 1 } }, clientId, "coulson-aviation", [...out, ...out], ok, env);
    expect(sent).toBe(2);
    expect(calls).toHaveLength(2);
    const { headers, body } = calls[0];
    expect(headers["X-Listener-Signature"]).toBe(signPortalBody(SECRET, Number(headers["X-Listener-Timestamp"]), body));
    expect(JSON.parse(body)).toMatchObject({ listenerClientId: clientId, portalSlug: "coulson-aviation" });

    const status = (n: number) => (async () => new Response("{}", { status: n })) as unknown as typeof fetch;
    await expect(postToPortal(config, clientId, "x-y-z", out, status(404), env)).rejects.toMatchObject({ code: "not_found" });
    await expect(postToPortal(config, clientId, "x-y-z", out, status(401), env)).rejects.toMatchObject({ code: "rejected" });
    await expect(postToPortal(config, clientId, "x-y-z", out, status(500), env)).rejects.toMatchObject({ code: "portal_error" });
    const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    await expect(postToPortal(config, clientId, "x-y-z", out, down, env)).rejects.toBeInstanceOf(PortalError);
    await expect(postToPortal(config, clientId, "x-y-z", out, ok, {})).rejects.toMatchObject({ code: "not_configured" });
  });
});
