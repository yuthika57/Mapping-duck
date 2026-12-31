import { useEffect, useState } from "react";
import { Badge, Button, Card, EmptyState, Notice, PageHeading } from "../components/ui";
import MapViewer from "../components/map/MapViewer";
import MapSourcePicker from "./MapSourcePicker";
import ShareMapPanel from "./ShareMapPanel";
import type { ConceptMap, Course } from "../lib/api";
import type { CourseMaps } from "../lib/useCourseMaps";

type Props = {
  course: Course;
  maps: CourseMaps;
  uploadsPending: boolean;
  /** Start with the file picker open (Upload's "Build my map"). */
  chooseSources?: boolean;
  onChooseSourcesShown?: () => void;
  onUpload: () => void;
  onExplain: () => void;
  onExam?: () => void;
  onSessionExpired: () => void;
};

export default function MapScreen({
  course,
  maps,
  uploadsPending,
  chooseSources = false,
  onChooseSourcesShown,
  onUpload,
  onExplain,
  onExam,
  onSessionExpired,
}: Props) {
  const [confirm, setConfirm] = useState<number | null>(null);
  const [choosing, setChoosing] = useState(chooseSources);
  const [sharing, setSharing] = useState(false);
  useEffect(() => {
    if (chooseSources) {
      setChoosing(true);
      onChooseSourcesShown?.(); // a one-time request: clear it once shown
    }
  }, [chooseSources, onChooseSourcesShown]);
  const busy = maps.building || maps.deleting;
  const canBuild =
    maps.hasPassages &&
    !uploadsPending &&
    !busy &&
    !maps.loading &&
    !maps.recoveryRequired &&
    maps.summaries.length < 20;
  // Rebuilding starts from the current map's files; old maps used every file.
  const preselect =
    maps.map?.sources
      ?.map((source) => source.document_id)
      .filter((id): id is number => id !== null) ?? null;
  async function build(documentIds: number[]) {
    if (await maps.build(documentIds)) setChoosing(false);
  }
  async function remove(id: number) {
    if (await maps.deleteMap(id)) {
      setConfirm(null);
    }
  }
  return (
    <div className="stack">
      <PageHeading
        eyebrow={course.name}
        badge={maps.map?.stale && <Badge tone="warning">Files changed</Badge>}
        title="Your reference map"
      />
      <Card>
        <div className="button-row map-toolbar">
          {maps.summaries.length > 0 && (
            <label className="field">
              Saved map
              <select
                value={maps.selectedId ?? ""}
                disabled={busy}
                onChange={(event) => {
                  setConfirm(null);
                  maps.selectMap(Number(event.target.value));
                }}
              >
                {maps.summaries.map((item) => (
                  <option key={item.id} value={item.id}>
                    Map #{item.id} ·{" "}
                    {new Date(item.created_at).toLocaleString()}
                    {item.stale ? " · Files changed" : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Button
            disabled={!canBuild || choosing}
            onClick={() => {
              setConfirm(null);
              setChoosing(true);
            }}
          >
            {maps.building
              ? "Reading your materials…"
              : maps.summaries.length
                ? "Rebuild my map"
                : "Build my map"}
          </Button>
          <Button
            variant="secondary"
            disabled={busy || maps.loading}
            onClick={() => void maps.refresh()}
          >
            Reload saved maps
          </Button>
          {maps.selectedId !== null && (
            <Button
              variant="secondary"
              disabled={busy || maps.loading || !maps.map || !onExam}
              onClick={onExam}
            >
              Start exam
            </Button>
          )}
          {maps.selectedId !== null && (
            <Button
              variant="secondary"
              disabled={busy || !maps.map}
              aria-expanded={sharing}
              onClick={() => setSharing(!sharing)}
            >
              Share map
            </Button>
          )}
          {maps.selectedId !== null && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => setConfirm(maps.selectedId)}
            >
              Delete saved map
            </Button>
          )}
        </div>
        {confirm !== null && (
          <Notice tone="info">
            <span>
              Delete saved map #{confirm}, its explanations, quizzes, exams and results?
              This cannot be undone.
            </span>
            <div className="button-row">
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => void remove(confirm)}
              >
                Confirm delete map
              </Button>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => setConfirm(null)}
              >
                Cancel
              </Button>
            </div>
          </Notice>
        )}
        {uploadsPending && (
          <Notice tone="info">
            <span>
              Finish or remove pending uploads before building a map.
            </span>
            <Button variant="secondary" onClick={onUpload}>
              View uploads
            </Button>
          </Notice>
        )}
        {maps.summaries.length >= 20 && (
          <Notice tone="info">
            You have 20 saved maps. Delete an old map before rebuilding.
          </Notice>
        )}
        {maps.error && (
          <Notice tone="error">
            <span>{maps.error}</span>
            <Button
              variant="secondary"
              disabled={busy || maps.loading}
              onClick={() => void maps.refresh()}
            >
              Retry map loading
            </Button>
          </Notice>
        )}
        {maps.map && <MapSources sources={maps.map.sources} />}
        {maps.loading && <p role="status">Loading your map…</p>}
        {maps.building && (
          <p role="status">
            Reading your materials… This can take a few minutes.
          </p>
        )}
        {maps.map?.stale && (
          <Notice tone="info">
            Your files changed. Rebuild to update this map.
          </Notice>
        )}
        {!!maps.map?.removed_count && (
          <p className="muted small">
            {maps.map.removed_count} citations, concepts, or relationships were
            left out after checking the map.
          </p>
        )}
        {!maps.map && !maps.loading && !maps.error && !maps.building && (
          <EmptyState
            title={
              maps.hasPassages
                ? "Your materials are ready"
                : course.document_count
                  ? "No readable passages yet"
                  : "Start with your materials"
            }
            action={
              !maps.hasPassages ? (
                <Button variant="secondary" onClick={onUpload}>
                  View my materials
                </Button>
              ) : undefined
            }
          >
            {maps.hasPassages
              ? "Build a map to connect ideas in your materials."
              : "Add notes, slides, or a PDF with readable text."}
          </EmptyState>
        )}
      </Card>
      {choosing && (
        <MapSourcePicker
          courseId={course.id}
          preselect={preselect}
          building={maps.building}
          canBuild={!!canBuild}
          onBuild={(ids) => void build(ids)}
          onCancel={() => setChoosing(false)}
          onSessionExpired={onSessionExpired}
        />
      )}
      {sharing && maps.map && (
        <ShareMapPanel
          key={maps.map.id}
          mapId={maps.map.id}
          onClose={() => setSharing(false)}
          onSessionExpired={onSessionExpired}
        />
      )}
      {maps.map && (
        <MapViewer
          key={`${course.id}:${maps.map.id}:${maps.revision}`}
          map={maps.map}
          topic={maps.topic}
          onTopicChange={maps.setTopic}
          onExplain={onExplain}
          onSessionExpired={onSessionExpired}
          evidenceRevision={maps.revision}
        />
      )}
    </div>
  );
}

/** "Built from" line under the map toolbar. */
function MapSources({ sources }: { sources: ConceptMap["sources"] }) {
  if (!sources)
    return (
      <p className="muted small">
        Built from all course materials at the time.
      </p>
    );
  return (
    <p className="muted small">
      Built from {sources.length} {sources.length === 1 ? "file" : "files"}:{" "}
      {sources.map((source, index) => (
        <span key={`${source.filename}:${index}`}>
          {index > 0 && ", "}
          {source.filename}
          {source.deleted && " (deleted)"}
        </span>
      ))}
    </p>
  );
}
