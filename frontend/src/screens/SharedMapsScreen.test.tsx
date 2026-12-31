// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  api,
  ApiError,
  type ConceptMap,
  type SharedMapSummary,
} from "../lib/api";
import SharedMapsScreen from "./SharedMapsScreen";

// The real map needs a layout engine; here it only shows what it was given
// and lets a test read a passage through the loader it received.
const viewer = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));
vi.mock("../components/map/MapViewer", () => ({
  default: function MapViewer(props: {
    map: ConceptMap;
    readOnly?: boolean;
    loadPassage?: (id: string, signal: AbortSignal) => Promise<unknown>;
  }) {
    viewer.props = props;
    return (
      <section aria-label="Concept map">
        <p>
          {props.map.nodes.length} concepts
          {props.readOnly ? ", read-only" : ""}
        </p>
        <button
          onClick={() =>
            void props.loadPassage?.("p7", new AbortController().signal)
          }
        >
          Read passage p7
        </button>
      </section>
    );
  },
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  viewer.props = null;
});

const summary: SharedMapSummary = {
  map_id: 12,
  course_name: "Intro to Systems",
  owner_email: "student@example.com",
  shared_at: "2026-12-07T10:00:00",
  node_count: 2,
  edge_count: 1,
};

const map: ConceptMap = {
  id: 12,
  course_id: 3,
  created_at: "2026-12-07T09:00:00",
  node_count: 2,
  edge_count: 1,
  stale: false,
  removed_count: 0,
  nodes: [
    { id: "n1", label: "Cache", summary: "Fast storage.", confidence: 0.9, check_this: false, citations: [] },
    { id: "n2", label: "Miss", summary: "Not in cache.", confidence: 0.8, check_this: false, citations: [] },
  ],
  edges: [
    { source: "n2", target: "n1", relation: "happens in", confidence: 0.8, citations: [] },
  ],
};

describe("SharedMapsScreen", () => {
  it("explains what a viewer will see when nothing is shared yet", async () => {
    vi.spyOn(api, "listSharedMaps").mockResolvedValue([]);
    render(<SharedMapsScreen onSessionExpired={vi.fn()} />);
    expect(
      await screen.findByRole("heading", { name: "Nothing shared with you yet" }),
    ).toBeVisible();
  });

  it("lists each shared map with its course, owner and size", async () => {
    vi.spyOn(api, "listSharedMaps").mockResolvedValue([summary]);
    render(<SharedMapsScreen onSessionExpired={vi.fn()} />);
    const list = await screen.findByRole("list", { name: "Maps shared with you" });
    expect(list).toHaveTextContent("Intro to Systems");
    expect(list).toHaveTextContent("Shared by student@example.com");
    expect(list).toHaveTextContent("2 concepts, 1 relationships");
  });

  it("opens a map read-only and reads passages through the shared route", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "listSharedMaps").mockResolvedValue([summary]);
    const get = vi.spyOn(api, "getSharedMap").mockResolvedValue(map);
    const passage = vi.spyOn(api, "getSharedPassage").mockResolvedValue({
      id: "p7",
      document_id: 1,
      unit: 1,
      location: "Slide 1",
      text: "A cache keeps recent data close.",
    });
    const owned = vi.spyOn(api, "getPassage");
    render(<SharedMapsScreen onSessionExpired={vi.fn()} />);
    await user.click(
      await screen.findByRole("button", {
        name: "Open Intro to Systems map shared by student@example.com",
      }),
    );
    expect(await screen.findByText("2 concepts, read-only")).toBeVisible();
    expect(get).toHaveBeenCalledWith(12, expect.any(AbortSignal));
    expect(screen.getByRole("heading", { name: "Intro to Systems" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Read passage p7" }));
    expect(passage).toHaveBeenCalledWith(12, "p7", expect.any(AbortSignal));
    expect(owned).not.toHaveBeenCalled();
  });

  it("goes back to the list and reloads it", async () => {
    const user = userEvent.setup();
    const list = vi.spyOn(api, "listSharedMaps").mockResolvedValue([summary]);
    vi.spyOn(api, "getSharedMap").mockResolvedValue(map);
    render(<SharedMapsScreen onSessionExpired={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /^Open Intro/ }));
    await screen.findByText("2 concepts, read-only");
    await user.click(screen.getByRole("button", { name: "Back to shared maps" }));
    expect(
      await screen.findByRole("heading", { name: "Shared with me" }),
    ).toBeVisible();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("says so when the student stopped sharing the map", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "listSharedMaps").mockResolvedValue([summary]);
    vi.spyOn(api, "getSharedMap").mockRejectedValue(
      new ApiError("Map not found.", 404),
    );
    render(<SharedMapsScreen onSessionExpired={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /^Open Intro/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This map is no longer shared with you.",
    );
    expect(screen.queryByLabelText("Concept map")).not.toBeInTheDocument();
  });

  it("retries a list that failed to load", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "listSharedMaps")
      .mockRejectedValueOnce(new ApiError("The server is having trouble.", 500))
      .mockResolvedValueOnce([summary]);
    render(<SharedMapsScreen onSessionExpired={vi.fn()} />);
    await user.click(
      await screen.findByRole("button", { name: "Retry loading shared maps" }),
    );
    expect(
      await screen.findByRole("list", { name: "Maps shared with you" }),
    ).toBeVisible();
  });

  it("reports an expired session", async () => {
    vi.spyOn(api, "listSharedMaps").mockRejectedValue(
      new ApiError("Please sign in again to continue.", 401),
    );
    const onSessionExpired = vi.fn();
    render(<SharedMapsScreen onSessionExpired={onSessionExpired} />);
    await vi.waitFor(() => expect(onSessionExpired).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
