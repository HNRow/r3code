import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { freehandResultOutcome, parseFreehandEvent } from "./protocol.ts";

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
