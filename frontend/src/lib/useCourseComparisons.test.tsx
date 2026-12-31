// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type Explanation } from "./api";
import { useCourseComparisons } from "./useCourseComparisons";
import { useCourseResults } from "./useCourseResults";

const explanation: Explanation = {
  id: 7,
  course_id: 1,
  map_id: 5,
  topic: ["n1"],
  created_at: "2026-12-02T10:00:00Z",
  text: "A cache stores copies of recently accessed data.",
  counts: { correct: 0, incorrect: 1, missing: 0, not_covered: 0, disputed: 0, unjudged: 1 },
  unjudged: ["n2"],
  changed_count: 0,
  flags: [
    {
      id: 11,
      node_id: "n1",
      label: "Cache",
      status: "incorrect",
      reason: "This statement needs another look.",
      citation: {
        passage_id: "p1",
        location: "notes.txt",
        quote: "A cache stores copies.",
      },
      student_quote: "recently accessed data",
      confidence: 1,
      disputed: false,
    },
  ],
};

function deferred() {
  let resolve!: (value: Explanation) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Explanation>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function setup() {
  const onSettled = vi.fn();
  const onSessionExpired = vi.fn();
  const hook = renderHook(
    ({ courseId }: { courseId: number | null }) =>
      useCourseComparisons({ courseId, onSettled, onSessionExpired }),
    { initialProps: { courseId: 1 as number | null } },
  );
  return { ...hook, onSettled, onSessionExpired };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Workspace-owned comparison writes", () => {
  it("locks each originating course across switches while allowing another course to compare", async () => {
    const first = deferred(),
      second = deferred();
    const create = vi
      .spyOn(api, "createExplanation")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result, rerender, onSettled } = setup();
    let firstWrite!: Promise<Explanation | null>;
    act(() => {
      firstWrite = result.current.create(1, 5, ["n1"], explanation.text);
    });
    expect(result.current.pending).toBe(true);
    await act(async () =>
      expect(
        await result.current.create(1, 6, ["n2"], "Another draft"),
      ).toBeNull(),
    );
    rerender({ courseId: 2 });
    expect(result.current.pending).toBe(false);
    expect(create.mock.calls[0][3]?.aborted).toBe(false);
    let secondWrite!: Promise<Explanation | null>;
    act(() => {
      secondWrite = result.current.create(
        2,
        8,
        ["n1"],
        "A second course's explanation.",
      );
    });
    expect(result.current.pending).toBe(true);
    rerender({ courseId: 1 });
    expect(result.current.pending).toBe(true);
    await act(async () =>
      expect(
        await result.current.create(1, 5, ["n1"], explanation.text),
      ).toBeNull(),
    );
    expect(create).toHaveBeenCalledTimes(2);
    rerender({ courseId: 2 });
    await act(async () => {
      first.resolve(explanation);
      expect(await firstWrite).toEqual(explanation);
    });
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(1);
    expect(result.current.pending).toBe(true);
    const other = { ...explanation, id: 8, map_id: 8, course_id: 2 };
    await act(async () => {
      second.resolve(other);
      expect(await secondWrite).toEqual(other);
    });
    expect(result.current.pending).toBe(false);
    expect(onSettled.mock.calls).toEqual([[1], [2]]);
  });

  it("reports success to its course without rewriting a saved historical comparison", async () => {
    const received = structuredClone(explanation);
    const snapshot = structuredClone(received);
    const followUp = { question: "Which data?", answer: "Copies from memory." };
    const create = vi
      .spyOn(api, "createExplanation")
      .mockResolvedValue(received);
    const get = vi.spyOn(api, "getExplanation");
    const onSettled = vi.fn();
    const { result } = renderHook(() => ({
      comparisons: useCourseComparisons({
        courseId: 1,
        onSettled,
        onSessionExpired: vi.fn(),
      }),
      history: useCourseResults(1, vi.fn()),
    }));
    const historical = {
      ...explanation,
      id: 6,
      text: "The original historical explanation.",
    };
    act(() => result.current.history.save(historical));
    await act(async () => {
      expect(
        await result.current.comparisons.create(
          1,
          5,
          ["n1"],
          explanation.text,
          followUp,
        ),
      ).toEqual(received);
    });
    expect(create).toHaveBeenCalledExactlyOnceWith(
      5,
      ["n1"],
      explanation.text,
      expect.any(AbortSignal),
      followUp,
    );
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(1);
    expect(result.current.history.entry?.data).toEqual(historical);
    expect(received).toEqual(snapshot);
    expect(get).not.toHaveBeenCalled();
    expect(result.current.comparisons.pending).toBe(false);
  });

  it.each([0, 422, 503])(
    "settles a %s failure on its original course without automatically repeating the POST",
    async (status) => {
      const pending = deferred();
      const failure = new ApiError("Synthetic failure", status);
      const create = vi
        .spyOn(api, "createExplanation")
        .mockReturnValue(pending.promise);
      const { result, rerender, onSettled, onSessionExpired } = setup();
      let write!: Promise<Explanation | null>;
      act(() => {
        write = result.current.create(1, 5, ["n1"], explanation.text);
      });
      const caught = write.catch((error: unknown) => error);
      rerender({ courseId: 2 });
      await act(async () => {
        pending.reject(failure);
        expect(await caught).toBe(failure);
      });
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(1);
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);
      rerender({ courseId: 1 });
      expect(result.current.pending).toBe(false);
    },
  );

  it.each([
    ["map", "success"],
    ["map", "expired"],
    ["course", "success"],
    ["course", "expired"],
  ])(
    "aborts a cleared %s and rejects its late %s reply without disturbing a replacement write",
    async (kind, outcome) => {
      const first = deferred(),
        second = deferred();
      const create = vi
        .spyOn(api, "createExplanation")
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const { result, onSettled, onSessionExpired } = setup();
      let oldWrite!: Promise<Explanation | null>;
      act(() => {
        oldWrite = result.current.create(1, 5, ["n1"], explanation.text);
      });
      act(() => result.current.clearMap(1, 99));
      expect(create.mock.calls[0][3]?.aborted).toBe(false);
      expect(result.current.pending).toBe(true);
      act(() =>
        kind === "map"
          ? result.current.clearMap(1, 5)
          : result.current.clearCourse(1),
      );
      expect(create.mock.calls[0][3]?.aborted).toBe(true);
      expect(result.current.pending).toBe(false);
      let nextWrite!: Promise<Explanation | null>;
      act(() => {
        nextWrite = result.current.create(1, 6, ["n1"], "A new comparison.");
      });
      await act(async () => {
        if (outcome === "success") first.resolve(explanation);
        else first.reject(new ApiError("Expired", 401));
        expect(await oldWrite).toBeNull();
      });
      expect(result.current.pending).toBe(true);
      expect(onSettled).not.toHaveBeenCalled();
      expect(onSessionExpired).not.toHaveBeenCalled();
      const next = { ...explanation, id: 9, map_id: 6 };
      await act(async () => {
        second.resolve(next);
        expect(await nextWrite).toEqual(next);
      });
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(1);
      expect(result.current.pending).toBe(false);
    },
  );

  it.each(["success", "expired"])(
    "ignores a late %s reply after unmount/sign-out",
    async (outcome) => {
      const pending = deferred();
      const create = vi
        .spyOn(api, "createExplanation")
        .mockReturnValue(pending.promise);
      const { result, unmount, onSettled, onSessionExpired } = setup();
      let write!: Promise<Explanation | null>;
      act(() => {
        write = result.current.create(1, 5, ["n1"], explanation.text);
      });
      const obsoleteCreate = result.current.create;
      unmount();
      expect(create.mock.calls[0][3]?.aborted).toBe(true);
      await act(async () => {
        if (outcome === "success") pending.resolve(explanation);
        else pending.reject(new ApiError("Expired", 401));
        expect(await write).toBeNull();
        expect(await obsoleteCreate(1, 5, ["n1"], explanation.text)).toBeNull();
      });
      expect(onSettled).not.toHaveBeenCalled();
      expect(onSessionExpired).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);
    },
  );

  it("expires the current session once and aborts other pending writes on a valid 401", async () => {
    const first = deferred(),
      second = deferred();
    const create = vi
      .spyOn(api, "createExplanation")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result, rerender, onSettled, onSessionExpired } = setup();
    let firstWrite!: Promise<Explanation | null>,
      secondWrite!: Promise<Explanation | null>;
    act(() => {
      firstWrite = result.current.create(1, 5, ["n1"], explanation.text);
    });
    rerender({ courseId: 2 });
    act(() => {
      secondWrite = result.current.create(2, 8, ["n1"], "Another course.");
    });
    await act(async () => {
      first.reject(new ApiError("Expired", 401));
      expect(await firstWrite).toBeNull();
    });
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[1][3]?.aborted).toBe(true);
    expect(result.current.pending).toBe(false);
    await act(async () => {
      second.resolve({ ...explanation, course_id: 2, map_id: 8 });
      expect(await secondWrite).toBeNull();
    });
    expect(onSettled).not.toHaveBeenCalled();
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });
});
