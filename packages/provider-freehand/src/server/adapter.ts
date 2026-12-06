import {
  ProviderDriverKind,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type ThreadTokenUsageSnapshot,
  type TurnItemId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess } from "effect/process";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { FreehandSettings } from "../settings.ts";
import { FREEHAND_DEFAULT_MODEL } from "./status.ts";
import {
  freehandResultOutcome,
  parseFreehandEvent,
  parseFreehandSessionUsage,
  type FreehandEvent,
  type FreehandSessionUsage,
} from "./protocol.ts";

// Outside Effect: the lint rule wants typed errors for JSON.stringify inside generators.
const toolInputText = (args: unknown) =>
  typeof args === "string" ? args : JSON.stringify(args ?? {});

// A name like FREEHAND_API_KEY; anything else is a pasted key, sent through a variable we set.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const isEnvName = (value: string) => ENV_NAME.test(value) && value.length <= 64;
const PASTED_KEY_VARIABLE = "FREEHAND_T3_API_KEY";
const apiKeyEnvironment = (apiKeyEnv: string, base: NodeJS.ProcessEnv) => {
  if (apiKeyEnv === "") return { name: "", environment: base };
  return isEnvName(apiKeyEnv)
    ? { name: apiKeyEnv, environment: base }
    : { name: PASTED_KEY_VARIABLE, environment: { ...base, [PASTED_KEY_VARIABLE]: apiKeyEnv } };
};

export const FREEHAND_PROVIDER = ProviderDriverKind.make("freehand");
const DEFAULT_FREEHAND_SETTINGS = Schema.decodeSync(FreehandSettings)({});

const FreehandProviderCapabilitiesV2 = {
  // Freehand asks nothing and enforces no approval mode; R3's own policy stays client-side.
  runtimePolicy: { enforcement: "client-boundary" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: false,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "none",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface FreehandAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: FreehandSettings;
  readonly environment: NodeJS.ProcessEnv;
}

interface ToolRow {
  readonly itemId: TurnItemId;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly name: string;
  readonly input: string;
}

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly answerNativeId: string;
  text: string;
  readonly answerRow: { itemId: TurnItemId; ordinal: number; startedAt: DateTime.Utc } | undefined;
  readonly tools: Array<ToolRow>;
  nextOrdinal: number;
  kill: (() => Effect.Effect<void>) | undefined;
  interrupted: boolean;
  finished: boolean;
}

interface ThreadRecord {
  thread: OrchestrationV2ProviderThread;
  /** The session directory Freehand reported; its files hold the context counters. */
  sessionPath?: string;
}

const contextUsageFromSession = (usage: FreehandSessionUsage): ThreadTokenUsageSnapshot => ({
  usedTokens: usage.usedTokens,
  ...(usage.maxTokens !== null ? { maxTokens: usage.maxTokens } : {}),
  ...(usage.inputTokens !== null
    ? { totalProcessedTokens: usage.inputTokens, inputTokens: usage.inputTokens }
    : {}),
  ...(usage.cachedInputTokens !== null ? { cachedInputTokens: usage.cachedInputTokens } : {}),
  ...(usage.outputTokens !== null ? { outputTokens: usage.outputTokens } : {}),
  ...(usage.reasoningOutputTokens !== null
    ? { reasoningOutputTokens: usage.reasoningOutputTokens }
    : {}),
  ...(usage.toolUses !== null ? { toolUses: usage.toolUses } : {}),
  ...(usage.costUsd !== null ? { cost: { amount: usage.costUsd, currency: "USD" } } : {}),
});

/**
 * One `freehand -p --json` process per turn. Freehand keeps its own session on disk
 * (`--resume <id>` continues it), so the adapter stores that id in `nativeThreadRef`
 * and never holds a long-lived child.
 */
