// oxlint-disable t3code/no-mock-soup-in-tests -- 该测试早于 Story 测试框架，继续使用现有 mock。
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState, ProviderSetupInput } from "@t3tools/contracts/providerSetup";
import type { SkillInventory } from "@t3tools/contracts/skills";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerConfigStreamEvent } from "@t3tools/contracts/server";
import { UsageDay, type UsageSummary } from "@t3tools/contracts/usage";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";

import {
  diagnosticsHistorySinceTimestamp,
  hydrateUsageSummary,
  isLegacyUpdateHandoffLoss,
  matchesServerUpdateReadyEvent,
  mergeIncrementalDiagnosticsBuckets,
  nudgeReconnectDuringUpdateRestart,
  resolveServerUpdateProgressResult,
  serverUpdateStateAtom,
  splitMoreInfoLink,
  validateServerUpdateReadyEvent,
  waitForDesktopUpdateTarget,
  createServerEnvironmentAtoms,
} from "./server.ts";
import {
  recordFetchedWorkspaceSnapshot,
  resolveServerConfigValue,
  withFetchedWorkspaceSnapshots,
} from "./environmentServers.ts";

import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";

vi.mock(import("./session.ts"), async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const session = {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes: ["providers:manage", "filesystem:write"],
    permissions: ["providers:manage", "filesystem:write"],
  };
  return {
    createEnvironmentSessionAtoms: () => ({
      sessionStateAtom: Atom.family(() => Atom.make(AsyncResult.success(session as never))),
    }),
  } as never;
});

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: null,
  observability: null,
  providers: [],
  settings: {},
  environment: { capabilities: { environmentThemes: true } },
} as unknown as ServerConfig;

const snapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

const layerEnvironmentServers = Layer.succeed(EnvironmentServers.EnvironmentServers, {
  subscription: {},
  projection: () => Stream.empty,
  config: () => Stream.empty,
  lifecycle: () => Stream.empty,
  workspaceSnapshots: () => Stream.empty,
  skillMentions: () => Stream.empty,
  registrationToken: () => Effect.succeed(0),
  recordProviderRefresh: () => Effect.void,
} as EnvironmentServers.EnvironmentServers["Service"]);

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    socketOpened: Effect.void,
    initialConfig: Effect.succeed(CONFIG),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

describe("update restart reconnect nudges", () => {
  it.effect("retries a desktop commit that was lost before delivery", () =>
    Effect.gen(function* () {
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      const ready = (serverVersion: string) =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-09-01T00:00:00.000Z",
            environment: { serverVersion },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];
      yield* Queue.offerAll(readyEvents, [ready("0.0.30"), ready("0.0.31")]);
      const retries = yield* Ref.make(0);
      const disconnect = new RpcClientError.RpcClientError({
        reason: new Socket.SocketCloseError({ code: 1006 }),
      });

      const result = yield* waitForDesktopUpdateTarget(
        "0.0.31",
        Queue.take(readyEvents),
        Ref.update(retries, (count) => count + 1).pipe(Effect.andThen(Effect.fail(disconnect))),
      );

      expect(result.payload.environment.serverVersion).toBe("0.0.31");
      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );

  it.effect("retries rejected credentials only while the update restart is in progress", () =>
    Effect.gen(function* () {
      const retries = yield* Ref.make(0);

      yield* nudgeReconnectDuringUpdateRestart({
        stateChanges: Stream.fromIterable([
          { phase: "blocked", lastFailure: { reason: "permission" } },
          {
            phase: "blocked",
            lastFailure: {
              reason: "authentication",
              detail: "The environment credential is invalid.",
            },
          },
          { phase: "blocked", lastFailure: { reason: "configuration" } },
        ]),
        retryNow: Ref.update(retries, (count) => count + 1),
        interval: Duration.zero,
      });

      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );
});

it("keeps a running server update after the screen showing it closes", () => {
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      task();
      return () => {};
    },
  });
  const stateAtom = serverUpdateStateAtom(ENVIRONMENT_ID);
  const running = {
    status: "running",
    stage: "downloading",
    fromVersion: "0.0.30",
    targetVersion: "0.0.31",
  } as const;
  const unmount = registry.mount(stateAtom);
  registry.set(stateAtom, running);
  unmount();

  expect(registry.get(stateAtom)).toEqual(running);
  registry.dispose();
});

