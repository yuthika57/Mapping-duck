import { useCallback, useEffect, useState } from "react";
import MapViewer from "../components/map/MapViewer";
import {
  Button,
  Card,
  EmptyState,
  Notice,
  PageHeading,
} from "../components/ui";
import {
  api,
  ApiError,
  errorMessage,
  type ConceptMap,
  type SharedMapSummary,
} from "../lib/api";

const NO_TOPIC: string[] = [];
const noop = () => {};

function sharedOn(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      });
}

/** A viewer's whole app: the maps students shared with their email, and one
 * of them opened read-only with its cited passages. A viewer has no courses,
 * so none of the study steps apply. */
export default function SharedMapsScreen({
  onSessionExpired,
}: {
  onSessionExpired: () => void;
}) {
  const [list, setList] = useState<SharedMapSummary[] | null>(null);
  const [listError, setListError] = useState("");
  const [listAttempt, setListAttempt] = useState(0);
  const [openId, setOpenId] = useState<number | null>(null);
  const [map, setMap] = useState<ConceptMap | null>(null);
  const [mapError, setMapError] = useState("");
  const [mapAttempt, setMapAttempt] = useState(0);

  const fail = useCallback(
    (failure: unknown, show: (text: string) => void, gone: string) => {
      if (failure instanceof ApiError && failure.status === 401)
        onSessionExpired();
      else if (failure instanceof ApiError && failure.status === 404)
        show(gone);
      else show(errorMessage(failure));
    },
    [onSessionExpired],
  );

  useEffect(() => {
    const controller = new AbortController();
    setListError("");
    api
      .listSharedMaps(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setList(value);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted)
          fail(failure, setListError, "Shared maps could not be found.");
      });
    return () => controller.abort();
  }, [listAttempt, fail]);

  useEffect(() => {
    if (openId === null) return;
    const controller = new AbortController();
    setMap(null);
    setMapError("");
    api
      .getSharedMap(openId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setMap(value);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted)
          fail(
            failure,
            setMapError,
            "This map is no longer shared with you. The student may have removed it.",
          );
      });
    return () => controller.abort();
  }, [openId, mapAttempt, fail]);

  const loadPassage = useCallback(
    (passageId: string, signal: AbortSignal) =>
      api.getSharedPassage(openId ?? -1, passageId, signal),
    [openId],
  );

  const opened = list?.find((item) => item.map_id === openId);

  if (openId !== null) {
    return (
      <div className="stack">
        <PageHeading
          eyebrow={opened ? `Shared by ${opened.owner_email}` : "Shared map"}
          title={opened ? opened.course_name : "Shared map"}
        >
          Read-only. Select a concept or relationship to read the passages it
          cites.
        </PageHeading>
        <div className="button-row">
          <Button
            variant="secondary"
            onClick={() => {
              setOpenId(null);
              setMap(null);
              setListAttempt((value) => value + 1);
            }}
          >
            Back to shared maps
          </Button>
        </div>
        {mapError ? (
          <Notice tone="error">
            <span>{mapError}</span>
            <Button
              variant="secondary"
              onClick={() => setMapAttempt((value) => value + 1)}
            >
              Retry opening map
            </Button>
          </Notice>
        ) : map ? (
          <MapViewer
            key={map.id}
            map={map}
            topic={NO_TOPIC}
            onTopicChange={noop}
            onExplain={noop}
            onSessionExpired={onSessionExpired}
            evidenceRevision={0}
            readOnly
            loadPassage={loadPassage}
          />
        ) : (
          <p role="status">Opening the shared map…</p>
        )}
      </div>
    );
  }

  return (
    <div className="stack">
      <PageHeading eyebrow="Viewer" title="Shared with me">
        Concept maps that students shared with your email. You can read each
        map and the passages it cites; you cannot change anything.
      </PageHeading>
      {listError && (
        <Notice tone="error">
          <span>{listError}</span>
          <Button
            variant="secondary"
            onClick={() => setListAttempt((value) => value + 1)}
          >
            Retry loading shared maps
          </Button>
        </Notice>
      )}
      {list === null && !listError && (
        <p role="status">Loading maps shared with you…</p>
      )}
      {list?.length === 0 && (
        <EmptyState title="Nothing shared with you yet">
          When a student shares a map with the email you signed up with, it
          appears here.
        </EmptyState>
      )}
      {!!list?.length && (
        <ul className="shared-maps" aria-label="Maps shared with you">
          {list.map((item) => (
            <li key={item.map_id}>
              <Card className="shared-map">
                <h2>{item.course_name}</h2>
                <p className="muted small">
                  Shared by {item.owner_email}
                  {sharedOn(item.shared_at) && ` on ${sharedOn(item.shared_at)}`}
                  {" · "}
                  {item.node_count} concepts, {item.edge_count} relationships
                </p>
                <Button
                  aria-label={`Open ${item.course_name} map shared by ${item.owner_email}`}
                  onClick={() => setOpenId(item.map_id)}
                >
                  Open map
                </Button>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
