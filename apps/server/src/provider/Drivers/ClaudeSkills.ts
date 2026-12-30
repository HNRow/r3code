import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerProviderSkill } from "@t3tools/contracts/server";
import { type ClaudeSettings } from "@t3tools/contracts/settings";
import { type SkillInventory, type SkillInventoryEntry } from "@t3tools/contracts/skills";
import { applyEdits, modify } from "jsonc-parser";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseCliArgs, tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";

import { claudeAccountConfigPath, readClaudeOauthAccount } from "../claudeResetCredits.ts";
import { ProviderDriverError } from "../Errors.ts";
import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import { quoteColonPlainScalars, quoteSpecialValues } from "./skillFrontmatter.ts";

type ClaudeSkillScope = "user" | "project";

type ClaudeSkillRoot = {
  readonly directory: string;
  readonly scope: ClaudeSkillScope;
  readonly prefix?: string;
  readonly managed?: boolean;
  readonly manageable?: boolean;
  readonly synced?: boolean;
};

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

type SkillFrontmatter =
  | { readonly kind: "missing" }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "parsed";
      readonly name?: string;
      readonly description?: string;
      readonly userInvocationOnly?: boolean;
      readonly userInvocable?: boolean;
      readonly addsSessionHooks?: true;
    };

/** Claude accepts YAML 1.1 booleans that this YAML 1.2 parser leaves as strings or numbers. */
function parseFrontmatterBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "true":
    case "yes":
    case "on":
    case "y":
      return true;
    case "false":
    case "no":
    case "off":
    case "n":
      return false;
    default:
      return undefined;
  }
}

type ParseYamlDocument = typeof import("yaml").parse;

function parseSkillFrontmatter(
  frontmatter: string,
  parseYamlDocument: ParseYamlDocument,
): SkillFrontmatter {
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(frontmatter);
  } catch {
    const repaired = quoteColonPlainScalars(frontmatter);
    try {
      parsed = parseYamlDocument(repaired);
    } catch {
      try {
        parsed = parseYamlDocument(quoteSpecialValues(repaired));
      } catch {
        return { kind: "malformed" };
      }
    }
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "malformed" };
  }

  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const description = typeof record.description === "string" ? record.description.trim() : "";
  return {
    kind: "parsed",
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(parseFrontmatterBoolean(record["disable-model-invocation"]) === true
      ? { userInvocationOnly: true }
      : {}),
    ...(parseFrontmatterBoolean(record["user-invocable"]) === false
      ? { userInvocable: false }
      : {}),
    // Claude ignores hooks written as a list. A forked skill's hooks end with its own agent.
    ...(typeof record.hooks === "object" &&
    record.hooks !== null &&
    !Array.isArray(record.hooks) &&
    Object.keys(record.hooks).length > 0 &&
    record.context !== "fork"
      ? { addsSessionHooks: true }
      : {}),
  };
}

// A caller-supplied environment is a plain object, without Windows' case-insensitive keys.
function windowsEnvironmentValue(environment: NodeJS.ProcessEnv, name: string) {
  const key = name.toLowerCase();
  return Object.entries(environment)
    .find(([candidate]) => candidate.toLowerCase() === key)?.[1]
    ?.trim();
}

function claudeManagedDirectory(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): string | undefined {
  if (platform === "darwin") {
    return "/Library/Application Support/ClaudeCode";
  }
  if (platform === "win32") {
    const programFiles = windowsEnvironmentValue(environment, "ProgramFiles");
    return programFiles ? path.join(programFiles, "ClaudeCode") : undefined;
  }
  return "/etc/claude-code";
}

export function claudeManagedSettingsPaths(
  path: Path.Path,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
): ReadonlyArray<string> {
  const managedDirectory = claudeManagedDirectory(path, platform, environment);
  const programData =
    platform === "win32" ? windowsEnvironmentValue(environment, "ProgramData") : undefined;
  return [
    ...(programData ? [path.join(programData, "ClaudeCode", "managed-settings.json")] : []),
    ...(managedDirectory ? [path.join(managedDirectory, "managed-settings.json")] : []),
  ];
}

/** Claude Code settings files, lowest precedence first. `--settings` ranks just below the managed ones. */
function claudeSettingsPaths(
  path: Path.Path,
  configDirPath: string,
  cwd: string | undefined,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  repositoryRoot?: string,
): ReadonlyArray<string> {
  const root = repositoryRoot !== undefined && repositoryRoot !== cwd ? repositoryRoot : undefined;
  return [
    path.join(configDirPath, "settings.json"),
    ...(cwd
      ? [
          path.join(cwd, ".claude", "settings.json"),
          path.join(cwd, ".claude", "settings.local.json"),
        ]
      : []),
    ...(root ? [path.join(root, ".claude", "settings.local.json")] : []),
    ...claudeManagedSettingsPaths(path, platform, environment),
  ];
}

// A message to Claude waits for discovery, and each read waits for a turn of the event loop. Reads run
// side by side; precedence comes from applying their results in order.
const DISCOVERY_CONCURRENCY = 16;
// Shared by every discovery, since many threads can start at once and a read that finds no free file
// descriptor would hide a skill.
const openFiles = Semaphore.makeUnsafe(64);

const readDiscoveryFile = Effect.fnUntraced(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* openFiles.withPermits(1)(fileSystem.readFileString(filePath));
});