describe("server state projection", () => {
  it("only treats a legacy transport interruption as an unacknowledged handoff", () => {
    expect(isLegacyUpdateHandoffLoss(Cause.interrupt(1))).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketCloseError({ code: 1006 }),
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketOpenError({
              kind: "Unknown",
              cause: new Error("connection refused"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "incompatible protocol",
              cause: new Error("invalid response"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(isLegacyUpdateHandoffLoss(Cause.fail(new Error("Install failed.")))).toBe(false);
  });

  it.effect("resumes after the progress stream disconnects following completion", () => {
    const result = {
      targetVersion: "0.0.31",
      method: "respawn" as const,
    };
    const disconnect = new RpcClientError.RpcClientError({
      reason: new Socket.SocketCloseError({ code: 1006 }),
    });

    return Effect.gen(function* () {
      const resumed = yield* resolveServerUpdateProgressResult(
        result.targetVersion,
        Option.some(result),
        Exit.fail(disconnect),
      );
      expect(resumed).toEqual(result);
    });
  });

  it.effect("correlates launcher outcomes and fails immediately after rollback", () =>
    Effect.gen(function* () {
      const result = {
        targetVersion: "0.0.31",
        method: "boot-service" as const,
        updateId: "update-1",
      };
      const ready = (status: "committed" | "rolled-back") =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-08-01T00:00:00.000Z",
            environment: { serverVersion: status === "committed" ? "0.0.31" : "0.0.30" },
            updateOutcome: {
              id: "update-1",
              fromVersion: "0.0.30",
              targetVersion: "0.0.31",
              status,
              ...(status === "rolled-back" ? { reason: "prepared-timeout" } : {}),
            },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];

      expect(matchesServerUpdateReadyEvent(result, ready("committed"))).toBe(true);
      yield* validateServerUpdateReadyEvent(result, ready("committed"));
      const rollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, ready("rolled-back")),
      );
      expect(rollback.message).toBe("prepared-timeout");
      const foreign = ready("rolled-back");
      const foreignRollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, {
          ...foreign,
          payload: {
            ...foreign.payload,
            updateOutcome: { ...foreign.payload.updateOutcome!, id: "manual-1" },
          },
        }),
      );
      expect(foreignRollback).toMatchObject({
        status: "failed",
        reason: "The service launcher resumed without committing the requested server version.",
      });
    }),
  );

  it("splits a trailing T3 docs More info link and rejects other or unsafe URLs", () => {
    const url =
      "https://github.com/pingdotgg/t3code/blob/main/docs/user/updating.md#update-refused-old-service-launcher";
    expect(splitMoreInfoLink(`Server update failed: Restart first. More info: ${url}`)).toEqual({
      text: "Server update failed: Restart first.",
      moreInfoUrl: url,
    });
    expect(splitMoreInfoLink("Server update failed: Disk full.")).toEqual({
      text: "Server update failed: Disk full.",
      moreInfoUrl: null,
    });
    expect(splitMoreInfoLink("Failed. More info: javascript:alert(1)")).toEqual({
      text: "Failed. More info: javascript:alert(1)",
      moreInfoUrl: null,
    });
    expect(splitMoreInfoLink("Failed. More info: https://example.com/phish")).toEqual({
      text: "Failed. More info: https://example.com/phish",
      moreInfoUrl: null,
    });
    expect(
      splitMoreInfoLink(
        "Failed. More info: https://github.com/pingdotgg/t3code/blob/main/docs/../../evil",
      ),
    ).toEqual({
      text: "Failed. More info: https://github.com/pingdotgg/t3code/blob/main/docs/../../evil",
      moreInfoUrl: null,
    });
  });

  it("prefers an active session config over cache until a live event arrives", () => {
    const config = (source: string, serverVersion: string) =>
      ({
        ...CONFIG,
        environment: { serverVersion },
        settings: { source },
      }) as unknown as ServerConfig;
    const cached = config("cache", "0.0.29");
    const staleLive = config("stale-live", "0.0.29");
    const initial = config("session", "0.0.30");
    const live = config("live", "0.0.30");

    expect(
      resolveServerConfigValue(
        {
          config: cached,
          latestEvent: snapshotEvent(cached),
          source: "cache",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: staleLive,
          latestEvent: snapshotEvent(staleLive),
          source: "live",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: live,
          latestEvent: snapshotEvent(live),
          source: "live",
        },
        initial,
      ),
    ).toBe(live);
  });

  it("merges fetched workspace snapshots only from servers that omit them", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const snapshot = (cwd: string, command: string) => ({
      cwd,
      checkedAt: "2026-10-25T00:00:00.000Z",
      slashCommands: [{ name: command }],
      skills: [],
    });
    const provider = (
      instanceId: ProviderInstanceId,
      workspaceSnapshots?: ReadonlyArray<ReturnType<typeof snapshot>>,
      slashCommands: ReadonlyArray<{ readonly name: string }> = [],
    ) =>
      ({
        instanceId,
        enabled: true,
        slashCommands,
        skills: [],
        ...(workspaceSnapshots ? { workspaceSnapshots } : {}),
      }) as unknown as ServerConfig["providers"][number];
    const configWith = (onDemand: boolean, providers: ServerConfig["providers"]) =>
      ({
        ...CONFIG,
        environment: { capabilities: { providerWorkspaceSnapshotsOnDemand: onDemand } },
        providers,
      }) as unknown as ServerConfig;
    const claudeA = snapshot("/a", "claude");
    const record = (
      current: Parameters<typeof recordFetchedWorkspaceSnapshot>[0],
      instanceId: ProviderInstanceId,
      fresh: boolean,
      reply: ServerConfig["providers"],
    ) =>
      recordFetchedWorkspaceSnapshot(
        current,
        { instanceId, cwd: "/a", fresh },
        reply,
        provider(instanceId),
      );

    let fetched = record([], claude, false, [provider(claude, [claudeA])]);
    fetched = record(fetched, codex, false, [provider(codex, [snapshot("/a", "codex")])]);
    const merged = withFetchedWorkspaceSnapshots(
      configWith(true, [provider(claude), provider(codex)]),
      fetched,
    );
    expect(merged.providers[0]?.workspaceSnapshots).toEqual([claudeA]);
    // An unchanged answer keeps the cache, so config readers do not re-render.
    expect(
      record(fetched, claude, false, [
        provider(claude, [JSON.parse(JSON.stringify(claudeA)) as typeof claudeA]),
      ]),
    ).toBe(fetched);

    // Health checks and usage updates leave the snapshot in place.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), checkedAt: "2026-10-25T00:09:00.000Z", usageLimits: {} },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toEqual([claudeA]);

    // New provider-wide commands, such as a live session's, retire the old snapshot.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [provider(claude, undefined, [{ name: "live" }])]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A server rescan that changed the skills retires the snapshot fetched before it.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), workspaceRescannedAt: "2026-10-25T00:09:00.000Z" },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A catalog digest stands for the lists: loading them keeps the snapshot, a new digest retires it.
    const digested = (catalogDigest: string, slashCommands: ReadonlyArray<{ name: string }> = []) =>
      ({ ...provider(claude, undefined, slashCommands), catalogDigest }) as ReturnType<
        typeof provider
      >;
    const fetchedByDigest = recordFetchedWorkspaceSnapshot(
      [],
      { instanceId: claude, cwd: "/a", fresh: false },
      [provider(claude, [claudeA])],
      digested("d1"),
    );
    const snapshotsFor = (current: ReturnType<typeof provider>) =>
      withFetchedWorkspaceSnapshots(configWith(true, [current]), fetchedByDigest).providers[0]
        ?.workspaceSnapshots;
    expect(snapshotsFor(digested("d1", [{ name: "loaded" }]))).toEqual([claudeA]);
    expect(snapshotsFor(digested("d2"))).toBeUndefined();

    // Older servers send every snapshot and every drop; their config stands.
    const legacy = configWith(false, [provider(claude)]);
    expect(withFetchedWorkspaceSnapshots(legacy, fetched)).toBe(legacy);

    // A fresh scan drops the cwd's other provider snapshots, as the server does.
    expect(record(fetched, claude, true, [])).toEqual([]);
  });
});

