import { useEffect, useRef, type ReactNode } from "react";
import logo from "../assets/logo.webp";
import DuckDialogue from "./DuckDialogue";
import { DuckProgress } from "./DuckProgress";
import { duckScenes } from "./duckScenes";
import { useTheme } from "./theme";
import "./shell.css";

export type Step =
  "upload" | "check" | "map" | "explain" | "compare" | "fix" | "notebook" | "exam";

export const steps: { id: Step; label: string }[] = [
  { id: "upload", label: "Upload" },
  { id: "check", label: "Notes check" },
  { id: "map", label: "Map" },
  { id: "explain", label: "Explain" },
  { id: "compare", label: "Compare" },
  { id: "fix", label: "Fix" },
  { id: "notebook", label: "Notebook" },
  { id: "exam", label: "Exam" },
];

/** The selected course's progress on its newest map, for the header's duck:
 * concepts right most recently, out of every concept on the map. */
export type StudyProgress = { correct: number; total: number };

type AppLayoutProps = {
  step: Step | null;
  progress?: StudyProgress | null;
  onStepChange: (step: Step) => void;
  headerActions?: ReactNode;
  children: ReactNode;
};

export default function AppLayout({
  step,
  progress,
  onStepChange,
  headerActions,
  children,
}: AppLayoutProps) {
  const mainRef = useRef<HTMLElement>(null);
  const previousStep = useRef(step);
  const { theme, toggle } = useTheme();

  useEffect(() => {
    if (previousStep.current !== step) {
      mainRef.current?.focus({ preventScroll: true });
      previousStep.current = step;
    }
  }, [step]);

  return (
    <div className="app-shell">
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          // Workflow routing also uses the hash. Move focus without changing routes.
          event.preventDefault();
          mainRef.current?.focus();
        }}
      >
        Skip to content
      </a>
      <header className="app-header">
        <div className="app-brand">
          <img
            className="app-brand__logo"
            src={logo}
            alt=""
            width={64}
            height={66}
          />
          <div className="app-brand__text">
            <span className="app-brand__name">Mapping Duck</span>
            <span className="app-brand__tagline">
              Make sense of what you know.
            </span>
          </div>
        </div>
        <div className="app-header__actions">
          {step !== null && (
            <div>
              <DuckProgress
                correct={progress?.correct ?? 0}
                total={progress?.total ?? 0}
              />
            </div>
          )}
          {headerActions}
          <button type="button" className="theme-toggle" onClick={toggle}>
            <span className="theme-toggle__symbol" aria-hidden="true" />
            {/* Names the mode the button switches to. */}
            {theme === "dark" ? "Light mode" : "Dark mode"}
          </button>
        </div>
      </header>

      {step !== null && (
        <nav className="workflow-navigation" aria-label="Study workflow">
          <ol>
            {steps.map(({ id, label }, index) => (
              <li key={id}>
                <button
                  type="button"
                  className={`workflow-step${step === id ? " workflow-step--active" : ""}`}
                  aria-current={step === id ? "step" : undefined}
                  onClick={() => onStepChange(id)}
                >
                  <span className="workflow-step__number" aria-hidden="true">
                    {index + 1}
                  </span>
                  {label}
                </button>
              </li>
            ))}
          </ol>
        </nav>
      )}

      <div className="notebook-page">
        {/* Exam has its own desk duck in the page hero. */}
        {step !== null && step !== "exam" && (
          <div className="duck-guide">
            <DuckDialogue key={step} {...duckScenes[step]} />
          </div>
        )}

        <main
          id="main-content"
          className="app-main"
          ref={mainRef}
          tabIndex={-1}
        >
          {children}
        </main>
      </div>
      <footer className="app-footer">
        Your materials. Your understanding. One concept at a time.
      </footer>
    </div>
  );
}
