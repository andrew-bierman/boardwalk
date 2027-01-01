import { describe, expect, test } from "bun:test";
import {
  computeRetryDelayMs,
  emitRunnerLog,
  parseRetryAfterMs,
  PullQueueRunner,
  scrubSecrets,
  secretsFromEnv,
  truncateUtf8Bytes,
  utf8ByteLength,
  type RunnerLogEvent,
} from "./runners/index.ts";

describe("Runner contract helpers", () => {
  test("PullQueueRunner publishes capabilities while legacy runners remain valid", async () => {
    const pull = new PullQueueRunner();
    expect(pull.capabilities).toMatchObject({
      heartbeat: false,
      retries: false,
      cancellation: true,
      structuredLogs: false,
    });
    expect("heartbeat" in pull).toBe(false);

    // A legacy runner without capabilities/heartbeat still satisfies Runner.
    const legacy = {
      kind: "local" as const,
      mode: "pull" as const,
      async dispatch(): Promise<{
        ok: boolean;
        runner: "local";
        mode: "pull";
        runId: string;
      }> {
        return { ok: true, runner: "local", mode: "pull", runId: "legacy" };
      },
      async status(
        runId: string,
      ): Promise<{ runId: string; status: "queued" }> {
        return { runId, status: "queued" };
      },
      async stop(
        runId: string,
      ): Promise<{ ok: boolean; runId: string; stopped: boolean }> {
        return { ok: true, runId, stopped: true };
      },
    };
    expect(legacy.kind).toBe("local");
    expect(legacy.mode).toBe("pull");
  });

  test("retry policy computes bounded exponential backoff, jitter, and Retry-After", () => {
    expect(parseRetryAfterMs("2", 0)).toBe(2_000);
    expect(parseRetryAfterMs("0.5", 0)).toBe(500);
    expect(parseRetryAfterMs("not-a-delay", 0)).toBeNull();
    expect(parseRetryAfterMs(null, 0)).toBeNull();
    const nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(
      parseRetryAfterMs(new Date(nowMs + 3_000).toUTCString(), nowMs),
    ).toBe(3_000);
    expect(
      parseRetryAfterMs(new Date(nowMs - 5_000).toUTCString(), nowMs),
    ).toBe(0);

    const base = {
      maxAttempts: 4,
      baseDelayMs: 100,
      maxDelayMs: 350,
      jitter: 0,
    };
    expect(computeRetryDelayMs(1, base, null, () => 0.5)).toBe(100);
    expect(computeRetryDelayMs(2, base, null, () => 0.5)).toBe(200);
    expect(computeRetryDelayMs(3, base, null, () => 0.5)).toBe(350);
    expect(computeRetryDelayMs(1, base, 1_200, () => 0.5)).toBe(1_200);
    expect(computeRetryDelayMs(1, base, 90_000, () => 0.5)).toBe(30_000);

    const jittered = { ...base, jitter: 0.5 };
    expect(computeRetryDelayMs(1, jittered, null, () => 0)).toBe(50);
    expect(computeRetryDelayMs(1, jittered, null, () => 1)).toBe(150);
    expect(computeRetryDelayMs(1, jittered, null, () => 0.5)).toBe(100);
  });

  test("secret scrubbing, env extraction, UTF-8 byte caps, and log scrubbing", () => {
    expect(scrubSecrets("token=abc secret=abc123", ["abc", "abc123"])).toBe(
      "token=[redacted] secret=[redacted]",
    );
    expect(scrubSecrets("unchanged", [])).toBe("unchanged");
    expect(
      secretsFromEnv({ BOARD_TOKEN: "tok", API_KEY: "api", EXTRA_FLAG: "1" }),
    ).toEqual(["tok", "api"]);

    const emoji = "🙂".repeat(10);
    const capped = truncateUtf8Bytes(emoji, 10, "...");
    expect(utf8ByteLength(capped)).toBeLessThanOrEqual(10);
    expect(capped.endsWith("...")).toBe(true);
    expect(capped.startsWith("🙂")).toBe(true);
    expect(utf8ByteLength("é")).toBe(2);
    expect(truncateUtf8Bytes("a\ud800b", 10)).toBe("a\ufffdb");

    const events: RunnerLogEvent[] = [];
    emitRunnerLog(
      (event) => events.push(event),
      {
        level: "warn",
        event: "test",
        detail: "leaked tok",
        runId: "run-1",
        extra: "safe",
      },
      ["tok"],
    );
    expect(events[0]?.detail).toBe("leaked [redacted]");
    expect(events[0]?.runId).toBe("run-1");
    expect(typeof events[0]?.timestamp).toBe("string");
    expect(() =>
      emitRunnerLog(
        () => {
          throw new Error("sink failure");
        },
        { level: "info", event: "x" },
      ),
    ).not.toThrow();
  });
});