describe("resource telemetry history", () => {
  it("requests full history after a read with no retained samples so recovered samples backfill", () => {
    const lastBucketStartMs = Date.parse("2026-06-17T12:00:50.000Z");
    const previous = (retainedSampleCount: number) =>
      Option.some({
        windowMs: 60_000,
        bucketMs: 10_000,
        retainedSampleCount,
        buckets: [{ startedAt: DateTime.makeUnsafe(lastBucketStartMs) }],
      });
    expect(diagnosticsHistorySinceTimestamp(previous(0), {})).toBeUndefined();
    expect(diagnosticsHistorySinceTimestamp(previous(3), {})).toBe(lastBucketStartMs);
  });

  it("rejects incremental merge when windowStartMs cuts through a retained bucket without replacement", () => {
    const baseMs = Date.parse("2026-06-17T12:00:00.000Z");
    const bucket = (startOffsetMs: number, endOffsetMs: number, avgCpuPercent: number) => ({
      startedAt: DateTime.makeUnsafe(baseMs + startOffsetMs),
      endedAt: DateTime.makeUnsafe(baseMs + endOffsetMs),
      avgCpuPercent,
    });
    const merged = mergeIncrementalDiagnosticsBuckets(
      Option.some({
        windowMs: 30_000,
        bucketMs: 10_000,
        buckets: [bucket(0, 10_000, 10), bucket(10_000, 20_000, 50), bucket(20_000, 30_000, 30)],
      }),
      {
        readAt: DateTime.makeUnsafe(baseMs + 42_000),
        windowMs: 30_000,
        bucketMs: 10_000,
        incremental: true,
        buckets: [
          bucket(20_000, 30_000, 30),
          bucket(30_000, 40_000, 40),
          bucket(40_000, 42_000, 42),
        ],
      },
    );
    expect(merged).toBeNull();
  });
});

