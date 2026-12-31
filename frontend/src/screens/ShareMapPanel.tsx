import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button, Card, Notice } from "../components/ui";
import {
  api,
  ApiError,
  errorMessage,
  MAX_SHARES_PER_MAP,
  type MapShare,
} from "../lib/api";

/** The owner's side of read-only sharing: who can open this map, a form to
 * add someone by email, and Remove, which cuts their access at once.
 * Viewers see the map and the passages it cites, never explanations,
 * flags, quizzes or the notebook (backend/app/sharing/router.py). */
export default function ShareMapPanel({
  mapId,
  onClose,
  onSessionExpired,
}: {
  mapId: number;
  onClose: () => void;
  onSessionExpired: () => void;
}) {
  const [shares, setShares] = useState<MapShare[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const fail = useCallback(
    (failure: unknown, show: (text: string) => void) => {
      if (failure instanceof ApiError && failure.status === 401)
        onSessionExpired();
      else show(errorMessage(failure));
    },
    [onSessionExpired],
  );

  useEffect(() => {
    const controller = new AbortController();
    setShares(null);
    setLoadError("");
    api
      .listShares(mapId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setShares(value);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) fail(failure, setLoadError);
      });
    return () => controller.abort();
  }, [mapId, attempt, fail]);

  async function share(event: FormEvent) {
    event.preventDefault();
    const address = email.trim();
    if (!address) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const created = await api.createShare(mapId, address);
      setShares((current) =>
        current?.some((item) => item.id === created.id)
          ? current
          : [...(current ?? []), created],
      );
      setEmail("");
      setMessage(`${created.email} can now open this map, read-only.`);
    } catch (failure) {
      fail(failure, setError);
    } finally {
      setBusy(false);
    }
  }

  async function remove(item: MapShare) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await api.deleteShare(item.id);
      setShares((current) => current?.filter((s) => s.id !== item.id) ?? null);
      setMessage(`${item.email} can no longer open this map.`);
    } catch (failure) {
      // Already removed elsewhere: the list was out of date, so drop it.
      if (failure instanceof ApiError && failure.status === 404) {
        setShares((current) => current?.filter((s) => s.id !== item.id) ?? null);
      } else fail(failure, setError);
    } finally {
      setBusy(false);
    }
  }

  const full = (shares?.length ?? 0) >= MAX_SHARES_PER_MAP;

  return (
    <Card className="share-panel" aria-labelledby="share-title">
      <div className="share-panel__top">
        <h2 id="share-title">Share this map</h2>
        <Button variant="ghost" onClick={onClose}>
          Close sharing
        </Button>
      </div>
      <p className="muted small">
        A study partner or TA signs up as a viewer with this email. They can
        open this map and the passages it cites, read-only. They never see your
        explanations, flags, quizzes or notebook.
      </p>
      <form className="inline-form" onSubmit={(event) => void share(event)}>
        <label className="field">
          Viewer's email
          <input
            type="email"
            placeholder="partner@example.com"
            maxLength={255}
            required
            value={email}
            disabled={busy || full}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <Button type="submit" disabled={busy || full || !email.trim()}>
          {busy ? "Saving…" : "Share read-only"}
        </Button>
      </form>
      {full && (
        <Notice tone="info">
          This map is shared with {MAX_SHARES_PER_MAP} people, the most allowed.
          Remove someone first.
        </Notice>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {message && <Notice tone="success">{message}</Notice>}
      {loadError ? (
        <Notice tone="error">
          <span>{loadError}</span>
          <Button
            variant="secondary"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry loading shares
          </Button>
        </Notice>
      ) : shares === null ? (
        <p role="status">Loading who can see this map…</p>
      ) : shares.length === 0 ? (
        <p className="muted">Only you can see this map.</p>
      ) : (
        <ul className="share-list" aria-label="People who can see this map">
          {shares.map((item) => (
            <li key={item.id}>
              <span className="share-email">{item.email}</span>
              <Button
                variant="ghost"
                disabled={busy}
                aria-label={`Remove ${item.email}`}
                onClick={() => void remove(item)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