// Untraced: skill discovery resolves every distinct plugin project path, too often for spans.
const findRepositoryRoot = Effect.fnUntraced(function* (
  cwd: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(cwd);
  while (true) {
    const isRoot = yield* fileSystem
      .exists(path.join(current, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isRoot) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
});

const findPluginRepositoryRoot = Effect.fnUntraced(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* findRepositoryRoot(cwd);
  if (root === undefined) return undefined;
  const gitFile = yield* readDiscoveryFile(path.join(root, ".git")).pipe(
    Effect.orElseSucceed(() => ""),
  );
  const gitFileTarget = parseGitfileTarget(gitFile);
  if (gitFileTarget === undefined) return root;
  const gitDirectory = path.resolve(root, gitFileTarget);
  const commonFile = yield* readDiscoveryFile(path.join(gitDirectory, "commondir")).pipe(
    Effect.orElseSucceed(() => ""),
  );
  const worktreeFile = yield* readDiscoveryFile(path.join(gitDirectory, "gitdir")).pipe(
    Effect.orElseSucceed(() => ""),
  );
  if (!commonFile.trim() || !worktreeFile.trim()) return root;
  const commonDirectory = path.resolve(gitDirectory, commonFile.trim());
  const backlinkPath = yield* fileSystem
    .realPath(path.resolve(gitDirectory, worktreeFile.trim()))
    .pipe(Effect.orElseSucceed(() => undefined));
  const worktreeGitPath = yield* fileSystem
    .realPath(path.join(root, ".git"))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (
    path.dirname(gitDirectory) !== path.join(commonDirectory, "worktrees") ||
    backlinkPath === undefined ||
    backlinkPath !== worktreeGitPath
  ) {
    return root;
  }
  // Claude shares plugin install records across linked worktrees, using their common repository.
  return path.basename(commonDirectory) === ".git"
    ? path.dirname(commonDirectory)
    : commonDirectory;
});

/**
 * The CLI validates the whole map, not each entry: verified against it, one
 * entry with an unknown value (or a boolean) makes it drop every override in
 * that file, so this schema does the same rather than applying the valid
 * siblings the CLI ignores.
 */
const SkillOverrideValue = Schema.Literals(["on", "name-only", "user-invocable-only", "off"]);
export const SkillOverrides = Schema.Record(Schema.String, SkillOverrideValue);

// Lenient because these settings files are hand-edited and Claude Code itself
// tolerates comments and trailing commas in them.
const SkillSettings = Schema.Struct({
  skillOverrides: Schema.optional(SkillOverrides),
  enabledPlugins: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  syncClaudeAiPlugins: Schema.optional(Schema.Unknown),
  syncClaudeAiSkills: Schema.optional(Schema.Unknown),
  strictPluginOnlyCustomization: Schema.optional(Schema.Unknown),
  strictKnownMarketplaces: Schema.optional(Schema.Unknown),
  blockedMarketplaces: Schema.optional(Schema.Unknown),
});
const decodeSkillSettings = Schema.decodeUnknownEffect(fromLenientJson(SkillSettings));
const decodeLaunchArgSkillSettings = Schema.decodeUnknownEffect(SkillSettings);

const LOCKABLE_CUSTOMIZATIONS = new Set<unknown>(["agents", "hooks", "mcp", "skills"]);
const isSkillsDirSource = Schema.is(Schema.Struct({ source: Schema.Literal("skills-dir") }));

/** Claude treats an invalid lock or allowlist in managed settings as restrictive. */
function blocksSkillsDirPlugins(managed: typeof SkillSettings.Type): boolean {
  const locked = managed.strictPluginOnlyCustomization ?? false;
  const allowed = managed.strictKnownMarketplaces ?? undefined;
  const blocked = managed.blockedMarketplaces;
  return (
    (Array.isArray(locked)
      ? locked.some((kind) => LOCKABLE_CUSTOMIZATIONS.has(kind))
      : locked !== false) ||
    (allowed !== undefined && !(Array.isArray(allowed) && allowed.some(isSkillsDirSource))) ||
    (Array.isArray(blocked) && blocked.some(isSkillsDirSource))
  );
}

type SkillOverride = {
  readonly enabled: boolean;
  readonly userInvocationOnly: boolean;
};

function parseSkillOverride(value: typeof SkillOverrideValue.Type): SkillOverride {
  switch (value) {
    case "off":
      return { enabled: false, userInvocationOnly: false };
    case "user-invocable-only":
      return { enabled: true, userInvocationOnly: true };
    case "on":
    case "name-only":
      return { enabled: true, userInvocationOnly: false };
  }
}

const readSkillSettings = Effect.fn("readSkillSettings")(function* (
  configDirPath: string,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
  launchArgs: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const overridesByName = new Map<string, SkillOverride>();
  const enabledPlugins = new Map<string, boolean>();
  const managedPluginNames = new Set<string>();
  const managedPaths = new Set(claudeManagedSettingsPaths(path, platform, environment));
  const diagnostics: string[] = [];
  let syncedPluginsHidden = false;
  let syncedSkillsHidden = false;
  let skillsDirPluginsBlocked = false;
  const repositoryRoot = cwd === undefined ? undefined : yield* findRepositoryRoot(cwd);
  const projectSettingsPath =
    cwd === undefined ? undefined : path.join(cwd, ".claude", "settings.json");

  const readSettingsFile = Effect.fnUntraced(function* (settingsPath: string) {
    const contents = yield* readDiscoveryFile(settingsPath).pipe(Effect.result);
    if (contents._tag === "Failure") {
      if (contents.failure.reason._tag !== "NotFound")
        diagnostics.push(`Could not read Claude settings file '${settingsPath}'.`);
      return undefined;
    }
    const parsed = yield* decodeSkillSettings(contents.success).pipe(Effect.result);
    if (parsed._tag === "Failure") {
      diagnostics.push(`Could not parse Claude settings file '${settingsPath}'.`);
      return undefined;
    }
    return parsed.success;
  });
  // The turn reports an unreadable --settings value; discovery ignores it.
  const launchArgSettings = yield* readClaudeLaunchArgSettings({
    settings: { launchArgs },
    cwd: cwd ?? null,
    fileSystem,
    path,
  }).pipe(
    Effect.flatMap((settings) => decodeLaunchArgSkillSettings(settings ?? {})),
    Effect.orElseSucceed(() => undefined),
  );
  const settingsPaths = claudeSettingsPaths(
    path,
    configDirPath,
    cwd,
    platform,
    environment,
    repositoryRoot,
  );

  const layers = yield* Effect.forEach(
    [
      ...settingsPaths.filter((candidate) => !managedPaths.has(candidate)),
      "--settings",
      ...managedPaths,
    ],
    (settingsPath) =>
      (settingsPath === "--settings"
        ? Effect.succeed(launchArgSettings)
        : readSettingsFile(settingsPath)
      ).pipe(Effect.map((parsed) => ({ settingsPath, parsed }))),
    { concurrency: DISCOVERY_CONCURRENCY },
  );
  for (const { settingsPath, parsed } of layers) {
    if (parsed !== undefined && managedPaths.has(settingsPath) && blocksSkillsDirPlugins(parsed)) {
      skillsDirPluginsBlocked = true;
    }
    for (const [name, value] of Object.entries(parsed?.skillOverrides ?? {})) {
      overridesByName.set(name, parseSkillOverride(value));
    }
    for (const [key, enabled] of Object.entries(parsed?.enabledPlugins ?? {})) {
      if (typeof enabled === "boolean") {
        enabledPlugins.set(key, enabled);
        if (managedPaths.has(settingsPath) && key.includes("@")) {
          managedPluginNames.add(pluginNameKey(key.slice(0, key.indexOf("@"))));
        }
      } else {
        // Extended formats replace lower-precedence values without enabling the plugin here.
        enabledPlugins.delete(key);
      }
    }
    // Claude ignores this switch in shared project settings, and honors only false.
    if (parsed?.syncClaudeAiPlugins === false && settingsPath !== projectSettingsPath) {
      syncedPluginsHidden = true;
    }
    if (parsed?.syncClaudeAiSkills === false && settingsPath !== projectSettingsPath) {
      syncedSkillsHidden = true;
    }
  }

  return {
    skillOverrides: overridesByName,
    enabledPlugins,
    managedPluginNames,
    diagnostics,
    syncedPluginsHidden,
    syncedSkillsHidden,
    skillsDirPluginsBlocked,
  };
});

const InstalledPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)) }),
);
const decodeInstalledPlugins = Schema.decodeUnknownEffect(InstalledPlugins);
const decodeInstalledPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    scope: Schema.Literals(["user", "project", "local", "managed"]),
    installPath: Schema.NonEmptyString,
    projectPath: Schema.optional(Schema.NonEmptyString),
  }),
);
const PluginManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optional(Schema.NonEmptyString),
    skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    defaultEnabled: Schema.optional(Schema.Unknown),
  }),
);
const KnownMarketplaces = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeKnownMarketplace = Schema.decodeUnknownOption(
  Schema.Struct({
    installLocation: Schema.NonEmptyString,
    source: Schema.optional(Schema.Struct({ source: Schema.String })),
  }),
);
const MarketplaceManifest = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const MarketplaceEntry = Schema.Struct({
  name: Schema.String,
  source: Schema.Unknown,
  skills: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
});
type MarketplaceEntry = typeof MarketplaceEntry.Type;
const decodeMarketplaceEntry = Schema.decodeUnknownOption(MarketplaceEntry);

const SyncedPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Array(Schema.Unknown) }),
);
const decodeSyncedPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    pluginId: Schema.String,
    name: Schema.String,
    generation: Schema.optional(Schema.Number),
  }),
);
const ACCOUNT_UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Claude compares plugin names case-insensitively. */
function pluginNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/** Claude's folder for a synced row: reserved characters become `_`, trailing dots and spaces go. */
function syncedPluginDirectoryName(name: string): string {
  const replaced = name.replace(/[<>:"|?*\\/]/g, "_");
  let end = replaced.length;
  while (end > 0 && (replaced[end - 1] === "." || replaced[end - 1] === " ")) end--;
  return replaced.slice(0, end);
}

function isInsideDirectory(path: Path.Path, directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const readPluginManifest = Effect.fn("readPluginManifest")(function* (pluginPath: string) {
  const path = yield* Path.Path;
  return yield* readDiscoveryFile(path.join(pluginPath, ".claude-plugin", "plugin.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(PluginManifest)),
    Effect.orElseSucceed(() => undefined),
  );
});

/** Declared skill folders that exist inside the install, through symlinks too, as the native loader requires. */
const containedSkillDirectories = Effect.fn("containedSkillDirectories")(function* (
  installPath: string,
  declared: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonicalInstallPath = yield* fileSystem
    .realPath(installPath)
    .pipe(Effect.orElseSucceed(() => undefined));
  const directories: Array<string> = [];
  for (const relative of declared) {
    const directory = path.resolve(installPath, relative);
    if (!isInsideDirectory(path, installPath, directory) || canonicalInstallPath === undefined) {
      continue;
    }
    const canonicalDirectory = yield* fileSystem
      .realPath(directory)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (
      canonicalDirectory !== undefined &&
      isInsideDirectory(path, canonicalInstallPath, canonicalDirectory)
    ) {
      directories.push(directory);
    }
  }
  return directories;
});

const pluginSkillRoots = Effect.fn("pluginSkillRoots")(function* (
  installPath: string,
  scope: ClaudeSkillScope,
  prefix: string,
  manifest: typeof PluginManifest.Type | undefined,
  entrySkills?: ReadonlyArray<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const defaultDirectory = path.join(installPath, "skills");
  // A root-sourced marketplace entry's skills list replaces the plugin's skills; `./` means skills/.
  const entryDirectories =
    entrySkills === undefined ? [] : yield* containedSkillDirectories(installPath, entrySkills);
  if (entryDirectories.length > 0) {
    return entryDirectories.map((directory) => ({
      directory: directory === installPath ? defaultDirectory : directory,
      scope,
      prefix,
    }));
  }
  const roots: Array<ClaudeSkillRoot> = [];
  const hasDefaultDirectory = yield* fileSystem
    .exists(defaultDirectory)
    .pipe(Effect.orElseSucceed(() => false));
  if (hasDefaultDirectory) roots.push({ directory: defaultDirectory, scope, prefix });
  const declared = manifest?.skills;
  if (declared === undefined && !hasDefaultDirectory) {
    const hasRootSkill = yield* fileSystem
      .exists(path.join(installPath, "SKILL.md"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasRootSkill) roots.push({ directory: installPath, scope, prefix });
  }
  const declaredDirectories = yield* containedSkillDirectories(
    installPath,
    typeof declared === "string" ? [declared] : (declared ?? []),
  );
  for (const directory of declaredDirectories) roots.push({ directory, scope, prefix });
  return roots;
});

/** The `<org>_<account>` folder Claude syncs the signed-in account's claude.ai plugins into. */
const resolveSyncedPluginBucket = Effect.fn("resolveSyncedPluginBucket")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  configDirPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const accountConfigPath = yield* claudeAccountConfigPath(
    config.homePath.trim() || environment.CLAUDE_CONFIG_DIR?.trim() ? configDirPath : undefined,
  );
  const account = yield* readClaudeOauthAccount(accountConfigPath);
  const organizationId = environment.CLAUDE_CODE_ORGANIZATION_UUID ?? account?.organizationUuid;
  // A stored claude.ai login names its own account; an injected token uses the env account.
  const environmentAccountId = environment.CLAUDE_CODE_ACCOUNT_UUID;
  const accountId =
    account !== undefined && !environment.CLAUDE_CODE_OAUTH_TOKEN
      ? typeof account.accountUuid === "string"
        ? account.accountUuid
        : undefined
      : environmentAccountId && ACCOUNT_UUID_PATTERN.test(environmentAccountId)
        ? environmentAccountId
        : "unbound";
  if (
    !organizationId ||
    !accountId ||
    !ACCOUNT_UUID_PATTERN.test(organizationId) ||
    (accountId !== "unbound" && !ACCOUNT_UUID_PATTERN.test(accountId))
  ) {
    return undefined;
  }
  return `${organizationId.toLowerCase()}_${accountId.toLowerCase()}`;
});

/** A plugin folder itself, or else the manifest-bearing plugins directly inside it. */
const expandInlinePluginDirectory = Effect.fn("expandInlinePluginDirectory")(function* (
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (candidate: string) =>
    fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));
  for (const component of [path.join(".claude-plugin", "plugin.json"), "skills", "SKILL.md"]) {
    if (yield* exists(path.join(directory, component))) return [directory];
  }
  const children = yield* fileSystem.readDirectoryEntries(directory).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  return yield* Effect.filter(
    [...children].sort().map((child) => path.join(directory, child)),
    (child) => exists(path.join(child, ".claude-plugin", "plugin.json")),
  );
});

/**
 * Plugin folders Claude Code loads inline, from --plugin-dir launch arguments and then
 * CLAUDE_CODE_PLUGIN_DIRS, and their plugin names.
 */
const discoverInlinePluginSkillRoots = Effect.fn("discoverInlinePluginSkillRoots")(function* (
  launchArgPluginDirectories: ReadonlyArray<string>,
  environmentPluginDirectories: string | undefined,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  managedPluginNames: ReadonlySet<string>,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const roots: Array<ClaudeSkillRoot> = [];
  const names = new Set<string>();
  const seen = new Set<string>();
  const directories = [
    // Claude resolves a relative --plugin-dir against its cwd and expands no `~` in it.
    ...launchArgPluginDirectories
      .filter((directory) => directory && (cwd || path.isAbsolute(directory)))
      .map((directory) => path.resolve(cwd ?? ".", directory)),
    // Claude skips relative CLAUDE_CODE_PLUGIN_DIRS entries rather than resolving them.
    ...(environmentPluginDirectories ?? "")
      .split(platform === "win32" ? ";" : ":")
      .map((entry) => expandHomePath(entry.trim(), home))
      .filter((directory) => directory && path.isAbsolute(directory))
      .map((directory) => path.resolve(directory)),
  ];
  for (const directory of directories) {
    for (const installPath of yield* expandInlinePluginDirectory(directory)) {
      if (seen.has(installPath)) continue;
      seen.add(installPath);
      const manifest = yield* readPluginManifest(installPath);
      const prefix = manifest?.name ?? path.basename(installPath);
      // A `<name>@inline` setting wins; otherwise the manifest's `defaultEnabled` decides.
      const setting = enabledPlugins.get(`${prefix}@inline`);
      if (setting === false || (setting === undefined && manifest?.defaultEnabled === false)) {
        continue;
      }
      // Managed enabledPlugins entries, true or false, lock the name against inline copies.
      if (managedPluginNames.has(pluginNameKey(prefix))) continue;
      names.add(pluginNameKey(prefix));
      roots.push(...(yield* pluginSkillRoots(installPath, "user", prefix, manifest)));
    }
  }
  return { roots, names };
});

/** Folders in the personal skills directory that Claude adopts as `<name>@skills-dir` plugins. */
const readSkillsDirPlugins = Effect.fn("readSkillsDirPlugins")(function* (
  configDirPath: string,
  enabledPlugins: ReadonlyMap<string, boolean>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(configDirPath, "skills");
  const entries = yield* fileSystem.readDirectoryEntries(directory).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const plugins = yield* Effect.forEach(
    entries.filter((entry) => !entry.startsWith(".") && entry !== "synced").sort(),
    (entry) => {
      const pluginPath = path.join(directory, entry);
      return readPluginManifest(pluginPath).pipe(
        Effect.map((manifest) => ({ pluginPath, manifest })),
      );
    },
    { concurrency: 16 },
  );
  return plugins.flatMap(({ pluginPath, manifest }) => {
    const name = manifest?.name;
    const defaultEnabled = manifest?.defaultEnabled ?? true;
    // Unlike other plugins, Claude skips these when the manifest is missing or invalid.
    if (name === undefined || typeof defaultEnabled !== "boolean") return [];
    return (enabledPlugins.get(`${name}@skills-dir`) ?? defaultEnabled)
      ? [{ pluginPath, name, manifest }]
      : [];
  });
});

const discoverPluginSkillRoots = Effect.fn("discoverPluginSkillRoots")(function* (
  configDirPath: string,
  cwd: string | undefined,
  enabledPlugins: ReadonlyMap<string, boolean>,
  inlinePluginNames: ReadonlySet<string>,
  managedPluginNames: ReadonlySet<string>,
  skillsDirPluginsBlocked: boolean,
  syncedBucket: string | undefined,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const pluginDirectory = environment.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  const pluginsPath = pluginDirectory
    ? path.resolve(cwd ?? ".", expandHomePath(pluginDirectory, home))
    : path.join(configDirPath, "plugins");
  const registryPath = path.join(pluginsPath, "installed_plugins.json");
  const registryContents = yield* readDiscoveryFile(registryPath).pipe(Effect.result);
  const diagnostics: string[] = [];
  let installed: typeof InstalledPlugins.Type | undefined;
  if (registryContents._tag === "Failure") {
    if (registryContents.failure.reason._tag !== "NotFound") {
      diagnostics.push(`Could not read Claude plugin registry '${registryPath}'.`);
    }
  } else {
    const decoded = yield* decodeInstalledPlugins(registryContents.success).pipe(Effect.result);
    if (decoded._tag === "Failure") {
      diagnostics.push(`Could not parse Claude plugin registry '${registryPath}'.`);
    } else {
      installed = decoded.success;
    }
  }
  const roots: Array<ClaudeSkillRoot> = [];
  // An enabled inline plugin replaces installed and synced plugins of the same name.
  const claimedPluginNames = new Set(inlinePluginNames);
  // The CLI's process.cwd() resolves symlinks; registry projectPath values remain lexical.
  const workspace =
    cwd === undefined
      ? undefined
      : yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
  // Install records repeat project paths, often hundreds of times per discovery.
  const projectRepositoryRoots = new Map<
    string,
    Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path>
  >();
  const repositoryRoot =
    workspace === undefined ? undefined : yield* findPluginRepositoryRoot(workspace);
  const knownMarketplaces = yield* readDiscoveryFile(
    path.join(pluginsPath, "known_marketplaces.json"),
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(KnownMarketplaces)),
    Effect.orElseSucceed((): Record<string, unknown> => ({})),
  );
  const readMarketplace = Effect.fnUntraced(function* (marketplace: string) {
    const known = Option.getOrUndefined(decodeKnownMarketplace(knownMarketplaces[marketplace]));
    const manifest =
      known === undefined
        ? undefined
        : yield* readDiscoveryFile(
            path.join(known.installLocation, ".claude-plugin", "marketplace.json"),
          ).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(MarketplaceManifest)),
            Effect.orElseSucceed(() => undefined),
          );
    const entries = new Map<string, MarketplaceEntry>();
    for (const candidate of manifest?.plugins ?? []) {
      const entry = Option.getOrUndefined(decodeMarketplaceEntry(candidate));
      if (entry !== undefined && !entries.has(entry.name)) entries.set(entry.name, entry);
    }
    return {
      directory: known?.source?.source === "directory" ? known.installLocation : undefined,
      entries,
    };
  });
  const marketplaces = new Map<string, ReturnType<typeof readMarketplace>>();
  const readMarketplaceEntry = Effect.fnUntraced(function* (marketplace: string, plugin: string) {
    let load = marketplaces.get(marketplace);
    if (load === undefined) {
      load = yield* Effect.cached(readMarketplace(marketplace));
      marketplaces.set(marketplace, load);
    }
    const cached = yield* load;
    const entry = cached.entries.get(plugin);
    if (entry === undefined || typeof entry.source !== "string") return {};
    // Claude loads a local-folder marketplace's relative-source plugin from the folder, not the cache.
    const sourcePath =
      cached.directory === undefined ? undefined : path.resolve(cached.directory, entry.source);
    const livePath =
      sourcePath !== undefined &&
      cached.directory !== undefined &&
      isInsideDirectory(path, cached.directory, sourcePath)
        ? sourcePath
        : undefined;
    // Claude applies an entry's skills list only when the entry's source is the marketplace root.
    const isRootSource = entry.source
      .split(/[\\/]/)
      .every((segment) => segment === "" || segment === ".");
    const entrySkills =
      entry.skills === undefined || !isRootSource
        ? undefined
        : typeof entry.skills === "string"
          ? [entry.skills]
          : entry.skills;
    return { livePath, entrySkills };
  });

  const readInstalledPlugin = Effect.fnUntraced(function* (
    key: string,
    entries: ReadonlyArray<unknown>,
  ) {
    const applicable = yield* Effect.filter(
      entries.flatMap((entry) => Option.toArray(decodeInstalledPlugin(entry))),
      (record) =>
        Effect.gen(function* () {
          if (record.scope === "user" || record.scope === "managed") return true;
          if (record.projectPath === undefined || workspace === undefined) return false;
          const projectPath = path.resolve(record.projectPath);
          if (projectPath === workspace) return true;
          if (repositoryRoot === undefined) return false;
          let projectRoot = projectRepositoryRoots.get(projectPath);
          if (projectRoot === undefined) {
            projectRoot = yield* Effect.cached(findPluginRepositoryRoot(projectPath));
            projectRepositoryRoots.set(projectPath, projectRoot);
          }
          return (yield* projectRoot) === repositoryRoot;
        }),
    );
    // The native loader keeps registry order, preferring the first install that exists.
    const existing = yield* Effect.findFirst(applicable, (record) =>
      fileSystem
        .exists(path.resolve(cwd ?? ".", record.installPath))
        .pipe(Effect.orElseSucceed(() => false)),
    );
    const install = Option.getOrElse(existing, () => applicable[0]);
    if (!install) return undefined;
    const scope = install.scope === "user" || install.scope === "managed" ? "user" : "project";
    const separator = key.lastIndexOf("@");
    const { livePath, entrySkills } =
      separator > 0
        ? yield* readMarketplaceEntry(key.slice(separator + 1), key.slice(0, separator))
        : {};
    const liveExists =
      livePath !== undefined &&
      (yield* fileSystem.exists(livePath).pipe(Effect.orElseSucceed(() => false)));
    const installPath = liveExists ? livePath : path.resolve(cwd ?? ".", install.installPath);
    const manifest = yield* readPluginManifest(installPath);
    const prefix = manifest?.name ?? key.split("@")[0];
    if (!prefix || inlinePluginNames.has(pluginNameKey(prefix))) return undefined;
    return {
      // A registry record whose install is gone loads nothing and claims no namespace.
      claimedName: Option.isSome(existing) ? pluginNameKey(prefix) : undefined,
      roots: yield* pluginSkillRoots(installPath, scope, prefix, manifest, entrySkills),
    };
  });
  const installedPlugins = yield* Effect.forEach(
    Object.entries(installed?.plugins ?? {})
      .filter(([key]) => enabledPlugins.get(key) === true)
      .sort(),
    ([key, entries]) => readInstalledPlugin(key, entries),
    { concurrency: DISCOVERY_CONCURRENCY },
  );
  for (const plugin of installedPlugins) {
    if (plugin === undefined) continue;
    if (plugin.claimedName !== undefined) claimedPluginNames.add(plugin.claimedName);
    roots.push(...plugin.roots);
  }
  const skillsDirPlugins = skillsDirPluginsBlocked
    ? []
    : yield* readSkillsDirPlugins(configDirPath, enabledPlugins);
  for (const { pluginPath, name, manifest } of skillsDirPlugins) {
    const key = pluginNameKey(name);
    if (claimedPluginNames.has(key) || managedPluginNames.has(key)) continue;
    claimedPluginNames.add(key);
    const pluginRoots = yield* pluginSkillRoots(pluginPath, "user", name, manifest);
    // The folder's own SKILL.md is already an ordinary personal skill.
    roots.push(...pluginRoots.filter((root) => root.directory !== pluginPath));
  }
  if (syncedBucket === undefined) return { roots, diagnostics };

  const syncedPath = path.join(configDirPath, "plugins", "synced");
  const bucketPath = path.join(syncedPath, syncedBucket);
  const disabledSyncedPlugins = new Set(
    [...enabledPlugins].flatMap(([pluginKey, enabled]) =>
      !enabled && pluginKey.endsWith("@synced") ? [pluginNameKey(pluginKey.slice(0, -7))] : [],
    ),
  );
  const hasBucketMarker = yield* fileSystem
    .exists(path.join(syncedPath, `.bucket-${syncedBucket}`))
    .pipe(Effect.orElseSucceed(() => false));
  if (!hasBucketMarker) return { roots, diagnostics };
  const synced = yield* readDiscoveryFile(path.join(bucketPath, "manifest.json")).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SyncedPlugins)),
    Effect.orElseSucceed(() => undefined),
  );
  for (const row of synced?.plugins ?? []) {
    const plugin = Option.getOrUndefined(decodeSyncedPlugin(row));
    const directoryName = plugin === undefined ? "" : syncedPluginDirectoryName(plugin.name);
    if (!plugin || !directoryName || directoryName.startsWith(".")) continue;
    const generation = plugin.generation;
    const pluginPath = path.join(
      bucketPath,
      generation !== undefined && Number.isInteger(generation) && generation >= 2
        ? `${directoryName}~g${generation}`
        : directoryName,
    );
    const manifest = yield* readPluginManifest(pluginPath);
    const prefix = manifest?.name ?? directoryName;
    // An installed plugin of the same name, then the first synced row, holds the namespace.
    const key = pluginNameKey(prefix);
    if (claimedPluginNames.has(key) || disabledSyncedPlugins.has(key)) continue;
    claimedPluginNames.add(key);
    roots.push(...(yield* pluginSkillRoots(pluginPath, "user", prefix, manifest)));
  }
  return { roots, diagnostics };
});

