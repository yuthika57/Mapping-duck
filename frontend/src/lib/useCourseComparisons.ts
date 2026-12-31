import { useEffect, useRef, useState } from "react";
import { api, ApiError, type Explanation, type FollowUpPair } from "./api";

type Write = { mapId: number; controller: AbortController };

/** A comparison can commit after its screen closes. Keep the write alive in
 * Workspace so its course's learning progress is invalidated when it settles. */
export function useCourseComparisons({
  courseId,
  onSessionExpired,
  onSettled,
}: {
  courseId: number | null;
  onSessionExpired: () => void;
  onSettled: (courseId: number) => void;
}) {
  const writes = useRef(new Map<number, Write>());
  const alive = useRef(true);
  const callbacks = useRef({ onSessionExpired, onSettled });
  callbacks.current = { onSessionExpired, onSettled };
  const [, setRevision] = useState(0);
  const changed = () => {
    if (alive.current) setRevision((value) => value + 1);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      for (const write of writes.current.values()) write.controller.abort();
      writes.current.clear();
    };
  }, []);

  function clearCourse(id: number) {
    writes.current.get(id)?.controller.abort();
    writes.current.delete(id);
    changed();
  }
  function clearMap(id: number, mapId: number) {
    if (writes.current.get(id)?.mapId === mapId) clearCourse(id);
  }
  async function create(
    id: number,
    mapId: number,
    topic: string[],
    text: string,
    followUp?: FollowUpPair,
  ): Promise<Explanation | null> {
    if (!alive.current || writes.current.has(id)) return null;
    const write = { mapId, controller: new AbortController() };
    writes.current.set(id, write);
    changed();
    const valid = () =>
      alive.current &&
      writes.current.get(id) === write &&
      !write.controller.signal.aborted;
    try {
      const result = await api.createExplanation(
        mapId,
        topic,
        text,
        write.controller.signal,
        followUp,
      );
      return valid() ? result : null;
    } catch (failure) {
      if (!valid()) return null;
      if (failure instanceof ApiError && failure.status === 401) {
        for (const pending of writes.current.values())
          pending.controller.abort();
        writes.current.clear();
        changed();
        callbacks.current.onSessionExpired();
        return null;
      }
      throw failure;
    } finally {
      if (valid()) {
        writes.current.delete(id);
        changed();
        // GET recovery is also appropriate after a lost response: never repeat
        // the comparison automatically or replace an existing historical result.
        callbacks.current.onSettled(id);
      }
    }
  }

  return {
    pending: courseId !== null && writes.current.has(courseId),
    create,
    clearCourse,
    clearMap,
  };
}
