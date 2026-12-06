import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** `freehand -p --json` prints one of these per line; `JSON_SCHEMA` in ui.py owns the meanings. */
const SessionEvent = Schema.Struct({
  type: Schema.Literal("session"),
  schema: Schema.Finite,
  id: Schema.String,
  path: Schema.String,
  version: Schema.String,
  resumed: Schema.Boolean,
});

const TextDeltaEvent = Schema.Struct({
  type: Schema.Literals(["text", "reasoning"]),
  delta: Schema.String,
});

const ModelCallEvent = Schema.Struct({
  type: Schema.Literal("model_call"),
  turn: Schema.optional(Schema.NullOr(Schema.Finite)),
});

const ToolStartEvent = Schema.Struct({
  type: Schema.Literal("tool_start"),
  name: Schema.String,
  args: Schema.Unknown,
});

const ToolEndEvent = Schema.Struct({
  type: Schema.Literal("tool_end"),
  name: Schema.String,
  result: Schema.String,
});

const ContextEditEvent = Schema.Struct({
  type: Schema.Literal("context_edit"),
  op: Schema.optional(Schema.String),
  removed: Schema.optional(Schema.Finite),
  kept: Schema.optional(Schema.Finite),
  reason: Schema.optional(Schema.String),
});

const NoticeEvent = Schema.Struct({
  type: Schema.Literals([
    "retry",
    "transport_fallback",
    "compaction_start",
    "compaction",
    "compaction_failed",
  ]),
  reason: Schema.optional(Schema.String),
  attempt: Schema.optional(Schema.Finite),
  wait_s: Schema.optional(Schema.Finite),
});

const Usage = Schema.Struct({
  model_calls: Schema.optional(Schema.NullOr(Schema.Finite)),
  tool_calls: Schema.optional(Schema.NullOr(Schema.Finite)),
  input_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  cached_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  cache_write_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  output_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  cost_usd: Schema.optional(Schema.NullOr(Schema.Finite)),
});

const ResultEvent = Schema.Struct({
  type: Schema.Literal("result"),
  status: Schema.String,
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  session: Schema.optional(Schema.NullOr(Schema.String)),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  usage: Schema.optional(Usage),
});

export const FreehandEvent = Schema.Union([
  SessionEvent,
  TextDeltaEvent,
  ModelCallEvent,
  ToolStartEvent,
  ToolEndEvent,
  ContextEditEvent,
  NoticeEvent,
  ResultEvent,
]);
export type FreehandEvent = typeof FreehandEvent.Type;

/** `.state/meta.json`: counters Freehand saves after every turn. */
const SessionMetaFile = Schema.Struct({
  last_context_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  input_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  cached_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  output_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  reasoning_tokens: Schema.optional(Schema.NullOr(Schema.Finite)),
  tool_calls: Schema.optional(Schema.NullOr(Schema.Finite)),
  cost_usd: Schema.optional(Schema.NullOr(Schema.Finite)),
  cost_known: Schema.optional(Schema.Boolean),
});

/** `config.json`: the session's frozen model configuration. */
const SessionConfigFile = Schema.Struct({
  context_window: Schema.optional(Schema.NullOr(Schema.Finite)),
});

const decodeMetaFile = Schema.decodeUnknownOption(SessionMetaFile);
const decodeConfigFile = Schema.decodeUnknownOption(SessionConfigFile);

const tokenCount = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

/** What the session's own files know about context use; the CLI's JSON events do not carry it. */
export interface FreehandSessionUsage {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
  readonly toolUses: number | null;
  readonly costUsd: number | null;
}

export const parseFreehandSessionUsage = (
  metaText: string,
  configText: string,
): FreehandSessionUsage | null => {
  let meta: typeof SessionMetaFile.Type;
  try {
    const decoded = decodeMetaFile(JSON.parse(metaText) as unknown);
    if (Option.isNone(decoded)) return null;
    meta = decoded.value;
  } catch {
    return null;
  }
  const usedTokens = tokenCount(meta.last_context_tokens);
  if (usedTokens === null) return null;
  let window: number | null = null;
  try {
    const decoded = decodeConfigFile(JSON.parse(configText) as unknown);
    if (Option.isSome(decoded)) window = tokenCount(decoded.value.context_window);
  } catch {
    // 会话 config 缺失时仍显示已用 token。
  }
  const cost = meta.cost_usd;
  return {
    usedTokens,
    maxTokens: window !== null && window > 0 ? window : null,
    inputTokens: tokenCount(meta.input_tokens),
    cachedInputTokens: tokenCount(meta.cached_tokens),
    outputTokens: tokenCount(meta.output_tokens),
    reasoningOutputTokens: tokenCount(meta.reasoning_tokens),
    toolUses: tokenCount(meta.tool_calls),
    costUsd:
      meta.cost_known === false
        ? null
        : typeof cost === "number" && Number.isFinite(cost) && cost >= 0
          ? cost
          : null,
  };
};

const decodeEvent = Schema.decodeUnknownOption(FreehandEvent);

/** Malformed or future lines are skipped: the protocol only promises what `JSON_SCHEMA` names. */
export const parseFreehandEvent = (line: string) => {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed[0] !== "{") return Option.none();
  try {
    return decodeEvent(JSON.parse(trimmed) as unknown);
  } catch {
    return Option.none();
  }
};

// `replied` is what a resumed session reports after answering one message.
const FREEHAND_SUCCESS_STATUSES: ReadonlySet<string> = new Set(["done", "stopped", "replied"]);
const FREEHAND_USAGE_STATUSES: ReadonlySet<string> = new Set(["stopped_usage_limit"]);

export const freehandResultOutcome = (
  status: string,
): "completed" | "interrupted" | "failed" | "usage_limit" =>
  FREEHAND_SUCCESS_STATUSES.has(status)
    ? "completed"
    : status === "interrupted"
      ? "interrupted"
      : FREEHAND_USAGE_STATUSES.has(status)
        ? "usage_limit"
        : "failed";
