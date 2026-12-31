import type {
  SpeechErrorEvent,
  SpeechRecognitionLike,
  SpeechResultEvent,
} from "../lib/useDictation";

/** A stand-in for the browser's SpeechRecognition that a test can drive:
 * `say` delivers words, `fail` an error, `end` the end of listening. */
export class FakeSpeech implements SpeechRecognitionLike {
  static instances: FakeSpeech[] = [];
  static failStart = false;
  lang = "";
  continuous = false;
  interimResults = false;
  onresult: ((event: SpeechResultEvent) => void) | null = null;
  onerror: ((event: SpeechErrorEvent) => void) | null = null;
  onend: (() => void) | null = null;
  started = false;
  stopped = false;
  aborted = false;

  constructor() {
    FakeSpeech.instances.push(this);
  }

  start() {
    if (FakeSpeech.failStart) throw new Error("InvalidStateError");
    this.started = true;
  }

  stop() {
    this.stopped = true;
    this.onend?.();
  }

  abort() {
    this.aborted = true;
  }

  /** Each item is one result: [text, isFinal]. */
  say(...results: [string, boolean][]) {
    const list = results.map(([text, isFinal]) =>
      Object.assign([{ transcript: text }], { isFinal }),
    );
    this.onresult?.({
      resultIndex: 0,
      results: Object.assign(list, { length: list.length }),
    });
  }

  fail(error: string) {
    this.onerror?.({ error });
    this.onend?.();
  }

  end() {
    this.onend?.();
  }

  static latest(): FakeSpeech {
    return FakeSpeech.instances[FakeSpeech.instances.length - 1];
  }

  /** Install as window.webkitSpeechRecognition (as in Chrome); returns undo. */
  static install(): () => void {
    FakeSpeech.instances = [];
    FakeSpeech.failStart = false;
    const scope = window as unknown as Record<string, unknown>;
    scope.webkitSpeechRecognition = FakeSpeech;
    return () => {
      delete scope.webkitSpeechRecognition;
      delete scope.SpeechRecognition;
    };
  }
}
