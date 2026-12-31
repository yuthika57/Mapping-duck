// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type ConceptMap, type Passage } from "./api";
import { useCourseMaps } from "./useCourseMaps";

const passage: Passage = {
  id: "p1",
  document_id: 1,
  unit: null,
  location: "notes.txt",
  text: "A cache stores copies of frequently used data.",
};

function map(id = 5, courseId = 1): ConceptMap {
  return {
    id,
    course_id: courseId,
    created_at: "2026-11-29T10:00:00",
    node_count: 2,
    edge_count: 0,
    stale: false,
    removed_count: 0,
    nodes: ["n1", "n2"].map((key) => ({
      id: key,
      label: key,
      summary: "A concept",
      confidence: 1,
      check_this: false,
      citations: [{ passage_id: passage.id, location: passage.location, quote: passage.text }],
    })),
    edges: [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(initialCourse = 1) {
  const expired = vi.fn();
  const hook = renderHook(
    ({ courseId }) => useCourseMaps({ courseId, onSessionExpired: expired }),
    { initialProps: { courseId: initialCourse } },
  );
  return { ...hook, expired };
}

beforeEach(() => {
  vi.spyOn(api, "listMaps").mockImplementation(async (id) => [map(id * 5, id)]);
  vi.spyOn(api, "listPassages").mockResolvedValue([passage]);
  vi.spyOn(api, "getMap").mockImplementation(async (id) => map(id, Math.ceil(id / 5)));
  vi.spyOn(api, "buildMap").mockResolvedValue(map(6));
  vi.spyOn(api, "deleteMap").mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("course map lifecycle", () => {
  it("loads the newest saved map with passages without making a model call", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    expect(result.current.hasPassages).toBe(true);
    expect(result.current.initialized).toBe(true);
    expect(api.buildMap).not.toHaveBeenCalled();
  });

  it("distinguishes no passages from passages with no saved map and from failed loading", async () => {
    vi.mocked(api.listMaps).mockResolvedValue([]);
    vi.mocked(api.listPassages).mockResolvedValue([]);
    const { result } = setup();
    await waitFor(() => expect(result.current.initialized).toBe(true));
    expect(result.current.hasPassages).toBe(false);
    expect(result.current.map).toBeNull();
    vi.mocked(api.listPassages).mockResolvedValue([passage]);
    await act(() => result.current.refresh());
    expect(result.current.hasPassages).toBe(true);
    expect(result.current.map).toBeNull();
    vi.mocked(api.listMaps).mockRejectedValue(new ApiError("Offline", 0));
    await act(() => result.current.refresh());
    expect(result.current.error).toBe("Offline");
  });

  it("clears map-specific topic on version changes and keeps courses separate", async () => {
    vi.mocked(api.listMaps).mockImplementation(async (id) => id === 1 ? [map(5), map(4)] : [map(10, 2)]);
    const { result, rerender } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    act(() => result.current.setTopic(["n2", "invalid", "n2"]));
    expect(result.current.topic).toEqual(["n2"]);
    act(() => result.current.selectMap(4));
    expect(result.current.topic).toEqual([]);
    expect(result.current.map).toBeNull();
    await waitFor(() => expect(result.current.map?.id).toBe(4));
    act(() => result.current.setTopic(["n1"]));
    rerender({ courseId: 2 });
    await waitFor(() => expect(result.current.map?.course_id).toBe(2));
    expect(result.current.topic).toEqual([]);
    rerender({ courseId: 1 });
    expect(result.current.map?.id).toBe(4);
    expect(result.current.topic).toEqual(["n1"]);
  });

  it("limits handoff to 30 distinct node keys in the selected map", async () => {
    const large = map();
    large.nodes = Array.from({ length: 35 }, (_, i) => ({ ...large.nodes[0], id: `n${i}` }));
    vi.mocked(api.getMap).mockResolvedValue(large);
    const { result } = setup();
    await waitFor(() => expect(result.current.map).toEqual(large));
    act(() => result.current.setTopic(["bad", ...large.nodes.map((node) => node.id), "n1"]));
    expect(result.current.topic).toEqual(large.nodes.slice(0, 30).map((node) => node.id));
  });

  it("deletes only the requested version and loads the next saved map", async () => {
    vi.mocked(api.listMaps).mockResolvedValue([map(5), map(4)]);
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    act(() => result.current.setTopic(["n1"]));
    vi.mocked(api.listMaps).mockResolvedValue([map(4)]);
    await act(() => result.current.deleteMap(5));
    expect(api.deleteMap).toHaveBeenCalledWith(5, expect.any(AbortSignal));
    expect(result.current.map?.id).toBe(4);
    expect(result.current.topic).toEqual([]);
    expect(result.current.revision).toBe(1);
  });

  it("stops displaying a cached map when the server says it was deleted", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    vi.mocked(api.getMap).mockRejectedValueOnce(new ApiError("Not found", 404));
    await act(() => result.current.refresh());
    expect(result.current.map).toBeNull();
    expect(result.current.error).toContain("no longer available");
    vi.mocked(api.listMaps).mockResolvedValue([]);
    await act(() => result.current.refresh());
    expect(result.current.selectedId).toBeNull();
    expect(result.current.error).toBe("");
  });
});

describe("source invalidation and obsolete operations", () => {
  it("suppresses cached evidence immediately and ignores delayed pre-deletion reads", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    const old = deferred<ConceptMap>();
    const fresh = deferred<ConceptMap>();
    vi.mocked(api.getMap).mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    let pending!: Promise<void>;
    act(() => { pending = result.current.refresh(); });
    await waitFor(() => expect(api.getMap).toHaveBeenCalledTimes(2));
    act(() => result.current.invalidateCourse(1, true));
    expect(result.current.map).toBeNull();
    expect(result.current.revision).toBe(1);
    await waitFor(() => expect(api.getMap).toHaveBeenCalledTimes(3));
    await act(async () => { old.resolve(map()); await pending; });
    expect(result.current.map).toBeNull();
    const cleaned = { ...map(), stale: true, nodes: map().nodes.map((node) => ({ ...node, citations: [] })) };
    await act(async () => fresh.resolve(cleaned));
    await waitFor(() => expect(result.current.map).toEqual(cleaned));
  });

  it("keeps evidence unavailable after a failed deletion refresh until a successful Retry", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    vi.mocked(api.getMap).mockRejectedValueOnce(new ApiError("Could not refresh", 503));
    act(() => result.current.invalidateCourse(1, true));
    await waitFor(() => expect(result.current.error).toBe("Could not refresh"));
    expect(result.current.map).toBeNull();
    const clean = { ...map(), nodes: map().nodes.map((node) => ({ ...node, citations: [] })) };
    vi.mocked(api.getMap).mockResolvedValue(clean);
    await act(() => result.current.refresh());
    expect(result.current.map).toEqual(clean);
    expect(result.current.error).toBe("");
    expect(api.buildMap).not.toHaveBeenCalled();
  });

  it("evicts inactive map details and refetches them before their next display", async () => {
    const { result, rerender } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    rerender({ courseId: 2 });
    await waitFor(() => expect(result.current.map?.id).toBe(10));
    act(() => result.current.invalidateCourse(1, true));
    expect(result.current.map?.id).toBe(10);
    const cleaned = { ...map(), nodes: map().nodes.map((node) => ({ ...node, citations: [] })) };
    vi.mocked(api.getMap).mockResolvedValue(cleaned);
    rerender({ courseId: 1 });
    expect(result.current.map).toBeNull();
    await waitFor(() => expect(result.current.map).toEqual(cleaned));
  });

  it("cannot restore evidence from a build that started before source deletion", async () => {
    const buildReply = deferred<ConceptMap>();
    vi.mocked(api.buildMap).mockReturnValue(buildReply.promise);
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    let pending!: Promise<ConceptMap | null>;
    act(() => { pending = result.current.build(); });
    const cleaned = { ...map(), nodes: map().nodes.map((node) => ({ ...node, citations: [] })) };
    vi.mocked(api.getMap).mockResolvedValue(cleaned);
    act(() => result.current.invalidateCourse(1, true));
    await waitFor(() => expect(result.current.map).toEqual(cleaned));
    await act(async () => { buildReply.resolve(map(6)); expect(await pending).toBeNull(); });
    expect(result.current.map).toEqual(cleaned);
    expect(result.current.building).toBe(false);
  });

  it("ignores late 401s from an obsolete course read", async () => {
    const old = deferred<ConceptMap>();
    vi.mocked(api.getMap).mockReturnValueOnce(old.promise);
    const { result, rerender, expired } = setup();
    await waitFor(() => expect(api.getMap).toHaveBeenCalledTimes(1));
    rerender({ courseId: 2 });
    await waitFor(() => expect(result.current.map?.id).toBe(10));
    await act(async () => old.reject(new ApiError("Expired", 401)));
    expect(expired).not.toHaveBeenCalled();
    expect(result.current.map?.id).toBe(10);
  });

  it("does not let a late build navigate or replace the newly selected course", async () => {
    const reply = deferred<ConceptMap>();
    vi.mocked(api.buildMap).mockReturnValue(reply.promise);
    const { result, rerender } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    let pending!: Promise<ConceptMap | null>;
    act(() => { pending = result.current.build(); });
    rerender({ courseId: 2 });
    await waitFor(() => expect(result.current.map?.id).toBe(10));
    await act(async () => { reply.resolve(map(6)); expect(await pending).toBeNull(); });
    expect(result.current.map?.id).toBe(10);
    rerender({ courseId: 1 });
    expect(result.current.map?.id).toBe(6);
  });

  it("does not resurrect a deleted course or react to errors after sign-out", async () => {
    const reply = deferred<ConceptMap>();
    vi.mocked(api.buildMap).mockReturnValue(reply.promise);
    const { result, expired, unmount } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    let pending!: Promise<ConceptMap | null>;
    act(() => { pending = result.current.build(); });
    act(() => result.current.clearCourse(1));
    expect(result.current.map).toBeNull();
    await act(async () => { reply.resolve(map(6)); expect(await pending).toBeNull(); });
    expect(result.current.map).toBeNull();
    unmount();
    expect(expired).not.toHaveBeenCalled();
  });

  it("ignores inactive-course mutation errors without signing out the active course", async () => {
    const reply = deferred<ConceptMap>();
    vi.mocked(api.buildMap).mockReturnValue(reply.promise);
    const { result, rerender, expired } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    let pending!: Promise<ConceptMap | null>;
    act(() => { pending = result.current.build(); });
    rerender({ courseId: 2 });
    await waitFor(() => expect(result.current.map?.id).toBe(10));
    await act(async () => { reply.reject(new ApiError("Expired", 401)); await pending; });
    expect(expired).not.toHaveBeenCalled();
    expect(result.current.map?.id).toBe(10);
  });

  it("notifies comparison invalidation immediately after map deletion, before refresh finishes", async () => {
    const deleted = vi.fn();
    const refreshed = deferred<ConceptMap[]>();
    const { result } = renderHook(() => useCourseMaps({ courseId: 1, onSessionExpired: vi.fn(), onMapDeleted: deleted }));
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    vi.mocked(api.listMaps).mockReturnValueOnce(refreshed.promise);
    let pending!: Promise<boolean>;
    act(() => { pending = result.current.deleteMap(5); });
    await waitFor(() => expect(deleted).toHaveBeenCalledWith(1, 5));
    expect(result.current.map).toBeNull();
    expect(result.current.loading).toBe(true);
    await act(async () => { refreshed.resolve([]); await pending; });
  });

  it("aborts mutations on sign-out and ignores even an abort-ignoring late 401", async () => {
    const reply = deferred<ConceptMap>();
    vi.mocked(api.buildMap).mockReturnValue(reply.promise);
    const { result, expired, unmount } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    let pending!: Promise<ConceptMap | null>;
    act(() => { pending = result.current.build(); });
    const signal = vi.mocked(api.buildMap).mock.calls[0][1];
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => { reply.reject(new ApiError("Expired", 401)); await pending; });
    expect(expired).not.toHaveBeenCalled();
  });
});

