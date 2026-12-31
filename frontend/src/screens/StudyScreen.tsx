import { type Step } from "../components/AppLayout";
import {
  Button,
  Card,
  EmptyState,
  Notice,
  PageHeading,
} from "../components/ui";
import type { Course, Explanation, Flag, FollowUpPair } from "../lib/api";
import type { DisputeState } from "../lib/useCourseDisputes";
import { useRef } from "react";
import CompareResults, { type CompareMemory } from "./CompareResults";
import ExplainPanel from "./ExplainPanel";
import MapScreen from "./MapScreen";
import NotebookScreen from "./NotebookScreen";
import FixScreen from "./FixScreen";
import ExamScreen from "./ExamScreen";
import type { CourseExamController } from "../lib/useCourseExam";
import SavedComparisons from "./SavedComparisons";
import type { CourseFix } from "../lib/useCourseFix";
import type { CourseMaps } from "../lib/useCourseMaps";

type Props = {
  step: Exclude<Step, "upload" | "check">;
  course: Course;
  draft: string;
  onDraftChange: (text: string) => void;
  onStepChange: (step: Step) => void;
  result: Explanation | null;
  onResult: (result: Explanation) => void;
  comparing: boolean;
  onCompare: (
    mapId: number,
    topic: string[],
    text: string,
    followUp?: FollowUpPair,
  ) => Promise<Explanation | null>;
  onSessionExpired: () => void;
  maps: CourseMaps;
  fix: CourseFix;
  exam: CourseExamController;
  onBackToComparison: () => void;
  /** Reopen a saved comparison on Compare. */
  onOpenSaved: (id: number, mapId: number) => void;
  /** Open Map with its file picker showing (Upload's "Build my map"). */
  chooseSources: boolean;
  onChooseSourcesShown: () => void;
  uploadsPending: boolean;
  resultPending: boolean;
  resultError: string;
  onResultRetry: () => void;
  dispute?: DisputeState;
  onDispute: (flag: Flag) => void;
  onRetryDisputeRefresh: () => void;
};

const copy = {
  compare: {
    title: "Your explanation vs your materials",
    empty: "No comparison yet",
    text: "Pick concepts from your map, explain them from memory, and the duck will compare your explanation with your materials.",
    aside: "Grounded in your materials",
    help: "Each comparison flag will cite a source passage. Claims your materials do not cover will be labeled separately from mistakes.",
  },
};

function Legend() {
  return (
    <Card className="guide-card">
      <h2>What the colors will mean</h2>
      <div className="legend-list">
        <div>
          <span className="legend-chip correct">Correct</span>
          <span>Matches your materials</span>
        </div>
        <div>
          <span className="legend-chip wrong">Contradicts your materials</span>
          <span>Contradicts a passage</span>
        </div>
        <div>
          <span className="legend-chip skipped">Skipped</span>
          <span>Missing from your explanation</span>
        </div>
      </div>
      <p className="muted small">
        A claim outside your materials will be marked “not covered in your
        materials,” never automatically wrong.
      </p>
    </Card>
  );
}

