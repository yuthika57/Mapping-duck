// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type Explanation } from "./api";
import {
  clearSavedComparisons,
  rememberComparisonCourse,
  savedComparisonCourse,
  useCourseResults,
} from "./useCourseResults";

beforeEach(() => sessionStorage.clear());

const result: Explanation = {
  id: 7,
  map_id: 3,
  course_id: 1,
  topic: ["n1"],
  created_at: "2026-11-29",
  text: "A private draft is preserved.",
  changed_count: 0,
  unjudged: [],
  counts: {
    correct: 1,
    incorrect: 0,
    missing: 0,
    not_covered: 0,
    disputed: 0,
    unjudged: 0,
  },
  flags: [
    {
      id: 4,
      node_id: "n1",
      label: "Caching",
      status: "correct",
      reason: "Matches the notes.",
      student_quote: null,
      citation: {
        passage_id: "p1",
        location: "notes.txt",
        quote: "Deleted source quote.",
      },
      confidence: 1,
      disputed: false,
    },
  ],
};
const refreshed = {
  ...result,
  flags: result.flags.map((flag) => ({ ...flag, citation: null })),
};
const disputed = {
  ...result,
  counts: { ...result.counts, correct: 0, disputed: 1 },
  flags: result.flags.map((flag) => ({ ...flag, disputed: true })),
};
function deferred() {
  let resolve!: (value: Explanation) => void;
  const promise = new Promise<Explanation>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("dispute response reconciliation", () => {
  it("clears an unavailable historical result on GET 404 rather than trapping refresh", async () => {
    vi.spyOn(api, "getExplanation").mockRejectedValue(
      new ApiError("Missing", 404),
    );
    const hook = renderHook(() => useCourseResults(1, vi.fn()));
    act(() => hook.result.current.save(result));
    await act(() => hook.result.current.refresh(1));
    expect(hook.result.current.entry).toBeUndefined();
  });
  it("applies to the same result without a GET and cancels older reads", async () => {
    const pending = deferred();
    const get = vi
      .spyOn(api, "getExplanation")
      .mockReturnValue(pending.promise);
    const hook = renderHook(() => useCourseResults(1, vi.fn()));
    act(() => hook.result.current.save(result));
    act(() => hook.result.current.invalidateCourse(1));
    let revision!: number;
    act(() => {
      revision = hook.result.current.beginUpdate(1, 7);
    });
    act(() => hook.result.current.applyUpdate(disputed, revision));
    expect(get.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => pending.resolve(result));
    expect(hook.result.current.entry?.data).toEqual(disputed);
  });

  it("refetches after source deletion rather than restoring an old mutation quote", async () => {
    const read = deferred();
    const get = vi.spyOn(api, "getExplanation").mockReturnValue(read.promise);
    const hook = renderHook(() => useCourseResults(1, vi.fn()));
    act(() => hook.result.current.save(result));
    let revision!: number;
    act(() => {
      revision = hook.result.current.beginUpdate(1, 7);
    });
    act(() => hook.result.current.invalidateCourse(1));
    act(() => hook.result.current.applyUpdate(disputed, revision));
    expect(hook.result.current.entry?.data).toBeNull();
    expect(get.mock.calls[0][1]?.aborted).toBe(true);
    const safe = {
      ...disputed,
      flags: disputed.flags.map((flag) => ({ ...flag, citation: null })),
    };
    await act(async () => read.resolve(safe));
    expect(hook.result.current.entry?.data).toEqual(safe);
  });

  it("never replaces a newly selected explanation or resurrects a deleted map", () => {
    const hook = renderHook(() => useCourseResults(1, vi.fn()));
    act(() => hook.result.current.save(result));
    let revision!: number;
    act(() => {
      revision = hook.result.current.beginUpdate(1, 7);
    });
    const newer = { ...result, id: 8 };
    act(() => hook.result.current.save(newer));
    act(() => hook.result.current.applyUpdate(disputed, revision));
    expect(hook.result.current.entry?.data).toEqual(newer);
    act(() => hook.result.current.clearMap(1, 3));
    act(() => hook.result.current.applyUpdate(disputed, revision));
    expect(hook.result.current.entry).toBeUndefined();
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("historical comparison evidence", () => {
  it("opens the originating historical result with GET only and rejects its reply after map deletion", async () => {
    const first = deferred(),
      second = deferred();
    const get = vi
      .spyOn(api, "getExplanation")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const post = vi.spyOn(api, "createExplanation");
    const newer = { ...result, id: 8, map_id: 4, text: "A later comparison." };
    const { result: hook } = renderHook(() => useCourseResults(1, vi.fn()));
    act(() => hook.current.save(newer));
    act(() => hook.current.open(1, result.id, result.map_id));
    expect(hook.current.entry).toMatchObject({
      id: 7,
      mapId: 3,
      data: null,
      loading: true,
    });
    expect(get).toHaveBeenCalledWith(7, expect.any(AbortSignal));
    await act(async () => first.resolve(result));
    expect(hook.current.entry?.data).toEqual(result);
    act(() => hook.current.open(1, result.id, result.map_id));
    expect(get).toHaveBeenCalledTimes(1);

    act(() => hook.current.save(newer));
    act(() => hook.current.open(1, result.id, result.map_id));
    act(() => hook.current.clearMap(1, result.map_id));
    expect(get.mock.calls[1][1]?.aborted).toBe(true);
    await act(async () => second.resolve(result));
    expect(hook.current.entry).toBeUndefined();
    expect(get).toHaveBeenCalledTimes(2);
    expect(post).not.toHaveBeenCalled();
  });

  it("suppresses evidence immediately, keeps identity on refresh failure and retries only a GET", async () => {
    const get = vi
      .spyOn(api, "getExplanation")
      .mockRejectedValueOnce(new ApiError("Unavailable", 503))
      .mockResolvedValue(refreshed);
    const post = vi.spyOn(api, "createExplanation");
    const { result: hook } = renderHook(() => useCourseResults(1, vi.fn()));
    act(() => hook.current.save(result));
    act(() => hook.current.invalidateCourse(1));
    expect(hook.current.entry).toMatchObject({
      id: 7,
      mapId: 3,
      data: null,
      loading: true,
    });
    await waitFor(() => expect(hook.current.entry?.error).toBe("Unavailable"));
    expect(hook.current.entry?.data).toBeNull();
    await act(() => hook.current.refresh(1));
    expect(hook.current.entry?.data).toEqual(refreshed);
    expect(get).toHaveBeenCalledTimes(2);
    expect(post).not.toHaveBeenCalled();
  });

  it("ignores a delayed refresh started before the next source deletion", async () => {
    const first = deferred(),
      second = deferred();
    const get = vi
      .spyOn(api, "getExplanation")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result: hook } = renderHook(() => useCourseResults(1, vi.fn()));
    act(() => hook.current.save(result));
    act(() => hook.current.invalidateCourse(1));
    act(() => hook.current.invalidateCourse(1));
    expect(get.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => first.resolve(result));
    expect(hook.current.entry?.data).toBeNull();
    await act(async () => second.resolve(refreshed));
    expect(hook.current.entry?.data?.flags[0].citation).toBeNull();
  });

  it("evicts inactive course evidence and reloads before displaying it on return", async () => {
    const get = vi.spyOn(api, "getExplanation").mockResolvedValue(refreshed);
    const { result: hook, rerender } = renderHook(
      ({ id }) => useCourseResults(id, vi.fn()),
      { initialProps: { id: 1 } },
    );
    act(() => hook.current.save(result));
    rerender({ id: 2 });
    act(() => hook.current.invalidateCourse(1));
    expect(get).not.toHaveBeenCalled();
    rerender({ id: 1 });
    expect(hook.current.entry?.data).toBeNull();
    await waitFor(() => expect(hook.current.entry?.data).toEqual(refreshed));
  });

  it("cannot resurrect results or expire another session after map deletion or unmount", async () => {
    const pending = deferred();
    const expire = vi.fn();
    const get = vi
      .spyOn(api, "getExplanation")
      .mockReturnValue(pending.promise);
    const { result: hook, unmount } = renderHook(() =>
      useCourseResults(1, expire),
    );
    act(() => hook.current.save(result));
    act(() => hook.current.invalidateCourse(1));
    act(() => hook.current.clearMap(1, 3));
    expect(get.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => pending.resolve(result));
    expect(hook.current.entry).toBeUndefined();
    unmount();
    expect(expire).not.toHaveBeenCalled();
  });
});

describe("comparison identity across reloads", () => {
  const key = "mapping-duck-comparisons-v1:10";
  const stored = (
    comparison: unknown = { courseId: 1, explanationId: 7, mapId: 3 },
  ) => JSON.stringify({ selectedCourseId: 1, comparisons: [comparison] });

  it("stores only owner-scoped IDs and reloads fresh disputed flags through GET", async () => {
    const pending = deferred();
    const get = vi
      .spyOn(api, "getExplanation")
      .mockReturnValue(pending.promise);
    const post = vi.spyOn(api, "createExplanation");
    rememberComparisonCourse(10, 1);
    const first = renderHook(() => useCourseResults(1, vi.fn(), 10));
    act(() => first.result.current.save(result));
    expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual({
      selectedCourseId: 1,
      comparisons: [{ courseId: 1, explanationId: 7, mapId: 3 }],
    });
    expect(sessionStorage.getItem(key)).not.toMatch(
      /draft|Caching|quote|flags|text|reason|citation/,
    );
    first.unmount();
    const otherOwner = renderHook(() => useCourseResults(1, vi.fn(), 11));
    expect(otherOwner.result.current.entry).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    otherOwner.unmount();
    const restored = renderHook(() => useCourseResults(1, vi.fn(), 10));
    expect(restored.result.current.entry).toMatchObject({
      id: 7,
      mapId: 3,
      data: null,
      loading: true,
    });
    expect(get).toHaveBeenCalledWith(7, expect.any(AbortSignal));
    await act(async () => pending.resolve(disputed));
    expect(restored.result.current.entry?.data).toEqual(disputed);
    expect(post).not.toHaveBeenCalled();
    expect(savedComparisonCourse(10)).toBe(1);
  });

  it.each([
    ["malformed JSON", "{"],
    ["string ID", stored({ courseId: 1, explanationId: "7", mapId: 3 })],
    ["negative ID", stored({ courseId: -1, explanationId: 7, mapId: 3 })],
    ["fractional ID", stored({ courseId: 1, explanationId: 7, mapId: 3.5 })],
    [
      "unsafe ID",
      stored({
        courseId: 1,
        explanationId: Number.MAX_SAFE_INTEGER + 1,
        mapId: 3,
      }),
    ],
    [
      "extra student text",
      stored({ courseId: 1, explanationId: 7, mapId: 3, text: "private" }),
    ],
    [
      "invalid selected course",
      JSON.stringify({ selectedCourseId: 0, comparisons: [] }),
    ],
  ])("ignores %s without making a saved-comparison request", (_label, raw) => {
    sessionStorage.setItem(key, raw);
    const get = vi.spyOn(api, "getExplanation");
    const hook = renderHook(() => useCourseResults(1, vi.fn(), 10));
    expect(hook.result.current.entry).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(savedComparisonCourse(10)).toBeNull();
  });

  it("evicts persisted IDs after a missing owner GET and after local map deletion", async () => {
    sessionStorage.setItem(key, stored());
    vi.spyOn(api, "getExplanation").mockRejectedValue(
      new ApiError("Missing", 404),
    );
    const hook = renderHook(() => useCourseResults(1, vi.fn(), 10));
    await waitFor(() => expect(hook.result.current.entry).toBeUndefined());
    expect(JSON.parse(sessionStorage.getItem(key)!).comparisons).toEqual([]);
    act(() => hook.result.current.save(result));
    act(() => hook.result.current.clearMap(1, 3));
    expect(JSON.parse(sessionStorage.getItem(key)!).comparisons).toEqual([]);
  });

  it("keeps studying in memory when storage access is blocked", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const hook = renderHook(() => useCourseResults(1, vi.fn(), 10));
    act(() => hook.result.current.save(result));
    expect(hook.result.current.entry?.data).toEqual(result);
    expect(() => clearSavedComparisons(10)).not.toThrow();
  });

  it("clears just the requested owner or all comparison keys without deleting other settings", () => {
    rememberComparisonCourse(10, 1);
    rememberComparisonCourse(11, 2);
    sessionStorage.setItem("unrelated-setting", "keep");
    clearSavedComparisons(10);
    expect(savedComparisonCourse(10)).toBeNull();
    expect(savedComparisonCourse(11)).toBe(2);
    clearSavedComparisons();
    expect(savedComparisonCourse(11)).toBeNull();
    expect(sessionStorage.getItem("unrelated-setting")).toBe("keep");
  });
});