const SYNCED_SKILL_PREFIX = "anthropic-skills";

const discoverSyncedSkillRoot = Effect.fn("discoverSyncedSkillRoot")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  configDirPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bucket = yield* resolveSyncedPluginBucket(config, configDirPath, environment);
  if (bucket === undefined) return [];
  const syncedPath = path.join(configDirPath, "skills", "synced");
  const hasBucketMarker = yield* fileSystem
    .exists(path.join(syncedPath, `.bucket-${bucket}`))
    .pipe(Effect.orElseSucceed(() => false));
  if (!hasBucketMarker) return [];
  return [
    {
      directory: path.join(syncedPath, bucket),
      scope: "user" as const,
      prefix: SYNCED_SKILL_PREFIX,
      synced: true,
    },
  ];
});

const resolveClaudeConfigDirPath = Effect.fn("resolveClaudeConfigDirPath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home));
  }
  // Match the spawned CLI: preserve a literal ~ and resolve relative config against workspace cwd.
  const environmentConfigDir = environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (environmentConfigDir.length > 0) {
    return cwd ? path.resolve(cwd, environmentConfigDir) : path.resolve(environmentConfigDir);
  }
  return path.join(home, ".claude");
});

const SettingsEnv = Schema.Struct({
  ANTHROPIC_BASE_URL: Schema.optional(Schema.String),
  CLAUDE_CODE_ENTRYPOINT: Schema.optional(Schema.String),
  CLAUDE_CODE_PLUGIN_DIRS: Schema.optional(Schema.String),
  // Unquoted JSON values must not fail the decode and drop ANTHROPIC_BASE_URL with them.
  CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: Schema.optional(Schema.Unknown),
  CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: Schema.optional(Schema.Unknown),
});
const decodeSettingsEnv = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Struct({ env: Schema.optional(SettingsEnv) })),
);

