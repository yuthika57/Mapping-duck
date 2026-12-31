import { useEffect, useRef, useState } from "react";
import { api, ApiError, errorMessage, type Explanation } from "./api";

type Entry = {
  id: number;
  mapId: number;
  data: Explanation | null;
  loading: boolean;
  error: string;
};

const STORAGE_PREFIX = "mapping-duck-comparisons-v1:";
type SavedIdentity = { courseId: number; explanationId: number; mapId: number };
type SavedSession = {
  selectedCourseId: number | null;
  comparisons: SavedIdentity[];
};
const positiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const emptySavedSession = (): SavedSession => ({
  selectedCourseId: null,
  comparisons: [],
});

/** Session storage contains identifiers only. Server GETs reauthorize and load
 * current content on reload; cached flags, sources and student text are never stored. */
function savedSession(userId: number): SavedSession {
  if (!positiveId(userId)) return emptySavedSession();
  try {
    const value: unknown = JSON.parse(
      sessionStorage.getItem(`${STORAGE_PREFIX}${userId}`) ?? "null",
    );
    if (!value || typeof value !== "object" || Array.isArray(value))
      return emptySavedSession();
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).length !== 2 ||
      !(
        record.selectedCourseId === null || positiveId(record.selectedCourseId)
      ) ||
      !Array.isArray(record.comparisons)
    )
      return emptySavedSession();
    const seen = new Set<number>();
    const comparisons: SavedIdentity[] = [];
    for (const value of record.comparisons) {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return emptySavedSession();
      const item = value as Record<string, unknown>;
      if (
        Object.keys(item).length !== 3 ||
        !positiveId(item.courseId) ||
        !positiveId(item.explanationId) ||
        !positiveId(item.mapId) ||
        seen.has(item.courseId)
      )
        return emptySavedSession();
      seen.add(item.courseId);
      comparisons.push({
        courseId: item.courseId,
        explanationId: item.explanationId,
        mapId: item.mapId,
      });
    }
    return { selectedCourseId: record.selectedCourseId, comparisons };
  } catch {
    return emptySavedSession();
  }
}

function persistSession(userId: number, value: SavedSession) {
  if (!positiveId(userId)) return;
  try {
    if (value.selectedCourseId === null && !value.comparisons.length)
      sessionStorage.removeItem(`${STORAGE_PREFIX}${userId}`);
    else
      sessionStorage.setItem(
        `${STORAGE_PREFIX}${userId}`,
        JSON.stringify(value),
      );
  } catch {
    // Blocked/full storage must not prevent an in-memory study session.
  }
}

export function savedComparisonCourse(userId: number) {
  return savedSession(userId).selectedCourseId;
}

export function rememberComparisonCourse(
  userId: number,
  courseId: number | null,
) {
  if (courseId !== null && !positiveId(courseId)) return;
  persistSession(userId, {
    ...savedSession(userId),
    selectedCourseId: courseId,
  });
}

export function clearSavedComparisons(userId?: number) {
  try {
    if (userId !== undefined) {
      if (positiveId(userId))
        sessionStorage.removeItem(`${STORAGE_PREFIX}${userId}`);
      return;
    }
    // An expired restored session may no longer reveal its owner ID.
    const keys = Array.from({ length: sessionStorage.length }, (_, index) =>
      sessionStorage.key(index),
    );
    for (const key of keys)
      if (key?.startsWith(STORAGE_PREFIX)) sessionStorage.removeItem(key);
  } catch {
    // Storage access can be disabled by the browser.
  }
}

function restoreEntries(userId?: number): Record<number, Entry> {
  if (userId === undefined) return {};
  return Object.fromEntries(
    savedSession(userId).comparisons.map(
      ({ courseId, explanationId, mapId }) => [
        courseId,
        { id: explanationId, mapId, data: null, loading: false, error: "" },
      ],
    ),
  );
}

