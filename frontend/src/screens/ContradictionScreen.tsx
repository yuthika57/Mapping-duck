import { useEffect, useRef, useState } from "react";
import { Badge, Button, Card, EmptyState, Notice, PageHeading } from "../components/ui";
import {
  api,
  ApiError,
  errorMessage,
  type ContradictionCheck,
  type ContradictionItem,
  type ContradictionResolution,
  type ContradictionSide,
  type Course,
} from "../lib/api";

type Props = {
  course: Course;
  uploadsPending: boolean;
  onUpload: () => void;
  onSessionExpired: () => void;
};

const CHOICES: { value: ContradictionResolution; label: string }[] = [
  { value: "trust_notes", label: "My notes are right" },
  { value: "trust_materials", label: "The slides are right" },
  { value: "office_hours", label: "Ask at office hours" },
];

const CHOSEN: Record<ContradictionResolution, string> = {
  trust_notes: "You chose your notes.",
  trust_materials: "You chose the slides or syllabus.",
  office_hours: "You will ask at office hours.",
};

/** Masked proxy/model failures get context; 4xx details come from the server. */
function checkError(failure: unknown): string {
  if (!(failure instanceof ApiError)) return errorMessage(failure);
  if (failure.status === 502)
    return "The model returned an unusable answer. Nothing was saved. Try the check again.";
  if (failure.status === 503)
    return "The model is unavailable right now. Nothing was saved. Try again in a minute.";
  if (failure.status >= 500)
    return "The server could not run the check. Try again in a moment.";
  if (failure.status === 0)
    return "The check response was lost or took too long. Reload the latest check before running another: the server may already have saved it.";
  return errorMessage(failure);
}

function Side({ title, side }: { title: string; side: ContradictionSide }) {
  return (
    <div className="conflict-side">
      <h4>{title}</h4>
      <p>{side.claim}</p>
      <blockquote className="small">
        “{side.quote}”
        <span className="source-location">
          {" "}
          {side.location ?? "Source file deleted since this check"}
        </span>
      </blockquote>
    </div>
  );
}

function ConflictCard({
  item,
  saving,
  onResolve,
}: {
  item: ContradictionItem;
  saving: boolean;
  onResolve: (value: ContradictionResolution | null) => void;
}) {
  return (
    <li
      className={`flag-card conflict-card${item.resolution ? " conflict-card--resolved" : ""}`}
    >
      <div className="flag-card__head">
        <h3>{item.topic}</h3>
        {item.resolution && <Badge tone="success">Decided</Badge>}
      </div>
      <div className="conflict-sides">
        <Side title="Your notes say" side={item.notes} />
        <Side title="Your slides or syllabus say" side={item.materials} />
      </div>
      <div
        className="button-row conflict-choices"
        role="group"
        aria-label={`Which source is right about ${item.topic}?`}
      >
        {CHOICES.map((choice) => (
          <Button
            key={choice.value}
            variant={item.resolution === choice.value ? "primary" : "secondary"}
            aria-pressed={item.resolution === choice.value}
            disabled={saving}
            onClick={() =>
              onResolve(item.resolution === choice.value ? null : choice.value)
            }
          >
            {choice.label}
          </Button>
        ))}
      </div>
      {item.resolution && (
        <p className="muted small">
          {CHOSEN[item.resolution]} Click the choice again to clear it.
        </p>
      )}
    </li>
  );
}

