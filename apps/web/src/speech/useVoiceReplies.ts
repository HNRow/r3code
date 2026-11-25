import { useEffect, useRef } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { cancelSpeech, speakReply } from "./voiceReplies";

/**
 * Reads a finished assistant reply once, on the transition out of streaming, so a
 * remounted or historical row stays silent.
 */
export function useSpeakAssistantReply(input: {
  readonly text: string;
  readonly streaming: boolean;
  readonly messageId: string;
}) {
  const enabled = useClientSettings((settings) => settings.voiceReplies);
  const language = useClientSettings((settings) => settings.speechLanguage);
  const wasStreaming = useRef(input.streaming);
  const spoken = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- speaks once when a streamed reply finishes
  useEffect(() => {
    const previous = wasStreaming.current;
    wasStreaming.current = input.streaming;
    if (!enabled || input.streaming || !previous || spoken.current === input.messageId) return;
    if (!input.text.trim()) return;
    spoken.current = input.messageId;
    speakReply(input.text, language);
  }, [enabled, input.streaming, input.text, input.messageId, language]);
}

/** Dictating interrupts playback so the microphone does not hear the reply. */
export function useCancelSpeechWhileDictating(phase: string) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels browser speech when recording starts
  useEffect(() => {
    if (phase === "preparing" || phase === "recording") cancelSpeech();
  }, [phase]);
}