/** Historical results keep their identity while obsolete source evidence is evicted. */
export function useCourseResults(
  courseId: number | null,
  onSessionExpired: () => void,
  /** Workspace is keyed by owner, so this identity stays fixed for its lifetime. */
  userId?: number,
) {
  const [entries, setEntries] = useState<Record<number, Entry>>(() =>
    restoreEntries(userId),
  );
  const current = useRef(entries);
  const revisions = useRef<Record<number, number>>({});
  const requests = useRef(new Map<number, AbortController>());
  const alive = useRef(true);
  const selected = useRef(courseId);
  selected.current = courseId;
  const expire = useRef(onSessionExpired);
  expire.current = onSessionExpired;

  function update(id: number, entry?: Entry) {
    if (!alive.current) return;
    const next = { ...current.current };
    if (entry) next[id] = entry;
    else delete next[id];
    current.current = next;
    if (userId !== undefined)
      persistSession(userId, {
        selectedCourseId: savedComparisonCourse(userId),
        comparisons: Object.entries(next)
          .filter(
            ([courseId, entry]) =>
              positiveId(Number(courseId)) &&
              positiveId(entry.id) &&
              positiveId(entry.mapId),
          )
          .map(([courseId, entry]) => ({
            courseId: Number(courseId),
            explanationId: entry.id,
            mapId: entry.mapId,
          })),
      });
    setEntries(next);
  }
  function cancel(id: number) {
    requests.current.get(id)?.abort();
    requests.current.delete(id);
    revisions.current[id] = (revisions.current[id] ?? 0) + 1;
  }
  async function refresh(
    id: number,
    explanationId?: number,
  ): Promise<Explanation | null> {
    const entry = current.current[id];
    if (!entry || (explanationId !== undefined && entry.id !== explanationId))
      return null;
    cancel(id);
    const revision = revisions.current[id];
    const controller = new AbortController();
    requests.current.set(id, controller);
    update(id, { ...entry, data: null, loading: true, error: "" });
    const valid = () =>
      alive.current &&
      selected.current === id &&
      !controller.signal.aborted &&
      revisions.current[id] === revision;
    try {
      const result = await api.getExplanation(entry.id, controller.signal);
      if (!valid()) return null;
      if (result.id !== entry.id || result.course_id !== id)
        throw new Error("Couldn’t refresh this comparison. Try again.");
      update(id, {
        id: result.id,
        mapId: result.map_id,
        data: result,
        loading: false,
        error: "",
      });
      return result;
    } catch (failure) {
      if (!valid()) return null;
      if (failure instanceof ApiError && failure.status === 401)
        expire.current();
      else if (failure instanceof ApiError && failure.status === 404)
        update(id);
      else
        update(id, {
          ...entry,
          data: null,
          loading: false,
          error: errorMessage(failure),
        });
      return null;
    } finally {
      if (requests.current.get(id) === controller) requests.current.delete(id);
    }
  }
  // Invalidate reads already in flight without unmounting a visible finding.
  // The token also changes on source deletion, new results and account cleanup.
  function beginUpdate(id: number, explanationId: number) {
    if (current.current[id]?.id !== explanationId) return -1;
    cancel(id);
    return revisions.current[id];
  }
  function applyUpdate(result: Explanation, revision: number) {
    const entry = current.current[result.course_id];
    if (!entry || entry.id !== result.id || entry.mapId !== result.map_id)
      return;
    if (revisions.current[result.course_id] !== revision) {
      invalidateCourse(result.course_id);
      return;
    }
    save(result);
  }
  function invalidateExplanation(id: number, explanationId: number) {
    if (current.current[id]?.id === explanationId) invalidateCourse(id);
  }
  function invalidateCourse(id: number) {
    cancel(id);
    const entry = current.current[id];
    if (!entry) return;
    update(id, { ...entry, data: null, loading: false, error: "" });
    if (selected.current === id) void refresh(id);
  }
  function save(result: Explanation) {
    if (!alive.current) return;
    cancel(result.course_id);
    update(result.course_id, {
      id: result.id,
      mapId: result.map_id,
      data: result,
      loading: false,
      error: "",
    });
  }
  function open(course: number, id: number, mapId: number) {
    if (current.current[course]?.id === id) return;
    cancel(course);
    update(course, { id, mapId, data: null, loading: false, error: "" });
    void refresh(course);
  }
  function clearCourse(id: number) {
    cancel(id);
    update(id);
  }
  function clearMap(id: number, mapId: number) {
    if (current.current[id]?.mapId === mapId) clearCourse(id);
  }
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      for (const request of requests.current.values()) request.abort();
      requests.current.clear();
    };
  }, []);
  useEffect(() => {
    if (courseId !== null) {
      const entry = current.current[courseId];
      if (entry && !entry.data && !entry.loading && !entry.error)
        void refresh(courseId);
    }
    return () => {
      if (courseId === null) return;
      const request = requests.current.get(courseId);
      if (request) {
        cancel(courseId);
        const entry = current.current[courseId];
        if (entry) update(courseId, { ...entry, loading: false });
      }
    };
  }, [courseId]);
  return {
    entry: courseId === null ? undefined : entries[courseId],
    save,
    open,
    invalidateCourse,
    clearCourse,
    clearMap,
    refresh,
    beginUpdate,
    applyUpdate,
    invalidateExplanation,
  };
}
