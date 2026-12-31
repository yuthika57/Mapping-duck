import { useEffect, useRef, useState } from "react";
import { Button, Notice } from "./ui";
import { api, ApiError, errorMessage, type MapCitation, type Passage } from "../lib/api";

/** The parent keys readers by target and evidence revision. Deleted-source
 * invalidation unmounts them and aborts any outstanding passage GET. */
export default function SourceReader({
  citation,
  onSessionExpired,
}: {
  citation: MapCitation;
  onSessionExpired: () => void;
}) {
  const [passage, setPassage] = useState<Passage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function read() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError("");
    try {
      const result = await api.getPassage(
        citation.passage_id,
        controller.signal,
      );
      if (result.id !== citation.passage_id)
        throw new ApiError("Source unavailable.", 404);
      if (!controller.signal.aborted) setPassage(result);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401)
        onSessionExpired();
      else if (failure instanceof ApiError && failure.status === 404) {
        setUnavailable(true);
        setPassage(null);
      } else setError(errorMessage(failure));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  if (unavailable)
    return (
      <p className="muted small" role="status">
        Source unavailable. Choose another passage or check your materials.
      </p>
    );
  return (
    <div className="fix-source stack">
      <blockquote>“{citation.quote}”</blockquote>
      <span className="source-location">{citation.location}</span>
      {passage ? (
        <details open>
          <summary>Full passage · {passage.location}</summary>
          <p className="fix-passage">{passage.text}</p>
        </details>
      ) : (
        <Button
          variant="secondary"
          disabled={loading}
          onClick={() => void read()}
        >
          {loading
            ? "Loading source…"
            : error
              ? "Retry source"
              : "Read full passage"}
        </Button>
      )}
      {loading && (
        <span role="status" className="visually-hidden">
          Loading source…
        </span>
      )}
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  );
}