describe("usage summary revision deduplication", () => {
  it("hydrateUsageSummary reuses cached buckets only when notModified matches base.revision", () => {
    const bucket = {
      day: UsageDay.make("2026-08-01"),
      provider: "claude" as const,
      model: "claude-fable-5",
      totals: {
        uncachedInputTokens: 10,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 5,
        reasoningTokens: 0,
      },
      costUsd: 0.01,
      cacheSavingsUsd: 0,
      costSource: "modelPriced" as const,
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    };
    const base: UsageSummary = {
      contractVersion: 6,
      readAt: "2026-08-01T10:00:00.000Z",
      timeZone: "UTC",
      sinceDay: UsageDay.make("2026-08-01"),
      untilDay: UsageDay.make("2026-08-01"),
      buckets: [bucket],
      sources: [],
      pricing: {
        status: "fresh",
        source: "litellm",
        fetchedAt: "2026-08-01T09:00:00.000Z",
        knownModels: 1,
      },
      scanDurationMs: 10,
      revision: "rev-2",
    };

    // Matching revision hydrates cached buckets and strips notModified.
    const matched = hydrateUsageSummary(
      { ...base, buckets: [], revision: "rev-2", notModified: true },
      base,
    );
    expect(matched.buckets).toEqual([bucket]);
    expect(matched.notModified).toBeUndefined();

    // Mismatched revision must NOT attach base's buckets from a different revision.
    const mismatchedReply: UsageSummary = {
      ...base,
      buckets: [],
      revision: "rev-1",
      notModified: true,
    };
    expect(hydrateUsageSummary(mismatchedReply, base)).toBe(mismatchedReply);

    // Null base or missing revision returns the reply unchanged.
    expect(hydrateUsageSummary(mismatchedReply, null)).toBe(mismatchedReply);
    const { revision: _ignoredRevision, ...baseWithoutRevision } = base;
    const missingRevisionReply: UsageSummary = {
      ...baseWithoutRevision,
      buckets: [],
      notModified: true,
    };
    expect(hydrateUsageSummary(missingRevisionReply, baseWithoutRevision)).toBe(
      missingRevisionReply,
    );
  });
});

