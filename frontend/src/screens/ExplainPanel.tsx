import { useEffect, useRef, useState } from "react";
import { Badge, Button, Card, Notice, PageHeading } from "../components/ui";
import {
  api,
  ApiError,
  operationError,
  MAX_EXPLANATION_CHARS,
  MAX_FOLLOW_UP_ANSWER_CHARS,
  MAX_TOPIC_NODES,
  MIN_EXPLANATION_CHARS,
  type ConceptMap,
  type Course,
  type Explanation,
  type FollowUp,
  type FollowUpPair,
} from "../lib/api";
import { appendSpoken, useDictation } from "../lib/useDictation";

type Props = {
  course: Course;
  draft: string;
  onDraftChange: (text: string) => void;
  onCompared: (result: Explanation) => void;
  comparing: boolean;
  onCompare: (
    mapId: number,
    topic: string[],
    text: string,
    followUp?: FollowUpPair,
  ) => Promise<Explanation | null>;
  onSessionExpired: () => void;
  map: ConceptMap | null;
  topic: string[];
  onTopicChange: (keys: string[]) => void;
  onOpenMap: () => void;
  evidenceRevision: number;
  loading: boolean;
};

/** Uses the exact map/topic chosen in the shared reference-map workflow. */
export default function ExplainPanel({
  course,
  draft,
  onDraftChange,
  onCompared,
  comparing,
  onCompare,
  onSessionExpired,
  map,
  topic,
  onTopicChange,
  onOpenMap,
  evidenceRevision,
  loading,
}: Props) {
  const [busy, setBusy] = useState<"" | "asking" | "comparing">("");
  const [error, setError] = useState("");
  // The duck's question for the current draft and topic, if it asked one.
  const [asked, setAsked] = useState<FollowUp | null>(null);
  const [answer, setAnswer] = useState("");
  const request = useRef<AbortController | null>(null);
  // Speaking adds to the draft the same way typing does.
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const dictation = useDictation((spoken) => {
    const next = appendSpoken(latestDraft.current, spoken);
    latestDraft.current = next;
    resetQuestion();
    onDraftChange(next);
  });
  useEffect(() => {
    setBusy("");
    setError("");
    setAsked(null);
    setAnswer("");
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [course.id, map?.id, evidenceRevision]);

  /** First ask whether the duck needs a clarifying question; if not (or it
   * could not ask), compare straight away. */
  async function start() {
    if (
      !map ||
      comparing ||
      request.current ||
      topic.length < 1 ||
      topic.length > MAX_TOPIC_NODES
    )
      return;
    dictation.stop(); // compare what is on screen, not words still arriving
    const controller = new AbortController();
    request.current = controller;
    setBusy("asking");
    setError("");
    let followUp: FollowUp | null = null;
    try {
      followUp = await api.askFollowUp(map.id, topic, draft, controller.signal);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onSessionExpired();
        return;
      }
      if (failure instanceof ApiError && failure.status === 422) {
        setError(operationError(failure, "compare"));
        setBusy("");
        request.current = null;
        return;
      }
      // Anything else: the question is only a help, so go on and compare.
    }
    if (controller.signal.aborted) return;
    request.current = null;
    if (followUp?.question) {
      setAsked(followUp);
      setBusy("");
      return;
    }
    await compare();
  }

  async function compare(followUp?: FollowUpPair) {
    if (!map || request.current || comparing) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy("comparing");
    setError("");
    try {
      const result = await onCompare(map.id, topic, draft, followUp);
      if (result && !controller.signal.aborted) onCompared(result);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401)
        onSessionExpired();
      else setError(operationError(failure, "compare"));
    } finally {
      if (!controller.signal.aborted) setBusy("");
      if (request.current === controller) request.current = null;
    }
  }

  /** A changed draft or topic needs a fresh question. */
  function resetQuestion() {
    setAsked(null);
    setAnswer("");
  }

  function toggle(id: string) {
    resetQuestion();
    onTopicChange(
      topic.includes(id) ? topic.filter((key) => key !== id) : [...topic, id],
    );
  }

  const length = draft.trim().length;
  const tooShort = length < MIN_EXPLANATION_CHARS;
  const tooLong = length > MAX_EXPLANATION_CHARS;
  const canCompare =
    !!map &&
    topic.length > 0 &&
    topic.length <= MAX_TOPIC_NODES &&
    !tooShort &&
    !tooLong &&
    !busy &&
    !comparing;

  return (
    <>
      <PageHeading
        eyebrow={course.name}
        badge={map?.stale && <Badge tone="warning">Files changed</Badge>}
        title="Explain it in your own words"
      />
      <div className="content-grid">
        <Card>
          {error && <Notice tone="error">{error}</Notice>}

          {loading && <p role="status">Loading your map…</p>}
          {comparing && !busy && (
            <p role="status">Your comparison is still being saved…</p>
          )}
          {!map && !loading && (
            <Notice tone="info">
              Open your map to build or choose the concepts for this
              explanation.
            </Notice>
          )}
          <div>
            <Button variant="secondary" onClick={onOpenMap}>
              Go to your map
            </Button>
          </div>
          {map && (
            <p className="muted small">
              Using saved map #{map.id}. {topic.length} of {map.nodes.length}{" "}
              concepts selected
              {map.nodes.length > MAX_TOPIC_NODES &&
                ` (up to ${MAX_TOPIC_NODES})`}
              .
            </p>
          )}
          {map?.stale && (
            <Notice tone="info">
              Your files changed after this map was built. Open your map to
              rebuild; this explanation will use the selected saved map.
            </Notice>
          )}

          {map && (
            <fieldset className="topic-picker" disabled={!!busy || comparing}>
              <legend>Which concepts will you explain?</legend>
              <div className="topic-chips">
                {map.nodes.map((node) => (
                  <label
                    key={node.id}
                    className={`topic-chip${topic.includes(node.id) ? " selected" : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={topic.includes(node.id)}
                      disabled={
                        !topic.includes(node.id) &&
                        topic.length >= MAX_TOPIC_NODES
                      }
                      onChange={() => toggle(node.id)}
                    />
                    {node.label}
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <p className="muted">
            Type or say what you remember, with no peeking at your materials.
          </p>
          <label className="field">
            Your explanation
            <textarea
              rows={9}
              maxLength={MAX_EXPLANATION_CHARS + 500}
              value={draft}
              onChange={(event) => {
                resetQuestion();
                onDraftChange(event.target.value);
              }}
              placeholder="The way I understand it…"
              aria-describedby="draft-hint"
            />
          </label>
          {dictation.supported && (
            <div className="dictation">
              <Button
                variant={dictation.listening ? "danger" : "secondary"}
                aria-pressed={dictation.listening}
                disabled={!dictation.listening && (!!busy || comparing)}
                onClick={dictation.listening ? dictation.stop : dictation.start}
              >
                {dictation.listening ? "Stop speaking" : "Speak instead"}
              </Button>
              {dictation.listening && (
                <p role="status" className="dictation__status">
                  Listening… your words are added to your explanation.
                  {dictation.interim && (
                    <span className="dictation__interim">
                      {" "}
                      “{dictation.interim}”
                    </span>
                  )}
                </p>
              )}
              {!dictation.listening && !dictation.error && (
                <p className="muted small">
                  Your browser turns speech into text (in Chrome, the audio goes
                  to Google's speech service). Only the text you keep is saved.
                </p>
              )}
              {dictation.error && (
                <Notice tone="error">{dictation.error}</Notice>
              )}
            </div>
          )}
          <p id="draft-hint" className="muted small">
            {tooLong
              ? `Keep it under ${MAX_EXPLANATION_CHARS} characters.`
              : "Your draft stays here as you switch screens or courses. It clears when you reload or sign out."}
          </p>
          {asked?.question ? (
            <section className="duck-asks" aria-label="The duck asks">
              <h2>The duck asks</h2>
              {asked.label && <p className="eyebrow">About {asked.label}</p>}
              <p className="duck-asks__question">{asked.question}</p>
              <label className="field">
                Your answer
                <textarea
                  rows={3}
                  maxLength={MAX_FOLLOW_UP_ANSWER_CHARS}
                  value={answer}
                  disabled={!!busy || comparing}
                  onChange={(event) => setAnswer(event.target.value)}
                  placeholder="What I meant is…"
                />
              </label>
              <div className="button-row">
                <Button
                  disabled={!answer.trim() || !!busy || comparing}
                  onClick={() =>
                    void compare({ question: asked.question!, answer })
                  }
                >
                  {busy === "comparing"
                    ? "The duck is checking…"
                    : "Answer and compare"}
                </Button>
                <Button
                  variant="secondary"
                  disabled={!!busy || comparing}
                  onClick={() => void compare()}
                >
                  Skip the question
                </Button>
              </div>
            </section>
          ) : (
            <div>
              <Button disabled={!canCompare} onClick={() => void start()}>
                {busy === "asking"
                  ? "The duck is reading…"
                  : busy === "comparing"
                    ? "The duck is checking…"
                    : "Compare with my materials"}
              </Button>
            </div>
          )}
          {map && !busy && (topic.length === 0 || tooShort) && (
            <p className="muted small">
              {topic.length === 0
                ? "Pick at least one concept to compare."
                : "Write a sentence or two to compare."}
            </p>
          )}
        </Card>
        <Card className="guide-card">
          <h2>What the colors mean</h2>
          <div className="legend-list">
            <div>
              <span className="legend-chip correct">Correct</span>
              <span>Matches your materials</span>
            </div>
            <div>
              <span className="legend-chip wrong">
                Contradicts your materials
              </span>
              <span>Contradicts a passage</span>
            </div>
            <div>
              <span className="legend-chip skipped">Skipped</span>
              <span>Missing from your explanation</span>
            </div>
          </div>
          <p className="muted small">
            Every flag cites a passage. If we cannot find one, we say “not
            covered in your materials” and never mark you wrong.
          </p>
        </Card>
      </div>
    </>
  );
}
