import { CustomModelSetting } from "@t3tools/contracts/model";
import { makeBinaryPathSetting, makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const FreehandSettings = makeProviderSettingsSchema(
  {
    // Off by default like Kiro: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("freehand").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Freehand CLI binary.",
        providerSettingsForm: { placeholder: "freehand", clearWhenEmpty: "omit" },
      }),
    ),
    // Empty keeps Freehand's own provider and sign-in; `openai-chat` plus an address
    // points every turn at an OpenAI-compatible endpoint, such as a local model server.
    provider: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Provider",
        description: "Passed as `--provider`; leave empty for Freehand's own default.",
        providerSettingsForm: { placeholder: "openai-chat", clearWhenEmpty: "omit" },
      }),
    ),
    apiBase: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API base",
        description: "OpenAI-compatible base URL, including `/v1` when the server wants it.",
        providerSettingsForm: { placeholder: "http://localhost:8000/v1", clearWhenEmpty: "omit" },
      }),
    ),
    apiKeyEnv: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API key variable",
        description: "Environment variable name that holds the key, or paste the key itself.",
        providerSettingsForm: { placeholder: "FREEHAND_API_KEY", clearWhenEmpty: "omit" },
      }),
    ),
    model: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Default model",
        description:
          "Model id sent when the picker is on Freehand default, e.g. a local server's model.",
        providerSettingsForm: { placeholder: "gpt-6-astra", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "provider", "apiBase", "apiKeyEnv", "model"],
  },
);
export type FreehandSettings = typeof FreehandSettings.Type;