/** The `env` values R3 Code reads from Claude's user and managed settings; later files win. */
export const readClaudeSettingsEnv = Effect.fn("readClaudeSettingsEnv")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<typeof SettingsEnv.Type, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
  const settingsEnv: typeof SettingsEnv.Type = {};
  for (const settingsPath of claudeSettingsPaths(
    path,
    configDirPath,
    undefined,
    platform,
    environment,
  )) {
    const contents = yield* fileSystem
      .readFileString(settingsPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (contents === undefined) continue;
    const parsed = yield* decodeSettingsEnv(contents).pipe(Effect.orElseSucceed(() => undefined));
    Object.assign(settingsEnv, parsed?.env);
  }
  return settingsEnv;
});

const decodeSettingsRecord = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Claude's user settings file as written; undefined when it is missing or not a JSON object. */
export const readClaudeUserSettings = Effect.fn("readClaudeUserSettings")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  cwd: string | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Record<string, unknown> | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, environment, cwd);
  return yield* fileSystem.readFileString(path.join(configDirPath, "settings.json")).pipe(
    Effect.flatMap(decodeSettingsRecord),
    Effect.orElseSucceed(() => undefined),
  );
});

/** The host of an `ANTHROPIC_BASE_URL` that is not Anthropic's own API. */
export function customClaudeApiEndpointHost(baseUrl: string | undefined): string | undefined {
  const endpoint = URL.parse(baseUrl?.trim() ?? "");
  return endpoint !== null &&
    (endpoint.protocol === "http:" || endpoint.protocol === "https:") &&
    endpoint.hostname !== "" &&
    endpoint.hostname !== "api.anthropic.com"
    ? endpoint.hostname
    : undefined;
}

// Claude's --add-dir is repeatable and variadic; parseCliArgs keeps only one value.
export function claudeLaunchArgDirectories(launchArgs?: string): ReadonlyArray<string> {
  const directories: string[] = [];
  let collecting = false;
  for (const token of tokenizeCliArgs(launchArgs)) {
    if (token === "--") break;
    if (token === "--add-dir") {
      collecting = true;
    } else if (token.startsWith("--add-dir=")) {
      directories.push(token.slice("--add-dir=".length));
      collecting = false;
    } else if (token.startsWith("-")) {
      collecting = false;
    } else if (collecting) {
      directories.push(token);
    }
  }
  return directories;
}

// The Claude CLI takes the next token as this flag's value even when it starts with `--`.
export const claudeLaunchArgParseOptions = { valueFlags: ["append-system-prompt"] };

