import { useEffect, useState, type ReactNode } from "react";
import {
  api,
  ApiError,
  errorMessage,
  type MapCitation,
  type Passage,
} from "../../lib/api";
import { Button, Card, Notice } from "../ui";

/** Loads one cited passage. A shared map reads passages through its own
 * route, because a viewer does not own them. */
export type PassageLoader = (
  passageId: string,
  signal: AbortSignal,
) => Promise<Passage>;

function Citation({
  citation,
  index,
  loadPassage,
  onSessionExpired,
}: {
  citation: MapCitation;
  index: number;
  loadPassage: PassageLoader;
  onSessionExpired: () => void;
}) {
  const [opened, setOpened] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [passage, setPassage] = useState<Passage | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!opened) return;
    const controller = new AbortController();
    setPassage(null);
    setError("");
    loadPassage(citation.passage_id, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setPassage(value);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401)
          onSessionExpired();
        else
          setError(
            failure instanceof ApiError && failure.status === 404
              ? "Source no longer available. Rebuild the map using your current materials."
              : errorMessage(failure),
          );
      });
    return () => controller.abort();
  }, [opened, attempt, citation.passage_id, loadPassage, onSessionExpired]);
  return (
    <li className="map-citation">
      <blockquote>{citation.quote}</blockquote>
      <p className="map-location">{citation.location}</p>
      <Button
        variant="secondary"
        aria-expanded={opened}
        onClick={() => setOpened(!opened)}
      >
        {opened
          ? `Close full passage ${index + 1}`
          : `Read full passage ${index + 1}`}
      </Button>
      {opened && (
        <div className="map-passage">
          {error ? (
            <Notice tone="error">
              <span>{error}</span>
              <Button
                variant="secondary"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Retry passage
              </Button>
            </Notice>
          ) : passage ? (
            <>
              <p className="map-location">{passage.location}</p>
              <p className="map-passage-text">{passage.text}</p>
            </>
          ) : (
            <p role="status">Loading full passage…</p>
          )}
        </div>
      )}
    </li>
  );
}

export default function SourcePanel({
  title,
  summary,
  direction,
  confidence,
  checkThis,
  citations,
  action,
  loadPassage = api.getPassage,
  onSessionExpired,
}: {
  title?: string;
  summary?: string;
  direction?: string;
  confidence?: number;
  checkThis?: boolean;
  citations?: MapCitation[];
  /** Shown under the summary, e.g. a button to explain this concept. */
  action?: ReactNode;
  /** Defaults to the owner's passage route. */
  loadPassage?: PassageLoader;
  onSessionExpired: () => void;
}) {
  return (
    <Card className="map-sources" aria-label="Map sources">
      <p className="eyebrow">
        {direction ? "Relationship sources" : "Concept sources"}
      </p>
      {title ? (
        <>
          <h2>{title}</h2>
          {direction && <p>{direction}</p>}
          {summary && <p>{summary}</p>}
          {checkThis && (
            <p className="map-check">
              Check this · This concept is uncertain.
            </p>
          )}
          {action}
          {confidence !== undefined && (
            <details className="small">
              <summary>Confidence</summary>
              <p className="muted">Model confidence: {Math.round(confidence * 100)}%</p>
            </details>
          )}
          {citations?.length ? (
            <ol className="map-citations">
              {citations.map((citation, index) => (
                <Citation
                  key={`${citation.passage_id}:${index}`}
                  citation={citation}
                  index={index}
                  loadPassage={loadPassage}
                  onSessionExpired={onSessionExpired}
                />
              ))}
            </ol>
          ) : (
            <Notice>
              <span>
                Source no longer available. Rebuild the map using your current
                materials.
              </span>
            </Notice>
          )}
        </>
      ) : (
        <h2>Select a concept or relationship</h2>
      )}
    </Card>
  );
}
