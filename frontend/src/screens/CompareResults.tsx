import MapViewer, { type OverlayStatus } from "../components/map/MapViewer";
import { useEffect, useRef, useState } from "react";
import { Button, Notice, PageHeading } from "../components/ui";
import {
  api,
  ApiError,
  errorMessage,
  type ConceptMap,
  type Course,
  type Explanation,
  type Flag,
  type FlagStatus,
  type Hint,
} from "../lib/api";
import type { FixTarget } from "../lib/useCourseFix";

export type CompareDisputeState = {
  pending: boolean;
  flagId?: number;
  error: string;
  message: string;
  recoveryRequired?: boolean;
};

type Props = {
  course: Course;
  result: Explanation;
  onExplainAgain: () => void;
  /** Back to the map to pick the next concept to explain. */
  onNextConcept: () => void;
  /** The selected saved map. The overlay shows only if it is the map this
   * explanation was checked against. */
  map: ConceptMap | null;
  evidenceRevision: number;
  onSessionExpired: () => void;
  onFix: (target: FixTarget) => void;
  dispute?: CompareDisputeState;
  onDispute?: (flag: Flag) => void;
  onRetryDisputeRefresh?: () => void;
  /** Held by the parent so hint progress and the selected finding survive
   * leaving Compare (for Fix, say) and coming back to the same result. */
  memory?: { current: CompareMemory | null };
};

export type CompareMemory = {
  key: string;
  hints: Record<number, HintState>;
  picked: string | null;
};

/** A hint request in flight is aborted on unmount, so it comes back closed. */
function settledHints(hints: Record<number, HintState>) {
  return Object.fromEntries(
    Object.entries(hints).map(([id, hint]) => [
      id,
      hint.stage === "loading" ? { stage: "closed" as const } : hint,
    ]),
  );
}

/** Node id -> overlay status for one explanation. */
export function overlayFor(
  result: Explanation,
): Partial<Record<string, OverlayStatus>> {
  const overlay: Partial<Record<string, OverlayStatus>> = {};
  for (const id of result.unjudged) overlay[id] = "unjudged";
  for (const flag of result.flags)
    overlay[flag.node_id] = flag.disputed ? "disputed" : flag.status;
  return overlay;
}

const STATUS: Record<
  FlagStatus,
  { label: string; chip: string; order: number }
> = {
  incorrect: { label: "Contradicts your materials", chip: "wrong", order: 0 },
  missing: { label: "Skipped", chip: "skipped", order: 1 },
  not_covered: { label: "Not covered", chip: "not-covered", order: 2 },
  correct: { label: "Correct", chip: "correct", order: 3 },
};

const DISPUTED = { label: "Disputed", chip: "disputed", order: 4 };
function presentation(flag: Flag) {
  return flag.disputed ? DISPUTED : STATUS[flag.status];
}

/** Lowercase, collapse spaces and drop outer quotes and end punctuation, so
 * "An X is Y." and "an x is y" compare equal. */
function normalizeQuote(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’.!?,;:]+$/g, "")
    .trim();
}

/** True when the model's quote is the student's whole explanation. The
 * sidebar already shows the full text, so the card need not repeat it. */
export function quotesWholeExplanation(quote: string, text: string): boolean {
  return normalizeQuote(quote) === normalizeQuote(text);
}

/** Where the student is with one red or gray finding: nothing shown yet,
 * the hint, or the answer (reason and passage) revealed. */
export type HintState = {
  stage: "closed" | "loading" | "hint" | "revealed";
  hint?: Hint;
  error?: string;
};

/** Red and gray findings hide their answer until the student asks: the
 * reason and the passage say what is right. Green and "not covered" do not. */
export function hidesAnswer(flag: Flag): boolean {
  return flag.status === "incorrect" || flag.status === "missing";
}

function FindingSource({ flag }: { flag: Flag }) {
  return flag.citation ? (
    <>
      <blockquote>“{flag.citation.quote}”</blockquote>
      <div className="source-location">{flag.citation.location}</div>
    </>
  ) : (
    <p className="muted small">
      {flag.status === "not_covered"
        ? flag.disputed
          ? "No source was cited for this finding."
          : "Not covered in your materials, so this is not marked wrong."
        : "Source no longer available. This historical judgment has been preserved; rebuild your map to use the remaining materials."}
    </p>
  );
}

