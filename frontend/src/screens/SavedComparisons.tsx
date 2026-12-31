import { useEffect, useRef, useState } from "react";
import { Button, Card, Notice } from "../components/ui";
import {
  api,
  ApiError,
  errorMessage,
  type ExplanationSummary,
} from "../lib/api";

/** The selected map's saved comparisons, for when Compare has no result
 * loaded (after a reload, or on a course opened for the first time). The
 * newest one reopens on its own; earlier ones can be opened from the list. */
export default function SavedComparisons({
  mapId,
  onOpen,
  onSessionExpired,
}: {
  mapId: number | null;
  onOpen: (id: number, mapId: number) => void;
  onSessionExpired: () => void;
}) {
  const [items, setItems] = useState<ExplanationSummary[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const open = useRef(onOpen);
  open.current = onOpen;
  const expire = useRef(onSessionExpired);
  expire.current = onSessionExpired;

  useEffect(() => {
    setItems(null);
    setError("");
    if (mapId === null) return;
    const controller = new AbortController();
    api
      .listExplanations(mapId, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setItems(list);
        // Newest first: restore the latest comparison for this map.
        if (list[0]) open.current(list[0].id, list[0].map_id);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401)
          expire.current();
        else setError(errorMessage(failure));
      });
    return () => controller.abort();
  }, [mapId, attempt]);

  if (mapId === null) return null;
  if (error)
    return (
      <Notice tone="error">
        <span>Couldn’t load your saved comparisons. {error}</span>
        <Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
      </Notice>
    );
  if (items === null)
    return <p role="status">Looking for your saved comparisons…</p>;
  if (!items.length) return null;
  return (
    <Card>
      <h2>Saved comparisons for map #{mapId}</h2>
      <ul className="stack" aria-label="Saved comparisons">
        {items.map((item) => (
          <li key={item.id}>
            <Button
              variant="secondary"
              onClick={() => onOpen(item.id, item.map_id)}
            >
              Open explanation #{item.id}
            </Button>{" "}
            <span className="muted small">
              {new Date(item.created_at).toLocaleString()} ·{" "}
              {item.counts.correct ?? 0} correct · {item.counts.incorrect ?? 0}{" "}
              wrong · {item.counts.missing ?? 0} skipped ·{" "}
              {item.counts.disputed ?? 0} disputed
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