describe("provider setup commands", () => {
  it.effect("starts installs for two instances in one environment separately", () =>
    Effect.gen(function* () {
      const requested = yield* Queue.unbounded<ProviderInstanceId>();
      const release = yield* Deferred.make<void>();
      const installState = (driver: string): ProviderInstallState => ({
        driver: ProviderDriverKind.make(driver),
        operationId: null,
        phase: "downloading",
        downloadedBytes: 0,
        totalBytes: null,
        version: null,
        installedVersion: null,
        canRemove: false,
        message: null,
      });
      const client = {
        [WS_METHODS.providerInstallStart]: ({ instanceId }: ProviderSetupInput) =>
          Queue.offer(requested, instanceId).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(installState(instanceId)),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (_environmentId, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
          layerEnvironmentServers,
        ),
      );
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(CONFIG),
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const install = (instanceId: string) =>
        Effect.forkChild(
          Effect.exit(
            atoms.startProviderInstall.run(registry, {
              environmentId: TARGET.environmentId,
              input: { instanceId: ProviderInstanceId.make(instanceId) },
            }),
          ),
          { startImmediately: true },
        );

      const codex = yield* install("codex");
      expect(yield* Queue.take(requested)).toBe("codex");
      const duplicateCodex = yield* install("codex");
      const antigravity = yield* install("antigravity");
      yield* Deferred.succeed(release, undefined);

      expect(yield* Fiber.join(codex)).toMatchObject({
        _tag: "Success",
        value: { driver: "codex" },
      });
      expect(yield* Fiber.join(duplicateCodex)).toEqual(yield* Fiber.join(codex));
      expect(yield* Fiber.join(antigravity)).toMatchObject({
        _tag: "Success",
        value: { driver: "antigravity" },
      });
      expect(yield* Queue.takeAll(requested)).toEqual(["antigravity"]);
    }),
  );

  it.effect("toggles a provider while another provider's update is still running", () =>
    Effect.gen(function* () {
      const updateStarted = yield* Deferred.make<void>();
      const settingsSaved = yield* Deferred.make<void>();
      const client = {
        [WS_METHODS.serverUpdateProvider]: () =>
          Deferred.succeed(updateStarted, undefined).pipe(Effect.andThen(Effect.never)),
        [WS_METHODS.serverUpdateSettings]: () =>
          Deferred.succeed(settingsSaved, undefined).pipe(Effect.as(CONFIG.settings)),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (_environmentId, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
          layerEnvironmentServers,
        ),
      );
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(CONFIG),
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );

      yield* Effect.forkChild(
        atoms.updateProvider.run(registry, {
          environmentId: TARGET.environmentId,
          input: { provider: ProviderDriverKind.make("opencode") },
        }),
        { startImmediately: true },
      );
      yield* Deferred.await(updateStarted);
      yield* Effect.forkChild(
        atoms.mutateProviderInstance.run(registry, {
          environmentId: TARGET.environmentId,
          input: {
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: ProviderInstanceId.make("codex"),
              instance: { driver: ProviderDriverKind.make("codex"), enabled: false },
            },
          },
        }),
        { startImmediately: true },
      );

      const saved = yield* Deferred.await(settingsSaved).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: Duration.seconds(1),
          orElse: () => Effect.succeed(false),
        }),
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(1));
      expect(yield* Fiber.join(saved)).toBe(true);
    }),
  );

  it.effect("routes skill queries and mutations through the selected environment", () =>
    Effect.gen(function* () {
      const requested = yield* Queue.unbounded<{
        readonly instanceId?: ProviderInstanceId;
        readonly cwd: string;
      }>();
      const routedEnvironmentIds: EnvironmentId[] = [];
      const mutations: Array<{ readonly method: string; readonly input: unknown }> = [];
      const inventory: SkillInventory = {
        checkedAt: "2026-11-17T00:00:00.000Z",
        revision: "revision-1",
        entries: [],
        diagnostics: ["scan issue"],
      };
      const record = (method: string, input: unknown) =>
        Effect.sync(() => {
          mutations.push({ method, input });
          return { requiresSessionRestart: true as const };
        });
      const client = {
        [WS_METHODS.skillsList]: (input: { readonly cwd: string }) =>
          Queue.offer(requested, input).pipe(Effect.as(inventory)),
        [WS_METHODS.skillsInstall]: (input: unknown) => record("install", input),
        [WS_METHODS.skillsSetEnabled]: (input: unknown) => record("setEnabled", input),
        [WS_METHODS.skillsUninstall]: (input: unknown) => record("uninstall", input),
        [WS_METHODS.skillsSync]: (input: unknown) =>
          Effect.as(record("sync", input), {
            requiresSessionRestart: true as const,
            backups: [{ nativeId: "review", path: "/backup/review" }],
          }),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (environmentId, effect) => {
              routedEnvironmentIds.push(environmentId);
              return Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              );
            },
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
          layerEnvironmentServers,
        ),
      );
      const atoms = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(CONFIG),
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );

      const result = yield* atoms.skillInventory.run(registry, {
        environmentId: TARGET.environmentId,
        input: { instanceId: ProviderInstanceId.make("claude"), cwd: "/repo" },
      });
      const base = {
        instanceId: ProviderInstanceId.make("claude"),
        cwd: "/repo",
        nativeId: "project:review",
        expectedRevision: "revision-1",
      };
      const target = <T>(input: T) => ({ environmentId: TARGET.environmentId, input });
      const installed = yield* atoms.installSkill.run(
        registry,
        target({ ...base, sourceFolder: "/source/review" }),
      );
      yield* atoms.setSkillEnabled.run(registry, target({ ...base, enabled: false }));
      yield* atoms.uninstallSkill.run(registry, target(base));
      const synced = yield* atoms.syncSkills.run(
        registry,
        target({
          sourceInstanceId: ProviderInstanceId.make("claude-a"),
          targetInstanceId: ProviderInstanceId.make("claude-b"),
          cwd: "/repo",
          mode: "copy",
          nativeIds: ["review"] as [string],
          expectedRevision: "revision-1",
          onConflict: "backup",
        }),
      );

      expect(result).toMatchObject(inventory);
      expect(installed).toMatchObject({ requiresSessionRestart: true });
      expect(synced).toMatchObject({
        requiresSessionRestart: true,
        backups: [{ nativeId: "review", path: "/backup/review" }],
      });
      expect(yield* Queue.take(requested)).toEqual({ instanceId: "claude", cwd: "/repo" });
      expect(mutations).toEqual([
        { method: "install", input: { ...base, sourceFolder: "/source/review" } },
        { method: "setEnabled", input: { ...base, enabled: false } },
        { method: "uninstall", input: base },
        {
          method: "sync",
          input: {
            sourceInstanceId: "claude-a",
            targetInstanceId: "claude-b",
            cwd: "/repo",
            mode: "copy",
            nativeIds: ["review"],
            expectedRevision: "revision-1",
            onConflict: "backup",
          },
        },
      ]);
      expect(routedEnvironmentIds).toEqual(Array.from({ length: 5 }, () => TARGET.environmentId));
    }),
  );
});
