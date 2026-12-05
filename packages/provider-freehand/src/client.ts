import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { FreehandSettings } from "./settings.ts";

export const freehandClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("freehand"),
  label: "Freehand",
  modelFamilies: ["gpt-", "claude-"],
  settingsSchema: FreehandSettings,
});
