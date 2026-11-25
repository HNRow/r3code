import { expect, it } from "vite-plus/test";

import { createVoiceSilenceDetector } from "./useVoiceAutoSend";

it("fires once after speech followed by the silence window", () => {
  const detector = createVoiceSilenceDetector({ silenceMs: 900 });
  expect(detector.update(0.4, 0)).toBe(false);
  expect(detector.update(0.01, 1_000)).toBe(false);
  expect(detector.update(0.01, 1_500)).toBe(false);
  expect(detector.update(0.01, 1_900)).toBe(true);
  expect(detector.update(0.01, 5_000)).toBe(false);
});

it("ignores silence before any speech and restarts on a new sound", () => {
  const detector = createVoiceSilenceDetector({ silenceMs: 900 });
  expect(detector.update(0, 0)).toBe(false);
  expect(detector.update(0, 2_000)).toBe(false);
  expect(detector.update(0.4, 2_100)).toBe(false);
  expect(detector.update(0.2, 2_500)).toBe(false);
  expect(detector.update(0.01, 3_000)).toBe(false);
  expect(detector.update(0.01, 3_800)).toBe(false);
  expect(detector.update(0.01, 3_900)).toBe(true);
});

it("resets for the next recording", () => {
  const detector = createVoiceSilenceDetector({ silenceMs: 900 });
  detector.update(0.4, 0);
  detector.update(0.01, 1_000);
  expect(detector.update(0.01, 1_900)).toBe(true);
  detector.reset();
  expect(detector.update(0.01, 2_000)).toBe(false);
  detector.update(0.4, 2_100);
  detector.update(0.01, 3_000);
  expect(detector.update(0.01, 3_900)).toBe(true);
});
