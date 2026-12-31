import { useState, type FormEvent, type ReactNode } from "react";
import DuckDialogue from "../components/DuckDialogue";
import { duckScenes } from "../components/duckScenes";
import { Notice } from "../components/ui";
import { useTheme } from "../components/theme";
import { api, errorMessage, type User } from "../lib/api";
import "./auth.css";

/** The signed-out page: a notebook cover beside the sign-in form, without the
 * study workflow (none of its steps can be used before signing in). */
export default function AuthPanel({
  onSignedIn,
  checking = false,
  notices,
}: {
  onSignedIn: (user: User) => void;
  /** True while the saved session is being checked: show a status, not the form. */
  checking?: boolean;
  /** Connection or session messages from the app. */
  notices?: ReactNode;
}) {
  const { theme, toggle } = useTheme();
  const [register, setRegister] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [viewer, setViewer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const credentials = { email: email.trim(), password };
      const user = register
        ? await api.register({
            ...credentials,
            role: viewer ? "viewer" : "student",
          })
        : await api.login(credentials);
      setPassword("");
      onSignedIn(user);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  function switchMode() {
    setRegister(!register);
    setPassword("");
    setShowPassword(false);
    setViewer(false);
    setError("");
  }

  return (
    <div className="auth-desk">
      <main className="auth-layout">
        <div className="auth-sheet">
          <section className="auth-cover" aria-label="Mapping Duck">
            <p className="auth-brand">Mapping Duck</p>
            <DuckDialogue
              key={register ? "signup" : "signin"}
              {...duckScenes[register ? "signup" : "signin"]}
            />
            <p className="auth-cover__copy">Make sense of what you know.</p>
            <p className="auth-cover__detail">
              Connect ideas from class, explain them in your own words, and
              revisit what you missed.
            </p>
          </section>
          <section className="auth-page" aria-labelledby="auth-title">
            <div className="auth-page__top">
              <button type="button" className="auth-mini" onClick={toggle}>
                {/* Names the mode the button switches to. */}
                {theme === "dark" ? "Light mode" : "Dark mode"}
              </button>
            </div>
            <h1 id="auth-title">
              {register ? "Start your notebook" : "Welcome back"}
            </h1>
            <p className="auth-intro">
              {register
                ? "Create an account to get started."
                : "Sign in to open your study notebook."}
            </p>
            {notices && <div className="auth-notices">{notices}</div>}
            {checking ? (
              <p role="status" className="auth-status">
                Opening your study space…
              </p>
            ) : (
              <>
                <form onSubmit={(event) => void submit(event)}>
                  <div className="auth-fields">
                    <label className="auth-field">
                      Email
                      <input
                        type="email"
                        placeholder="you@example.com"
                        autoComplete="username"
                        maxLength={255}
                        required
                        value={email}
                        onChange={(event) => setEmail(event.target.value)}
                        disabled={busy}
                      />
                    </label>
                    <div className="auth-field">
                      <label htmlFor="auth-password">Password</label>
                      <div className="auth-secret">
                        <input
                          id="auth-password"
                          type={showPassword ? "text" : "password"}
                          autoComplete={
                            register ? "new-password" : "current-password"
                          }
                          minLength={register ? 8 : undefined}
                          maxLength={128}
                          required
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                          disabled={busy}
                          aria-describedby={
                            register ? "password-hint" : undefined
                          }
                        />
                        <button
                          type="button"
                          className="auth-mini"
                          aria-controls="auth-password"
                          aria-label={
                            showPassword ? "Hide password" : "Show password"
                          }
                          onClick={() => setShowPassword(!showPassword)}
                        >
                          {showPassword ? "Hide" : "Show"}
                        </button>
                      </div>
                      {register && (
                        <p id="password-hint" className="auth-hint">
                          Use at least 8 characters. For the course demo, use a
                          synthetic account.
                        </p>
                      )}
                    </div>
                    {register && (
                      <label className="auth-role">
                        <input
                          type="checkbox"
                          checked={viewer}
                          onChange={(event) => setViewer(event.target.checked)}
                          disabled={busy}
                        />{" "}
                        I'm a study partner or TA. I only want to view maps
                        students share with me.
                      </label>
                    )}
                  </div>
                  {error && <Notice tone="error">{error}</Notice>}
                  <button type="submit" className="auth-submit" disabled={busy}>
                    {busy
                      ? "Opening your study space…"
                      : register
                        ? "Create an account"
                        : "Sign in"}
                  </button>
                </form>
                <p className="auth-mode">
                  {register
                    ? "Already have an account?"
                    : "New to Mapping Duck?"}{" "}
                  <button
                    type="button"
                    className="auth-link"
                    disabled={busy}
                    onClick={switchMode}
                  >
                    {register ? "Sign in" : "Create an account"}
                  </button>
                </p>
              </>
            )}
          </section>
        </div>
        <section
          className="auth-walkthrough"
          aria-labelledby="auth-walkthrough"
        >
          <h2 id="auth-walkthrough">
            A little less re-reading. A little more understanding.
          </h2>
          <ol className="auth-steps">
            <li>
              <span className="auth-step-number" aria-hidden="true">
                1
              </span>
              <div>
                <h3>Bring your materials</h3>
                <p>Add a syllabus, lecture slides, or typed notes.</p>
              </div>
            </li>
            <li>
              <span className="auth-step-number" aria-hidden="true">
                2
              </span>
              <div>
                <h3>See how ideas connect</h3>
                <p>A concept map connects ideas to their source passages.</p>
              </div>
            </li>
            <li>
              <span className="auth-step-number" aria-hidden="true">
                3
              </span>
              <div>
                <h3>Teach it to the duck</h3>
                <p>Explain a topic in your own words and review the gaps.</p>
              </div>
            </li>
          </ol>
          <p className="auth-note">
            Start with public or synthetic course materials. Your courses and
            uploaded files are private to your account.
          </p>
        </section>
      </main>
    </div>
  );
}
