import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { type ServerProviderAuth } from "@t3tools/contracts/server";
import type { FreehandSettings } from "../settings.ts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";

import type { ProviderProbeResult } from "@t3tools/provider-core/server/snapshotProbe";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  providerModelsFromSettings,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { type ModelCapabilities } from "@t3tools/contracts/model";
import { type ServerProviderModel } from "@t3tools/contracts/server";

const FREEHAND_DRIVER_KIND = ProviderDriverKind.make("freehand");
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const FREEHAND_PRESENTATION = {
  displayName: "Freehand",
  showInteractionModeToggle: false,
} as const;
/** Freehand picks its own model unless `--model` names one; the sentinel passes no flag. */
export const FREEHAND_DEFAULT_MODEL = "default";
const FREEHAND_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const freehandModelCapabilities = (): ModelCapabilities =>
  createModelCapabilities({
    optionDescriptors: [
      buildSelectOptionDescriptor({
        id: "reasoningEffort",
        label: "Reasoning",
        options: FREEHAND_EFFORT_LEVELS.map((level) => ({
          value: level,
          label: EFFORT_LABELS[level] ?? level,
          isDefault: level === "medium",
        })),
      }),
    ],
  });

const FREEHAND_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: FREEHAND_DEFAULT_MODEL,
    name: "Freehand default",
    isCustom: false,
    isDefault: true,
    capabilities: freehandModelCapabilities(),
  },
];

const snapshot = (
  settings: FreehandSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed: ReadonlyArray<ServerProviderModel> = FREEHAND_BUILT_IN_MODELS,
) =>
  buildServerProvider({
    driver: FREEHAND_DRIVER_KIND,
    presentation: FREEHAND_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: providerModelsFromSettings(listed, settings.customModels, freehandModelCapabilities()),
    // /compact turns on Freehand's optional automatic compaction.
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe,
  });

export const buildInitialFreehandProviderSnapshot = Effect.fn(
  "FreehandProvider.buildInitialFreehandProviderSnapshot",
)(function* (settings: FreehandSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: settings.enabled,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking Freehand CLI availability..."
      : "Freehand is disabled in R3 Code settings.",
  });
});

const runFreehandCli = Effect.fn("FreehandProvider.runFreehandCli")(function* (
  settings: FreehandSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = settings.binaryPath || "freehand";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

/** `freehand status` names the signed-out state in its first line; anything else is a sign-in. */
export function freehandAuthFromStatus(
  output: { readonly code: number; readonly stdout: string; readonly stderr: string } | undefined,
): ServerProviderAuth {
  if (output === undefined) return { status: "unknown" };
  const text = `${output.stdout}\n${output.stderr}`;
  if (text.includes("Not signed in")) return { status: "unauthenticated" };
  if (output.code !== 0) return { status: "unknown" };
  const keyLine = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("No API keys") === false && line.includes("API key"));
  return {
    status: "authenticated",
    label: "Freehand sign-in",
    ...(keyLine ? { detail: keyLine } : {}),
  };
}

export const checkFreehandProviderStatus = Effect.fn("FreehandProvider.checkStatus")(function* (
  settings: FreehandSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled)
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Freehand is disabled in R3 Code settings.",
    });
  const timeout = resolveProviderProbeTimeoutMs("freehand", VERSION_PROBE_TIMEOUT_MS, environment);
  const versionProbe = yield* runFreehandCli(settings, ["--version"], environment).pipe(
    Effect.timeoutOption(timeout),
    Effect.result,
  );
  if (Result.isFailure(versionProbe) || Option.isNone(versionProbe.success)) {
    const missing = Result.isFailure(versionProbe) && isCommandMissingCause(versionProbe.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Freehand CLI (`freehand`) is not installed or not on PATH."
        : "Failed to run `freehand --version`.",
    });
  }
  const versionOutput = versionProbe.success.value;
  const version = versionOutput.stdout.trim().split(/\s+/u).at(-1) ?? null;
  if (versionOutput.code !== 0)
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: versionOutput.stderr.trim() || "Freehand is installed but failed to run.",
    });
  // A configured OpenAI-compatible endpoint is the sign-in: FreeHand itself needs no
  // ChatGPT account then, so `freehand status` would otherwise report "not signed in".
  if (settings.provider !== "") {
    const endpointReady = settings.apiBase !== "" && settings.apiKeyEnv !== "";
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: endpointReady ? "ready" : "warning",
      auth: endpointReady
        ? {
            status: "authenticated",
            type: "api_key",
            label: /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(settings.apiKeyEnv)
              ? `API key from $${settings.apiKeyEnv}`
              : "API key",
          }
        : { status: "unauthenticated" },
      ...(endpointReady
        ? {}
        : { message: "Set the API base and the API key variable for this provider." }),
    });
  }
  const authProbe = yield* runFreehandCli(settings, ["status"], environment).pipe(
    Effect.timeoutOption(timeout),
    Effect.result,
  );
  const authResult =
    Result.isSuccess(authProbe) && Option.isSome(authProbe.success)
      ? authProbe.success.value
      : undefined;
  const auth = freehandAuthFromStatus(authResult);
  return snapshot(settings, checkedAt, {
    installed: true,
    version,
    status: "ready",
    auth,
    ...(auth.status === "unauthenticated"
      ? { message: "Sign in with `freehand login` to run agents." }
      : {}),
  });
});
