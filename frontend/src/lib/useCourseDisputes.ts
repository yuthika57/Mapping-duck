import { useEffect, useRef, useState } from "react";
import { api, ApiError, type Explanation } from "./api";

export type DisputeOrigin = {
  courseId: number;
  mapId: number;
  explanationId: number;
  flagId: number;
};
export type DisputeState = {
  pending: boolean;
  flagId?: number;
  error: string;
  message: string;
  recoveryRequired: boolean;
};
type Entry = DisputeState & { origin: DisputeOrigin };
type Operation = { origin: DisputeOrigin; controller: AbortController };

/** Writes outlive Compare, but never their owner/course/map lifetime. */
export function useCourseDisputes({
  onSessionExpired,
  onStart,
  onSaved,
  onSettled,
  onRecover,
}: {
  onSessionExpired: () => void;
  onStart: (origin: DisputeOrigin) => number;
  onSaved: (
    origin: DisputeOrigin,
    result: Explanation,
    revision: number,
  ) => void;
  onSettled: (origin: DisputeOrigin, confirmed: boolean) => void;
  onRecover: (origin: DisputeOrigin) => Promise<boolean>;
}) {
  const [entries, setEntries] = useState<Record<number, Entry>>({});
  const current = useRef(entries);
  const operations = useRef(new Map<number, Operation>());
  const alive = useRef(true);
  const callbacks = useRef({
    onSessionExpired,
    onStart,
    onSaved,
    onSettled,
    onRecover,
  });
  callbacks.current = {
    onSessionExpired,
    onStart,
    onSaved,
    onSettled,
    onRecover,
  };

  function update(id: number, entry?: Entry) {
    if (!alive.current) return;
    const next = { ...current.current };
    if (entry) next[id] = entry;
    else delete next[id];
    current.current = next;
    setEntries(next);
  }
  function clearCourse(courseId: number, mapId?: number) {
    for (const [id, entry] of Object.entries(current.current)) {
      if (
        entry.origin.courseId !== courseId ||
        (mapId !== undefined && entry.origin.mapId !== mapId)
      )
        continue;
      operations.current.get(Number(id))?.controller.abort();
      operations.current.delete(Number(id));
      update(Number(id));
    }
  }
  function expire() {
    for (const operation of operations.current.values())
      operation.controller.abort();
    operations.current.clear();
    current.current = {};
    setEntries({});
    callbacks.current.onSessionExpired();
  }

  async function dispute(origin: DisputeOrigin) {
    const id = origin.explanationId;
    if (
      !alive.current ||
      operations.current.has(id) ||
      current.current[id]?.recoveryRequired
    )
      return;
    const operation = { origin, controller: new AbortController() };
    operations.current.set(id, operation);
    const revision = callbacks.current.onStart(origin);
    update(id, {
      origin,
      flagId: origin.flagId,
      pending: true,
      error: "",
      message: "",
      recoveryRequired: false,
    });
    const valid = () =>
      alive.current &&
      operations.current.get(id) === operation &&
      !operation.controller.signal.aborted;
    try {
      const result = await api.disputeFlag(
        origin.flagId,
        operation.controller.signal,
      );
      if (!valid()) return;
      if (
        result.id !== id ||
        result.course_id !== origin.courseId ||
        result.map_id !== origin.mapId ||
        !result.flags.some((flag) => flag.id === origin.flagId && flag.disputed)
      )
        throw new Error("Unexpected dispute response");
      callbacks.current.onSaved(origin, result, revision);
      callbacks.current.onSettled(origin, true);
      update(id, {
        origin,
        flagId: origin.flagId,
        pending: false,
        error: "",
        message: "Dispute saved.",
        recoveryRequired: false,
      });
    } catch (failure) {
      if (!valid()) return;
      if (failure instanceof ApiError && failure.status === 401) {
        expire();
        return;
      }
      const uncertain =
        !(failure instanceof ApiError) ||
        failure.status === 0 ||
        failure.status >= 500 ||
        (failure.status >= 200 && failure.status < 300);
      // A missing flag also requires GET recovery to evict its stale finding.
      const recover =
        uncertain || (failure instanceof ApiError && failure.status === 404);
      if (recover) callbacks.current.onSettled(origin, false);
      update(id, {
        origin,
        flagId: origin.flagId,
        pending: false,
        message: "",
        recoveryRequired: recover,
        error: uncertain
          ? "The dispute response was lost. Refresh its status before trying again; it may already be saved."
          : recover
            ? "This finding is unavailable. Refresh the comparison or open Notebook."
            : "The dispute couldn’t be saved. Try again.",
      });
    } finally {
      if (operations.current.get(id) === operation)
        operations.current.delete(id);
    }
  }

  async function refresh(explanationId: number) {
    const entry = current.current[explanationId];
    if (!alive.current || !entry || operations.current.has(explanationId))
      return;
    const operation = {
      origin: entry.origin,
      controller: new AbortController(),
    };
    operations.current.set(explanationId, operation);
    update(explanationId, { ...entry, pending: true, error: "" });
    try {
      const fresh = await callbacks.current.onRecover(entry.origin);
      if (!alive.current || operations.current.get(explanationId) !== operation)
        return;
      update(explanationId, {
        ...entry,
        pending: false,
        recoveryRequired: !fresh,
        error: fresh
          ? ""
          : "Results could not be refreshed. Try refreshing again.",
        message: fresh ? "Dispute status refreshed." : entry.message,
      });
    } catch (failure) {
      if (!alive.current || operations.current.get(explanationId) !== operation)
        return;
      if (failure instanceof ApiError && failure.status === 401) expire();
      else
        update(explanationId, {
          ...entry,
          pending: false,
          recoveryRequired: true,
          error: "Results could not be refreshed. Try refreshing again.",
        });
    } finally {
      if (operations.current.get(explanationId) === operation)
        operations.current.delete(explanationId);
    }
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      for (const operation of operations.current.values())
        operation.controller.abort();
      operations.current.clear();
    };
  }, []);

  return {
    state: (explanationId?: number) =>
      explanationId === undefined ? undefined : entries[explanationId],
    dispute,
    refresh,
    clearCourse,
    clearMap: (courseId: number, mapId: number) => clearCourse(courseId, mapId),
  };
}

export type CourseDisputes = ReturnType<typeof useCourseDisputes>;
