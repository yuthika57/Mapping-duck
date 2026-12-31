import { useEffect, useRef, useState, type FormEvent } from "react";
import { type Step, type StudyProgress } from "../components/AppLayout";
import { Badge, Button, Card, EmptyState, Notice } from "../components/ui";
import {
  api,
  ApiError,
  errorMessage,
  MAX_COURSES_PER_USER,
  type Course,
} from "../lib/api";
import { useCourseMaps } from "../lib/useCourseMaps";
import {
  rememberComparisonCourse,
  savedComparisonCourse,
  useCourseResults,
} from "../lib/useCourseResults";
import { useCourseFix } from "../lib/useCourseFix";
import { useCourseExam } from "../lib/useCourseExam";
import { useCourseComparisons } from "../lib/useCourseComparisons";
import { useCourseDisputes } from "../lib/useCourseDisputes";
import ContradictionScreen from "./ContradictionScreen";
import MaterialsPanel from "./MaterialsPanel";
import StudyScreen from "./StudyScreen";
import { EMPTY_UPLOAD_QUEUE, useUploadQueues } from "../lib/useUploadQueues";

type Props = {
  userId: number;
  step: Step;
  onStepChange: (step: Step) => void;
  onSessionExpired: () => void;
  /** Reports the selected course's notebook counts, or null while unknown. */
  onProgressChange?: (progress: StudyProgress | null) => void;
};