export default function StudyScreen({
  step,
  course,
  draft,
  onDraftChange,
  onStepChange,
  result,
  onResult,
  comparing,
  onCompare,
  onSessionExpired,
  maps,
  fix,
  exam,
  onBackToComparison,
  onOpenSaved,
  chooseSources,
  onChooseSourcesShown,
  uploadsPending,
  resultPending,
  resultError,
  onResultRetry,
  dispute,
  onDispute,
  onRetryDisputeRefresh,
}: Props) {
  const compareMemory = useRef<CompareMemory | null>(null);
  if (step === "map")
    return (
      <MapScreen
        key={course.id}
        course={course}
        maps={maps}
        uploadsPending={uploadsPending}
        chooseSources={chooseSources}
        onChooseSourcesShown={onChooseSourcesShown}
        onUpload={() => onStepChange("upload")}
        onExplain={() => onStepChange("explain")}
        onExam={() => {
          if (maps.selectedId !== null) void exam.selectMap(maps.selectedId);
          onStepChange("exam");
        }}
        onSessionExpired={onSessionExpired}
      />
    );
  if (step === "exam")
    return (
      <ExamScreen
        course={course}
        maps={maps.summaries}
        selectedMapId={maps.selectedId}
        exam={exam}
        onSessionExpired={onSessionExpired}
        onMap={() => onStepChange("map")}
        onFix={(target) => {
          fix.start(target);
          onStepChange("fix");
        }}
      />
    );
  if (step === "compare" && (resultPending || resultError))
    return (
      <>
        <PageHeading title="Your explanation vs your materials" />
        <Card>
          <Notice tone={resultError ? "error" : "info"}>
            <span>
              {dispute?.message === "Dispute saved." && resultError
                ? "Dispute saved; results could not be refreshed."
                : resultError || "Refreshing comparison…"}
            </span>
            <span>
              Comparison details are unavailable until refreshed. Your saved
              explanation has not been rerun.
            </span>
            {resultError && (
              <Button
                variant="secondary"
                onClick={dispute ? onRetryDisputeRefresh : onResultRetry}
              >
                {dispute
                  ? "Refresh dispute status"
                  : "Retry comparison sources"}
              </Button>
            )}
          </Notice>
        </Card>
      </>
    );
  if (step === "notebook")
    return (
      <NotebookScreen
        key={course.id}
        course={course}
        onStepChange={onStepChange}
        onFix={(target) => {
          fix.start(target);
          onStepChange("fix");
        }}
        onStartReview={() => {
          onStepChange("fix");
          void fix.startReview();
        }}
        progress={fix.progress}
        onRefresh={() => void fix.refreshProgress()}
      />
    );
  if (step === "fix")
    return (
      <FixScreen
        course={course}
        fix={fix}
        onSessionExpired={onSessionExpired}
        onStepChange={(next) => {
          if (next === "compare") onBackToComparison();
          else {
            const target = fix.entry?.target;
            if (next === "exam" && target?.origin === "exam" &&
                target.examId && target.attemptId)
              void exam.returnToAttempt(target.examId, target.attemptId);
            onStepChange(next);
          }
        }}
      />
    );
  if (step === "explain")
    return (
      <ExplainPanel
        key={`${course.id}:${maps.selectedId}:${maps.revision}`}
        course={course}
        map={maps.map}
        topic={maps.topic}
        onTopicChange={maps.setTopic}
        onOpenMap={() => onStepChange("map")}
        evidenceRevision={maps.revision}
        loading={maps.loading}
        draft={draft}
        onDraftChange={onDraftChange}
        onCompared={onResult}
        comparing={comparing}
        onCompare={onCompare}
        onSessionExpired={onSessionExpired}
      />
    );
  if (step === "compare" && result)
    return (
      <CompareResults
        course={course}
        result={result}
        memory={compareMemory}
        dispute={dispute}
        onDispute={onDispute}
        onRetryDisputeRefresh={onRetryDisputeRefresh}
        onFix={(target) => {
          fix.start(target);
          onStepChange("fix");
        }}
        onExplainAgain={() => onStepChange("explain")}
        onNextConcept={() => {
          onDraftChange("");
          maps.setTopic([]);
          onStepChange("map");
        }}
        map={maps.map}
        evidenceRevision={maps.revision}
        onSessionExpired={onSessionExpired}
      />
    );
  const screen = copy.compare;
  return (
    <>
      <PageHeading eyebrow={course.name} title={screen.title} />
      <div className="content-grid">
        <div className="stack">
          <SavedComparisons
            key={`${course.id}:${maps.selectedId}`}
            mapId={maps.selectedId}
            onOpen={onOpenSaved}
            onSessionExpired={onSessionExpired}
          />
          <Card>
            <EmptyState
              title={screen.empty}
              action={
                <Button
                  variant="secondary"
                  onClick={() => onStepChange("explain")}
                >
                  Draft an explanation
                </Button>
              }
            >
              {screen.text}
            </EmptyState>
          </Card>
        </div>
        <div className="stack side-column">
          <Legend />
        </div>
      </div>
    </>
  );
}