export class ClaudeSettingsLaunchArgError extends Schema.TaggedError<ClaudeSettingsLaunchArgError>()(
  "ClaudeSettingsLaunchArgError",
  {
    path: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude could not read the --settings launch argument${this.path === undefined ? "" : ` at ${this.path}`} as a JSON object. Fix it in the Claude launch arguments, then send the message again.`;
  }
}

const decodeClaudeLaunchArgSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * Reads the --settings launch argument: a value starting with a brace is inline
 * JSON, anything else is a file path that expands a leading ~ and is otherwise
 * relative to the thread's cwd (the project or its worktree).
 * makeClaudeQueryOptions merges the result beneath T3's own settings.
 */
export const readClaudeLaunchArgSettings = Effect.fn("ClaudeAdapter.readLaunchArgSettings")(
  function* (input: {
    readonly settings: Pick<ClaudeSettings, "launchArgs"> | undefined;
    readonly cwd: string | null;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    if (input.settings === undefined) return undefined;
    const value = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags
      .settings;
    if (value === undefined) return undefined;
    const trimmed = value?.trim() ?? "";
    if (trimmed.length === 0) return yield* new ClaudeSettingsLaunchArgError({});
    // The CLI also wants a closing brace, but then malformed JSON, secrets included, would
    // become the file path in the error message.
    if (trimmed.startsWith("{")) {
      return (yield* decodeClaudeLaunchArgSettings(trimmed).pipe(
        Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ cause })),
      )) as ClaudeSdkSettings;
    }
    const filePath = input.path.resolve(
      input.cwd ?? ".",
      expandHomePath(trimmed, yield* HostProcess.HomeDirectory),
    );
    return (yield* input.fileSystem.readFileString(filePath).pipe(
      Effect.flatMap(decodeClaudeLaunchArgSettings),
      Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ path: filePath, cause })),
    )) as ClaudeSdkSettings;
  },
);

// Claude's --plugin-dir is repeatable; parseCliArgs keeps only the last one.
export function claudeLaunchArgPluginDirectories(launchArgs?: string): ReadonlyArray<string> {
  const tokens = tokenizeCliArgs(launchArgs);
  const directories: string[] = [];
  for (let index = 0; index < tokens.length && tokens[index] !== "--"; index++) {
    const token = tokens[index]!;
    if (!token.startsWith("--") || token.includes("=")) {
      if (token.startsWith("--plugin-dir=")) directories.push(token.slice("--plugin-dir=".length));
      continue;
    }
    const next = tokens[index + 1];
    const takesNext =
      next !== undefined &&
      (!next.startsWith("--") || claudeLaunchArgParseOptions.valueFlags.includes(token.slice(2)));
    if (!takesNext) continue;
    if (token === "--plugin-dir") directories.push(next);
    index++;
  }
  return directories;
}

interface ClaudeSkill extends ServerProviderSkill {
  readonly addsSessionHooks?: true;
}

type ScannedClaudeSkill = {
  readonly skill: ClaudeSkill;
  readonly directory: string;
  readonly root: ClaudeSkillRoot;
};

const claudeSkillDiscoveryRoots = Effect.fn("claudeSkillDiscoveryRoots")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd?: string,
  environment?: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = environment ?? process.env;
  const configDirPath = yield* resolveClaudeConfigDirPath(config, env, cwd);
  const {
    skillOverrides,
    enabledPlugins,
    managedPluginNames,
    syncedSkillsHidden,
    diagnostics: settingsDiagnostics,
    syncedPluginsHidden,
    skillsDirPluginsBlocked,
  } = yield* readSkillSettings(configDirPath, cwd, env, config.launchArgs ?? "");
  const managedDirectory = claudeManagedDirectory(path, yield* HostProcess.Platform, env);
  // Most installs have no synced folder; skip reading `.claude.json` for them.
  const hasSyncedPlugins =
    !syncedPluginsHidden &&
    (yield* fileSystem
      .exists(path.join(configDirPath, "plugins", "synced"))
      .pipe(Effect.orElseSucceed(() => false)));
  const syncedBucket = hasSyncedPlugins
    ? yield* resolveSyncedPluginBucket(config, configDirPath, env)
    : undefined;
  // Claude applies its settings `env` over the inherited environment.
  const inlinePluginDirectories =
    (yield* readClaudeSettingsEnv(config, cwd, env)).CLAUDE_CODE_PLUGIN_DIRS ??
    env.CLAUDE_CODE_PLUGIN_DIRS;
  const inlinePlugins = yield* discoverInlinePluginSkillRoots(
    claudeLaunchArgPluginDirectories(config.launchArgs),
    inlinePluginDirectories,
    cwd,
    enabledPlugins,
    managedPluginNames,
  );
  const pluginSkills = yield* discoverPluginSkillRoots(
    configDirPath,
    cwd,
    enabledPlugins,
    inlinePlugins.names,
    managedPluginNames,
    skillsDirPluginsBlocked,
    syncedBucket,
    env,
  );

  const roots: ReadonlyArray<ClaudeSkillRoot> = [
    ...(managedDirectory
      ? [
          {
            directory: path.join(managedDirectory, ".claude", "skills"),
            scope: "user" as const,
            managed: true,
          },
        ]
      : []),
    { directory: path.join(configDirPath, "skills"), scope: "user", manageable: true },
    ...(cwd
      ? [
          {
            directory: path.join(cwd, ".claude", "skills"),
            scope: "project" as const,
            manageable: true,
          },
        ]
      : []),
    ...claudeLaunchArgDirectories(config.launchArgs)
      .filter((directory) => directory && (cwd || path.isAbsolute(directory)))
      .map((directory) => ({
        directory: path.join(path.resolve(cwd ?? ".", directory), ".claude", "skills"),
        scope: "project" as const,
      })),
    // Ahead of plugins: Claude Code reserves `anthropic-skills:` names for synced skills.
    ...(syncedSkillsHidden ? [] : yield* discoverSyncedSkillRoot(config, configDirPath, env)),
    ...inlinePlugins.roots,
    ...pluginSkills.roots,
  ];
  return {
    roots,
    skillOverrides,
    diagnostics: [...settingsDiagnostics, ...pluginSkills.diagnostics],
  };
});

const scanClaudeSkills = Effect.fn("scanClaudeSkills")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd?: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<
  {
    readonly skills: ReadonlyArray<ScannedClaudeSkill>;
    readonly diagnostics: ReadonlyArray<string>;
  },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const discovery = yield* claudeSkillDiscoveryRoots(config, cwd, environment);
  const { roots, skillOverrides } = discovery;
  const skills: ScannedClaudeSkill[] = [];

  // Preserve root precedence when concurrent directory reads finish out of order.
  const listings = yield* Effect.forEach(
    roots,
    Effect.fnUntraced(function* (root) {
      const diagnostics: string[] = [];
      const rootSkillPath = path.join(root.directory, "SKILL.md");
      const rootSkillInfo =
        root.prefix === undefined
          ? undefined
          : yield* fileSystem.stat(rootSkillPath).pipe(Effect.result);
      if (rootSkillInfo?._tag === "Failure" && rootSkillInfo.failure.reason._tag !== "NotFound") {
        diagnostics.push(`Could not read Claude skill file '${rootSkillPath}'.`);
      }
      const singleSkill =
        rootSkillInfo?._tag === "Success" && rootSkillInfo.success.type === "File";
      const entriesResult = singleSkill
        ? undefined
        : yield* fileSystem.readDirectoryEntries(root.directory).pipe(Effect.result);
      if (entriesResult?._tag === "Failure" && entriesResult.failure.reason._tag !== "NotFound") {
        diagnostics.push(`Could not read Claude skill directory '${root.directory}'.`);
      }
      const entries = singleSkill
        ? [path.basename(root.directory)]
        : entriesResult?._tag === "Success"
          ? directoryCandidateNames(entriesResult.success)
          : [];

      return {
        diagnostics,
        files: [...entries]
          .sort()
          .map((entry) => ({ root, singleSkill, entry, diagnostics: [] as string[] })),
      };
    }),
    { concurrency: DISCOVERY_CONCURRENCY },
  );
  // Keep file reads bounded across roots and retain diagnostics for unreadable entries.
  const files = yield* Effect.forEach(
    listings.flatMap((listing) => listing.files),
    Effect.fnUntraced(function* ({ root, singleSkill, entry, diagnostics }) {
      const directory = singleSkill ? root.directory : path.join(root.directory, entry);
      if (!singleSkill) {
        const directoryInfo = yield* fileSystem.stat(directory).pipe(Effect.result);
        if (directoryInfo._tag === "Failure") {
          if (directoryInfo.failure.reason._tag !== "NotFound") {
            diagnostics.push(`Could not read Claude skill directory '${directory}'.`);
          }
          return undefined;
        }
        if (directoryInfo.success.type !== "Directory") return undefined;
      }
      const skillPath = path.join(directory, "SKILL.md");
      const contentsResult = yield* readDiscoveryFile(skillPath).pipe(Effect.result);
      if (contentsResult._tag === "Failure") {
        if (contentsResult.failure.reason._tag !== "NotFound") {
          diagnostics.push(`Could not read Claude skill file '${skillPath}'.`);
        }
        return undefined;
      }
      return {
        root,
        singleSkill,
        entry,
        directory,
        skillPath,
        diagnostics,
        contents: contentsResult.success,
      };
    }),
    { concurrency: DISCOVERY_CONCURRENCY },
  );
  for (const file of files) {
    if (!file) continue;
    const { root, singleSkill, entry, directory, skillPath, diagnostics, contents } = file;

    const frontmatterMatch = FRONTMATTER_PATTERN.exec(contents);
    const frontmatter: SkillFrontmatter = frontmatterMatch
      ? parseSkillFrontmatter(
          frontmatterMatch[1] ?? "",
          (yield* Effect.promise(() => import("yaml"))).parse,
        )
      : { kind: "missing" };
    if (frontmatter.kind === "malformed") {
      diagnostics.push(`Malformed frontmatter in Claude skill file '${skillPath}'.`);
      continue;
    }

    const directoryName = entry.trim();
    if (!directoryName) continue;
    let name = directoryName;
    if (!root.prefix) {
      // Claude Code refuses local skills that claim the synced namespace by folder or name.
      const names = [directoryName, frontmatter.kind === "parsed" ? frontmatter.name : undefined];
      const reserved = (n?: string) =>
        n?.toLowerCase() === SYNCED_SKILL_PREFIX ||
        n?.toLowerCase().startsWith(`${SYNCED_SKILL_PREFIX}:`);
      if (names.some(reserved)) continue;
    } else {
      // Native folder skills use their folder; only a single SKILL.md uses its name field.
      const declaredName = singleSkill && frontmatter.kind === "parsed" ? frontmatter.name : "";
      const unprefixedName = declaredName?.startsWith(`${root.prefix}:`)
        ? declaredName.slice(root.prefix.length + 1)
        : declaredName;
      name = `${root.prefix}:${root.synced ? entry : (unprefixedName || entry).replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      // Advertise only exact native names the shared composer grammar can invoke.
      const [mention] = `$${name}`.matchAll(SKILL_MENTION_PATTERN);
      if (mention?.[2] !== name) continue;
    }

    // Plugin skills ignore skillOverrides; synced skills honor their prefixed or bare name.
    const override = !root.prefix
      ? skillOverrides.get(name)
      : root.synced
        ? (skillOverrides.get(name) ?? skillOverrides.get(directoryName))
        : undefined;
    const userInvocationOnly =
      (frontmatter.kind === "parsed" && frontmatter.userInvocationOnly === true) ||
      override?.userInvocationOnly === true;
    skills.push({
      directory,
      root,
      skill: {
        name,
        path: skillPath,
        enabled: override?.enabled ?? true,
        scope: root.scope,
        ...(frontmatter.kind === "parsed" && frontmatter.description
          ? { description: frontmatter.description }
          : {}),
        ...(userInvocationOnly ? { userInvocationOnly: true } : {}),
        ...(frontmatter.kind === "parsed" && frontmatter.addsSessionHooks
          ? { addsSessionHooks: true }
          : {}),
        ...(frontmatter.kind === "parsed" && frontmatter.userInvocable === false
          ? { userInvocable: false }
          : {}),
      },
    });
  }
  const diagnostics = [
    ...discovery.diagnostics,
    ...listings.flatMap((listing) => [
      ...listing.diagnostics,
      ...listing.files.flatMap((file) => file.diagnostics),
    ]),
  ];
  return { skills, diagnostics };
});

