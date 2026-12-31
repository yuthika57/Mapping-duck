import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Step } from "../components/AppLayout";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Notice,
  PageHeading,
} from "../components/ui";
import type { Course, MapCitation } from "../lib/api";
import SourceReader from "../components/SourceReader";
import type { CourseFix } from "../lib/useCourseFix";

type Props = {
  course: Course;
  fix: CourseFix;
  onStepChange: (step: Step) => void;
  onSessionExpired: () => void;
};


export default function FixScreen({
  course,
  fix,
  onStepChange,
  onSessionExpired,
}: Props) {
  const { entry, progress, reviewSession } = fix;
  // A fresh review list with nothing in it: there is nothing to start.
  const noReviewTopics =
    !!progress.review && !progress.stale && !progress.review.items.length;
  const [validationError, setValidationError] = useState("");
  const feedbackHeading = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const previousFeedback = useRef<number | null>(null);
  const targetKey = entry
    ? `${entry.target.courseId}:${entry.target.mapId}:${entry.target.nodeId}`
    : "none";
  useEffect(
    () => setValidationError(""),
    [targetKey, entry?.quizId, entry?.feedback?.id],
  );
  useEffect(() => {
    if (entry?.feedback) feedbackHeading.current?.focus();
    else if (previousFeedback.current !== null)
      form.current
        ?.querySelector<HTMLInputElement>("input[type=radio]")
        ?.focus();
    previousFeedback.current = entry?.feedback?.id ?? null;
  }, [targetKey, entry?.feedback?.id]);

  const navigation = (
    <div className="button-row">
      {entry?.target.origin === "compare" && (
        <Button variant="secondary" onClick={() => onStepChange("compare")}>
          Back to comparison
        </Button>
      )}
      {entry?.target.origin === "exam" && (
        <Button variant="secondary" onClick={() => onStepChange("exam")}>
          Back to exam results
        </Button>
      )}
      <Button variant="ghost" onClick={() => onStepChange("notebook")}>
        Back to notebook
      </Button>
    </div>
  );
  const progressNotice = progress.loading ? (
    <Notice>Refreshing notebook and review…</Notice>
  ) : progress.error ? (
    <Notice tone="error">
      <span>{progress.error}</span>
      <Button variant="secondary" onClick={() => void fix.refreshProgress()}>
        Retry progress refresh
      </Button>
    </Notice>
  ) : null;

  if (!entry)
    return (
      <div className="stack fix-screen">
        <PageHeading eyebrow={course.name} title="Take another look" />
        {progressNotice}
        <Card>
          <EmptyState
            title={
              reviewSession.finished
                ? "This review session is complete"
                : "Choose a concept to practice"
            }
          >
            {reviewSession.finished
              ? "Other open topics may remain. Choose a topic in Notebook to continue."
              : course.document_count === 0
                ? "Add materials and explain a topic to find concepts to practice."
                : "Choose a topic in Notebook or a finding in Compare."}
          </EmptyState>
          <div className="button-row">
            <Button onClick={() => onStepChange("notebook")}>
              Choose in notebook
            </Button>
            <Button variant="secondary" onClick={() => onStepChange("compare")}>
              Go to Compare
            </Button>
            {course.document_count > 0 && !noReviewTopics && (
              <Button
                variant="secondary"
                disabled={progress.loading}
                onClick={() => void fix.startReview()}
              >
                Start weak topic review
              </Button>
            )}
            {course.document_count === 0 && (
              <Button
                variant="secondary"
                onClick={() => onStepChange("upload")}
              >
                Add materials
              </Button>
            )}
          </div>
          {noReviewTopics && (
            <p className="muted">
              No review topics on your newest map. Check Notebook for older
              topics.
            </p>
          )}
          {!!progress.review?.skipped_count && !progress.stale && (
            <p className="muted small">
              {progress.review.skipped_count} open{" "}
              {progress.review.skipped_count === 1 ? "topic is" : "topics are"}{" "}
              absent from your newest map. Select them in Notebook.
            </p>
          )}
        </Card>
      </div>
    );

  const { target, quiz, feedback } = entry;
  const busy = entry.generating || entry.loadingQuiz || entry.submitting;
  const questions = [...(quiz?.questions ?? [])].sort(
    (a, b) => a.position - b.position,
  );
  const branch = new Set([target.nodeId]);
  const edges =
    entry.map?.edges.filter(
      (edge) => edge.source === target.nodeId || edge.target === target.nodeId,
    ) ?? [];
  for (const edge of edges) {
    branch.add(edge.source);
    branch.add(edge.target);
  }
  const citations = [
    ...(entry.map?.nodes
      .filter((node) => branch.has(node.id))
      .flatMap((node) => node.citations) ?? []),
    ...edges.flatMap((edge) => edge.citations),
  ].filter(
    (citation, index, all) =>
      all.findIndex(
        (other) =>
          other.passage_id === citation.passage_id &&
          other.quote === citation.quote,
      ) === index,
  );
  const focusNode = entry.map?.nodes.find((node) => node.id === target.nodeId);
  const currentOpen = progress.notebook?.open.some(
    (item) => item.map_id === target.mapId && item.node_id === target.nodeId,
  );
  const currentFixed = progress.notebook?.fixed.some(
    (item) => item.map_id === target.mapId && item.node_id === target.nodeId,
  );

  async function submit(event: FormEvent) {
    event.preventDefault();
    const unanswered = questions.find(
      (question) => entry!.answers[question.position] === undefined,
    );
    if (unanswered) {
      setValidationError(
        "Choose one answer for every question before submitting.",
      );
      form.current
        ?.querySelector<HTMLInputElement>(
          `input[name="question-${unanswered.position}"]`,
        )
        ?.focus();
      return;
    }
    setValidationError("");
    await fix.submit();
  }

  return (
    <div className="stack fix-screen">
      <PageHeading
        eyebrow={course.name}
        title={target.label}
        badge={
          <Badge tone="neutral">
            {reviewSession.active ? "Weak-topic review" : "Concept practice"}
          </Badge>
        }
      >
        Map #{target.mapId}
      </PageHeading>
      {navigation}
      {target.origin === "exam" && (
        <Notice>
          Practice from exam #{target.examId}. Your saved exam result stays the same.
          {target.relationshipContext && (
            <span>
              Relationship: {target.relationshipContext}. This quiz practices the
              concept and its neighbors; retake the exam to check the relationship again.
            </span>
          )}
        </Notice>
      )}
      {progressNotice}
      {target.disputed && (
        <Notice>
          The original flag is disputed. You can continue this quiz as practice.
        </Notice>
      )}
      {reviewSession.finished && (
        <Notice>
          This review session is complete. Other open topics may remain in
          Notebook.
        </Notice>
      )}
      {!progress.stale && progress.notebook && (
        <Notice tone="info">
          <span>
            Notebook now: {progress.notebook.open_count} open ·{" "}
            {progress.notebook.fixed_count} fixed.
          </span>
          {currentOpen && <span>This concept is still open.</span>}
          {currentFixed && (
            <span>This concept is fixed in your current notebook.</span>
          )}
          {!currentOpen && !currentFixed && (
            <span>
              No current Notebook status is available for this map and concept.
            </span>
          )}
        </Notice>
      )}
      {reviewSession.active &&
        !!progress.review?.skipped_count &&
        !progress.stale && (
          <p className="muted small">
            {progress.review.skipped_count} open{" "}
            {progress.review.skipped_count === 1 ? "topic is" : "topics are"}{" "}
            absent from the newest map. Select them in Notebook.
          </p>
        )}
      <div className="fix-workspace">
        <Card className="stack fix-reference" aria-label="Reference sources">
          <h2>Read the source</h2>
          {entry.contextLoading && (
            <p role="status">Loading this map’s sources…</p>
          )}
          {entry.contextError && (
            <Notice tone="error">
              <span>{entry.contextError}</span>
              <Button
                variant="secondary"
                onClick={() => void fix.retryContext()}
              >
                Retry reference sources
              </Button>
            </Notice>
          )}
          {entry.map?.stale && (
            <Notice>Materials have changed since this map was saved.</Notice>
          )}
          {focusNode && <p>{focusNode.summary}</p>}
          {!entry.contextLoading &&
            !entry.contextError &&
            !citations.length && (
              <p className="muted">
                No reference passages are available. A quiz may still use
                related material.
              </p>
            )}
          <div key={`${targetKey}:${entry.evidenceRevision}`} className="stack">
            {citations.map((citation, index) => (
              <SourceReader
                key={`${citation.passage_id}:${index}`}
                citation={citation}
                onSessionExpired={onSessionExpired}
              />
            ))}
            {target.reason && (
              <details className="fix-history">
                <summary>
                  {target.origin === "exam"
                    ? "Saved exam feedback"
                    : target.disputed
                    ? "Original disputed feedback"
                    : target.contextHistorical
                      ? "Earlier comparison feedback"
                      : "Why this topic was opened"}
                </summary>
                <p className="small muted">
                  {target.origin === "exam"
                    ? "From your submitted exam on this saved map."
                    : target.disputed
                    ? "This historical flag is excluded from your progress."
                    : "From your earlier comparison, which may use an older map."}
                </p>
                <p>{target.reason}</p>
                {target.citation && !entry.sourcesInvalidated ? (
                  <SourceReader
                    key={target.citation.passage_id}
                    citation={target.citation}
                    onSessionExpired={onSessionExpired}
                  />
                ) : (
                  <p className="muted small">
                    The original citation is unavailable.
                  </p>
                )}
              </details>
            )}
          </div>
          <Button variant="ghost" onClick={() => onStepChange("map")}>
            View course maps
          </Button>
        </Card>
        <Card className="stack fix-quiz" aria-label="Concept quiz">
          <h2>A little practice</h2>
          {entry.error && (
            <Notice tone="error">
              <span>{entry.error}</span>
            </Notice>
          )}
          {!entry.quizId && /limit on quizzes/i.test(entry.error) && (
            <p className="muted small">
              No earlier quiz is available here. Check Notebook for a saved
              quiz.
            </p>
          )}
          {entry.unavailable && !entry.error && (
            <Notice>
              This topic is unavailable. Choose another topic in Notebook or
              Map.
            </Notice>
          )}
          {entry.recoveryRequired && (
            <div>
              {!entry.error && (
                <p role="status">
                  We couldn’t confirm whether{" "}
                  {entry.recoveryRequired === "generation"
                    ? "your quiz was"
                    : "your answers were"}{" "}
                  saved. Refresh before trying again;{" "}
                  {entry.recoveryRequired === "generation"
                    ? "the quiz"
                    : "the result"}{" "}
                  may still be unavailable afterward.
                </p>
              )}
              <Button
                variant="secondary"
                disabled={progress.loading}
                onClick={() => void fix.refreshProgress()}
              >
                Refresh saved progress
              </Button>
            </div>
          )}
          {entry.loadingQuiz && <p role="status">Loading your saved quiz…</p>}
          {entry.generating && (
            <p role="status">
              The duck is writing questions from your materials…
            </p>
          )}
          {!quiz &&
            !entry.loadingQuiz &&
            !entry.generating &&
            !entry.unavailable && (
              <>
                {entry.quizId ? (
                  <Button
                    disabled={busy || !!entry.recoveryRequired}
                    onClick={() => void fix.loadQuiz()}
                  >
                    Retry saved quiz
                  </Button>
                ) : (
                  <Button
                    disabled={
                      busy ||
                      !!entry.recoveryRequired ||
                      entry.contextLoading ||
                      !!entry.contextError
                    }
                    onClick={() => void fix.generate()}
                  >
                    Create quiz
                  </Button>
                )}
                <details className="small">
                  <summary>About saved quizzes</summary>
                  <p>
                    Review can reopen unfinished quizzes on your newest map.
                    Some earlier or completed quizzes may not appear.
                  </p>
                </details>
              </>
            )}
          {quiz && (
            <>
              <p className="muted small">
                Saved quiz · {questions.length}{" "}
                {questions.length === 1 ? "question" : "questions"}
              </p>
              <details className="small">
                <summary>About this quiz</summary>
                <p>
                  Questions may include neighboring concepts. Retake repeats the
                  same questions.
                </p>
                {quiz.removed_count > 0 && (
                  <p>
                    {quiz.removed_count}{" "}
                    {quiz.removed_count === 1
                      ? "question was removed because its"
                      : "questions were removed because their"}{" "}
                    sources could not be verified.
                  </p>
                )}
              </details>
              <form
                className="stack"
                ref={form}
                onSubmit={(event) => void submit(event)}
                noValidate
              >
                {questions.map((question, questionIndex) => (
                  <fieldset
                    className="fix-question"
                    key={question.position}
                    disabled={
                      entry.submitting || !!feedback || entry.unavailable
                    }
                  >
                    <legend>
                      {questionIndex + 1}. {question.question}
                    </legend>
                    <div className="stack fix-choices">
                      {question.choices.map((choice, index) => (
                        <label className="fix-choice" key={index}>
                          <input
                            type="radio"
                            name={`question-${question.position}`}
                            value={index}
                            checked={entry.answers[question.position] === index}
                            onChange={() => {
                              fix.setAnswer(question.position, index);
                              setValidationError("");
                            }}
                          />
                          <span>{choice}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ))}
                {validationError && (
                  <Notice tone="error">{validationError}</Notice>
                )}
                {!feedback && (
                  <Button
                    type="submit"
                    disabled={
                      busy ||
                      !!entry.recoveryRequired ||
                      entry.unavailable ||
                      !questions.length
                    }
                  >
                    {entry.submitting
                      ? "Saving and grading…"
                      : "Check my answers"}
                  </Button>
                )}
                {entry.submitting && (
                  <span role="status" className="visually-hidden">
                    Saving and grading…
                  </span>
                )}
              </form>
              {entry.error && !entry.recoveryRequired && !entry.unavailable && (
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void fix.loadQuiz()}
                >
                  Reload saved quiz
                </Button>
              )}
            </>
          )}
          {feedback && (
            <section
              className="stack fix-feedback"
              aria-label="Saved quiz feedback"
            >
              <h2 ref={feedbackHeading} tabIndex={-1}>
                Your result: {feedback.score} / {feedback.total}
              </h2>
              <Notice tone={feedback.passed ? "success" : "info"}>
                {feedback.passed ? "Passed" : "Not passed yet"}
                {!progress.error.startsWith("Attempt saved.") &&
                  " · Attempt saved."}
              </Notice>
              {entry.fixedByAttempt?.attemptId === feedback.id &&
                entry.fixedByAttempt.items.length > 0 && (
                  <p className="fix-fixed-now" role="status">
                    <strong>
                      This quiz fixed {entry.fixedByAttempt.items.length}{" "}
                      {entry.fixedByAttempt.items.length === 1
                        ? "concept"
                        : "concepts"}
                      :
                    </strong>{" "}
                    {entry.fixedByAttempt.items
                      .map((item) => item.label)
                      .join(", ")}
                  </p>
                )}
              <details className="small">
                <summary>How progress works</summary>
                <p>
                  Answer every question about a concept correctly to fix it.
                  Neighboring concepts can improve separately. Earlier
                  comparisons stay unchanged.
                </p>
              </details>
              <ol className="fix-results">
                {[...feedback.results]
                  .sort((a, b) => a.position - b.position)
                  .map((result) => {
                    const question = questions.find(
                      (item) => item.position === result.position,
                    );
                    return (
                      <li className="stack" key={result.position}>
                        <h3>
                          {question?.question ??
                            `Question ${result.position + 1}`}
                        </h3>
                        <span
                          className={`legend-chip ${result.correct ? "correct" : "wrong"}`}
                        >
                          {result.correct ? "Correct" : "Incorrect"}
                        </span>
                        <p>
                          <strong>Your answer:</strong>{" "}
                          {question?.choices[result.chosen] ??
                            `Choice ${result.chosen + 1}`}
                        </p>
                        <p>
                          <strong>Correct answer:</strong>{" "}
                          {question?.choices[result.answer_index] ??
                            `Choice ${result.answer_index + 1}`}
                        </p>
                        <p>{result.explanation}</p>
                        {result.source.passage_id &&
                        result.source.location &&
                        !entry.sourcesInvalidated ? (
                          <SourceReader
                            key={`${targetKey}:${entry.evidenceRevision}:${feedback.id}:${result.position}`}
                            citation={{
                              passage_id: result.source.passage_id,
                              location: result.source.location,
                              quote: result.source.quote,
                            }}
                            onSessionExpired={onSessionExpired}
                          />
                        ) : (
                          <p className="muted small">Source unavailable.</p>
                        )}
                      </li>
                    );
                  })}
              </ol>
              <div className="button-row">
                <Button
                  variant="secondary"
                  disabled={busy || entry.unavailable}
                  onClick={() => {
                    setValidationError("");
                    fix.retake();
                  }}
                >
                  Retake
                </Button>
                {reviewSession.active && !reviewSession.finished && (
                  <Button
                    disabled={
                      busy ||
                      progress.loading ||
                      progress.stale ||
                      !!progress.error
                    }
                    onClick={() => void fix.nextTopic()}
                  >
                    Next topic
                  </Button>
                )}
              </div>
            </section>
          )}
        </Card>
      </div>
    </div>
  );
}
