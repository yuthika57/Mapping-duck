// The growing rubber duck from the notebook design.
// The header passes the selected course's progress on its newest map: `correct`
// concepts (right in the latest comparison or quick check) out of `total`
// concepts on the map. The stage and size follow from them.

export type DuckStage = "young" | "growing" | "master";

export const duckStages: {
  id: DuckStage;
  name: string;
  description: string;
}[] = [
  { id: "young", name: "Young Duck", description: "Just getting started" },
  { id: "growing", name: "Growing Duck", description: "Most concepts correct" },
  { id: "master", name: "Master Duck", description: "Every concept correct" },
];

const stageSizes: Record<DuckStage, number> = {
  young: 40,
  growing: 56,
  master: 70,
};

export function stageFor(correct: number, total: number): DuckStage {
  if (total > 0 && correct >= total) return "master";
  if (total > 0 && correct / total >= 0.75) return "growing";
  return "young";
}

export function RubberDuck({
  stage,
  size = stageSizes[stage],
}: {
  stage: DuckStage;
  size?: number;
}) {
  return (
    <span
      className="rubber-duck"
      data-stage={stage}
      style={{ "--duck-size": `${size}px` } as React.CSSProperties}
      aria-hidden="true"
    >
      <span className="rubber-duck__wing" />
      <span className="rubber-duck__bill" />
      <span className="rubber-duck__eye" />
      <span className="rubber-duck__cap" />
    </span>
  );
}

export function DuckProgress({
  correct = 0,
  total = 0,
}: {
  correct?: number;
  total?: number;
}) {
  const stage = stageFor(correct, total);
  const name = duckStages.find((item) => item.id === stage)!.name;
  return (
    <section className="duck-progress" aria-label="Growing duck progress">
      <div className="duck-perch">
        <RubberDuck stage={stage} />
      </div>
      <div className="duck-progress__details">
        <p className="duck-progress__caption">
          <strong>{name}</strong>
          <span>
            {total > 0
              ? `${correct} of ${total} ${total === 1 ? "concept" : "concepts"} correct`
              : "Pass quick checks to grow"}
          </span>
        </p>
        <progress
          className="duck-progress__bar"
          max={total || 1}
          value={total > 0 ? correct : 0}
          aria-label="Correct concepts"
        />
      </div>
    </section>
  );
}

export function DuckGrowthGuide() {
  return (
    <section
      className="ui-card duck-growth-guide"
      aria-labelledby="duck-growth-title"
    >
      <h2 id="duck-growth-title">How your duck grows</h2>
      <p className="muted">
        Pass quick checks to turn missed concepts green. Your rubber duck gets
        bigger as you clear them.
      </p>
      <ol className="duck-stages">
        {duckStages.map((stage) => (
          <li key={stage.id}>
            <div className="duck-perch">
              <RubberDuck stage={stage.id} />
            </div>
            <h3>{stage.name}</h3>
            <p className="muted small">{stage.description}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
