import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  ApiError,
  errorMessage,
  MAX_TOPIC_NODES,
  type ConceptMap,
  type MapSummary,
} from "./api";

export type CourseMapState = {
  summaries: MapSummary[];
  selectedId: number | null;
  map: ConceptMap | null;
  topic: string[];
  revision: number;
  loading: boolean;
  building: boolean;
  deleting: boolean;
  error: string;
  hasPassages: boolean | null;
  initialized: boolean;
  recoveryRequired: boolean;
};

const emptyState = (): CourseMapState => ({
  summaries: [],
  selectedId: null,
  map: null,
  topic: [],
  revision: 0,
  loading: false,
  building: false,
  deleting: false,
  error: "",
  hasPassages: null,
  initialized: false,
  recoveryRequired: false,
});

function buildError(failure: unknown) {
  if (failure instanceof ApiError) {
    if (failure.status === 413)
      return "These materials are too large for one map. Split or remove a file, then try again.";
    if (failure.status === 422) return errorMessage(failure);
    if (failure.status === 502)
      return "We couldn’t build a usable map. Try again later.";
    if (failure.status === 503)
      return "Map building is unavailable right now. Try again later.";
    if (failure.status === 0)
      return "We couldn’t confirm whether your map was saved. Refresh saved maps before building again.";
  }
  return errorMessage(failure);
}

/**
 * Workspace owns this controller for the entire signed-in session. Server data
 * is scoped by course; each course retains only its selected full map. Reads
 * are abortable, and revisions make even an abort-ignoring response harmless.
 */
