import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  freehandResultOutcome,
  parseFreehandEvent,
  parseFreehandSessionUsage,
} from "./protocol.ts";

describe("parseFreehandEvent", () => {
  it("keeps a tool row's name, args, and result", () => {
    const start = parseFreehandEvent(
      JSON.stringify({ type: "tool_start", name: "bash", args: { command: "ls" } }),
    );
    const end = parseFreehandEvent(
      JSON.stringify({ type: "tool_end", name: "bash", result: "a.txt" }),
    );
    expect(Option.getOrThrow(start)).toEqual({
      type: "tool_start",
      name: "bash",
      args: { command: "ls" },
    });
    expect(Option.getOrThrow(end)).toEqual({ type: "tool_end", name: "bash", result: "a.txt" });
  });

  it("reads the session id a resumed run reports", () => {
    const event = parseFreehandEvent(
      JSON.stringify({
        type: "session",
        schema: 1,
        id: "2026-12-05-abc",
        path: "/home/dev/.freehand/sessions/2026-12-05-abc",
        version: "0.1.2",
        resumed: false,
      }),
    );
    expect(Option.isSome(event) && event.value.type === "session" && event.value.id).toBe(
      "2026-12-05-abc",
    );
  });

  it("skips lines that are not events, without failing the stream", () => {
    expect(Option.isNone(parseFreehandEvent(""))).toBe(true);
    expect(Option.isNone(parseFreehandEvent("not json"))).toBe(true);
    expect(Option.isNone(parseFreehandEvent('{"type":"future_event"}'))).toBe(true);
  });
});

describe("parseFreehandSessionUsage", () => {
  it("reads the last request's context against the session's window", () => {
    const usage = parseFreehandSessionUsage(
      JSON.stringify({
        last_context_tokens: 39222,
        input_tokens: 718428,
        cached_tokens: 678848,
        output_tokens: 9716,
        reasoning_tokens: 4346,
        tool_calls: 19,
        cost_usd: 0.013803,
        cost_known: true,
      }),
      JSON.stringify({ context_window: 1048576 }),
    );
    expect(usage).toEqual({
      usedTokens: 39222,
      maxTokens: 1048576,
      inputTokens: 718428,
      cachedInputTokens: 678848,
      outputTokens: 9716,
      reasoningOutputTokens: 4346,
      toolUses: 19,
      costUsd: 0.013803,
    });
  });

  it("keeps used tokens when the window is unknown, and skips a session with no request", () => {
    expect(
      parseFreehandSessionUsage(JSON.stringify({ last_context_tokens: 10 }), ""),
    ).toMatchObject({ usedTokens: 10, maxTokens: null });
    expect(parseFreehandSessionUsage("{}", "{}")).toBeNull();
    expect(parseFreehandSessionUsage("not json", "{}")).toBeNull();
  });
});

describe("freehandResultOutcome", () => {
  it("maps the CLI's result statuses", () => {
    expect(freehandResultOutcome("done")).toBe("completed");
    expect(freehandResultOutcome("stopped")).toBe("completed");
    expect(freehandResultOutcome("replied")).toBe("completed");
    expect(freehandResultOutcome("interrupted")).toBe("interrupted");
    expect(freehandResultOutcome("stopped_usage_limit")).toBe("usage_limit");
    expect(freehandResultOutcome("error")).toBe("failed");
  });
});
