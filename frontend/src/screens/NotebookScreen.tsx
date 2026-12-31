import { useEffect } from "react";
import { type Step } from "../components/AppLayout";
import { Badge, Button, Card, EmptyState, Notice } from "../components/ui";
import { type Course, type NotebookOpenItem } from "../lib/api";
import type { FixProgress, FixTarget } from "../lib/useCourseFix";

type Props = {
  course: Course;
  onStepChange: (step: Step) => void;
  progress: FixProgress;
  onRefresh: () => void;
  onFix: (target: FixTarget) => void;
  onStartReview: () => void;
};

const COLOR = {
  red: { label: "Wrong idea", chip: "wrong" },
  gray: { label: "Missing", chip: "skipped" },
} as const;

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

function shortDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function OpenItem({
  item,
  onFix,
}: {
  item: NotebookOpenItem;
  onFix: () => void;
}) {
  const color = COLOR[item.color];
  const history = [
    item.times_red && plural(item.times_red, "wrong answer", "wrong answers"),
    item.times_gray && plural(item.times_gray, "time missed", "times missed"),
    item.quiz_misses && plural(item.quiz_misses, "quiz miss", "quiz misses"),
  ].filter(Boolean);
  return (
    <li className={`flag-card flag-card--${color.chip}`}>
      <div className="flag-card__head">
        <span className={`legend-chip ${color.chip}`}>{color.label}</span>
        <h3>{item.label}</h3>
      </div>
      <p>{item.reason}</p>
      {item.student_quote && (
        <p className="small">
          <strong>You wrote:</strong> “{item.student_quote}”
        </p>
      )}
      {item.citation ? (
        <blockquote className="small">
          <strong>Earlier source:</strong> “{item.citation.quote}”
          <span className="source-location"> {item.citation.location}</span>
        </blockquote>
      ) : (
        <p className="muted small">
          Source file deleted. Rebuild your map for current sources.
        </p>
      )}
      <div className="notebook-item__foot">
        <span className="muted small">
          {history.join(" · ")}
          {history.length > 0 && " · "}
          added {shortDate(item.opened_at)}
        </span>
        <Button variant="secondary" onClick={onFix}>
          Fix this concept
        </Button>
      </div>
    </li>
  );
}

/** Notebook step: open red and gray concepts, weakest first, with the
 * weak-topic review queue and the concepts fixed since. */
export default function NotebookScreen({
  course,
  onStepChange,
  progress,
  onRefresh,
  onFix,
  onStartReview,
}: Props) {
  useEffect(() => {
    if (
      !progress.loading &&
      !progress.error &&
      (progress.stale || !progress.notebook || !progress.review)
    )
      onRefresh();
  }, [
    course.id,
    progress.stale,
    progress.loading,
    progress.error,
    progress.notebook,
    progress.review,
    onRefresh,
  ]);

  if (progress.error)
    return (
      <Card>
        <h1>The duck’s notebook</h1>
        <Notice tone="error">
          <span>{progress.error}</span>
          <Button variant="secondary" onClick={onRefresh}>
            Reload notebook
          </Button>
        </Notice>
      </Card>
    );
  if (
    progress.stale ||
    progress.loading ||
    !progress.notebook ||
    !progress.review ||
    progress.notebook.course_id !== course.id ||
    progress.review.course_id !== course.id
  )
    return (
      <Card>
        <h1>The duck’s notebook</h1>
        <p role="status">Opening your notebook…</p>
      </Card>
    );

  const { notebook, review } = progress;
  function fix(item: NotebookOpenItem) {
    const queued = review!.items.find(
      (entry) => entry.map_id === item.map_id && entry.node_id === item.node_id,
    );
    onFix({
      courseId: course.id,
      mapId: item.map_id,
      nodeId: item.node_id,
      label: item.label,
      explanationId: item.explanation_id,
      origin: "notebook",
      quizId: queued?.quiz_id,
      reason: item.reason,
      citation: item.citation,
    });
  }
  return (
    <div className="content-grid">
      <Card>
        <div className="section-heading">
          <div className="eyebrow">{course.name}</div>
          <Badge tone={notebook.open_count ? "warning" : "success"}>
            {notebook.open_count
              ? `${plural(notebook.open_count, "topic", "topics")} to review`
              : "All caught up"}
          </Badge>
        </div>
        <h1>The duck’s notebook</h1>
        {notebook.open.length ? (
          <>
            <p className="muted">Topics to revisit, weakest first.</p>
            <ul className="flag-list" aria-label="Topics to review">
              {notebook.open.map((item) => (
                <OpenItem
                  key={`${item.map_id}:${item.node_id}`}
                  item={item}
                  onFix={() => fix(item)}
                />
              ))}
            </ul>
          </>
        ) : (
          <EmptyState
            title={
              notebook.fixed.length
                ? "Nothing left to revisit"
                : "Nothing to revisit yet"
            }
            action={
              <Button
                variant="secondary"
                onClick={() => onStepChange("explain")}
              >
                Explain a topic
              </Button>
            }
          >
            {notebook.fixed.length
              ? "All flagged topics are fixed. Try explaining another topic."
              : "Explain a topic to find ideas worth practicing."}
          </EmptyState>
        )}
        {notebook.fixed.length > 0 && (
          <details className="small">
            <summary>
              Fixed since (
              {plural(notebook.fixed.length, "concept", "concepts")})
            </summary>
            <ul className="notebook-fixed" aria-label="Fixed concepts">
              {notebook.fixed.map((item) => (
                <li key={`${item.map_id}:${item.node_id}`}>
                  <span className="legend-chip correct">Fixed</span>{" "}
                  {item.label}{" "}
                  <span className="muted">{shortDate(item.fixed_at)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>
      <div className="stack side-column">
        <Card className="guide-card">
          <h2>Weak-topic review</h2>
          {review.items.length ? (
            <>
              <ol className="notebook-queue" aria-label="Review queue">
                {review.items.map((item) => (
                  <li key={`${item.map_id}:${item.node_id}`}>
                    <span className={`legend-chip ${COLOR[item.color].chip}`}>
                      {COLOR[item.color].label}
                    </span>{" "}
                    {item.label}
                    {item.quiz_id && (
                      <span className="muted small notebook-queue__hint">
                        Saved quiz ready
                      </span>
                    )}
                  </li>
                ))}
              </ol>
              <Button onClick={onStartReview}>Start weak topic review</Button>
            </>
          ) : (
            <p className="muted">
              {review.skipped_count
                ? "No topics to quiz on your newest map."
                : "No topics to review right now."}
            </p>
          )}
          {review.skipped_count > 0 && (
            <p className="muted small">
              {plural(review.skipped_count, "topic is", "topics are")} not on
              your newest map. Choose{" "}
              {review.skipped_count === 1 ? "it" : "them"} from the notebook.
            </p>
          )}
          {review.open_count - review.skipped_count > review.items.length && (
            <p className="muted small">
              Showing up to 10 topics. More appear as you fix them.
            </p>
          )}
        </Card>
        <Card className="guide-card">
          <details className="small">
            <summary>About your notebook</summary>
            <p>
              A topic is fixed when you explain it correctly or answer every
              quiz question about it correctly. One quiz can fix some topics
              while others still need practice.
            </p>
            <p>
              Review uses your newest map and reuses saved quizzes when
              available. You can also choose any open topic individually.
            </p>
          </details>
        </Card>
      </div>
    </div>
  );
}