export default function Workspace({
  userId,
  step,
  onStepChange,
  onSessionExpired,
  onProgressChange,
}: Props) {
  const [courses, setCourses] = useState<Course[]>([]);
  const coursesRef = useRef(courses);
  coursesRef.current = courses;
  const [courseId, setCourseId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  // Upload's "Build my map" opens Map with the file picker showing.
  const [chooseSources, setChooseSources] = useState(false);
  const results = useCourseResults(courseId, onSessionExpired, userId);
  const fix = useCourseFix({ courseId, onSessionExpired });
  const exam = useCourseExam({ userId, courseId, onSessionExpired });
  const comparisons = useCourseComparisons({
    courseId,
    onSessionExpired,
    onSettled: (id) => fix.invalidateCourse(id),
  });
  const disputes = useCourseDisputes({
    onSessionExpired,
    onStart: (origin) =>
      results.beginUpdate(origin.courseId, origin.explanationId),
    onSaved: (_origin, result, revision) => {
      results.applyUpdate(result, revision);
      fix.syncDisputes(result);
    },
    onSettled: (origin, confirmed) => {
      if (!confirmed)
        results.invalidateExplanation(origin.courseId, origin.explanationId);
      fix.invalidateCourse(
        origin.courseId,
        false,
        confirmed ? "dispute" : "uncertain-dispute",
      );
    },
    onRecover: async (origin) => {
      const [result, progress] = await Promise.allSettled([
        results.refresh(origin.courseId, origin.explanationId),
        fix.refreshProgress(origin.courseId),
      ]);
      if (result.status === "fulfilled" && result.value)
        fix.syncDisputes(result.value);
      return (
        result.status === "fulfilled" &&
        !!result.value &&
        progress.status === "fulfilled" &&
        progress.value
      );
    },
  });
  useEffect(() => {
    if (results.entry?.data) fix.syncDisputes(results.entry.data);
  }, [results.entry?.data]);
  const maps = useCourseMaps({
    courseId,
    onSessionExpired,
    onMapDeleted: (id, mapId) => {
      results.clearMap(id, mapId);
      fix.clearMap(id, mapId);
      comparisons.clearMap(id, mapId);
      disputes.clearMap(id, mapId);
      exam.removeMap(id, mapId);
    },
    onMapBuilt: (id) => fix.invalidateCourse(id),
  });
  // Keep the header's duck in step with the notebook. A passed quiz refreshes
  // the notebook. Read it once when a course opens, so the count shows on any
  // step and survives a reload.
  const {
    notebook,
    loading: progressLoading,
    error: progressError,
    stale: progressStale,
  } = fix.progress;
  const { refreshProgress } = fix;
  const notebookMissing = courseId !== null && notebook === null;
  useEffect(() => {
    if (notebookMissing && !progressLoading && !progressError)
      void refreshProgress(courseId);
  }, [
    courseId,
    notebookMissing,
    progressLoading,
    progressError,
    refreshProgress,
  ]);
  const current = notebook?.course_id === courseId ? notebook : null;
  const correctCount = current?.correct_count ?? null;
  const conceptCount = current?.concept_count ?? null;
  // A dispute can remove a previous correct judgment. Do not keep displaying
  // the old mastery count while the authoritative progress is unavailable.
  useEffect(() => {
    if (
      progressStale || progressLoading || progressError ||
      correctCount === null || conceptCount === null
    ) {
      onProgressChange?.(null);
      return;
    }
    onProgressChange?.({ correct: correctCount, total: conceptCount });
  }, [correctCount, conceptCount, progressStale, progressLoading, progressError, onProgressChange]);
  useEffect(() => () => onProgressChange?.(null), [onProgressChange]);
  const mounted = useRef(true);
  const selectedCourse = useRef(courseId);
  selectedCourse.current = courseId;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const uploads = useUploadQueues({
    onSessionExpired,
    onUploaded: (document) => {
      if (
        !mounted.current ||
        !coursesRef.current.some((item) => item.id === document.course_id)
      )
        return;
      maps.invalidateCourse(document.course_id, false);
      setCourses((items) =>
        items.map((item) =>
          item.id === document.course_id
            ? { ...item, document_count: item.document_count + 1 }
            : item,
        ),
      );
    },
  });
  const course = courses.find((item) => item.id === courseId);
  const disputeState = disputes.state(results.entry?.id);
  const compareDispute = disputeState && {
    ...disputeState,
    error: disputeState.error || fix.progress.error,
    recoveryRequired: disputeState.recoveryRequired || fix.progress.stale,
  };
  const courseQueue = course
    ? (uploads.queues[course.id] ?? EMPTY_UPLOAD_QUEUE)
    : EMPTY_UPLOAD_QUEUE;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    api
      .listCourses(controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setCourses(items);
        setCourseId((selected) => {
          const remembered = selected ?? savedComparisonCourse(userId);
          return items.some((item) => item.id === remembered)
            ? remembered
            : (items[0]?.id ?? null);
        });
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
  }, [attempt, onSessionExpired, userId]);

  useEffect(() => {
    if (!loading && !error) rememberComparisonCourse(userId, courseId);
  }, [courseId, error, loading, userId]);

  function fail(failure: unknown) {
    if (!mounted.current) return;
    if (failure instanceof ApiError && failure.status === 401)
      onSessionExpired();
    else setError(errorMessage(failure));
  }

  async function createCourse(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError("");
    try {
      const item = await api.createCourse(name);
      if (!mounted.current) return;
      setCourses((items) => [...items, item]);
      setCourseId(item.id);
      setName("");
      setCreating(false);
      setConfirmDelete(false);
      onStepChange("upload");
    } catch (failure) {
      fail(failure);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function deleteCourse() {
    if (!course || courseQueue.uploading) return;
    setBusy(true);
    setError("");
    try {
      await api.deleteCourse(course.id);
      if (!mounted.current) return;
      coursesRef.current = coursesRef.current.filter(
        (item) => item.id !== course.id,
      );
      maps.clearCourse(course.id);
      results.clearCourse(course.id);
      fix.clearCourse(course.id);
      comparisons.clearCourse(course.id);
      disputes.clearCourse(course.id);
      exam.removeCourse(course.id);
      const remaining = courses.filter((item) => item.id !== course.id);
      setCourses((items) => items.filter((item) => item.id !== course.id));
      setCourseId(remaining[0]?.id ?? null);
      setConfirmDelete(false);
      uploads.clearCourse(course.id);
      setDrafts((items) => {
        const next = { ...items };
        delete next[course.id];
        return next;
      });
    } catch (failure) {
      fail(failure);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <div className="stack workspace">
      <div className="course-toolbar">
        <label className="field course-select">
          Course
          <select
            value={courseId ?? ""}
            disabled={loading || busy || courses.length === 0}
            onChange={(event) => {
              setCourseId(Number(event.target.value));
              setConfirmDelete(false);
            }}
          >
            {courses.length === 0 && <option value="">No courses yet</option>}
            {courses.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        {course && (
          <Badge tone="neutral">
            {course.document_count}{" "}
            {course.document_count === 1 ? "file" : "files"}
          </Badge>
        )}
        <div className="toolbar-actions">
          <Button
            variant="secondary"
            disabled={loading || busy || courses.length >= MAX_COURSES_PER_USER}
            onClick={() => {
              setCreating(!creating);
              setConfirmDelete(false);
            }}
          >
            New course
          </Button>
          {course && (
            <Button
              variant="ghost"
              disabled={busy || courseQueue.uploading}
              title={
                courseQueue.uploading
                  ? "Wait for this course’s uploads to finish before deleting it."
                  : undefined
              }
              onClick={() => {
                setConfirmDelete(true);
                setCreating(false);
              }}
            >
              Delete course
            </Button>
          )}
        </div>
      </div>
      {courses.map((item) => {
        const queue = uploads.queues[item.id];
        if (
          !queue ||
          (step === "upload" && courseId === item.id) ||
          (!queue.status && !queue.pending.length)
        )
          return null;
        return (
          <Notice key={item.id} tone="info">
            <span>
              <strong>{item.name}:</strong>{" "}
              {queue.status ||
                `${queue.pending.length} files selected for upload.`}
            </span>
            {queue.uploading && (
              <span>
                You can keep studying. These files will continue uploading to
                this course.
              </span>
            )}
            <div>
              <Button
                variant="secondary"
                onClick={() => {
                  setCourseId(item.id);
                  setConfirmDelete(false);
                  onStepChange("upload");
                }}
              >
                View uploads for {item.name}
              </Button>
            </div>
          </Notice>
        );
      })}
      {error && (
        <Notice tone="error">
          <span>{error}</span>
          <Button
            variant="secondary"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Reload courses
          </Button>
        </Notice>
      )}
      {(creating || (!loading && !error && courses.length === 0)) && (
        <Card>
          {courses.length ? (
            <h2>Add a course</h2>
          ) : (
            <h1>Start with a course</h1>
          )}
          <p className="muted">
            Keep each class’s materials together in its own study space.
          </p>
          <form
            className="inline-form"
            onSubmit={(event) => void createCourse(event)}
          >
            <label className="field">
              Course name
              <input
                placeholder="e.g. Intro to Systems"
                required
                maxLength={120}
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <Button type="submit" disabled={busy || !name.trim()}>
              {busy ? "Creating…" : "Create course"}
            </Button>
            {courses.length > 0 && (
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => setCreating(false)}
              >
                Cancel
              </Button>
            )}
          </form>
        </Card>
      )}
      {confirmDelete && course && (
        <Notice tone="info">
          <span>
            Delete “{course.name}” and all of its files, maps, study history and exams? This
            cannot be undone.
          </span>
          <div className="button-row">
            <Button
              variant="danger"
              disabled={busy || courseQueue.uploading}
              onClick={() => void deleteCourse()}
            >
              {busy ? "Deleting…" : "Confirm delete course"}
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => setConfirmDelete(false)}
            >
              Cancel
            </Button>
          </div>
        </Notice>
      )}
      {loading ? (
        <Card>
          <p role="status">Loading your courses…</p>
        </Card>
      ) : course ? (
        step === "upload" ? (
          <MaterialsPanel
            key={course.id}
            course={course}
            onSessionExpired={onSessionExpired}
            onStepChange={onStepChange}
            uploads={uploads}
            mutationsDisabled={busy}
            evidenceRevision={maps.revision}
            buildDisabled={
              !maps.hasPassages ||
              maps.loading ||
              maps.building ||
              maps.deleting ||
              maps.recoveryRequired ||
              maps.summaries.length >= 20
            }
            building={maps.building}
            onBuild={() => {
              if (courseQueue.uploading || courseQueue.pending.length) return;
              setChooseSources(true);
              onStepChange("map");
            }}
            onDeleted={(document) => {
              if (
                !mounted.current ||
                !coursesRef.current.some(
                  (item) => item.id === document.course_id,
                )
              )
                return;
              maps.invalidateCourse(document.course_id, true);
              results.invalidateCourse(document.course_id);
              fix.invalidateCourse(document.course_id, true);
              exam.invalidateSources(document.course_id);
              setCourses((items) =>
                items.map((item) =>
                  item.id === document.course_id
                    ? {
                        ...item,
                        document_count: Math.max(0, item.document_count - 1),
                      }
                    : item,
                ),
              );
            }}
            onCountChange={(count) =>
              setCourses((items) =>
                items.map((item) =>
                  item.id === course.id
                    ? { ...item, document_count: count }
                    : item,
                ),
              )
            }
          />
        ) : step === "check" ? (
          <ContradictionScreen
            key={course.id}
            course={course}
            uploadsPending={
              courseQueue.uploading || courseQueue.pending.length > 0
            }
            onUpload={() => onStepChange("upload")}
            onSessionExpired={onSessionExpired}
          />
        ) : (
          <StudyScreen
            step={step}
            course={course}
            draft={drafts[course.id] ?? ""}
            onDraftChange={(text) =>
              setDrafts((items) => ({ ...items, [course.id]: text }))
            }
            onStepChange={onStepChange}
            maps={maps}
            fix={fix}
            exam={exam}
            dispute={compareDispute}
            onDispute={(flag) => {
              const result = results.entry?.data;
              if (!result || result.course_id !== course.id || flag.disputed)
                return;
              void disputes.dispute({
                courseId: course.id,
                mapId: result.map_id,
                explanationId: result.id,
                flagId: flag.id,
              });
            }}
            onRetryDisputeRefresh={() => {
              if (results.entry) void disputes.refresh(results.entry.id);
            }}
            comparing={comparisons.pending}
            onCompare={(mapId, topic, text, followUp) =>
              comparisons.create(course.id, mapId, topic, text, followUp)
            }
            onOpenSaved={(id, mapId) => results.open(course.id, id, mapId)}
            chooseSources={chooseSources}
            onChooseSourcesShown={() => setChooseSources(false)}
            onBackToComparison={() => {
              const target = fix.entry?.target;
              if (target?.explanationId)
                results.open(course.id, target.explanationId, target.mapId);
              onStepChange("compare");
            }}
            uploadsPending={
              courseQueue.uploading || courseQueue.pending.length > 0
            }
            resultPending={
              !!results.entry && !results.entry.data && !results.entry.error
            }
            resultError={results.entry?.error ?? ""}
            onResultRetry={() => void results.refresh(course.id)}
            result={results.entry?.data ?? null}
            onResult={(result) => {
              if (
                !mounted.current ||
                selectedCourse.current !== course.id ||
                maps.getRevision(course.id) !== maps.revision ||
                result.course_id !== course.id ||
                result.map_id !== maps.selectedId
              )
                return;
              results.save(result);
              onStepChange("compare");
            }}
            onSessionExpired={onSessionExpired}
          />
        )
      ) : (
        !error &&
        courses.length === 0 && (
          <Card>
            <EmptyState title="A fresh start for your next big idea">
              Create a course above, then add the materials you want to
              understand.
            </EmptyState>
          </Card>
        )
      )}
    </div>
  );
}
