import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { FreehandSettings } from "../settings.ts";
import { makeFreehandAdapterV2 } from "./adapter.ts";

const testLayer = Layer.mergeAll(IdAllocator.layer, TestProviderHost.layer()).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// 本地 OpenAI 兼容端点；未设置时跳过，CI 不依赖模型服务器。
const API_BASE = process.env.FREEHAND_TEST_API_BASE;
const API_KEY = process.env.FREEHAND_TEST_API_KEY;
const MODEL = process.env.FREEHAND_TEST_MODEL ?? "deepseek-v4.1-flash";

const decodeFreehandSettings = Schema.decodeSync(FreehandSettings);
type TerminalEvent = Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal" }>;

it.effect.skipIf(API_BASE === undefined || API_KEY === undefined)(
  "runs one real turn against an OpenAI-compatible endpoint",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const settings = decodeFreehandSettings({
        enabled: true,
        provider: "openai-chat",
        apiBase: API_BASE,
        apiKeyEnv: "FREEHAND_TEST_KEY",
      });
      const adapter = yield* makeFreehandAdapterV2({
        instanceId: ProviderInstanceId.make("freehand_local"),
        settings,
        environment: { ...process.env, FREEHAND_TEST_KEY: API_KEY },
      });
      const policy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const selection = {
        instanceId: ProviderInstanceId.make("freehand_local"),
        model: MODEL,
      } as const;
      const runtime = yield* adapter.openSession({
        threadId: ThreadId.make("thread-freehand-local"),
        providerSessionId: ProviderSessionId.make("session-freehand-local"),
        modelSelection: selection,
        runtimePolicy: policy,
      });
      yield* runtime.ensureThread({
        threadId: ThreadId.make("thread-freehand-local"),
        modelSelection: selection,
        runtimePolicy: policy,
      });
      const thread = yield* runtime.ensureThread({
        threadId: ThreadId.make("thread-freehand-local"),
        modelSelection: selection,
        runtimePolicy: policy,
      });
      let nativeThreadId: string | null = null;
      const contextUsages: Array<{ usedTokens: number }> = [];
      const terminalEvents = yield* Queue.unbounded<TerminalEvent>();
      const texts: Array<string> = [];
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event.type === "provider_thread.updated") {
              nativeThreadId = event.providerThread.nativeThreadRef?.nativeId ?? nativeThreadId;
              const usage = event.providerThread.contextUsage;
              if (usage != null) contextUsages.push(usage);
            }
            if (event.type === "turn_item.updated" && event.turnItem.type === "assistant_message")
              texts.push(event.turnItem.text);
            if (event.type === "turn.terminal") yield* Queue.offer(terminalEvents, event);
          }),
        ),
        Effect.forkScoped,
      );
      const turn = (ordinal: number, text: string) => {
        const appThread: OrchestrationV2AppThread = {
          id: thread.appThreadId ?? ThreadId.make("thread-freehand-local"),
          projectId: ProjectId.make("project-freehand-local"),
          title: "Freehand local",
          createdBy: "user",
          creationSource: "web",
          providerInstanceId: ProviderInstanceId.make("freehand_local"),
          modelSelection: selection,
          runtimeMode: policy.runtimeMode,
          interactionMode: policy.interactionMode,
          branch: null,
          worktreePath: null,
          activeProviderThreadId: thread.id,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: thread.appThreadId ?? ThreadId.make("thread-freehand-local"),
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        return {
          appThread,
          threadId: appThread.id,
          runId: RunId.make(`run-${ordinal}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`attempt-${ordinal}`),
          rootNodeId: NodeId.make(`root-${ordinal}`),
          providerThread: {
            ...(thread as OrchestrationV2ProviderThread),
            nativeThreadRef:
              nativeThreadId === null
                ? null
                : {
                    driver: ProviderDriverKind.make("freehand"),
                    nativeId: nativeThreadId,
                    strength: "strong" as const,
                  },
          },
          message: {
            messageId: MessageId.make(`message-${ordinal}`),
            text,
            attachments: [],
            createdBy: "user" as const,
            creationSource: "web" as const,
          },
          modelSelection: selection,
          runtimePolicy: policy,
        };
      };
      yield* runtime.startTurn(turn(1, "Reply with exactly: pong"));
      const first = yield* Queue.take(terminalEvents).pipe(Effect.timeout("120 seconds"));
      assert.strictEqual(first.status, "completed");
      assert.match(texts.join(""), /pong/);
      assert.isNotNull(nativeThreadId);
      // 上下文用量来自会话目录，不是 result 事件。
      assert.isAbove(contextUsages.at(-1)?.usedTokens ?? 0, 0);

      // 第二次 turn 走 --resume <session id>，验证会话续接。
      yield* runtime.startTurn(
        turn(2, "Which word did you reply with? Answer with that word only."),
      );
      const second = yield* Queue.take(terminalEvents).pipe(Effect.timeout("120 seconds"));
      assert.strictEqual(second.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