describe("build recovery", () => {
  it.each(["reload", "lost build reply"])("invalidates learning progress when %s discovers a new newest map", async (operation) => {
    const changed = vi.fn();
    const { result } = renderHook(() => useCourseMaps({
      courseId: 1, onSessionExpired: vi.fn(), onMapBuilt: changed,
    }));
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    expect(changed).not.toHaveBeenCalled();
    vi.mocked(api.listMaps).mockResolvedValue([map(6), map(5)]);
    if (operation === "lost build reply") {
      vi.mocked(api.buildMap).mockRejectedValue(new ApiError("Timed out", 0));
      await act(() => result.current.build());
      expect(api.buildMap).toHaveBeenCalledTimes(1);
    } else {
      await act(() => result.current.refresh());
      expect(api.buildMap).not.toHaveBeenCalled();
    }
    expect(changed).toHaveBeenCalledExactlyOnceWith(1);
    expect(result.current.map?.id).toBe(5);
    expect(result.current.summaries[0].id).toBe(6);
    await act(() => result.current.refresh());
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("notifies progress once for a successful build and its follow-up refresh", async () => {
    const changed = vi.fn();
    const { result } = renderHook(() => useCourseMaps({
      courseId: 1, onSessionExpired: vi.fn(), onMapBuilt: changed,
    }));
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    vi.mocked(api.listMaps).mockResolvedValue([map(6), map(5)]);
    await act(() => result.current.build());
    expect(result.current.map?.id).toBe(6);
    expect(changed).toHaveBeenCalledExactlyOnceWith(1);
  });

  it.each([
    [413, "too large"],
    [422, "Safe server message"],
    [502, "couldn’t build a usable map"],
    [503, "unavailable right now"],
  ])("retains the selected map after a %s build failure", async (status, message) => {
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    vi.mocked(api.buildMap).mockRejectedValue(new ApiError("Safe server message", status));
    await act(() => result.current.build());
    expect(result.current.map?.id).toBe(5);
    expect(result.current.error).toContain(message);
    expect(result.current.building).toBe(false);
  });

  it("prevents duplicate builds and refreshes maps after a lost reply without retrying POST", async () => {
    const reply = deferred<ConceptMap>();
    vi.mocked(api.buildMap).mockReturnValue(reply.promise);
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    let pending!: Promise<ConceptMap | null>;
    act(() => { pending = result.current.build(); });
    await act(() => result.current.build());
    expect(api.buildMap).toHaveBeenCalledTimes(1);
    vi.mocked(api.listMaps).mockResolvedValue([map(6), map(5)]);
    await act(async () => { reply.reject(new ApiError("Timed out", 0)); await pending; });
    expect(api.buildMap).toHaveBeenCalledTimes(1);
    expect(result.current.summaries.map((item) => item.id)).toEqual([6, 5]);
    expect(result.current.map?.id).toBe(5);
    expect(result.current.error).toContain("couldn’t confirm");
    expect(result.current.recoveryRequired).toBe(false);
  });

  it("blocks another build while timeout recovery cannot refresh the saved map list", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    vi.mocked(api.buildMap).mockRejectedValue(new ApiError("Timed out", 0));
    vi.mocked(api.listMaps).mockRejectedValue(new ApiError("Offline", 0));
    await act(() => result.current.build());
    expect(result.current.recoveryRequired).toBe(true);
    await act(() => result.current.build());
    expect(api.buildMap).toHaveBeenCalledTimes(1);
  });

  it("refreshes staleness when materials changed while a build was running", async () => {
    const reply = deferred<ConceptMap>();
    vi.mocked(api.buildMap).mockReturnValue(reply.promise);
    const { result } = setup();
    await waitFor(() => expect(result.current.map?.id).toBe(5));
    let pending!: Promise<ConceptMap | null>;
    act(() => { pending = result.current.build(); });
    act(() => result.current.invalidateCourse(1, false));
    await waitFor(() => expect(result.current.loading).toBe(false));
    vi.mocked(api.listMaps).mockResolvedValue([map(6), map(5)]);
    vi.mocked(api.getMap).mockImplementation(async (id) => ({ ...map(id), stale: true }));
    await act(async () => { reply.resolve(map(6)); await pending; });
    expect(api.getMap).toHaveBeenCalledWith(6, expect.any(AbortSignal));
    expect(result.current.map?.id).toBe(6);
    expect(result.current.map?.stale).toBe(true);
  });
});
