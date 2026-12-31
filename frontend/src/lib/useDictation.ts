import { useCallback, useEffect, useRef, useState } from "react";

/** The parts of the Web Speech API we use. TypeScript's DOM types do not
 * include it, and Chrome and Safari only expose the prefixed constructor. */
type SpeechAlternative = { transcript: string };
type SpeechResult = {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: SpeechAlternative;
};
export type SpeechResultEvent = {
  readonly resultIndex: number;
  readonly results: { readonly length: number; [index: number]: SpeechResult };
};
export type SpeechErrorEvent = { readonly error: string };
export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechConstructor = new () => SpeechRecognitionLike;

export function speechRecognition(): SpeechConstructor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as {
    SpeechRecognition?: SpeechConstructor;
    webkitSpeechRecognition?: SpeechConstructor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

/** What to tell the student for each recognition error. "aborted" is our own
 * stop and says nothing. */
export function dictationErrorMessage(code: string): string {
  switch (code) {
    case "aborted":
      return "";
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access is blocked. Allow it in your browser's site settings, or type instead.";
    case "audio-capture":
      return "No microphone was found. Connect one, or type instead.";
    case "no-speech":
      return "The duck didn't hear anything. Try again a little closer to the microphone.";
    case "network":
      return "Speaking needs an internet connection. Type instead, or try again later.";
    case "language-not-supported":
      return "Your browser can't recognize speech in this language. Type instead.";
    default:
      return "Speech recognition stopped unexpectedly. Try again, or type instead.";
  }
}

export type Dictation = {
  /** False when the browser has no speech recognition: hide the option. */
  supported: boolean;
  listening: boolean;
  /** Words heard but not final yet. Shown, never saved. */
  interim: string;
  error: string;
  start: () => void;
  stop: () => void;
};

/**
 * Speech to text in the browser. Each final phrase goes to `onText`; the
 * caller decides where it goes. Nothing is sent to our backend: only the text
 * the student keeps is submitted with the explanation.
 */
export function useDictation(onText: (text: string) => void): Dictation {
  const Recognition = speechRecognition();
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState("");
  const recognizer = useRef<SpeechRecognitionLike | null>(null);
  const deliver = useRef(onText);
  deliver.current = onText;

  const stop = useCallback(() => {
    recognizer.current?.stop();
  }, []);

  const start = useCallback(() => {
    if (!Recognition || recognizer.current) return;
    const recognition = new Recognition();
    recognition.lang =
      (typeof navigator !== "undefined" && navigator.language) || "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let pending = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const text = result[0]?.transcript ?? "";
        if (result.isFinal) {
          const said = text.trim();
          if (said) deliver.current(said);
        } else pending += text;
      }
      setInterim(pending.trim());
    };
    recognition.onerror = (event) => {
      setError(dictationErrorMessage(event.error));
    };
    recognition.onend = () => {
      if (recognizer.current === recognition) recognizer.current = null;
      setListening(false);
      setInterim("");
    };
    recognizer.current = recognition;
    setError("");
    setInterim("");
    try {
      recognition.start();
      setListening(true);
    } catch {
      // start() throws if recognition is already running somewhere.
      recognizer.current = null;
      setError(dictationErrorMessage("unknown"));
    }
  }, [Recognition]);

  // Leaving the screen ends listening; the microphone is never left on.
  useEffect(
    () => () => {
      const recognition = recognizer.current;
      recognizer.current = null;
      if (recognition) {
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        recognition.abort();
      }
    },
    [],
  );

  return {
    supported: !!Recognition,
    listening,
    interim,
    error,
    start,
    stop,
  };
}

/** Adds a dictated phrase to the draft with one space between, never
 * replacing what the student typed. */
export function appendSpoken(draft: string, spoken: string): string {
  const said = spoken.trim();
  if (!said) return draft;
  if (!draft.trim()) return said;
  return /\s$/.test(draft) ? `${draft}${said}` : `${draft} ${said}`;
}