/** Notes check: where the student's notes disagree with their slides or syllabus. */
export default function ContradictionScreen({
  course,
  uploadsPending,
  onUpload,
  onSessionExpired,
}: Props) {
  const [check, setCheck] = useState<ContradictionCheck | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const mounted = useRef(true);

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
      .latestContradictionCheck(course.id, controller.signal)
      .then((latest) => {
        if (!controller.signal.aborted) setCheck(latest);
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 404)
          setCheck(null);
        else if (failure instanceof ApiError && failure.status === 401)
          onSessionExpired();
        else setLoadError(errorMessage(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [course.id, attempt, onSessionExpired]);

  function fail(failure: unknown) {
    if (!mounted.current) return;
    if (failure instanceof ApiError && failure.status === 401)
      onSessionExpired();
    else setError(checkError(failure));
  }

  async function run() {
    setRunning(true);
    setError("");
    setConfirmDelete(false);
    try {
      const result = await api.runContradictionCheck(course.id);
      if (mounted.current) setCheck(result);
    } catch (failure) {
      fail(failure);
    } finally {
      if (mounted.current) setRunning(false);
    }
  }

  async function resolve(
    item: ContradictionItem,
    resolution: ContradictionResolution | null,
  ) {
    setSaving(item.id);
    setError("");
    try {
      const updated = await api.resolveContradiction(item.id, resolution);
      if (!mounted.current) return;
      setCheck((current) =>
        current && {
          ...current,
          contradictions: current.contradictions.map((c) =>
            c.id === updated.id ? updated : c,
          ),
        },
      );
    } catch (failure) {
      fail(failure);
    } finally {
      if (mounted.current) setSaving(null);
    }
  }

  async function remove() {
    if (!check) return;
    setDeleting(true);
    setError("");
    try {
      await api.deleteContradictionCheck(check.id);
      if (!mounted.current) return;
      setConfirmDelete(false);
      // An older saved check may remain; show it, or the empty state.
      setAttempt((value) => value + 1);
    } catch (failure) {
      fail(failure);
    } finally {
      if (mounted.current) setDeleting(false);
    }
  }

  const busy = running || deleting || saving !== null;
  const runLabel = running
    ? "Checking… this can take a minute"
    : check
      ? "Run a new check"
      : "Check my notes";
  const runButton = (
    <Button
      variant={check && !check.stale ? "secondary" : "primary"}
      disabled={busy || loading || uploadsPending}
      title={
        uploadsPending
          ? "Wait for this course’s uploads to finish first."
          : undefined
      }
      onClick={() => void run()}
    >
      {runLabel}
    </Button>
  );
  const items = check?.contradictions ?? [];
  const open = items.filter((item) => !item.resolution).length;

  return (
    <>
      <PageHeading
        eyebrow={course.name}
        badge={
          check && (
            <Badge tone={open ? "warning" : "success"}>
              {items.length === 0
                ? "No disagreements"
                : `${open} of ${items.length} still to decide`}
            </Badge>
          )
        }
        title="Do your notes match your slides?"
      />
      <div className="content-grid">
        <Card>
          {error && <Notice tone="error">{error}</Notice>}
          {running && (
            <Notice tone="info">
              Reading your notes against your slides and syllabus…
            </Notice>
          )}
          {loading ? (
            <p role="status">Loading your latest check…</p>
          ) : loadError ? (
            <Notice tone="error">
              <span>{loadError}</span>
              <Button
                variant="secondary"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Reload latest check
              </Button>
            </Notice>
          ) : !check ? (
            <EmptyState
              title="No check yet"
              action={
                <div className="button-row">
                  {runButton}
                  <Button variant="ghost" onClick={onUpload}>
                    View my materials
                  </Button>
                </div>
              }
            >
              The duck reads your notes files against your slides and syllabus
              and lists every place they disagree, with a quote from each side.
              You need at least one notes file and one slides or syllabus file.
            </EmptyState>
          ) : (
            <>
              <p className="muted small">
                Saved check #{check.id} ·{" "}
                {new Date(check.created_at).toLocaleString()} · compared{" "}
                {check.notes_count} notes{" "}
                {check.notes_count === 1 ? "passage" : "passages"} with{" "}
                {check.materials_count} slide and syllabus{" "}
                {check.materials_count === 1 ? "passage" : "passages"}
              </p>
              {check.stale && (
                <Notice tone="info">
                  Your files changed after this check. Run a new check to include
                  them.
                </Notice>
              )}
              {items.length === 0 ? (
                <div className="empty-inline">
                  Your notes and your slides agree. The duck found nothing that
                  contradicts.
                </div>
              ) : (
                <ul className="flag-list" aria-label="Disagreements">
                  {items.map((item) => (
                    <ConflictCard
                      key={item.id}
                      item={item}
                      saving={saving === item.id || running || deleting}
                      onResolve={(value) => void resolve(item, value)}
                    />
                  ))}
                </ul>
              )}
              {check.removed_count > 0 && (
                <p className="muted small">
                  The duck left out {check.removed_count}{" "}
                  {check.removed_count === 1 ? "possible disagreement" : "possible disagreements"}{" "}
                  it could not back with a quote from each side.
                </p>
              )}
              <div className="button-row">
                {runButton}
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                >
                  Delete this check
                </Button>
              </div>
              {confirmDelete && (
                <Notice tone="info">
                  <span>
                    Delete check #{check.id} and your choices on it? This cannot
                    be undone.
                  </span>
                  <div className="button-row">
                    <Button
                      variant="danger"
                      disabled={deleting}
                      onClick={() => void remove()}
                    >
                      {deleting ? "Deleting…" : "Confirm delete check"}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={deleting}
                      onClick={() => setConfirmDelete(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                </Notice>
              )}
    </>
        )}
      </Card>
      <Card className="guide-card">
        <h2>You decide who is right</h2>
        <p className="muted">
          The duck only points out where your sources disagree. It never says
          which one is correct: notes can have typos, and slides can be out of
          date.
        </p>
        <p className="muted small">
          Each check reads all your files at once and counts as 3 AI
          requests toward your limit. A course keeps up to 20 saved checks.
        </p>
      </Card>
    </div>
    </>
  );
}
