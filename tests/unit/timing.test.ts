import { describe, expect, it } from "vitest";
import { autoResumeStep, isStalled, median, reconnectDelayMs, transcriptLagMs } from "@/lib/stt/timing";

describe("timing", () => {
  it("measures transcript lag behind sent audio", () => {
    expect(transcriptLagMs(12.5, 11.7)).toBe(800);
    expect(transcriptLagMs(10, 10.2)).toBe(0);
  });

  it("follows the backoff schedule and stops after max attempts", () => {
    const schedule = [500, 1000, 2000];
    expect(reconnectDelayMs(0, 5, schedule)).toBe(500);
    expect(reconnectDelayMs(2, 5, schedule)).toBe(2000);
    expect(reconnectDelayMs(4, 5, schedule)).toBe(2000);
    expect(reconnectDelayMs(5, 5, schedule)).toBeNull();
  });

  it("detects a stalled mic after the configured window", () => {
    expect(isStalled(0, 10_000, 10)).toBe(false);
    expect(isStalled(0, 10_001, 10)).toBe(true);
  });

  it("computes the median", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(3);
  });

  describe("auto resume after a stall", () => {
    const base = { stalled: true, stopping: false, visible: true, attempt: 0, maxAttempts: 3 };

    it("tries while stalled, visible, and under the attempt limit", () => {
      expect(autoResumeStep(base)).toBe("try");
      expect(autoResumeStep({ ...base, attempt: 2 })).toBe("try");
    });

    it("does nothing when not stalled or when stopping", () => {
      expect(autoResumeStep({ ...base, stalled: false })).toBe("skip");
      expect(autoResumeStep({ ...base, stopping: true })).toBe("skip");
    });

    it("waits for the page to be visible without spending an attempt", () => {
      expect(autoResumeStep({ ...base, visible: false })).toBe("wait_visible");
    });

    it("hands over to the Resume button once attempts are used up", () => {
      expect(autoResumeStep({ ...base, attempt: 3 })).toBe("give_up");
      expect(autoResumeStep({ ...base, maxAttempts: 0 })).toBe("give_up");
      expect(autoResumeStep({ ...base, attempt: 3, visible: false })).toBe("give_up");
    });
  });
});
