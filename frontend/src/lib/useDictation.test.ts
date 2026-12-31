// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSpeech } from "../test/fakeSpeech";
import {
  appendSpoken,
  dictationErrorMessage,
  speechRecognition,
  useDictation,
} from "./useDictation";

let uninstall = () => {};
beforeEach(() => {
  uninstall = FakeSpeech.install();
});
afterEach(() => uninstall());

describe("appendSpoken", () => {
  it.each([
    ["", "hello there", "hello there"],
    ["   ", "hello", "hello"],
    ["I think", "it evicts", "I think it evicts"],
    ["I think ", "it evicts", "I think it evicts"],
    ["Line one\n", "line two", "Line one\nline two"],
    ["Keep this", "   ", "Keep this"],
    ["Keep this", "  spaced  ", "Keep this spaced"],
  ])("adds %j + %j as %j", (draft, spoken, expected) => {
    expect(appendSpoken(draft, spoken)).toBe(expected);
  });
});

describe("dictationErrorMessage", () => {
  it("says nothing for our own stop", () => {
    expect(dictationErrorMessage("aborted")).toBe("");
  });

  it.each([
    ["not-allowed", "blocked"],
    ["service-not-allowed", "blocked"],
    ["audio-capture", "No microphone"],
    ["no-speech", "didn't hear anything"],
    ["network", "internet connection"],
    ["language-not-supported", "this language"],
    ["something-new", "stopped unexpectedly"],
  ])("explains %s plainly", (code, words) => {
    const message = dictationErrorMessage(code);
    expect(message).toContain(words);
    expect(message).toMatch(/type instead|Try again/i);
  });
});

describe("speechRecognition", () => {
  it("prefers the standard constructor and falls back to the webkit one", () => {
    expect(speechRecognition()).toBe(FakeSpeech);
    class Standard {}
    (window as unknown as Record<string, unknown>).SpeechRecognition = Standard;
    expect(speechRecognition()).toBe(Standard);
  });

  it("is null when the browser has neither", () => {
    uninstall();
    expect(speechRecognition()).toBeNull();
  });
});

describe("useDictation", () => {
  it("reports no support when the browser has no speech recognition", () => {
    uninstall();
    const { result } = renderHook(() => useDictation(vi.fn()));
    expect(result.current.supported).toBe(false);
    act(() => result.current.start());
    expect(result.current.listening).toBe(false);
  });

  it("listens continuously in the browser's language", () => {
    const { result } = renderHook(() => useDictation(vi.fn()));
    expect(result.current.supported).toBe(true);
    act(() => result.current.start());
    const speech = FakeSpeech.latest();
    expect(speech.started).toBe(true);
    expect(speech.continuous).toBe(true);
    expect(speech.interimResults).toBe(true);
    expect(speech.lang).toBe(navigator.language || "en-US");
    expect(result.current.listening).toBe(true);
  });

  it("delivers final phrases and only shows interim words", () => {
    const onText = vi.fn();
    const { result } = renderHook(() => useDictation(onText));
    act(() => result.current.start());
    act(() => FakeSpeech.latest().say(["a cache keeps", false]));
    expect(onText).not.toHaveBeenCalled();
    expect(result.current.interim).toBe("a cache keeps");
    act(() =>
      FakeSpeech.latest().say(
        [" a cache keeps recent data ", true],
        ["close to", false],
      ),
    );
    expect(onText).toHaveBeenCalledWith("a cache keeps recent data");
    expect(result.current.interim).toBe("close to");
  });

  it("ignores empty final results", () => {
    const onText = vi.fn();
    const { result } = renderHook(() => useDictation(onText));
    act(() => result.current.start());
    act(() => FakeSpeech.latest().say(["   ", true]));
    expect(onText).not.toHaveBeenCalled();
  });

  it("uses the latest callback without restarting", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { result, rerender } = renderHook(({ cb }) => useDictation(cb), {
      initialProps: { cb: first },
    });
    act(() => result.current.start());
    rerender({ cb: second });
    act(() => FakeSpeech.latest().say(["hello", true]));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith("hello");
    expect(FakeSpeech.instances).toHaveLength(1);
  });

  it("stops on request and clears interim words", () => {
    const { result } = renderHook(() => useDictation(vi.fn()));
    act(() => result.current.start());
    act(() => FakeSpeech.latest().say(["half a", false]));
    act(() => result.current.stop());
    expect(FakeSpeech.latest().stopped).toBe(true);
    expect(result.current.listening).toBe(false);
    expect(result.current.interim).toBe("");
  });

  it("does not start twice while listening", () => {
    const { result } = renderHook(() => useDictation(vi.fn()));
    act(() => result.current.start());
    act(() => result.current.start());
    expect(FakeSpeech.instances).toHaveLength(1);
  });

  it("can listen again after it ends", () => {
    const { result } = renderHook(() => useDictation(vi.fn()));
    act(() => result.current.start());
    act(() => FakeSpeech.latest().end());
    expect(result.current.listening).toBe(false);
    act(() => result.current.start());
    expect(FakeSpeech.instances).toHaveLength(2);
    expect(result.current.listening).toBe(true);
  });

  it("shows a plain message when the microphone is blocked, and clears it on retry", () => {
    const { result } = renderHook(() => useDictation(vi.fn()));
    act(() => result.current.start());
    act(() => FakeSpeech.latest().fail("not-allowed"));
    expect(result.current.listening).toBe(false);
    expect(result.current.error).toContain("Microphone access is blocked");
    act(() => result.current.start());
    expect(result.current.error).toBe("");
  });

  it("stays quiet when recognition is aborted", () => {
    const { result } = renderHook(() => useDictation(vi.fn()));
    act(() => result.current.start());
    act(() => FakeSpeech.latest().fail("aborted"));
    expect(result.current.error).toBe("");
  });

  it("reports a start that the browser refuses", () => {
    FakeSpeech.failStart = true;
    const { result } = renderHook(() => useDictation(vi.fn()));
    act(() => result.current.start());
    expect(result.current.listening).toBe(false);
    expect(result.current.error).toContain("stopped unexpectedly");
    FakeSpeech.failStart = false;
    act(() => result.current.start());
    expect(result.current.listening).toBe(true);
  });

  it("turns the microphone off when the screen goes away", () => {
    const onText = vi.fn();
    const { result, unmount } = renderHook(() => useDictation(onText));
    act(() => result.current.start());
    const speech = FakeSpeech.latest();
    unmount();
    expect(speech.aborted).toBe(true);
    speech.say(["too late", true]);
    expect(onText).not.toHaveBeenCalled();
  });
});
