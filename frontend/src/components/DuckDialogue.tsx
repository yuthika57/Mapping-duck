import { useState } from "react";
import "./duck-dialogue.css";
import waving from "../assets/duck-poses/waving.webp";
import papers from "../assets/duck-poses/papers.webp";
import magnifier from "../assets/duck-poses/magnifier.webp";
import map from "../assets/duck-poses/map.webp";
import listening from "../assets/duck-poses/listening.webp";
import comparing from "../assets/duck-poses/comparing.webp";
import pencil from "../assets/duck-poses/pencil.webp";
import notebook from "../assets/duck-poses/notebook.webp";

/** One image per pose, so a screen loads only the pose it shows. */
const poseImages = {
  waving, papers, magnifier, map, listening, comparing, pencil, notebook,
};

/** What each pose shows, for screen readers. */
export const duckPoses = {
  waving: "Duck waves beside a closed book.",
  papers: "Duck balances a stack of loose pages.",
  magnifier: "Duck peers at a page through a magnifying glass.",
  map: "Duck points at a route on an unfolded map.",
  listening: "Duck rests its chin on one wing and listens.",
  comparing: "Duck studies two pages side by side.",
  pencil: "Duck leans forward with a big pencil.",
  notebook: "Duck hugs a closed notebook with a bookmark.",
} as const;

export type DuckPose = keyof typeof duckPoses;

export type DuckReply = { label: string; answer: string };

export type DuckScene = { pose: DuckPose; line: string; replies: DuckReply[] };

/** The duck in one pose, saying one line, with replies the student can pick.
 * Picking a reply shows it as the student's message and the duck's answer.
 * Give it a new `key` when the scene changes so the conversation restarts. */
export default function DuckDialogue({ pose, line, replies }: DuckScene) {
  const [chosen, setChosen] = useState<number | null>(null);
  const reply = chosen === null ? null : replies[chosen];

  return (
    <aside className="duck-dialogue" aria-label="Talk with the duck">
      <div
        className="duck-pose"
        role="img"
        aria-label={duckPoses[pose]}
        style={{ backgroundImage: `url(${poseImages[pose]})` }}
      />
      <div className="duck-conversation">
        {reply && (
          <p className="duck-student">
            <b>You</b> {reply.label}
          </p>
        )}
        <div className="duck-speech">
          <span className="duck-speaker">Duck</span>
          <p className="duck-line" aria-live="polite" aria-atomic="true">
            {reply ? reply.answer : line}
          </p>
        </div>
        {replies.length > 0 && (
          <div
            className="duck-replies"
            role="group"
            aria-label="Reply to the duck"
          >
            {replies.map(({ label }, i) => (
              <button
                key={label}
                type="button"
                aria-pressed={chosen === i}
                onClick={() => setChosen(i)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