/** First name wins: managed skills, then user skills, then project skills. */
export const discoverClaudeSkills = Effect.fn("discoverClaudeSkills")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd?: string,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<ReadonlyArray<ClaudeSkill>, never, FileSystem.FileSystem | Path.Path> {
  const skillsByName = new Map<string, ClaudeSkill>();
  const { skills } = yield* scanClaudeSkills(config, cwd, environment);
  for (const { skill } of skills) {
    if (!skillsByName.has(skill.name)) skillsByName.set(skill.name, skill);
  }
  return [...skillsByName.values()].sort((left, right) => left.name.localeCompare(right.name));
});

const ClaudeInstallMarker = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    instanceId: Schema.String,
    nativeId: Schema.String,
    installedBy: Schema.Literal("r3-code"),
  }),
);
const decodeClaudeInstallMarker = Schema.decodeUnknownEffect(ClaudeInstallMarker);

// 每个可写技能都可能查一次标记，不进追踪。
const hasValidClaudeInstallMarker = Effect.fnUntraced(function* (
  directory: string,
  name: string,
  instanceId: ProviderInstanceId,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const markerPath = path.join(directory, ".t3-skill-install.json");
  const info = yield* fileSystem.lstat(markerPath).pipe(Effect.option);
  if (info._tag === "None" || info.value.type !== "File") return false;
  const marker = yield* fileSystem.readFileString(markerPath).pipe(
    Effect.flatMap(decodeClaudeInstallMarker),
    Effect.orElseSucceed(() => undefined),
  );
  return marker?.nativeId === name && marker.instanceId === instanceId;
});

export const discoverClaudeSkillInventory = Effect.fn("discoverClaudeSkillInventory")(function* (
  config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>,
  cwd?: string,
  environment?: NodeJS.ProcessEnv,
  instanceId?: ProviderInstanceId,
): Effect.fn.Return<
  Pick<SkillInventory, "entries" | "diagnostics">,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const entries: SkillInventoryEntry[] = [];
  const names = new Set<string>();
  const scanned = yield* scanClaudeSkills(config, cwd, environment);
  for (const { skill, directory, root } of scanned.skills) {
    const shadowed = names.has(skill.name);
    names.add(skill.name);
    const kind = root.prefix !== undefined ? "plugin" : root.managed === true ? "managed" : "file";
    const fileEntry = kind === "file" && root.manageable === true && !shadowed;
    const directoryType = fileEntry
      ? yield* fileSystem.lstat(directory).pipe(
          Effect.map((info) => info.type),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    const linked = directoryType === "SymbolicLink";
    const canSetEnabled = fileEntry && directoryType === "Directory";
    const canUninstall =
      canSetEnabled &&
      instanceId !== undefined &&
      (yield* hasValidClaudeInstallMarker(directory, skill.name, instanceId));
    const reason = shadowed
      ? "A higher-precedence skill uses this name."
      : linked
        ? "Linked skills are read-only in the first version."
        : canSetEnabled && !canUninstall
          ? "Only skills installed by R3 Code can be uninstalled."
          : "This source is read-only.";
    entries.push({
      instanceId: "claude",
      cwd: cwd ?? "",
      nativeId: root.manageable === true ? `${root.scope}:${skill.name}` : `${kind}:${skill.path}`,
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      source: {
        kind,
        scope: root.managed === true ? "managed" : root.scope,
        path: directory,
        ...(root.prefix === undefined ? {} : { containerId: root.prefix }),
      },
      state: shadowed ? "shadowed" : skill.enabled ? "enabled" : "disabled",
      actions: {
        canSetEnabled,
        canUninstall,
        ...(canSetEnabled && canUninstall ? {} : { reason }),
      },
    });
  }
  return { entries, diagnostics: scanned.diagnostics };
});