export function useCourseMaps({
  courseId,
  onSessionExpired,
  onMapDeleted,
  onMapBuilt,
}: {
  courseId: number | null;
  onSessionExpired: () => void;
  onMapDeleted?: (courseId: number, mapId: number) => void;
  /** Also fires when a refresh discovers a changed newest saved map. */
  onMapBuilt?: (courseId: number) => void;
}) {
  const [entries, setEntries] = useState<Record<number, CourseMapState>>({});
  const current = useRef(entries);
  const activeCourse = useRef(courseId);
  activeCourse.current = courseId;
  const expired = useRef(onSessionExpired);
  expired.current = onSessionExpired;
  const deleted = useRef(onMapDeleted);
  deleted.current = onMapDeleted;
  const built = useRef(onMapBuilt);
  built.current = onMapBuilt;
  const alive = useRef(true);
  const reads = useRef(new Map<number, AbortController>());
  const builds = useRef(new Map<number, symbol>());
  const deletions = useRef(new Map<number, symbol>());
  const mutationRequests = useRef(new Map<symbol, AbortController>());
  const lifetimes = useRef(new Map<number, number>());
  const materialVersions = useRef(new Map<number, number>());
  const selections = useRef(new Map<number, number>());

  const update = useCallback(
    (id: number, change: (entry: CourseMapState) => CourseMapState) => {
      if (!alive.current) return;
      current.current = {
        ...current.current,
        [id]: change(current.current[id] ?? emptyState()),
      };
      setEntries(current.current);
    },
    [],
  );

  const stopRead = useCallback((id: number) => {
    reads.current.get(id)?.abort();
    reads.current.delete(id);
  }, []);

  const handleFailure = useCallback((failure: unknown, id: number) => {
    if (failure instanceof ApiError && failure.status === 401) {
      if (activeCourse.current === id) expired.current();
      return true;
    }
    return false;
  }, []);

  const refreshCourse = useCallback(
    async (id: number, preserveError = false) => {
      stopRead(id);
      const controller = new AbortController();
      reads.current.set(id, controller);
      const lifetime = lifetimes.current.get(id) ?? 0;
      const revision = current.current[id]?.revision ?? 0;
      const valid = () =>
        alive.current &&
        activeCourse.current === id &&
        !controller.signal.aborted &&
        reads.current.get(id) === controller &&
        (lifetimes.current.get(id) ?? 0) === lifetime &&
        (current.current[id]?.revision ?? 0) === revision;
      update(id, (entry) => ({
        ...entry,
        loading: true,
        error: preserveError ? entry.error : "",
      }));
      try {
        const [maps, passages] = await Promise.allSettled([
          api.listMaps(id, controller.signal),
          api.listPassages(id, controller.signal),
        ]);
        if (!valid()) return;
        if (maps.status === "rejected") throw maps.reason;
        if (
          passages.status === "rejected" &&
          handleFailure(passages.reason, id)
        )
          return;
        const previous = current.current[id];
        const newestChanged =
          previous.initialized &&
          previous.summaries[0]?.id !== maps.value[0]?.id;
        const selectedId = maps.value.some(
          (map) => map.id === previous.selectedId,
        )
          ? previous.selectedId
          : (maps.value[0]?.id ?? null);
        const switched = selectedId !== previous.selectedId;
        update(id, (entry) => ({
          ...entry,
          summaries: maps.value,
          selectedId,
          map: switched ? null : entry.map,
          topic: switched ? [] : entry.topic,
          hasPassages:
            passages.status === "fulfilled" ? passages.value.length > 0 : null,
          initialized: true,
          recoveryRequired: false,
          error:
            passages.status === "rejected"
              ? "Couldn’t check your materials. Refresh to try again."
              : entry.error,
        }));
        // Recovery from a lost build reply and explicit reloads can discover
        // a new map without a successful build response. Refresh learning
        // progress as soon as the new newest-map identity is known.
        if (newestChanged) built.current?.(id);
        if (selectedId !== null) {
          const map = await api.getMap(selectedId, controller.signal);
          if (!valid()) return;
          update(id, (entry) => ({
            ...entry,
            map,
            topic: entry.topic.filter((key) =>
              map.nodes.some((node) => node.id === key),
            ),
          }));
        } else {
          update(id, (entry) => ({ ...entry, map: null, topic: [] }));
        }
      } catch (failure) {
        if (!valid() || handleFailure(failure, id)) return;
        update(id, (entry) => ({
          ...entry,
          map:
            failure instanceof ApiError && failure.status === 404
              ? null
              : entry.map,
          error:
            failure instanceof ApiError && failure.status === 404
              ? "This map or course is no longer available. Refresh maps or choose another course."
              : errorMessage(failure),
        }));
      } finally {
        if (valid()) {
          reads.current.delete(id);
          update(id, (entry) => ({ ...entry, loading: false }));
        }
      }
    },
    [handleFailure, stopRead, update],
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      for (const controller of reads.current.values()) controller.abort();
      for (const controller of mutationRequests.current.values())
        controller.abort();
      reads.current.clear();
      mutationRequests.current.clear();
      builds.current.clear();
      deletions.current.clear();
    };
  }, []);

  useEffect(() => {
    if (courseId === null) return;
    const entry = current.current[courseId];
    if (!entry?.initialized || (entry.selectedId !== null && !entry.map))
      void refreshCourse(courseId);
    return () => {
      const interrupted = reads.current.has(courseId);
      stopRead(courseId);
      // An interrupted initial load must be retried when this course returns.
      if (current.current[courseId])
        update(courseId, (state) => ({
          ...state,
          initialized: interrupted ? false : state.initialized,
          loading: false,
        }));
    };
  }, [courseId, refreshCourse, stopRead, update]);

  const refresh = useCallback(async () => {
    if (activeCourse.current !== null)
      await refreshCourse(activeCourse.current);
  }, [refreshCourse]);

  const selectMap = useCallback(
    (id: number) => {
      const course = activeCourse.current;
      if (course === null) return;
      const entry = current.current[course];
      if (
        entry?.selectedId === id ||
        !entry?.summaries.some((m) => m.id === id)
      )
        return;
      stopRead(course);
      selections.current.set(course, (selections.current.get(course) ?? 0) + 1);
      update(course, (state) => ({
        ...state,
        selectedId: id,
        map: null,
        topic: [],
        error: "",
      }));
      void refreshCourse(course);
    },
    [refreshCourse, stopRead, update],
  );

  const setTopic = useCallback(
    (keys: string[]) => {
      const course = activeCourse.current;
      if (course === null) return;
      update(course, (entry) => ({
        ...entry,
        topic: [...new Set(keys)]
          .filter((key) => entry.map?.nodes.some((node) => node.id === key))
          .slice(0, MAX_TOPIC_NODES),
      }));
    },
    [update],
  );

  const invalidateCourse = useCallback(
    (id: number, destructive: boolean) => {
      stopRead(id);
      materialVersions.current.set(
        id,
        (materialVersions.current.get(id) ?? 0) + 1,
      );
      update(id, (entry) => ({
        ...entry,
        revision: entry.revision + (destructive ? 1 : 0),
        map:
          destructive || activeCourse.current !== id
            ? null
            : entry.map && { ...entry.map, stale: true },
        summaries: entry.summaries.map((map) => ({ ...map, stale: true })),
        initialized: false,
        hasPassages: null,
        loading: activeCourse.current === id,
        error: "",
      }));
      if (activeCourse.current === id) void refreshCourse(id);
    },
    [refreshCourse, stopRead, update],
  );

  const clearCourse = useCallback(
    (id: number) => {
      stopRead(id);
      lifetimes.current.set(id, (lifetimes.current.get(id) ?? 0) + 1);
      for (const token of [builds.current.get(id), deletions.current.get(id)]) {
        if (token) {
          mutationRequests.current.get(token)?.abort();
          mutationRequests.current.delete(token);
        }
      }
      builds.current.delete(id);
      deletions.current.delete(id);
      materialVersions.current.delete(id);
      selections.current.delete(id);
      const next = { ...current.current };
      delete next[id];
      current.current = next;
      if (alive.current) setEntries(next);
    },
    [stopRead],
  );

  const build = useCallback(
    async (documentIds?: number[]): Promise<ConceptMap | null> => {
      const id = activeCourse.current;
      if (id === null || builds.current.has(id) || deletions.current.has(id))
        return null;
      const entry = current.current[id];
      if (!entry?.hasPassages || entry.recoveryRequired) return null;
      const token = Symbol("build");
      const controller = new AbortController();
      builds.current.set(id, token);
      mutationRequests.current.set(token, controller);
      const revision = entry.revision;
      const lifetime = lifetimes.current.get(id) ?? 0;
      const materialVersion = materialVersions.current.get(id) ?? 0;
      const selection = selections.current.get(id) ?? 0;
      const valid = () =>
        alive.current &&
        builds.current.get(id) === token &&
        (lifetimes.current.get(id) ?? 0) === lifetime;
      const evidenceValid = () =>
        valid() && current.current[id]?.revision === revision;
      update(id, (state) => ({ ...state, building: true, error: "" }));
      try {
        let map = await api.buildMap(id, controller.signal, documentIds);
        if (!evidenceValid()) return null;
        // Uploads may have completed during a model request. Ask the server for
        // the saved map's current staleness rather than trusting its old snapshot.
        if ((materialVersions.current.get(id) ?? 0) !== materialVersion) {
          map = await api.getMap(map.id, controller.signal);
          if (!evidenceValid()) return null;
        }
        const keepSelection = (selections.current.get(id) ?? 0) !== selection;
        stopRead(id);
        update(id, (state) => ({
          ...state,
          summaries: [
            map,
            ...state.summaries.filter((item) => item.id !== map.id),
          ],
          selectedId: keepSelection ? state.selectedId : map.id,
          map: keepSelection ? state.map : map,
          topic: keepSelection ? state.topic : [],
          initialized: true,
          loading: false,
        }));
        built.current?.(id);
        if (activeCourse.current === id) await refreshCourse(id, true);
        // A caller may navigate after success, but never for another course or
        // for a reply invalidated by deletion while the refresh was in flight.
        return evidenceValid() && activeCourse.current === id && !keepSelection
          ? current.current[id].map
          : null;
      } catch (failure) {
        if (!evidenceValid() || handleFailure(failure, id)) return null;
        const uncertain = failure instanceof ApiError && failure.status === 0;
        update(id, (state) => ({
          ...state,
          error: buildError(failure),
          recoveryRequired: uncertain,
        }));
        // Only GETs are retried. A lost reply may still correspond to a saved map.
        if (uncertain && activeCourse.current === id)
          await refreshCourse(id, true);
        return null;
      } finally {
        mutationRequests.current.delete(token);
        if (valid()) {
          builds.current.delete(id);
          update(id, (state) => ({ ...state, building: false }));
        }
      }
    },
    [handleFailure, refreshCourse, stopRead, update],
  );

  const deleteMap = useCallback(
    async (mapId: number): Promise<boolean> => {
      const id = activeCourse.current;
      if (id === null || deletions.current.has(id)) return false;
      if (!current.current[id]?.summaries.some((map) => map.id === mapId))
        return false;
      const token = Symbol("delete map");
      const controller = new AbortController();
      const lifetime = lifetimes.current.get(id) ?? 0;
      deletions.current.set(id, token);
      mutationRequests.current.set(token, controller);
      const valid = () =>
        alive.current &&
        deletions.current.get(id) === token &&
        (lifetimes.current.get(id) ?? 0) === lifetime;
      update(id, (state) => ({ ...state, deleting: true, error: "" }));
      try {
        await api.deleteMap(mapId, controller.signal);
        if (!valid()) return false;
        stopRead(id);
        selections.current.set(id, (selections.current.get(id) ?? 0) + 1);
        update(id, (state) => ({
          ...state,
          revision: state.revision + 1,
          summaries: state.summaries.filter((map) => map.id !== mapId),
          selectedId: state.selectedId === mapId ? null : state.selectedId,
          map: state.selectedId === mapId ? null : state.map,
          topic: state.selectedId === mapId ? [] : state.topic,
          initialized: false,
        }));
        deleted.current?.(id, mapId);
        if (activeCourse.current === id) await refreshCourse(id);
        return true;
      } catch (failure) {
        if (valid() && !handleFailure(failure, id))
          update(id, (state) => ({ ...state, error: errorMessage(failure) }));
        return false;
      } finally {
        mutationRequests.current.delete(token);
        if (valid()) {
          deletions.current.delete(id);
          update(id, (state) => ({ ...state, deleting: false }));
        }
      }
    },
    [handleFailure, refreshCourse, stopRead, update],
  );

  const getRevision = useCallback(
    (id: number) => current.current[id]?.revision ?? 0,
    [],
  );

  return {
    ...(courseId === null ? emptyState() : (entries[courseId] ?? emptyState())),
    selectMap,
    setTopic,
    refresh,
    build,
    deleteMap,
    invalidateCourse,
    clearCourse,
    getRevision,
  };
}

export type CourseMaps = ReturnType<typeof useCourseMaps>;
