import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Notice,
} from "../components/ui";
import duckExam from "../assets/duck-exam.webp";
import SourceReader from "../components/SourceReader";
import {
  MAX_EXAM_ANSWER_CHARS,
  type Course,
  type ExamCriterionResult,
  type ExamTargetResult,
  type ExamTargetStatus,
  type MapSummary,
} from "../lib/api";
import type { CourseExamController } from "../lib/useCourseExam";
import type { FixTarget } from "../lib/useCourseFix";
import "./exam.css";

type Props = {
  course: Course;
  maps: MapSummary[];
  selectedMapId: number | null;
  exam: CourseExamController;
  onFix: (target: FixTarget) => void;
  onMap: () => void;
  onSessionExpired: () => void;
};
const labels: Record<ExamTargetStatus, string> = {
  understood: "Understood in this exam",
  needs_practice: "Needs practice",
  untested: "Untested",
};
const date = (value: string) => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
};
function Status({ status }: { status: ExamTargetStatus }) {
  return (
    <Badge
      tone={
        status === "understood"
          ? "success"
          : status === "needs_practice"
            ? "warning"
            : "neutral"
      }
    >
      {labels[status]}
    </Badge>
  );
}
const questionLabels: Record<ExamTargetStatus, string> = {
  understood: "Covered",
  needs_practice: "Revisit first",
  untested: "Not assessed",
};
function untestedReason(reason: string) {
  return reason === "not_asked"
    ? "Not asked in these three questions."
    : "Assessment unavailable. No deficiency is inferred.";
}

