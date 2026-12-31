import { useCallback, useEffect, useRef, useState } from "react";
import AppLayout, {
  type Step,
  type StudyProgress,
} from "./components/AppLayout";
import { Button, Notice } from "./components/ui";
import AuthPanel from "./screens/AuthPanel";
import Workspace from "./screens/Workspace";
import AdminReviewScreen from "./screens/AdminReviewScreen";
import SharedMapsScreen from "./screens/SharedMapsScreen";
import { api, ApiError, errorMessage, type User } from "./lib/api";
import { clearSavedComparisons } from "./lib/useCourseResults";
import { clearSavedExams } from "./lib/useCourseExam";
import "./styles.css";

const routes: Step[] = [
  "upload",
  "check",
  "map",
  "explain",
  "compare",
  "fix",
  "notebook",
  "exam",
];
type Route = Step | "admin-review";

function currentRoute(): Route {
  if (window.location.hash === "#admin-review") return "admin-review";
  const value = window.location.hash.slice(1) as Step;
  return routes.includes(value) ? value : "upload";
}

/** A direct admin visit needs no course reads. Once opened, keep the study
 * session alive while its screen is hidden so drafts and writes survive. */
function PreservedWorkspace({
  active,
  ...props
}: Parameters<typeof Workspace>[0] & { active: boolean }) {
  const [visited, setVisited] = useState(active);
  useEffect(() => {
    if (active) setVisited(true);
  }, [active]);
  return <div hidden={!active}>{visited && <Workspace {...props} />}</div>;
}

export default function App() {
  const [route, setRoute] = useState<Route>(currentRoute);
  const currentRouteRef = useRef(route);
  currentRouteRef.current = route;
  const [step, setStep] = useState<Step>(() => {
    const initial = currentRoute();
    return initial === "admin-review" ? "upload" : initial;
  });
  const [user, setUser] = useState<User | null>(null);
  const currentUser = useRef(user);
  currentUser.current = user;
  const [loading, setLoading] = useState(true);
  const [connectionError, setConnectionError] = useState("");
  const [sessionMessage, setSessionMessage] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [progress, setProgress] = useState<StudyProgress | null>(null);

  useEffect(() => {
    const onHash = () => {
      const next = currentRoute();
      currentRouteRef.current = next;
      setRoute(next);
      if (next !== "admin-review") setStep(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setConnectionError("");
    void Promise.allSettled([
      api.me(controller.signal),
      api.health(controller.signal),
    ]).then(([session, health]) => {
      if (controller.signal.aborted) return;
      if (session.status === "fulfilled") setUser(session.value);
      else if (
        session.reason instanceof ApiError &&
        session.reason.status === 401
      ) {
        clearSavedComparisons();
        clearSavedExams();
        setUser(null);
      } else setConnectionError(errorMessage(session.reason));
      if (health.status === "fulfilled" && health.value.database !== "ok") {
        setConnectionError(
          "Your study space is temporarily unavailable. Please try connecting again.",
        );
      } else if (health.status === "rejected")
        setConnectionError(errorMessage(health.reason));
      setLoading(false);
    });
    return () => controller.abort();
  }, [attempt]);

  const navigate = useCallback((next: Step) => {
    currentRouteRef.current = next;
    window.location.hash = next;
    setRoute(next);
    setStep(next);
  }, []);

  // An already-running study write can settle while admin review is open.
  // Keep its saved result, but do not let its captured callback redirect us.
  const navigateFromWorkspace = useCallback(
    (next: Step) => {
      if (currentRouteRef.current !== "admin-review") navigate(next);
    },
    [navigate],
  );

  function openAdminReview() {
    currentRouteRef.current = "admin-review";
    window.location.hash = "admin-review";
    setRoute("admin-review");
  }

  const expireSession = useCallback(() => {
    clearSavedComparisons(currentUser.current?.id);
    clearSavedExams(currentUser.current?.id);
    setUser(null);
    setSessionMessage("Your session has expired. Sign in again to continue.");
  }, []);

  async function signOut() {
    setSigningOut(true);
    setSessionMessage("");
    try {
      await api.logout();
      clearSavedComparisons(user?.id);
      clearSavedExams(user?.id);
      setUser(null);
      navigate("upload");
    } catch (error) {
      setSessionMessage(errorMessage(error));
    } finally {
      setSigningOut(false);
    }
  }

  const connectionNotice = connectionError && (
    <Notice tone="error">
      <span>{connectionError}</span>
      <Button
        variant="secondary"
        onClick={() => setAttempt((value) => value + 1)}
      >
        Retry connection
      </Button>
    </Notice>
  );

  // Signed out: the sign-in page on its own, without the study workflow.
  if (!user) {
    return (
      <AuthPanel
        checking={loading}
        notices={
          (connectionNotice || sessionMessage) && (
            <>
              {connectionNotice}
              {sessionMessage && <Notice tone="info">{sessionMessage}</Notice>}
            </>
          )
        }
        onSignedIn={(signedIn) => {
          setUser(signedIn);
          setSessionMessage("");
          setConnectionError("");
        }}
      />
    );
  }

  const accountActions = (
    <div className="account-actions">
      <span className="account-email" title={user.email}>
        {user.email}
      </span>
      {user.role === "admin" && (
        <Button
          variant="ghost"
          aria-current={route === "admin-review" ? "page" : undefined}
          onClick={openAdminReview}
        >
          Admin review
        </Button>
      )}
      <Button
        variant="ghost"
        disabled={signingOut}
        onClick={() => void signOut()}
      >
        {signingOut ? "Signing out…" : "Sign out"}
      </Button>
    </div>
  );

  // A viewer has no courses, so none of the study steps apply: only the maps
  // students shared with them, read-only.
  if (user.role === "viewer") {
    return (
      <AppLayout
        step={null}
        progress={null}
        onStepChange={navigate}
        headerActions={accountActions}
      >
        {connectionNotice}
        {sessionMessage && <Notice tone="error">{sessionMessage}</Notice>}
        <SharedMapsScreen
          key={`viewer-${user.id}`}
          onSessionExpired={expireSession}
        />
      </AppLayout>
    );
  }

  return (
    <AppLayout
      step={route === "admin-review" ? null : step}
      progress={progress}
      onStepChange={navigate}
      headerActions={accountActions}
    >
      {connectionNotice}
      {sessionMessage && <Notice tone="error">{sessionMessage}</Notice>}
      {loading && <p role="status">Checking your connection…</p>}
      <PreservedWorkspace
        key={`workspace-${user.id}`}
        userId={user.id}
        active={route !== "admin-review"}
        step={step}
        onStepChange={navigateFromWorkspace}
        onSessionExpired={expireSession}
        onProgressChange={setProgress}
      />
      {route === "admin-review" &&
        (user.role === "admin" ? (
          <AdminReviewScreen
            key={`admin-${user.id}`}
            onBackToStudy={() => navigate(step)}
            onSessionExpired={expireSession}
          />
        ) : (
          <Notice>
            <span>Admin review is available to administrators only.</span>
            <Button variant="secondary" onClick={() => navigate(step)}>
              Back to study
            </Button>
          </Notice>
        ))}
    </AppLayout>
  );
}
