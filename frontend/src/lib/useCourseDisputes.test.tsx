// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type Explanation } from "./api";
import { useCourseDisputes, type DisputeOrigin } from "./useCourseDisputes";

const origin: DisputeOrigin = {
  courseId: 1,
  mapId: 5,
  explanationId: 7,
  flagId: 11,
};
const explanation: Explanation = {
  id: 7,
  course_id: 1,
  map_id: 5,
  topic: ["n1"],
  created_at: "2026-12-02",
  text: "Private explanation",
  unjudged: [],
  changed_count: 0,
  counts: {
    correct: 0,
    incorrect: 0,
    missing: 0,
    not_covered: 0,
    unjudged: 0,
    disputed: 1,
  },
  flags: [
    {
      id: 11,
      node_id: "n1",
      label: "Cache",
      status: "incorrect",
      reason: "Original",
      confidence: 1,
      student_quote: null,
      citation: null,
      disputed: true,
    },
  ],
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup() {
  const callbacks = {
    onStart: vi.fn().mockReturnValue(4),
    onSaved: vi.fn(),
    onSettled: vi.fn(),
    onSessionExpired: vi.fn(),
    onRecover: vi.fn().mockResolvedValue(true),
  };
  return { ...renderHook(() => useCourseDisputes(callbacks)), ...callbacks };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Workspace dispute writes", () => {
  it("serializes flags in one explanation and settles its origin after navigation", async () => {
    const pending = deferred<Explanation>();
    const post = vi.spyOn(api, "disputeFlag").mockReturnValue(pending.promise);
    const hook = setup();
    let write!: Promise<void>;
    act(() => {
      write = hook.result.current.dispute(origin);
    });
    hook.rerender(); // Workspace survives step/course changes.
    await act(() => hook.result.current.dispute({ ...origin, flagId: 12 }));
    expect(post).toHaveBeenCalledTimes(1);
    expect(hook.result.current.state(7)?.pending).toBe(true);
    await act(async () => {
      pending.resolve(explanation);
      await write;
    });
    expect(hook.onSaved).toHaveBeenCalledExactlyOnceWith(
      origin,
      explanation,
      4,
    );
    expect(hook.onSettled).toHaveBeenCalledExactlyOnceWith(origin, true);
    expect(hook.result.current.state(7)).toMatchObject({
      pending: false,
      message: "Dispute saved.",
    });
  });

  it.each([0, 503, 404])(
    "requires GET recovery after status %s, never repeats the write",
    async (status) => {
      const post = vi
        .spyOn(api, "disputeFlag")
        .mockRejectedValue(new ApiError("private server text", status));
      const hook = setup();
      await act(() => hook.result.current.dispute(origin));
      expect(hook.result.current.state(7)).toMatchObject({
        recoveryRequired: true,
        pending: false,
      });
      expect(hook.result.current.state(7)?.error).not.toContain("private");
      expect(hook.onSettled).toHaveBeenCalledExactlyOnceWith(origin, false);
      await act(() => hook.result.current.dispute(origin));
      expect(post).toHaveBeenCalledTimes(1);
      hook.onRecover.mockResolvedValueOnce(false);
      await act(() => hook.result.current.refresh(7));
      expect(hook.result.current.state(7)?.recoveryRequired).toBe(true);
      await act(() => hook.result.current.refresh(7));
      expect(hook.result.current.state(7)?.recoveryRequired).toBe(false);
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects mismatched successful responses as uncertain writes", async () => {
    vi.spyOn(api, "disputeFlag").mockResolvedValue({
      ...explanation,
      map_id: 99,
    });
    const hook = setup();
    await act(() => hook.result.current.dispute(origin));
    expect(hook.onSaved).not.toHaveBeenCalled();
    expect(hook.onSettled).toHaveBeenCalledExactlyOnceWith(origin, false);
  });

  it.each(["course", "map", "unmount"])(
    "cannot resurrect a cleared %s or expire a later account",
    async (kind) => {
      const pending = deferred<Explanation>();
      const post = vi
        .spyOn(api, "disputeFlag")
        .mockReturnValue(pending.promise);
      const hook = setup();
      let write!: Promise<void>;
      act(() => {
        write = hook.result.current.dispute(origin);
      });
      act(() => {
        if (kind === "course") hook.result.current.clearCourse(1);
        else if (kind === "map") hook.result.current.clearMap(1, 5);
        else hook.unmount();
      });
      expect(post.mock.calls[0][1]?.aborted).toBe(true);
      await act(async () => {
        pending.reject(new ApiError("Expired", 401));
        await write;
      });
      expect(hook.onSaved).not.toHaveBeenCalled();
      expect(hook.onSettled).not.toHaveBeenCalled();
      expect(hook.onSessionExpired).not.toHaveBeenCalled();
    },
  );

  it("aborts every pending dispute and clears metadata on session expiry", async () => {
    const first = deferred<Explanation>(),
      second = deferred<Explanation>();
    const post = vi
      .spyOn(api, "disputeFlag")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const hook = setup();
    let one!: Promise<void>, two!: Promise<void>;
    act(() => {
      one = hook.result.current.dispute(origin);
      two = hook.result.current.dispute({
        courseId: 2,
        mapId: 9,
        explanationId: 8,
        flagId: 13,
      });
    });
    await act(async () => {
      first.reject(new ApiError("Expired", 401));
      await one;
    });
    expect(post.mock.calls[1][1]?.aborted).toBe(true);
    expect(hook.result.current.state(7)).toBeUndefined();
    expect(hook.result.current.state(8)).toBeUndefined();
    await act(async () => {
      second.resolve({ ...explanation, id: 8 });
      await two;
    });
    expect(hook.onSessionExpired).toHaveBeenCalledTimes(1);
    expect(hook.onSettled).not.toHaveBeenCalled();
  });
});