export const makeFreehandAdapterV2 = Effect.fn("makeFreehandAdapterV2")(function* (
  options: FreehandAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const providerHost = yield* ProviderHost.ProviderHost;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: FREEHAND_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });
  const nativeRef = (nativeId: string) => ({
    driver: FREEHAND_PROVIDER,
    nativeId,
    strength: "strong" as const,
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: FREEHAND_PROVIDER,
    getCapabilities: Effect.fn("FreehandAdapter.getCapabilities")(function () {
      return Effect.succeed(FreehandProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("FreehandAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("FreehandAdapter.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (!options.settings.enabled) return yield* protocolError("Freehand is disabled");
      const sessionScope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const now = yield* DateTime.now;
      let session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: FREEHAND_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: FreehandProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const threads = new Map<string, ThreadRecord>();
      let active: ActiveTurn | undefined;

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const updateSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        session = { ...session, status, lastError, updatedAt: yield* DateTime.now };
        yield* emit({
          type: "provider_session.updated",
          driver: FREEHAND_PROVIDER,
          providerSession: session,
        });
      });
      const publishThread = Effect.fnUntraced(function* (
        patch: Partial<OrchestrationV2ProviderThread> & { readonly id: string },
      ) {
        const record = threads.get(patch.id);
        if (record === undefined) return;
        record.thread = { ...record.thread, ...patch, updatedAt: yield* DateTime.now };
        yield* emit({
          type: "provider_thread.updated",
          driver: FREEHAND_PROVIDER,
          providerThread: record.thread,
        });
      });

      const emitItem = (item: OrchestrationV2TurnItem) =>
        emit({ type: "turn_item.updated", driver: FREEHAND_PROVIDER, turnItem: item });

      // `--json` 事件不带上下文用量；Freehand 把计数器写在会话目录里，turn 结束时读一次。
      const readSessionUsage = Effect.fnUntraced(function* (turn: ActiveTurn) {
        const sessionPath = threads.get(turn.input.providerThread.id)?.sessionPath;
        if (sessionPath === undefined) return null;
        const read = (path: string) =>
          fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
        const metaText = yield* read(`${sessionPath}/.state/meta.json`);
        const configText = yield* read(`${sessionPath}/config.json`);
        return parseFreehandSessionUsage(metaText, configText);
      });

      const finishTurn = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        outcome: "completed" | "interrupted" | "failed" | "usage_limit",
        summary: string | undefined,
        usage?: Extract<FreehandEvent, { type: "result" }>["usage"],
        sessionUsage: FreehandSessionUsage | null = null,
      ) {
        if (turn.finished) return;
        turn.finished = true;
        const completedAt = yield* DateTime.now;
        const finalStatus = outcome === "completed" ? "completed" : "failed";
        for (const row of turn.tools) {
          yield* emitItem({
            id: row.itemId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: null,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: nativeRef(row.itemId),
            parentItemId: null,
            ordinal: row.ordinal,
            status: finalStatus,
            title: row.name,
            startedAt: row.startedAt,
            completedAt,
            updatedAt: completedAt,
            type: "command_execution",
            input: row.input,
          });
        }
        if (turn.answerRow !== undefined) {
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: FREEHAND_PROVIDER,
            nativeItemId: turn.answerNativeId,
          });
          yield* emit({
            type: "message.updated",
            driver: FREEHAND_PROVIDER,
            message: {
              id: messageId,
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              nodeId: turn.input.rootNodeId,
              role: "assistant",
              text: turn.text,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: turn.answerRow.startedAt,
              updatedAt: completedAt,
            },
          });
          yield* emitItem({
            id: turn.answerRow.itemId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.input.rootNodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: nativeRef(turn.answerNativeId),
            parentItemId: null,
            ordinal: turn.answerRow.ordinal,
            status: finalStatus,
            title: null,
            startedAt: turn.answerRow.startedAt,
            completedAt,
            updatedAt: completedAt,
            type: "assistant_message",
            messageId,
            text: turn.text,
            streaming: false,
          });
        }
        const updatedAtIso = DateTime.formatIso(completedAt);
        // 会话文件里的 last_context_tokens 才是"上下文已用"；result.usage 是整场累计。
        const turnUsage: OrchestrationV2ProviderTurnTokenUsage | undefined =
          sessionUsage !== null
            ? {
                usedTokens: sessionUsage.usedTokens,
                ...(sessionUsage.maxTokens !== null ? { maxTokens: sessionUsage.maxTokens } : {}),
                ...(sessionUsage.inputTokens !== null
                  ? { inputTokens: sessionUsage.inputTokens }
                  : {}),
                ...(sessionUsage.cachedInputTokens !== null
                  ? { cachedInputTokens: sessionUsage.cachedInputTokens }
                  : {}),
                ...(sessionUsage.outputTokens !== null
                  ? { outputTokens: sessionUsage.outputTokens }
                  : {}),
                ...(sessionUsage.reasoningOutputTokens !== null
                  ? { reasoningOutputTokens: sessionUsage.reasoningOutputTokens }
                  : {}),
                updatedAt: updatedAtIso,
              }
            : usage
              ? {
                  usedTokens: usage.input_tokens ?? 0,
                  inputTokens: usage.input_tokens ?? undefined,
                  cachedInputTokens: usage.cached_tokens ?? undefined,
                  outputTokens: usage.output_tokens ?? undefined,
                  updatedAt: updatedAtIso,
                }
              : undefined;
        turn.providerTurn = {
          ...turn.providerTurn,
          status:
            outcome === "completed"
              ? "completed"
              : outcome === "interrupted"
                ? "interrupted"
                : "failed",
          completedAt,
          ...(turnUsage ? { tokenUsage: turnUsage } : {}),
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: FREEHAND_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* publishThread({
          id: turn.input.providerThread.id,
          status: "idle",
          ...(sessionUsage !== null ? { contextUsage: contextUsageFromSession(sessionUsage) } : {}),
        });
        yield* updateSession("ready");
        if (outcome === "completed" || outcome === "interrupted") {
          yield* emit({
            type: "turn.terminal",
            driver: FREEHAND_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status: outcome,
            failure: null,
            ...(summary ? { reason: summary } : {}),
            threadDisposition: "reusable",
          });
          active = undefined;
          return;
        }
        const failure = makeProviderFailure({
          class: outcome === "usage_limit" ? "usage_limit" : "provider_error",
          message: summary ?? "Freehand turn failed.",
        });
        const ordinal = turn.nextOrdinal++;
        yield* emitItem({
          id: `turn-item:freehand:${turn.input.threadId}:${turn.input.runOrdinal}:failure` as TurnItemId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: null,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "failed",
          title: outcome === "usage_limit" ? "Usage limit reached" : null,
          startedAt: completedAt,
          completedAt,
          updatedAt: completedAt,
          type: "error",
          failure,
        });
        yield* emit({
          type: "turn.terminal",
          driver: FREEHAND_PROVIDER,
          providerThreadId: turn.providerTurn.providerThreadId,
          providerTurnId: turn.providerTurn.id,
          runOrdinal: turn.input.runOrdinal,
          status: "failed",
          failureItemOrdinal: ordinal,
          failure,
          threadDisposition: "reusable",
        });
        active = undefined;
      });

      const appendAnswer = Effect.fnUntraced(function* (turn: ActiveTurn, delta: string) {
        if (turn.answerRow === undefined) return;
        turn.text += delta;
        const messageId = idAllocator.derive.messageFromProviderItem({
          driver: FREEHAND_PROVIDER,
          nativeItemId: turn.answerNativeId,
        });
        yield* emitItem({
          id: turn.answerRow.itemId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: turn.input.rootNodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: nativeRef(turn.answerNativeId),
          parentItemId: null,
          ordinal: turn.answerRow.ordinal,
          status: "running",
          title: null,
          startedAt: turn.answerRow.startedAt,
          completedAt: null,
          updatedAt: yield* DateTime.now,
          type: "assistant_message",
          messageId,
          text: turn.text,
          streaming: true,
        });
      });

      const startAnswerRow = Effect.fnUntraced(function* (turn: ActiveTurn) {
        if (turn.answerRow !== undefined) return turn.answerRow;
        const ordinal = turn.nextOrdinal++;
        const startedAt = yield* DateTime.now;
        const row = {
          itemId: idAllocator.derive.turnItemFromProviderItem({
            driver: FREEHAND_PROVIDER,
            nativeItemId: turn.answerNativeId,
          }),
          ordinal,
          startedAt,
        };
        (turn as { answerRow: typeof row }).answerRow = row;
        return row;
      });

      const handleEvent = Effect.fnUntraced(function* (turn: ActiveTurn, event: FreehandEvent) {
        switch (event.type) {
          case "session": {
            const record = threads.get(turn.input.providerThread.id);
            if (record !== undefined) record.sessionPath = event.path;
            yield* publishThread({
              id: turn.input.providerThread.id,
              nativeThreadRef: nativeRef(event.id),
            });
            return;
          }
          case "text": {
            yield* startAnswerRow(turn);
            yield* appendAnswer(turn, event.delta);
            return;
          }
          case "reasoning": {
            // Freehand interleaves reasoning summaries; keep them out of the answer so the
            // assistant row reads as the reply it is.
            return;
          }
          case "tool_start": {
            const ordinal = turn.nextOrdinal++;
            const startedAt = yield* DateTime.now;
            const nativeItemId = `${turn.answerNativeId}:tool:${ordinal}`;
            const row: ToolRow = {
              itemId: idAllocator.derive.turnItemFromProviderItem({
                driver: FREEHAND_PROVIDER,
                nativeItemId,
              }),
              ordinal,
              startedAt,
              name: event.name,
              input: toolInputText(event.args),
            };
            turn.tools.push(row);
            yield* emitItem({
              id: row.itemId,
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              nodeId: null,
              providerThreadId: turn.input.providerThread.id,
              providerTurnId: turn.providerTurn.id,
              nativeItemRef: nativeRef(nativeItemId),
              parentItemId: null,
              ordinal,
              status: "running",
              title: row.name,
              startedAt,
              completedAt: null,
              updatedAt: startedAt,
              type: "command_execution",
              input: row.input,
            });
            return;
          }
          case "tool_end": {
            const index = turn.tools.findLastIndex((row) => row.name === event.name);
            if (index < 0) return;
            const [row] = turn.tools.splice(index, 1);
            if (row === undefined) return;
            const completedAt = yield* DateTime.now;
            yield* emitItem({
              id: row.itemId,
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              nodeId: null,
              providerThreadId: turn.input.providerThread.id,
              providerTurnId: turn.providerTurn.id,
              nativeItemRef: nativeRef(row.itemId),
              parentItemId: null,
              ordinal: row.ordinal,
              status: "completed",
              title: row.name,
              startedAt: row.startedAt,
              completedAt,
              updatedAt: completedAt,
              type: "command_execution",
              input: row.input,
              output: event.result,
            });
            return;
          }
          case "result": {
            yield* finishTurn(
              turn,
              freehandResultOutcome(event.status),
              event.summary ?? undefined,
              event.usage,
              yield* readSessionUsage(turn),
            );
            return;
          }
          default:
            return;
        }
      });

      const spawnTurn = Effect.fnUntraced(function* (turn: ActiveTurn) {
        const { input: turnInput } = turn;
        const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? null;
        const args: Array<string> = ["--json"];
        if (nativeThreadId !== null) args.push("--resume", nativeThreadId);
        args.push("-p", turnInput.message.text);
        if (options.settings.provider) args.push("--provider", options.settings.provider);
        if (options.settings.apiBase) args.push("--api-base", options.settings.apiBase);
        const apiKey = apiKeyEnvironment(options.settings.apiKeyEnv, options.environment);
        if (apiKey.name) args.push("--api-key-env", apiKey.name);
        const model =
          turnInput.modelSelection.model === FREEHAND_DEFAULT_MODEL
            ? options.settings.model || undefined
            : turnInput.modelSelection.model;
        if (model !== undefined) args.push("--model", model);
        const effort = getModelSelectionStringOptionValue(
          turnInput.modelSelection,
          "reasoningEffort",
        );
        if (effort !== undefined) args.push("--effort", effort);
        const command = options.settings.binaryPath || "freehand";
        const spawn = yield* resolveSpawnCommand(command, args, { env: options.environment });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const command = ChildProcess.make(spawn.command, [...spawn.args], {
              cwd: turnInput.runtimePolicy.cwd ?? providerHost.paths.cwd,
              env: apiKey.environment,
            });
            const handle = yield* spawner.spawn(command);
            turn.kill = () => handle.kill({ killSignal: "SIGINT" }).pipe(Effect.ignore);
            yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
            yield* handle.stdout.pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.runForEach((line) =>
                Effect.gen(function* () {
                  const event = parseFreehandEvent(line);
                  if (Option.isSome(event)) yield* handleEvent(turn, event.value);
                }),
              ),
            );
            const exit = yield* Effect.exit(handle.exitCode);
            if (turn.finished) return;
            yield* finishTurn(
              turn,
              turn.interrupted ? "interrupted" : Exit.isFailure(exit) ? "failed" : "failed",
              Exit.isFailure(exit)
                ? "Freehand exited before reporting a result."
                : "Freehand ended without a result line.",
              undefined,
              yield* readSessionUsage(turn),
            );
          }),
        );
      });

      const startTurn = Effect.fn("FreehandAdapter.startTurn")(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        if (active !== undefined) return yield* protocolError("A Freehand turn is already running");
        const startedAt = yield* DateTime.now;
        const answerNativeId = `${turnInput.providerThread.id}:${turnInput.providerTurnOrdinal}:answer`;
        const turn: ActiveTurn = {
          input: turnInput,
          providerTurn: {
            id: idAllocator.derive.providerTurn({
              driver: FREEHAND_PROVIDER,
              nativeTurnId: `${turnInput.providerThread.id}:${turnInput.providerTurnOrdinal}`,
            }),
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: null,
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
          },
          answerNativeId,
          text: "",
          answerRow: undefined,
          tools: [],
          nextOrdinal: 0,
          kill: undefined,
          interrupted: false,
          finished: false,
        };
        active = turn;
        yield* updateSession("running");
        yield* publishThread({ id: turnInput.providerThread.id, status: "active" });
        yield* emit({
          type: "provider_turn.updated",
          driver: FREEHAND_PROVIDER,
          threadId: turnInput.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* spawnTurn(turn).pipe(Effect.forkIn(sessionScope));
      });

      const ensureThread = Effect.fn("FreehandAdapter.ensureThread")(function* (
        threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        const at = yield* DateTime.now;
        const existing =
          threadInput.existingProviderThread ?? threads.get(threadInput.threadId)?.thread;
        const thread: OrchestrationV2ProviderThread = existing ?? {
          id: idAllocator.derive.providerThread({
            driver: FREEHAND_PROVIDER,
            nativeThreadId: threadInput.threadId,
            providerInstanceId: options.instanceId,
          }),
          driver: FREEHAND_PROVIDER,
          providerInstanceId: options.instanceId,
          providerSessionId: session.id,
          appThreadId: threadInput.threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: at,
          updatedAt: at,
        };
        threads.set(thread.id, { thread });
        yield* emit({
          type: "provider_thread.updated",
          driver: FREEHAND_PROVIDER,
          providerThread: thread,
        });
        return thread;
      });

      const resumeThread = Effect.fn("FreehandAdapter.resumeThread")(function* (threadInput: {
        readonly providerThread: OrchestrationV2ProviderThread;
      }) {
        const next = {
          ...threadInput.providerThread,
          status: "idle" as const,
          updatedAt: yield* DateTime.now,
        };
        threads.set(next.id, { thread: next });
        yield* emit({
          type: "provider_thread.updated",
          driver: FREEHAND_PROVIDER,
          providerThread: next,
        });
        return next;
      });

      const steerTurn = () =>
        protocolError("Freehand runs one message per process; send a new turn instead.");

      const interruptTurn = Effect.fn("FreehandAdapter.interruptTurn")(function* (
        interruptInput: ProviderAdapter.ProviderAdapterV2InterruptInput,
      ) {
        const turn = active;
        if (turn === undefined || turn.providerTurn.id !== interruptInput.providerTurnId) return;
        turn.interrupted = true;
        yield* turn.kill?.() ?? Effect.void;
        yield* finishTurn(turn, "interrupted", undefined);
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: FREEHAND_PROVIDER,
        providerSessionId: session.id,
        providerSession: session,
        events: Stream.fromQueue(events),
        canResumeAfterRestart: false,
        ensureThread,
        resumeThread,
        startTurn,
        steerTurn,
        interruptTurn,
        unloadThread: (unloadInput: { readonly providerThread: OrchestrationV2ProviderThread }) =>
          Effect.sync(() => threads.delete(unloadInput.providerThread.id)),
        respondToRuntimeRequest: () => Effect.void,
        rollbackThread: () => protocolError("Freehand does not roll back a conversation."),
        forkThread: () => protocolError("Freehand does not fork a conversation."),
        readThreadSnapshot: (readInput: {
          readonly providerThread: OrchestrationV2ProviderThread;
        }) =>
          Effect.succeed({
            providerThread: readInput.providerThread,
            messages: [],
            runtimeRequests: [],
          }),
      };
      return runtime;
    }),
  });
});

export type FreehandAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost;

export const makeFreehandAdapterV2Driver = (): ProviderAdapterDriver<
  FreehandSettings,
  FreehandAdapterV2DriverEnv
> => ({
  driverKind: FREEHAND_PROVIDER,
  configSchema: FreehandSettings,
  defaultConfig: (): FreehandSettings => DEFAULT_FREEHAND_SETTINGS,
  create: Effect.fn("FreehandAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<FreehandSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      return yield* makeFreehandAdapterV2({
        instanceId: input.instanceId,
        settings: {
          ...input.config,
          enabled: input.enabled,
          binaryPath: expandHomePath(input.config.binaryPath, yield* HostProcess.HomeDirectory),
        },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: FREEHAND_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Freehand adapter.",
              cause,
            }),
        ),
      ),
  ),
});