/** The selected finding: its reason, the student's words and the passage.
 * For red and gray, a hint first and the answer only on request. */
function FindingNote({
  flag,
  text,
  hint,
  onGetHint,
  onReveal,
  onFix,
  onDispute,
  dispute,
}: {
  flag: Flag;
  text: string;
  hint: HintState;
  onGetHint: () => void;
  onReveal: () => void;
  onFix?: () => void;
  onDispute?: () => void;
  dispute?: CompareDisputeState;
}) {
  const status = presentation(flag);
  const hidden = hidesAnswer(flag) && hint.stage !== "revealed";
  const originalVisible = hint.stage === "revealed";
  return (
    <section
      className={`finding-note finding-note--${status.chip}`}
      aria-label="Selected finding"
      aria-live="polite"
    >
      <div className="finding-note__head">
        <h3>{flag.label}</h3>
        <span className={`legend-chip ${status.chip}`}>{status.label}</span>
      </div>
      {flag.disputed ? (
        <>
          <p className="small">This flag is disputed and excluded from progress.</p>
          <Button
            variant="secondary"
            aria-expanded={originalVisible}
            aria-controls={`original-feedback-${flag.id}`}
            onClick={onReveal}
          >
            Original feedback
          </Button>
          {originalVisible && (
            <div id={`original-feedback-${flag.id}`} className="finding-history">
              <p className="small">Original status: {STATUS[flag.status].label}. This feedback is disputed.</p>
              <p>{flag.reason}</p>
              <FindingSource flag={flag} />
            </div>
          )}
        </>
      ) : !hidden && <p>{flag.reason}</p>}
      {flag.student_quote &&
        !quotesWholeExplanation(flag.student_quote, text) && (
          <p className="small">
            <strong>You wrote:</strong> “{flag.student_quote}”
          </p>
        )}
      {!flag.disputed && hidesAnswer(flag) && (
        <div className="hint-box" aria-live="polite">
          {hint.stage === "closed" && (
            <>
              <p className="small">
                {flag.status === "incorrect"
                  ? "Something here does not match your materials. Try to spot it first."
                  : "You left this one out. Try to remember what it does first."}
              </p>
              <Button variant="secondary" disabled={dispute?.recoveryRequired} onClick={onGetHint}>
                Get a hint
              </Button>
            </>
          )}
          {hint.stage === "loading" && (
            <p role="status" className="small">
              The duck is thinking of a hint…
            </p>
          )}
          {hint.error && <Notice tone="error">{hint.error}</Notice>}
          {hint.hint && (
            <>
              <p className="hint-box__nudge">
                <strong>Hint:</strong> {hint.hint.nudge}
              </p>
              {hint.hint.location && (
                <p className="small">
                  Re-read{" "}
                  <span className="source-location">{hint.hint.location}</span>.
                </p>
              )}
            </>
          )}
          {(hint.stage === "hint" || hint.error) && (
            <Button variant="secondary" onClick={onReveal}>
              Show the passage
            </Button>
          )}
        </div>
      )}
      {onFix && hidesAnswer(flag) && !flag.disputed && (
        <Button disabled={dispute?.pending || dispute?.recoveryRequired} onClick={onFix}>Fix this concept</Button>
      )}
      {!flag.disputed && !hidden && <FindingSource flag={flag} />}
      {!flag.disputed && onDispute && (
        <div className="finding-dispute">
          <p className="small muted">Disputing excludes this flag from progress.</p>
          <Button
            variant="secondary"
            disabled={dispute?.pending || dispute?.recoveryRequired}
            onClick={onDispute}
          >
            {dispute?.pending && dispute.flagId === flag.id
              ? "Saving dispute…"
              : "Dispute this flag"}
          </Button>
        </div>
      )}
    </section>
  );
}

