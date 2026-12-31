import { useEffect, useRef, useState } from "react";
import { type Step } from "../components/AppLayout";
import { Badge, Button, Card, Notice, PageHeading } from "../components/ui";
import { DuckGrowthGuide } from "../components/DuckProgress";
import {
  api,
  ApiError,
  errorMessage,
  MAX_DOCUMENTS_PER_COURSE,
  UPLOAD_ACCEPT,
  validateUpload,
  type Course,
  type CourseDocument,
  type DocumentKind,
} from "../lib/api";
import PassageBrowser from "./PassageBrowser";
import { EMPTY_UPLOAD_QUEUE, type UploadQueues } from "../lib/useUploadQueues";

type Props = {
  course: Course;
  onSessionExpired: () => void;
  onStepChange: (step: Step) => void;
  onCountChange: (count: number) => void;
  uploads: UploadQueues;
  mutationsDisabled: boolean;
  evidenceRevision: number;
  buildDisabled: boolean;
  building: boolean;
  onBuild: () => void;
  onDeleted: (document: CourseDocument) => void;
};

export default function MaterialsPanel({
  course,
  onSessionExpired,
  onStepChange,
  onCountChange,
  uploads,
  mutationsDisabled,
  evidenceRevision,
  buildDisabled,
  building,
  onBuild,
  onDeleted,
}: Props) {
  const [documents, setDocuments] = useState<CourseDocument[]>([]);
  const queue = uploads.queues[course.id] ?? EMPTY_UPLOAD_QUEUE;
  const { pending } = queue;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [deleteStatus, setDeleteStatus] = useState("");
  const [deletingFile, setDeletingFile] = useState(false);
  const busy = queue.uploading || deletingFile || mutationsDisabled;
  const status = deleteStatus || queue.status;
  const [dragging, setDragging] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selectedDoc, setSelectedDoc] = useState<CourseDocument | null>(null);
  const [deleting, setDeleting] = useState<number | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const countCallback = useRef(onCountChange);
  countCallback.current = onCountChange;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError("");
    api
      .listDocuments(course.id, controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setDocuments(items);
        countCallback.current(items.length);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401)
          onSessionExpired();
        else setLoadError(errorMessage(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [course.id, attempt, onSessionExpired, queue.revision, evidenceRevision]);

  function addFiles(files: FileList | File[]) {
    if (busy || loading || loadError) return;
    const incoming = Array.from(files);
    setError("");
    setDeleteStatus("");
    if (
      documents.length + pending.length + incoming.length >
      MAX_DOCUMENTS_PER_COURSE
    ) {
      setError(
        `A course can have up to ${MAX_DOCUMENTS_PER_COURSE} files. Choose fewer files or delete an existing one.`,
      );
      return;
    }
    uploads.addFiles(course.id, incoming);
  }

  async function deleteDocument(document: CourseDocument) {
    setDeletingFile(true);
    setError("");
    setDeleteStatus("");
    try {
      await api.deleteDocument(document.id);
      onDeleted(document);
      if (!mounted.current) return;
      setDocuments((items) => items.filter((item) => item.id !== document.id));
      setSelectedDoc(null);
      setDeleting(null);
      setDeleteStatus(`${document.filename} was deleted.`);
    } catch (failure) {
      if (!mounted.current) return;
      if (failure instanceof ApiError && failure.status === 401)
        onSessionExpired();
      else setError(errorMessage(failure));
    } finally {
      if (mounted.current) setDeletingFile(false);
    }
  }

  return (
    <>
      <PageHeading title="Upload your class materials">
        <p>
          Add your syllabus, lecture slides and notes. Your files stay private
          to you.
        </p>
      </PageHeading>
      <div className="content-grid">
        <Card>
          <div
            className={`dropzone${dragging ? " is-dragging" : ""}`}
            onDragOver={(event) => {
              event.preventDefault();
              if (!busy) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              addFiles(event.dataTransfer.files);
            }}
          >
            <svg
              width="34"
              height="34"
              viewBox="0 0 32 32"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M16 22V5m-6 6 6-6 6 6M6 21v6h20v-6"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <strong>Drop your materials here</strong>
            <span className="muted small">
              PDF, PPTX, Word (.docx), TXT or MD · up to 20 MB each
            </span>
            <input
              ref={fileInput}
              className="visually-hidden"
              type="file"
              multiple
              accept={UPLOAD_ACCEPT}
              aria-label="Choose files"
              disabled={busy || loading || !!loadError}
              onChange={(event) => {
                if (event.target.files) addFiles(event.target.files);
                event.target.value = "";
              }}
            />
            <Button
              variant="secondary"
              disabled={busy || loading || !!loadError}
              onClick={() => fileInput.current?.click()}
            >
              Choose files
            </Button>
          </div>
          {error && <Notice tone="error">{error}</Notice>}
          {status && (
            <p role="status" className="small status-text">
              {status}
            </p>
          )}
          {pending.length > 0 && (
            <div className="stack">
              <h2>Ready to upload</h2>
              {pending.map((item) => (
                <div className="file-row pending-file" key={item.id}>
                  <div className="file-info">
                    <strong>{item.file.name}</strong>
                    <span className="small muted">
                      {formatBytes(item.file.size)}
                    </span>
                    {item.error && (
                      <span role="alert" className="file-error">
                        {item.error}
                      </span>
                    )}
                    {item.kindUnsure && !item.error && (
                      <span className="small muted">
                        Is this PDF lecture slides or your notes? Check the
                        material type.
                      </span>
                    )}
                  </div>
                  <label className="field file-kind">
                    Material type
                    <span className="visually-hidden"> for {item.file.name}</span>
                    <select
                      value={item.kind}
                      disabled={busy}
                      onChange={(event) =>
                        uploads.setKind(
                          course.id,
                          item.id,
                          event.target.value as DocumentKind,
                        )
                      }
                    >
                      <option value="syllabus">Syllabus</option>
                      <option value="slides">Lecture slides</option>
                      <option value="notes">Notes</option>
                    </select>
                  </label>
                  <Button
                    variant="ghost"
                    disabled={busy}
                    aria-label={`Remove ${item.file.name} from upload`}
                    onClick={() => uploads.removeFile(course.id, item.id)}
                  >
                    Remove
                  </Button>
                </div>
              ))}
              <div>
                <Button
                  disabled={
                    busy ||
                    loading ||
                    !!loadError ||
                    !pending.some((item) => !validateUpload(item.file))
                  }
                  onClick={() => {
                    setError("");
                    setDeleteStatus("");
                    void uploads.uploadFiles(course.id);
                  }}
                >
                  {queue.uploading ? "Uploading and reading…" : "Upload files"}
                </Button>
              </div>
            </div>
          )}
          <div className="section-heading">
            <h2>Your materials</h2>
            <span className="muted small">
              {documents.length} / {MAX_DOCUMENTS_PER_COURSE} files
            </span>
          </div>
          {loading ? (
            <p role="status">Loading your materials…</p>
          ) : loadError ? (
            <Notice tone="error">
              <span>{loadError}</span>
              <Button
                variant="secondary"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Reload materials
              </Button>
            </Notice>
          ) : documents.length === 0 ? (
            <p className="empty-inline">
              No materials yet. Add your first file above to get started.
            </p>
          ) : (
            <div className="stack file-list">
              {documents.map((document) => (
                <div className="file-row" key={document.id}>
                  <span className="file-icon" aria-hidden="true">
                    {document.file_type.toUpperCase()}
                  </span>
                  <div className="file-info">
                    <strong>{document.filename}</strong>
                    <span className="small muted">
                      {document.kind} · {document.passage_count}{" "}
                      {document.passage_count === 1 ? "passage" : "passages"} ·{" "}
                      {formatBytes(document.size_bytes)}
                    </span>
                  </div>
                  <Badge tone="success">Ready</Badge>
                  <div className="file-actions">
                    <Button
                      variant="secondary"
                      onClick={() => setSelectedDoc(document)}
                      aria-label={`View passages from ${document.filename}`}
                    >
                      View passages
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setDeleting(document.id)}
                      aria-label={`Delete ${document.filename}`}
                    >
                      Delete
                    </Button>
                  </div>
                  {deleting === document.id && (
                    <div className="delete-confirm">
                      <span>Delete this file and its source passages?</span>
                      <Button
                        variant="danger"
                        disabled={busy}
                        onClick={() => void deleteDocument(document)}
                      >
                        Confirm delete
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => setDeleting(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="section-footer">
            <Button
              disabled={buildDisabled || busy || pending.length > 0}
              onClick={onBuild}
              aria-describedby="map-availability"
            >
              {building ? "Reading your materials…" : "Build my map"}
            </Button>
            <p id="map-availability" className="muted small">
              {pending.length || queue.uploading
                ? "Finish or remove your pending uploads before building."
                : "Build a saved reference map from your uploaded source passages."}
            </p>
          </div>
        </Card>
        <div className="stack side-column">
          <DuckGrowthGuide />
          {selectedDoc ? (
            <PassageBrowser
              key={`${selectedDoc.id}:${evidenceRevision}`}
              courseId={course.id}
              document={selectedDoc}
              onClose={() => setSelectedDoc(null)}
              onSessionExpired={onSessionExpired}
            />
          ) : (
            <Card className="guide-card">
              <h2>Good to know</h2>
              <p>
                Start with the syllabus for the big picture. Slides and notes fill
                in the details.
              </p>
              <p>
                Each upload is split into source passages. Open{" "}
                <strong>View passages</strong> to check what the duck can read.
              </p>
              <p className="muted small">
                Scanned pages and image-only slides are read by the AI, which
                can make mistakes, so check those passages. For this demo, use
                public or synthetic materials.
              </p>
            </Card>
          )}
          <Card className="next-card">
            <div className="eyebrow">Up next</div>
            <h2>Connect the dots</h2>
            <p className="muted">
              Your map will connect concepts with the passages behind them.
            </p>
            <Button variant="secondary" onClick={() => onStepChange("map")}>
              Go to your map
            </Button>
          </Card>
        </div>
      </div>
    </>
  );
}

function formatBytes(size: number) {
  return size >= 1024 * 1024
    ? `${(size / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.ceil(size / 1024))} KB`;
}
