import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import { useEffect, useRef } from "react";

import { useClientSettings } from "../hooks/useSettings";

const SPEECH_LEVEL = 0.12;
const SILENCE_LEVEL = 0.05;
const DEFAULT_SILENCE_MS = 1_200;

export type VoiceSilenceDetectorOptions = {
  readonly silenceMs?: number;
  readonly speechLevel?: number;
  readonly silenceLevel?: number;
};

/**
 * Reports one end of speech per detector reset: it must hear something first, then
 * `silenceMs` below the silence level. Meter updates arrive every 50 ms.
 */
export function createVoiceSilenceDetector(options: VoiceSilenceDetectorOptions = {}) {
  const silenceMs = options.silenceMs ?? DEFAULT_SILENCE_MS;
  const speechLevel = options.speechLevel ?? SPEECH_LEVEL;
  const silenceLevel = options.silenceLevel ?? SILENCE_LEVEL;
  let spoke = false;
  let silentSince: number | null = null;
  let fired = false;
  return {
    reset(): void {
      spoke = false;
      silentSince = null;
      fired = false;
    },
    update(level: number, now: number): boolean {
      if (fired) return false;
      if (level >= speechLevel) {
        spoke = true;
        silentSince = null;
        return false;
      }
      if (!spoke) return false;
      if (level > silenceLevel) {
        silentSince = null;
        return false;
      }
      if (silentSince === null) {
        silentSince = now;
        return false;
      }
      if (now - silentSince < silenceMs) return false;
      fired = true;
      return true;
    },
  };
}

/**
 * Ends dictation after a pause and lets the caller send it, mirroring a manual Send.
 * The client polls no audio itself; the recording's meter drives the detector.
 */
export function useVoiceAutoSend(input: {
  readonly phase: VoiceInputPhase;
  readonly level: number;
  readonly recordingStartedAt: number | null;
  readonly onSilence: () => void;
}) {
  const enabled = useClientSettings((settings) => settings.voiceAutoSend);
  const detector = useRef(createVoiceSilenceDetector());
  const onSilence = useRef(input.onSilence);
  const level = useRef(input.level);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the meter-driven detector reads the latest sender after an async recording
  useEffect(() => {
    onSilence.current = input.onSilence;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the meter's last value for the quiet check below
  useEffect(() => {
    level.current = input.level;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends a recording when its own meter goes quiet, then calls the latest sender
  useEffect(() => {
    if (!enabled || input.phase !== "recording") return;
    // 每次进入 recording 都是新的一段录音，检测状态从零开始。
    detector.current.reset();
    const end = () => {
      if (detector.current.update(level.current, Date.now())) onSilence.current();
    };
    end();
    // A meter that stops posting (steady level) must still reach the end of the pause.
    const timer = window.setInterval(end, 250);
    return () => window.clearInterval(timer);
  }, [enabled, input.phase]);
}