const CLAUDE_SKILL_NAME = /^[a-zA-Z0-9_-]+$/;

const parseClaudeSkillNativeId = (nativeId: string) => {
  const match = /^(user|project):([^:]+)$/.exec(nativeId);
  const scope = match?.[1];
  const name = match?.[2];
  if ((scope !== "user" && scope !== "project") || !name || !CLAUDE_SKILL_NAME.test(name)) {
    return undefined;
  }
  return { scope, name } as const;
};

const skillManagementError = (instanceId: ProviderInstanceId, detail: string, cause?: unknown) =>
  new ProviderDriverError({
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

export const makeClaudeSkillManagement = Effect.fn("makeClaudeSkillManagement")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly config: Pick<ClaudeSettings, "homePath"> & Partial<Pick<ClaudeSettings, "launchArgs">>;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolveTarget = Effect.fn("ClaudeSkillManagement.resolveTarget")(function* (targetInput: {
    readonly cwd: string;
    readonly nativeId: string;
  }) {
    const parsed = parseClaudeSkillNativeId(targetInput.nativeId);
    if (parsed === undefined) {
      return yield* skillManagementError(input.instanceId, "Invalid Claude skill native id.");
    }
    const resolveProjectConfigRoot = Effect.fnUntraced(function* () {
      const realCwd = yield* fileSystem.realPath(path.resolve(targetInput.cwd));
      const candidate = path.join(realCwd, ".claude");
      const existing = yield* fileSystem.realPath(candidate).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
      );
      if (existing !== undefined && !isInsideDirectory(path, realCwd, existing)) {
        return yield* skillManagementError(
          input.instanceId,
          "Project Claude directory escapes the workspace.",
        );
      }
      return existing ?? candidate;
    });
    const configRoot =
      parsed.scope === "user"
        ? yield* resolveClaudeConfigDirPath(input.config, input.environment, targetInput.cwd)
        : yield* resolveProjectConfigRoot();
    const root = path.join(configRoot, "skills");
    return {
      root,
      directory: path.join(root, parsed.name),
      quarantineRoot: path.join(configRoot, ".t3-code", "uninstalled-skills"),
      name: parsed.name,
    };
  });

  const resolveSyncRoots = Effect.fn("ClaudeSkillManagement.resolveSyncRoots")(function* (
    cwd: string,
  ) {
    const configRoot = yield* resolveClaudeConfigDirPath(input.config, input.environment, cwd);
    return {
      configRoot,
      skillsRoot: path.join(configRoot, "skills"),
      backupRoot: path.join(configRoot, ".t3-code", "skill-sync-backups"),
      rollbackRoot: path.join(configRoot, ".t3-code", "skill-sync-rollbacks"),
    };
  });

  const validate = Effect.fn("ClaudeSkillManagement.validate")(function* (validateInput: {
    readonly directory: string;
  }) {
    const contents = yield* fileSystem.readFileString(
      path.join(validateInput.directory, "SKILL.md"),
    );
    const frontmatterMatch = FRONTMATTER_PATTERN.exec(contents);
    const frontmatter = frontmatterMatch
      ? parseSkillFrontmatter(
          frontmatterMatch[1] ?? "",
          (yield* Effect.promise(() => import("yaml"))).parse,
        )
      : ({ kind: "missing" } as const);
    if (frontmatter.kind === "malformed") {
      return yield* skillManagementError(input.instanceId, "Invalid Claude skill frontmatter.");
    }
  });

  const setEnabled = Effect.fn("ClaudeSkillManagement.setEnabled")(function* (enabledInput: {
    readonly cwd: string;
    readonly nativeId: string;
    readonly enabled: boolean;
  }) {
    const parsed = parseClaudeSkillNativeId(enabledInput.nativeId);
    if (parsed === undefined) {
      return yield* skillManagementError(input.instanceId, "Invalid Claude skill native id.");
    }
    const settingsPath =
      parsed.scope === "user"
        ? path.join(
            yield* resolveClaudeConfigDirPath(input.config, input.environment, enabledInput.cwd),
            "settings.json",
          )
        : path.join(enabledInput.cwd, ".claude", "settings.local.json");
    const existingInfo = yield* fileSystem.lstat(settingsPath).pipe(Effect.option);
    if (existingInfo._tag === "Some" && existingInfo.value.type !== "File") {
      return yield* skillManagementError(input.instanceId, "Claude settings path is not a file.");
    }
    const contents = yield* fileSystem.readFileString(settingsPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    const updated = yield* Effect.try({
      try: () =>
        applyEdits(
          contents,
          modify(contents, ["skillOverrides", parsed.name], enabledInput.enabled ? "on" : "off", {
            formattingOptions: {
              insertSpaces: true,
              tabSize: 2,
              eol: contents.includes("\r\n") ? "\r\n" : "\n",
            },
          }),
        ),
      catch: (cause) =>
        skillManagementError(input.instanceId, "Could not update Claude settings.", cause),
    });
    yield* fileSystem.makeDirectory(path.dirname(settingsPath), { recursive: true });
    const staging = path.join(
      path.dirname(settingsPath),
      `.${path.basename(settingsPath)}.${yield* randomUuidV4}.t3-staging`,
    );
    yield* fileSystem
      .writeFileString(staging, updated, {
        mode: existingInfo._tag === "Some" ? existingInfo.value.mode : 0o600,
      })
      .pipe(
        Effect.andThen(fileSystem.rename(staging, settingsPath)),
        Effect.ensuring(fileSystem.remove(staging, { force: true }).pipe(Effect.ignore)),
      );
  });

  return {
    listDiscoveryRoots: (cwd: string) =>
      claudeSkillDiscoveryRoots(input.config, cwd, input.environment).pipe(
        Effect.map(({ roots }) => roots.map((root) => root.directory)),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    resolveTarget: (targetInput: Parameters<typeof resolveTarget>[0]) =>
      resolveTarget(targetInput).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) =>
          cause._tag === "ProviderDriverError"
            ? cause
            : skillManagementError(input.instanceId, "Could not resolve the skill target.", cause),
        ),
      ),
    resolveSyncRoots: (cwd: string) =>
      resolveSyncRoots(cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    validate: (validateInput: Parameters<typeof validate>[0]) =>
      validate(validateInput).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) =>
          cause._tag === "ProviderDriverError"
            ? cause
            : skillManagementError(input.instanceId, "Could not validate the skill.", cause),
        ),
      ),
    setEnabled: (enabledInput: Parameters<typeof setEnabled>[0]) =>
      setEnabled(enabledInput).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) =>
          cause._tag === "ProviderDriverError"
            ? cause
            : skillManagementError(input.instanceId, "Could not update Claude settings.", cause),
        ),
      ),
  };
});
