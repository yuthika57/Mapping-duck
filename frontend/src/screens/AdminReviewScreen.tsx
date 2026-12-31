import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button,
  Card,
  EmptyState,
  Notice,
  PageHeading,
} from "../components/ui";
import { api, ApiError, type AdminReview, type FlagStatus } from "../lib/api";
import "./admin-review.css";

const STATUS_LABEL: Record<FlagStatus, string> = {
  correct: "Correct",
  incorrect: "Incorrect",
  missing: "Missing",
  not_covered: "Not covered",
};

function displayDate(value: string) {
  // Stored timestamps use UTC; some API serializers omit its explicit suffix.
  const date = new Date(
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? value : `${value}Z`,
  );
  return Number.isNaN(date.getTime())
    ? "Date unavailable"
    : date.toLocaleString();
}

type Props = {
  onBackToStudy: () => void;
  onSessionExpired: () => void;
};

/** Dedicated metadata reader: never requests student explanations or sources. */
export default function AdminReviewScreen({
  onBackToStudy,
  onSessionExpired,
}: Props) {
  const [data, setData] = useState<AdminReview | null>(null);
  const [loading, setLoading] = useState<"refresh" | "more" | null>("refresh");
  const [error, setError] = useState("");
  const [denied, setDenied] = useState(false);
  const request = useRef<AbortController | null>(null);
  const expired = useRef(onSessionExpired);
  expired.current = onSessionExpired;

  const read = useCallback(async (cursor: string | null = null) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const valid = () =>
      request.current === controller && !controller.signal.aborted;
    setLoading(cursor ? "more" : "refresh");
    setError("");
    if (!cursor) setData(null);
    try {
      const result = await api.getAdminReview(cursor, controller.signal);
      if (!valid()) return;
      setData((previous) => {
        if (!cursor || !previous) return result;
        const seen = new Set<number>();
        const disputes = [...previous.disputes, ...result.disputes].filter(
          (row) => {
            if (seen.has(row.flag_id)) return false;
            seen.add(row.flag_id);
            return true;
          },
        );
        return { ...result, disputes };
      });
    } catch (failure) {
      if (!valid()) return;
      if (
        failure instanceof ApiError &&
        (failure.status === 401 || failure.status === 403)
      ) {
        setData(null);
        if (failure.status === 401) expired.current();
        else setDenied(true);
        return;
      }
      // Error bodies can contain unexpected text. The review surface uses only
      // fixed copy, never raw server messages or student serializers.
      setError(
        cursor
          ? "Couldn’t load more disputes. Try again."
          : "Couldn’t load admin review. Try again.",
      );
    } finally {
      if (valid()) {
        request.current = null;
        setLoading(null);
      }
    }
  }, []);

  useEffect(() => {
    void read();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [read]);

  return (
    <div className="stack admin-review">
      <PageHeading eyebrow="Administration" title="Dispute review">
        <p>Retained comparison flags and map nodes across all accounts.</p>
      </PageHeading>
      <div className="button-row">
        <Button variant="secondary" onClick={onBackToStudy}>
          Back to study
        </Button>
        {!denied && (
          <Button
            variant="secondary"
            disabled={loading === "refresh"}
            onClick={() => void read()}
          >
            Refresh
          </Button>
        )}
      </div>
      {denied ? (
        <Notice>Admin review is available to administrators only.</Notice>
      ) : (
        <>
          {loading && (
            <p role="status">
              {loading === "more"
                ? "Loading more disputes…"
                : "Loading admin review…"}
            </p>
          )}
          {error && <Notice tone="error">{error}</Notice>}
          {data && (
            <>
              <dl
                className="admin-review__counts"
                aria-label="Retained record counts"
              >
                {(
                  [
                    ["Comparison flags", data.flag_count],
                    ["Disputed flags", data.disputed_count],
                    ["Map nodes", data.node_count],
                    ["Check-this nodes", data.check_this_count],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value.toLocaleString()}</dd>
                  </div>
                ))}
              </dl>
              <Card>
                <h2>Disputed flags by original status</h2>
                <dl className="admin-review__statuses">
                  {(Object.keys(STATUS_LABEL) as FlagStatus[]).map((status) => (
                    <div key={status}>
                      <dt>{STATUS_LABEL[status]}</dt>
                      <dd>
                        {data.disputed_by_status[status].toLocaleString()}
                      </dd>
                    </div>
                  ))}
                </dl>
              </Card>
              <Card className="stack">
                <h2>Recent disputes</h2>
                {data.disputes.length ? (
                  <div
                    className="admin-review__table-wrap"
                    tabIndex={0}
                    role="region"
                    aria-label="Recent dispute metadata"
                  >
                    <table className="admin-review__table">
                      <caption className="visually-hidden">
                        Saved disputes, newest first
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Flag ID</th>
                          <th scope="col">Original status</th>
                          <th scope="col">Disputed at</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.disputes.map((row) => (
                          <tr key={row.flag_id}>
                            <th scope="row">{row.flag_id}</th>
                            <td>{STATUS_LABEL[row.original_status]}</td>
                            <td>
                              <time dateTime={row.disputed_at}>
                                {displayDate(row.disputed_at)}
                              </time>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyState title="No disputes recorded" />
                )}
                {data.next_cursor && (
                  <div>
                    <Button
                      variant="secondary"
                      disabled={loading !== null}
                      onClick={() => void read(data.next_cursor)}
                    >
                      Load more
                    </Button>
                  </div>
                )}
              </Card>
              <p className="muted small">
                Counts include all retained map versions and can decrease when
                records are deleted. Disputes and check-this nodes are separate
                signals, not accuracy or attainment scores. This view records
                disagreements; it does not resolve them.
              </p>
            </>
          )}
        </>
      )}
    </div>
  );
}
