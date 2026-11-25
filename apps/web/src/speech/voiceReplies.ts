/**
 * Speech output for assistant replies, on the browser's own voices. No audio leaves the
 * device, and a dictation start cancels it so the microphone hears only the person.
 */

/** Strips what cannot be spoken: code, markup, URLs, emoji noise stays. */
export function prepareSpeechText(markdown: string, limit = 1200): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_~]{1,3}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const end = Math.max(
    cut.lastIndexOf("。"),
    cut.lastIndexOf("."),
    cut.lastIndexOf("！"),
    cut.lastIndexOf("?"),
  );
  return (end > limit / 2 ? cut.slice(0, end + 1) : cut).trim();
}

function pickVoice(language: string | null): SpeechSynthesisVoice | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return null;
  const voices = window.speechSynthesis.getVoices();
  if (voices.length === 0) return null;
  const wanted = (language ?? "").trim().toLowerCase();
  if (!wanted || wanted === "auto") return null;
  const prefix = wanted.split(/[-_]/)[0];
  return (
    voices.find((voice) => voice.lang.toLowerCase() === wanted) ??
    voices.find((voice) => voice.lang.toLowerCase().split(/[-_]/)[0] === prefix) ??
    null
  );
}

export function speakReply(text: string, language: string | null): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  const spoken = prepareSpeechText(text);
  if (!spoken) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(spoken);
  const voice = pickVoice(language);
  if (voice) utterance.voice = voice;
  else if (language && language !== "auto") utterance.lang = language;
  window.speechSynthesis.speak(utterance);
}

export function cancelSpeech(): void {
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}
