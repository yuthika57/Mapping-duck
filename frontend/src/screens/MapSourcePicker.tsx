import { useEffect, useMemo, useState } from "react";
import { Button, Card, Notice } from "../components/ui";
import {
  api,
  ApiError,
  errorMessage,
  type CourseDocument,
  type DocumentKind,
} from "../lib/api";

const KIND_LABEL: Record<DocumentKind, string> = {
  slides: "Lecture slides",
  notes: "Notes",
  syllabus: "Syllabus",
};
const KIND_ORDER: DocumentKind[] = ["slides", "notes", "syllabus"];

/** Before building a map: choose which of the course's files it is built
 * from. `preselect` is the current map's files (null: every ready file).
 * A file is ready when it has readable text. */
export default function MapSourcePicker({
  courseId,
  preselect,
  building,
  canBuild,
  onBuild,
  onCancel,
  onSessionExpired,
}: {
  courseId: number;
  preselect: number[] | null;
  building: boolean;
  /** False while another build, a deletion or an upload is in progress. */
  canBuild: boolean;
  onBuild: (documentIds: number[]) => void;
  onCancel: () => void;
  onSessionExpired: () => void;
}) {
  const [documents, setDocuments] = useState<CourseDocument[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [missing, setMissing] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setDocuments(null);
    setError("");
    api
      .listDocuments(courseId, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        const ready = list.filter((d) => d.passage_count > 0).map((d) => d.id);
        const kept = (preselect ?? []).filter((id) => ready.includes(id));
        setMissing(preselect ? preselect.length - kept.length : 0);
        setSelected(new Set(kept.length ? kept : ready));
        setDocuments(list);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401)
          onSessionExpired();
        else setError(errorMessage(failure));
      });
    return () => controller.abort();
    // preselect is read once per load: changing it mid-choice would undo
    // the student's picks.
  }, [courseId, attempt]);

  const ready = useMemo(
    () => (documents ?? []).filter((d) => d.passage_count > 0),
    [documents],
  );
  const allSelected = ready.length > 0 && selected.size === ready.length;

  function toggle(id: number) {
    setSelected((value) => {
      const next = new Set(value);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <Card>
      <h2>Choose the files for this map</h2>
      {error && (
        <Notice tone="error">
          <span>Couldn’t load your files. {error}</span>
          <Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
        </Notice>
      )}
      {!documents && !error && <p role="status">Loading your files…</p>}
      {documents && (
        <div className="stack">
          <p className="muted small">
            The map, and the feedback and citations in Explain, Compare and Fix,
            use only the files you choose.
          </p>
          {missing > 0 && (
            <Notice tone="info">
              {missing === 1
                ? "1 file from the current map is no longer in this course."
                : `${missing} files from the current map are no longer in this course.`}
            </Notice>
          )}
          <label className="source-option">
            <input
              type="checkbox"
              checked={allSelected}
              disabled={building || !ready.length}
              onChange={() =>
                setSelected(
                  allSelected ? new Set() : new Set(ready.map((d) => d.id)),
                )
              }
            />
            <strong>All course materials</strong>
          </label>
          {KIND_ORDER.map((kind) => {
            const files = documents.filter((d) => d.kind === kind);
            if (!files.length) return null;
            return (
              <fieldset key={kind} className="stack">
                <legend>{KIND_LABEL[kind]}</legend>
                {files.map((file) => (
                  <label key={file.id} className="source-option">
                    <input
                      type="checkbox"
                      checked={selected.has(file.id)}
                      disabled={building || file.passage_count === 0}
                      onChange={() => toggle(file.id)}
                    />
                    <span>
                      {file.filename}
                      {file.passage_count === 0 && (
                        <span className="muted small"> · no readable text</span>
                      )}
                    </span>
                  </label>
                ))}
              </fieldset>
            );
          })}
          <p role="status" className="muted small">
            {selected.size} of {ready.length}{" "}
            {ready.length === 1 ? "file" : "files"} selected
          </p>
          {!selected.size && (
            <p className="muted small">Choose at least one file.</p>
          )}
          <div className="button-row">
            <Button
              disabled={!canBuild || !selected.size}
              onClick={() =>
                // In upload order, so the request is stable for the same picks.
                onBuild(
                  ready.filter((d) => selected.has(d.id)).map((d) => d.id),
                )
              }
            >
              {building
                ? "Reading your materials…"
                : `Build map from ${selected.size} ${selected.size === 1 ? "file" : "files"}`}
            </Button>
            <Button variant="secondary" disabled={building} onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