export default function ExamScreen({
  course,
  maps,
  selectedMapId,
  exam,
  onFix,
  onMap,
  onSessionExpired,
}: Props) {
  const { state } = exam;
  const [validation, setValidation] = useState("");
  const [choosing, setChoosing] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const busy = Boolean(state.busy || state.pending);
  const result =
    state.attempt?.state === "completed" ? state.attempt.results : null;
  useEffect(() => {
    if (state.mapId === null && selectedMapId !== null)
      exam.selectMap(selectedMapId);
  }, [state.mapId, selectedMapId, exam.selectMap]);
  useEffect(
    () => setValidation(""),
    [course.id, state.exam?.id, state.attempt?.id],
  );
  useEffect(() => setChoosing(false), [course.id, state.exam?.id]);
  useEffect(() => {
    if (result) heading.current?.focus();
  }, [state.attempt?.id, result !== null]);
  const questions = [...(state.exam?.questions ?? [])].sort(
    (a, b) => a.position - b.position,
  );
  const answered = questions.filter((q) =>
    (state.answers[q.id] ?? "").trim(),
  ).length;
  const selectedMap = maps.find((map) => map.id === state.mapId);

  const failed = state.attempt?.state === "failed" && !state.pending;
  const phase = !state.exam || choosing
    ? "setup"
    : result
      ? "results"
      : failed
        ? "retry"
        : "writing";
  const line =
    state.busy === "grade"
      ? "Hang on, I’m reading your answers."
      : state.busy === "generate"
        ? "Sharpening pencils. Three questions coming up."
        : phase === "setup"
          ? "Want to do a practice exam together? I’ve got my own paper."
          : phase === "retry"
            ? "Your answers are safe. Take a breath. You can retry when you’re ready."
            : phase === "results"
              ? result!.questions.some((q) => q.status === "needs_practice")
                ? "Want to see which answer I’d revisit first?"
                : "Let’s look through your answers together."
              : "I’ve got my own paper. See you after question three.";
  const controlsDisabled = busy || state.loading;

  function submit(event?: FormEvent) {
    event?.preventDefault();
    const invalid = questions.find((q) => {
      const answer = (state.answers[q.id] ?? "").trim();
      return !answer || answer.length > MAX_EXAM_ANSWER_CHARS;
    });
    if (invalid || questions.length !== 3) {
      setValidation(
        "Answer all three questions before submitting. Each answer can use up to 2,000 characters.",
      );
      if (invalid)
        form.current
          ?.querySelector<HTMLTextAreaElement>(`[name="answer-${invalid.id}"]`)
          ?.focus();
      return;
    }
    setValidation("");
    void exam.submit();
  }
  function fixTarget(target: ExamTargetResult, nodeId: string, label: string) {
    if (!state.exam || !state.attempt) return;
    const criterion = result?.questions
      .flatMap((q) => q.criteria)
      .find((c) => c.target_id === target.id && c.status === "needs_practice");
    onFix({
      courseId: course.id,
      mapId: state.exam.map_id,
      nodeId,
      label,
      origin: "exam",
      examId: state.exam.id,
      attemptId: state.attempt.id,
      reason: criterion?.evidence_available ? criterion.feedback : undefined,
      citation: criterion?.evidence_available ? criterion.citation : null,
      ...(target.kind === "relationship" && {
        relationshipContext: target.label,
      }),
    });
  }
  function actions(target: ExamTargetResult) {
    if (target.status !== "needs_practice") return null;
    if (target.kind === "concept" && target.node_id)
      return (
        <Button
          variant="secondary"
          onClick={() => fixTarget(target, target.node_id!, target.label)}
        >
          Fix {target.label}
        </Button>
      );
    const endpoints = [
      {
        id: target.source,
        label: target.source_label ?? target.source ?? "source concept",
      },
      {
        id: target.target,
        label: target.target_label ?? target.target ?? "target concept",
      },
    ].filter(
      (endpoint, index, all) =>
        endpoint.id &&
        all.findIndex((other) => other.id === endpoint.id) === index,
    );
    return (
      <div className="stack">
        <p className="muted small">
          Fix practices these concepts and their neighbors; it does not reassess
          this relationship.
        </p>
        <div className="button-row">
          {endpoints.map((endpoint) => (
            <Button
              key={endpoint.id}
              variant="secondary"
              onClick={() => fixTarget(target, endpoint.id!, endpoint.label)}
            >
              Practice {endpoint.label}
            </Button>
          ))}
        </div>
      </div>
    );
  }
  function criterionFeedback(criterion: ExamCriterionResult) {
    return (
      <li key={criterion.id} className="exam-criterion stack">
        <Status status={criterion.status} />
        {criterion.status === "untested" && (
          <p className="muted">{untestedReason(criterion.reason)}</p>
        )}
        {criterion.student_quote && (
          <p>
            <strong>Your words:</strong> “{criterion.student_quote}”
          </p>
        )}
        {criterion.evidence_available && !state.sourcesInvalidated ? (
          <>
            {criterion.feedback && <p>{criterion.feedback}</p>}
            {criterion.expected && (
              <p>
                <strong>Expected idea:</strong> {criterion.expected}
              </p>
            )}
            {criterion.citation && (
              <SourceReader
                key={`${state.attempt?.id}:${state.revision}:${criterion.id}`}
                citation={criterion.citation}
                onSessionExpired={onSessionExpired}
              />
            )}
          </>
        ) : (
          criterion.status !== "untested" && (
            <p className="muted">
              Source unavailable. This is a historical judgment; its source
              feedback is hidden.
            </p>
          )
        )}
      </li>
    );
  }

  const createLabel =
    state.busy === "generate"
      ? "Creating exam…"
      : state.exams.length === 0 && !state.exam
        ? "Create practice exam"
        : "Create another exam";

  const mapPicker = (
    <div className="button-row exam-map-choice">
      <label htmlFor="exam-map">Saved map</label>
      <select
        id="exam-map"
        value={state.mapId ?? ""}
        disabled={controlsDisabled}
        onChange={(event) => exam.selectMap(Number(event.target.value))}
      >
        <option value="" disabled>
          Choose a saved map
        </option>
        {maps.map((map) => (
          <option key={map.id} value={map.id}>
            Map {map.id} · {date(map.created_at)}
            {map.stale ? " · sources changed" : ""}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <div className="exam-screen exam-redesign stack" data-phase={phase}>
      <header className="exam-hero">
        <div>
          <p className="eyebrow">{course.name}</p>
          <h1>Exam mode</h1>
          <p className="exam-meta">
            {state.exam && <span>Map {state.exam.map_id}</span>}
            <span>Three short answers</span>
          </p>
        </div>
        <figure className="exam-duck">
          <img
            src={duckExam}
            alt="Duck working through his own exam at a tiny desk"
          />
          <figcaption>
            <b>Duck</b>
            <span aria-live="polite">{line}</span>
          </figcaption>
        </figure>
      </header>

      {phase === "setup" && (
        <Card className="stack">
          <h2>Choose a saved map</h2>
          {mapPicker}
          {maps.length === 0 && (
            <EmptyState title="Save a map first">
              <p>
                Build a map from your materials, then return here to create an
                exam.
              </p>
            </EmptyState>
          )}
          {selectedMap?.stale && (
            <Notice>
              This saved map's sources have changed. An exam can use only
              evidence still available from its source files.
            </Notice>
          )}
          <p>
            Answer three short questions about concepts and relationships from
            this map. You’ll see feedback after you submit all three.
          </p>
          <div className="exam-actions">
            {state.mapId && (
              <Button
                disabled={controlsDisabled}
                onClick={() => void exam.create()}
              >
                {createLabel}
              </Button>
            )}
            {choosing && (
              <Button variant="secondary" onClick={() => setChoosing(false)}>
                Back to exam {state.exam?.id}
              </Button>
            )}
            <Button variant="ghost" onClick={onMap}>
              Back to map
            </Button>
          </div>
        </Card>
      )}

      {state.loading && <Notice>Loading saved exam…</Notice>}
      {state.error && phase !== "retry" && (
        <Notice tone="error">{state.error}</Notice>
      )}
      {state.pending && (
        <Notice>
          <p>
            {state.busy === "grade"
              ? "Grading all three answers…"
              : state.busy === "generate"
                ? "Preparing three source-backed questions…"
                : "A request is pending or its outcome needs checking."}
          </p>
          <div className="button-row">
            <Button
              variant="secondary"
              disabled={Boolean(state.busy)}
              onClick={() => void exam.recover()}
            >
              Check request status
            </Button>
            <Button
              variant="ghost"
              disabled={Boolean(state.busy)}
              onClick={() => void exam.cancelPending()}
            >
              Cancel pending request
            </Button>
          </div>
        </Notice>
      )}

      {state.exam && phase === "retry" && (
        <div className="exam-recovery" role="status">
          <div>
            <h2>Your answers are saved</h2>
            <p>
              {state.error ||
                "Grading didn’t finish. You can retry with the same answers."}
            </p>
          </div>
          <Button
            disabled={
              controlsDisabled ||
              !state.exam.evidence_available ||
              state.sourcesInvalidated
            }
            onClick={() => submit()}
          >
            Retry grading
          </Button>
        </div>
      )}

      {state.exam && (phase === "writing" || phase === "retry") && (
        <form
          ref={form}
          onSubmit={submit}
          noValidate
          className="exam-sheet"
          aria-labelledby="exam-answers-title"
        >
          <div>
            <h2 id="exam-answers-title">Your answers</h2>
            <p className="muted">
              A few sentences each is enough. You can write “I don’t know.”
            </p>
          </div>
          {!state.exam.evidence_available && (
            <Notice>
              Some required evidence is unavailable. Refresh the exam or create
              another from available sources before submitting.
            </Notice>
          )}
          {questions.map((question, index) => {
            const value = state.answers[question.id] ?? "";
            const ready = Boolean(value.trim());
            return (
              <Card key={question.id} className="exam-question">
                <div className="exam-question-top">
                  <label htmlFor={`exam-answer-${question.id}`}>
                    <span className="exam-step-label">
                      Question {index + 1}
                    </span>
                    {question.prompt}
                  </label>
                  <span className="exam-state" data-ready={String(ready)}>
                    {ready ? "Answered" : "Unanswered"}
                  </span>
                </div>
                <textarea
                  id={`exam-answer-${question.id}`}
                  name={`answer-${question.id}`}
                  rows={4}
                  maxLength={MAX_EXAM_ANSWER_CHARS}
                  value={value}
                  disabled={
                    controlsDisabled || state.attempt?.state === "pending"
                  }
                  aria-describedby={`exam-count-${question.id}`}
                  onChange={(event) =>
                    exam.setAnswer(question.id, event.target.value)
                  }
                />
                <span
                  className="exam-count"
                  id={`exam-count-${question.id}`}
                  data-near={String(
                    value.length >= MAX_EXAM_ANSWER_CHARS * 0.9,
                  )}
                >
                  {value.length} / {MAX_EXAM_ANSWER_CHARS} characters
                </span>
              </Card>
            );
          })}
          {validation && <Notice tone="error">{validation}</Notice>}
          <div className="exam-actions exam-submit-row">
            <output role="status">
              {answered} of {questions.length || 3} answered
            </output>
            {phase === "writing" && (
              <Button
                type="submit"
                disabled={
                  controlsDisabled ||
                  !state.exam.evidence_available ||
                  state.sourcesInvalidated ||
                  state.attempt?.state === "pending"
                }
              >
                Submit all three answers
              </Button>
            )}
          </div>
        </form>
      )}

      {result && phase === "results" && (
        <section className="exam-sheet" aria-labelledby="exam-results-title">
          <div>
            <p className="eyebrow">
              Exam {state.exam!.id} · Attempt {state.attempt!.id}
            </p>
            <h2 id="exam-results-title" ref={heading} tabIndex={-1}>
              This exam's results
            </h2>
            <p className="muted">
              These results describe this exam. Course progress in the header
              comes from Compare and Fix.
            </p>
          </div>
          {!state.attempt!.grading_complete && (
            <Notice>
              Assessment incomplete: some requested ideas could not be assessed
              reliably. They are not counted as mistakes.
            </Notice>
          )}
          {result.questions.map((questionResult) => {
            const question = questions.find(
              (q) => q.id === questionResult.question_id,
            );
            const answer = state.attempt!.answers.find(
              (a) => a.question_id === questionResult.question_id,
            );
            return (
              <Card
                key={questionResult.question_id}
                className="stack exam-question-feedback"
              >
                <span className="exam-step-label">
                  Question {(question?.position ?? 0) + 1} ·{" "}
                  {questionLabels[questionResult.status]}
                </span>
                <h3>{question?.prompt}</h3>
                <ul className="exam-results-list">
                  {questionResult.criteria.map(criterionFeedback)}
                </ul>
                <details>
                  <summary>View your answer</summary>
                  <p className="exam-submitted-answer">{answer?.text}</p>
                </details>
              </Card>
            );
          })}
          <details className="ui-card exam-coverage-review stack" open>
            <summary>Map coverage</summary>
            <div className="exam-coverage">
              <table>
                <caption>Coverage of this saved map</caption>
                <thead>
                  <tr>
                    <th scope="col">This exam</th>
                    <th scope="col">Concepts</th>
                    <th scope="col">Relationships</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      ["Understood", "understood"],
                      ["Needs practice", "needs_practice"],
                      ["Untested", "untested"],
                      ["Asked / total", "asked"],
                      ["Fully assessed", "reliably_assessed"],
                    ] as const
                  ).map(([label, metric]) => (
                    <tr key={metric}>
                      <th scope="row">{label}</th>
                      {(["concepts", "relationships"] as const).map((kind) => (
                        <td key={kind}>
                          {result.coverage[kind][metric]}
                          {metric === "asked" && (
                            <> / {result.coverage[kind].total}</>
                          )}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted">
              Untested content was not asked or could not be assessed. It is
              never treated as missing knowledge.
            </p>
            {(["concept", "relationship"] as const).map((kind) => (
              <section key={kind} className="stack">
                <h3>{kind === "concept" ? "Concepts" : "Relationships"}</h3>
                <ul className="exam-results-list">
                  {result.targets
                    .filter((target) => target.kind === kind)
                    .map((target) => (
                      <li key={target.id} className="exam-target stack">
                        <div className="button-row">
                          <strong>{target.label}</strong>
                          <Status status={target.status} />
                        </div>
                        {target.status === "untested" && (
                          <p className="muted">
                            {untestedReason(target.reason)}
                          </p>
                        )}
                        {target.status === "needs_practice" &&
                          target.reason === "assessment_incomplete" && (
                            <p className="muted">
                              Some requested ideas also remain unassessed.
                            </p>
                          )}
                        {actions(target)}
                      </li>
                    ))}
                </ul>
              </section>
            ))}
          </details>
          <div className="exam-actions">
            <Button disabled={controlsDisabled} onClick={exam.retake}>
              Retake these questions
            </Button>
          </div>
        </section>
      )}

      {state.mapId && (
        <details className="exam-tools" open={!state.exam}>
          <summary>Saved exams and attempts</summary>
          <div className="stack">
            {phase !== "setup" && mapPicker}
            {state.exam && (
              <p className="muted">
                Exam {state.exam.id} · Map {state.exam.map_id} ·{" "}
                {state.attempts.length} saved{" "}
                {state.attempts.length === 1 ? "attempt" : "attempts"}
              </p>
            )}
            {!state.loading && state.exams.length === 0 && (
              <p className="muted">No saved exams on this map yet.</p>
            )}
            {state.exams.map((item) => (
              <div key={item.id} className="button-row">
                <Button
                  variant="secondary"
                  disabled={controlsDisabled}
                  onClick={() => void exam.openExam(item.id)}
                >
                  Open exam {item.id}
                </Button>
                <span className="muted small">
                  {date(item.created_at)} · {item.attempt_count} attempts
                </span>
              </div>
            ))}
            {state.examsCursor && (
              <Button
                variant="secondary"
                disabled={controlsDisabled}
                onClick={() => void exam.loadMoreExams()}
              >
                More saved exams
              </Button>
            )}
            {state.attempts.map((attempt) => (
              <div className="button-row" key={attempt.id}>
                <Button
                  variant="secondary"
                  disabled={controlsDisabled}
                  onClick={() => void exam.openAttempt(attempt.id)}
                >
                  {attempt.state === "completed"
                    ? "View result"
                    : "Recover answers"}{" "}
                  {attempt.id}
                </Button>
                <span className="muted small">
                  {date(attempt.created_at)} · {attempt.state}
                </span>
              </div>
            ))}
            {state.attemptsCursor && (
              <Button
                variant="secondary"
                disabled={controlsDisabled}
                onClick={() => void exam.loadMoreAttempts()}
              >
                More attempts
              </Button>
            )}
            <p className="muted small">
              Reopen saved questions or results without another AI call. Unsent
              answers stay in this tab while navigating, but a full reload can
              discard them.
            </p>
            <div className="exam-actions">
              <Button
                variant="secondary"
                disabled={controlsDisabled}
                onClick={exam.refresh}
              >
                Refresh saved exam
              </Button>
              {state.exam && phase !== "setup" && (
                <Button
                  variant="ghost"
                  disabled={controlsDisabled}
                  onClick={() => setChoosing(true)}
                >
                  Create another exam
                </Button>
              )}
              {phase !== "setup" && (
                <Button variant="ghost" onClick={onMap}>
                  Back to map
                </Button>
              )}
            </div>
          </div>
        </details>
      )}
    </div>
  );
}
