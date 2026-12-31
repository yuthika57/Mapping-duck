import { useEffect, useRef, useState } from "react";
import { Button, Card, Notice } from "../components/ui";
import {
  api,
  ApiError,
  errorMessage,
  type CourseDocument,
  type Passage,
} from "../lib/api";

type Props = {
  courseId: number;
  document: CourseDocument;
  onClose: () => void;
  onSessionExpired: () => void;
};

export default function PassageBrowser({
  courseId,
  document,
  onClose,
  onSessionExpired,
}: Props) {
  const [passages, setPassages] = useState<Passage[]>([]);
  const [selected, setSelected] = useState("");
  const [passage, setPassage] = useState<Passage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setPassage(null);
    setSelected("");
    api
      .listPassages(courseId, controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        const matching = items.filter(
          (item) => item.document_id === document.id,
        );
        setPassages(matching);
        setSelected(matching[0]?.id ?? "");
        setLoading(false);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401)
          onSessionExpired();
        else setError(errorMessage(failure));
        setLoading(false);
      });
    return () => controller.abort();
  }, [courseId, document.id, attempt, onSessionExpired]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    setLoading(true);
    setPassage(null);
    setError("");
    api
      .getPassage(selected, controller.signal)
      .then((item) => {
        if (!controller.signal.aborted) setPassage(item);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401)
          onSessionExpired();
        else setError(errorMessage(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [selected, onSessionExpired]);

  return (
    <Card className="source-card">
      <div className="section-heading">
        <div className="eyebrow">Source passages</div>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      <h2 ref={headingRef} tabIndex={-1}>
        {document.filename}
      </h2>
      {passages.length > 0 && (
        <label className="field">
          Passage
          <select
            value={selected}
            onChange={(event) => setSelected(event.target.value)}
          >
            {passages.map((item, index) => (
              <option key={item.id} value={item.id}>
                Passage {index + 1}
                {item.unit
                  ? ` · ${document.file_type === "pptx" ? "slide" : "page"} ${item.unit}`
                  : ""}
              </option>
            ))}
          </select>
        </label>
      )}
      {loading && <p role="status">Reading the source…</p>}
      {error && (
        <Notice tone="error">
          <span>{error}</span>
          <Button
            variant="secondary"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry passages
          </Button>
        </Notice>
      )}
      {!loading && !error && !passages.length && (
        <p>No readable passages were found in this file.</p>
      )}
      {passage && (
        <>
          <blockquote className="source-quote">{passage.text}</blockquote>
          <p className="source-location">{passage.location}</p>
        </>
      )}
    </Card>
  );
}