/** Compare step: the map colored by the flags beside the selected finding. */
export default function CompareResults({
  course,
  result,
  onExplainAgain,
  onNextConcept,
  map,
  evidenceRevision,
  onSessionExpired,
  onFix,
  dispute,
  onDispute,
  onRetryDisputeRefresh,
  memory,
}: Props) {
  const flags = [...result.flags].sort(
    (a, b) => presentation(a).order - presentation(b).order,
  );
  const { counts } = result;
  const overlayMap = map && map.id === result.map_id ? map : null;
  const viewKey = `${result.id}:${evidenceRevision}`;
  const remembered = () =>
    memory?.current?.key === viewKey ? memory.current : null;
  // The concept shown in the sidebar: mistakes first until the student picks.
  const [pickedNode, setPickedNode] = useState<string | null>(
    () => remembered()?.picked ?? flags[0]?.node_id ?? null,
  );
  // Hint progress per flag, kept while the student moves between findings.
  const [hints, setHints] = useState<Record<number, HintState>>(() => {
    const saved = remembered();
    return saved ? settledHints(saved.hints) : {};
  });
  const hintRequests = useRef(new Map<number, AbortController>());
  const currentResult = useRef(result);
  currentResult.current = result;
  const currentEvidence = useRef(evidenceRevision);
  currentEvidence.current = evidenceRevision;
  useEffect(() => {
    const saved = remembered();
    setHints(saved ? settledHints(saved.hints) : {});
    setPickedNode(saved?.picked ?? flags[0]?.node_id ?? null);
    return () => {
      for (const request of hintRequests.current.values()) request.abort();
      hintRequests.current.clear();
    };
  }, [result.id, evidenceRevision]);
  // After the reset above, so a new result never inherits the old one's state.
  useEffect(() => {
    if (memory) memory.current = { key: viewKey, hints, picked: pickedNode };
  }, [memory, viewKey, hints, pickedNode]);
  useEffect(() => {
    for (const [id, request] of hintRequests.current) {
      if (!result.flags.some((flag) => flag.id === id && !flag.disputed)) {
        request.abort();
        hintRequests.current.delete(id);
      }
    }
  }, [result.flags]);
  const hintFor = (flag: Flag): HintState =>
    hints[flag.id] ?? { stage: "closed" };
  const setHint = (id: number, state: HintState) =>
    setHints((items) => ({ ...items, [id]: state }));

  async function getHint(flag: Flag) {
    if (flag.disputed || hintRequests.current.has(flag.id)) return;
    const request = new AbortController();
    hintRequests.current.set(flag.id, request);
    const valid = () =>
      !request.signal.aborted &&
      hintRequests.current.get(flag.id) === request &&
      currentResult.current.id === result.id &&
      currentEvidence.current === evidenceRevision &&
      currentResult.current.flags.some((item) => item.id === flag.id && !item.disputed);
    setHint(flag.id, { stage: "loading" });
    try {
      const hint = await api.getHint(flag.id, request.signal);
      if (valid()) setHint(flag.id, { stage: "hint", hint });
    } catch (failure) {
      if (!valid()) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onSessionExpired();
        return;
      }
      setHint(flag.id, { stage: "closed", error: errorMessage(failure) });
    } finally {
      if (hintRequests.current.get(flag.id) === request)
        hintRequests.current.delete(flag.id);
    }
  }
  const selectedNode = pickedNode ?? flags[0]?.node_id ?? null;
  const selected = flags.find((flag) => flag.node_id === selectedNode);
  const uncheckedLabel =
    !selected && selectedNode
      ? overlayMap?.nodes.find((node) => node.id === selectedNode)?.label
      : undefined;
  const score = [
    counts.correct && `${counts.correct} correct`,
    counts.incorrect && `${counts.incorrect} wrong`,
    counts.missing && `${counts.missing} skipped`,
    counts.not_covered && `${counts.not_covered} not covered`,
  ].filter(Boolean);
  const scoreTone = counts.incorrect
    ? " compare-score--wrong"
    : counts.correct && !counts.missing && !counts.not_covered && !counts.disputed && !counts.unjudged
      ? " compare-score--correct"
      : "";

  return (
    <div className="stack compare-screen">
      <PageHeading
        eyebrow={course.name}
        badge={
          (score.length > 0 || counts.disputed > 0) && (
            <span className={`compare-score${scoreTone}`}>
              {score.join(" · ")}
              {score.length > 0 && counts.disputed > 0 && " · "}
              {counts.disputed > 0 && (
                <span className="compare-score__disputed">{counts.disputed} disputed</span>
              )}
            </span>
          )
        }
        title="Compare your explanation"
      >
        <p className="small">
          Saved explanation #{result.id} · Map #{result.map_id}
        </p>
      </PageHeading>
      <div className="compare-workspace">
        {overlayMap ? (
          <section
            className="compare-map"
            aria-label="Your map with this comparison"
          >
            <MapViewer
              key={`${overlayMap.id}:${result.id}:${evidenceRevision}`}
              map={overlayMap}
              topic={result.topic}
              onTopicChange={() => undefined}
              onExplain={onExplainAgain}
              onSessionExpired={onSessionExpired}
              evidenceRevision={evidenceRevision}
              flags={overlayFor(result)}
              inspectedId={selectedNode}
              onInspect={setPickedNode}
            />
          </section>
        ) : (
          <section className="map-frame compare-empty">
            <p>
              This explanation was checked against map #{result.map_id}. Select
              that map on the Map step to see the colors on the map.
            </p>
          </section>
        )}
        <aside className="compare-side" aria-labelledby="compare-side-heading">
          <div className="compare-side__title">
            <h2 id="compare-side-heading">Source &amp; feedback</h2>
            <span>
              {flags.length} {flags.length === 1 ? "finding" : "findings"}
            </span>
          </div>
          <ul className="finding-list" aria-label="Flags">
            {flags.map((flag) => {
              const status = presentation(flag);
              return (
                <li key={flag.id}>
                  <button
                    type="button"
                    aria-pressed={flag.node_id === selectedNode}
                    onClick={() => setPickedNode(flag.node_id)}
                  >
                    <span
                      className={`finding-dot finding-dot--${status.chip}`}
                      aria-hidden="true"
                    />
                    {flag.label}
                    <span className="visually-hidden">: {status.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
          {dispute?.pending && <p role="status" className="small">Saving your dispute…</p>}
          {dispute?.message && <p role="status" className="small">{dispute.message}</p>}
          {dispute?.error && (
            <Notice tone="error">
              <span>{dispute.error}</span>
              {dispute.recoveryRequired && onRetryDisputeRefresh && (
                <Button variant="secondary" onClick={onRetryDisputeRefresh}>
                  Refresh results
                </Button>
              )}
            </Notice>
          )}
          {selected ? (
            <FindingNote
              flag={selected}
              text={result.text}
              hint={hintFor(selected)}
              onGetHint={() => void getHint(selected)}
              dispute={dispute}
              onDispute={onDispute ? () => {
                setPickedNode(selected.node_id);
                onDispute(selected);
              } : undefined}
              onFix={
                result.topic.includes(selected.node_id)
                  ? () =>
                      onFix({
                        courseId: course.id,
                        mapId: result.map_id,
                        nodeId: selected.node_id,
                        label: selected.label,
                        explanationId: result.id,
                        flagId: selected.id,
                        origin: "compare",
                        reason: selected.reason,
                        citation: selected.citation,
                      })
                  : undefined
              }
              onReveal={() =>
                setHint(selected.id, {
                  ...hintFor(selected),
                  stage: selected.disputed && hintFor(selected).stage === "revealed"
                    ? "closed"
                    : "revealed",
                })
              }
            />
          ) : (
            <section
              className="finding-note"
              aria-label="Selected finding"
              aria-live="polite"
            >
              {uncheckedLabel && <h3>{uncheckedLabel}</h3>}
              <p className="muted small">
                {uncheckedLabel
                  ? result.unjudged.includes(selectedNode!)
                    ? "The duck could not check this concept this time, so it is left unmarked."
                    : "This reference concept was outside the comparison topic."
                  : "The duck had nothing to judge in this explanation."}
              </p>
            </section>
          )}
          {result.unjudged.length > 0 && (
            <p className="muted small">
              The duck could not check {result.unjudged.length}{" "}
              {result.unjudged.length === 1 ? "concept" : "concepts"} this time,
              so they are left unmarked.
            </p>
          )}
          <details className="compare-reading">
            <summary>What you wrote</summary>
            <p className="explanation-text">{result.text}</p>
            {result.follow_up && (
              <>
                <p>
                  <strong>The duck asked:</strong> {result.follow_up.question}
                </p>
                <p className="explanation-text">
                  <strong>You answered:</strong> {result.follow_up.answer}
                </p>
              </>
            )}
          </details>
          <div className="button-row">
            <Button onClick={onNextConcept}>Next concept →</Button>
            <Button variant="secondary" onClick={onExplainAgain}>
              Explain again
            </Button>
          </div>
        </aside>
      </div>
    </div>
  );
}
