// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  api,
  ApiError,
  type ContradictionCheck,
  type ContradictionItem,
  type Course,
} from "../lib/api";
import ContradictionScreen from "./ContradictionScreen";

const course: Course = { id: 1, name: "Intro to Systems", document_count: 2 };

function makeItem(overrides: Partial<ContradictionItem> = {}): ContradictionItem {
  return {
    id: 21,
    topic: "LRU eviction",
    confidence: 0.9,
    resolution: null,
    resolved_at: null,
    notes: {
      claim: "LRU removes the oldest entry.",
      passage_id: "p1",
      location: "notes.txt",
      quote: "LRU kicks out the oldest",
    },
    materials: {
      claim: "LRU removes the least recently used entry.",
      passage_id: "p7",
      location: "week5-slides.pdf, page 18",
      quote: "evicts the entry unused for the longest time",
    },
    ...overrides,
  };
}
function makeCheck(overrides: Partial<ContradictionCheck> = {}): ContradictionCheck {
  return {
    id: 3,
    course_id: 1,
    created_at: "2026-11-30T10:00:00",
    stale: false,
    notes_count: 4,
    materials_count: 9,
    removed_count: 0,
    contradictions: [makeItem()],
    ...overrides,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function renderScreen(props: Partial<Parameters<typeof ContradictionScreen>[0]> = {}) {
  const onSessionExpired = vi.fn();
  const onUpload = vi.fn();
  const view = render(
    <ContradictionScreen
      course={course}
      uploadsPending={false}
      onUpload={onUpload}
      onSessionExpired={onSessionExpired}
      {...props}
    />,
  );
  return { ...view, onSessionExpired, onUpload };
}
/** Wait until the initial "latest check" request has settled. */
const loaded = () =>
  waitFor(() => expect(screen.queryByText("Loading your latest check…")).toBeNull());
const choice = (card: HTMLElement, name: string) =>
  within(card).getByRole("button", { name });

beforeEach(() => {
  vi.spyOn(api, "latestContradictionCheck").mockResolvedValue(makeCheck());
  vi.spyOn(api, "runContradictionCheck").mockResolvedValue(
    makeCheck({ id: 4, contradictions: [] }),
  );
  vi.spyOn(api, "resolveContradiction").mockImplementation(async (id, resolution) =>
    makeItem({ id, resolution, resolved_at: resolution ? "2026-11-30T10:05:00" : null }),
  );
  vi.spyOn(api, "deleteContradictionCheck").mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("loading the latest check", () => {
  it("shows a loading status first", () => {
    vi.mocked(api.latestContradictionCheck).mockReturnValue(new Promise(() => {}));
    renderScreen();
    expect(screen.getByRole("status")).toHaveTextContent("Loading your latest check…");
  });

  it("shows the empty state when there is no check yet, with a link to materials", async () => {
    const user = userEvent.setup();
    vi.mocked(api.latestContradictionCheck).mockRejectedValue(new ApiError("None", 404));
    const { onUpload } = renderScreen();
    await screen.findByText("No check yet");
    expect(screen.getByRole("button", { name: "Check my notes" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "View my materials" }));
    expect(onUpload).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("signs out on 401 without showing a load error", async () => {
    vi.mocked(api.latestContradictionCheck).mockRejectedValue(new ApiError("Expired", 401));
    const { onSessionExpired } = renderScreen();
    await waitFor(() => expect(onSessionExpired).toHaveBeenCalledOnce());
    expect(screen.queryByText("Reload latest check")).toBeNull();
  });

  it("shows a load error and reloads on request", async () => {
    const user = userEvent.setup();
    vi.mocked(api.latestContradictionCheck).mockRejectedValueOnce(
      new ApiError("Database is busy.", 500),
    );
    renderScreen();
    expect(await screen.findByRole("alert")).toHaveTextContent("Database is busy.");
    await user.click(screen.getByRole("button", { name: "Reload latest check" }));
    expect(await screen.findByText("LRU eviction")).toBeInTheDocument();
    expect(api.latestContradictionCheck).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("uses a generic message for a non-Error load failure", async () => {
    vi.mocked(api.latestContradictionCheck).mockRejectedValue("boom");
    renderScreen();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Something went wrong. Please try again.",
    );
  });

  it("reloads when the course changes and ignores the old course's late reply", async () => {
    const first = deferred<ContradictionCheck>();
    vi.mocked(api.latestContradictionCheck)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(makeCheck({ id: 9, course_id: 2 }));
    const view = renderScreen();
    view.rerender(
      <ContradictionScreen
        course={{ id: 2, name: "Databases", document_count: 1 }}
        uploadsPending={false}
        onUpload={vi.fn()}
        onSessionExpired={view.onSessionExpired}
      />,
    );
    expect(await screen.findByText(/Saved check #9/)).toBeInTheDocument();
    await act(async () => first.resolve(makeCheck({ id: 3 })));
    expect(screen.queryByText(/Saved check #3/)).toBeNull();
    expect(vi.mocked(api.latestContradictionCheck).mock.calls.map((c) => c[0])).toEqual([1, 2]);
  });
});

describe("the saved check summary", () => {
  it("uses singular wording for one passage and one left-out disagreement", async () => {
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(
      makeCheck({ notes_count: 1, materials_count: 1, removed_count: 1 }),
    );
    renderScreen();
    expect(await screen.findByText(/compared 1 notes passage with 1 slide and syllabus passage$/)).toBeInTheDocument();
    expect(screen.getByText(/left out 1 possible disagreement it could not/)).toBeInTheDocument();
  });

  it("uses plural wording for several passages and left-out disagreements", async () => {
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(makeCheck({ removed_count: 3 }));
    renderScreen();
    expect(await screen.findByText(/compared 4 notes passages with 9 slide and syllabus passages/)).toBeInTheDocument();
    expect(screen.getByText(/left out 3 possible disagreements/)).toBeInTheDocument();
  });

  it("hides the left-out note when nothing was removed", async () => {
    renderScreen();
    await screen.findByText("LRU eviction");
    expect(screen.queryByText(/left out/)).toBeNull();
  });

  it("says 'No disagreements' and shows the agreement message for an empty check", async () => {
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(makeCheck({ contradictions: [] }));
    renderScreen();
    expect(await screen.findByText("No disagreements")).toBeInTheDocument();
    expect(screen.getByText(/Your notes and your slides agree/)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Disagreements" })).toBeNull();
  });

  it("counts open disagreements in the badge", async () => {
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(
      makeCheck({
        contradictions: [
          makeItem(),
          makeItem({ id: 22, topic: "Write-back", resolution: "trust_notes" }),
          makeItem({ id: 23, topic: "TLB", resolution: "office_hours" }),
        ],
      }),
    );
    renderScreen();
    expect(await screen.findByText("1 of 3 still to decide")).toBeInTheDocument();
    expect(screen.getAllByText("Decided")).toHaveLength(2);
  });

  it("marks a cited file that was deleted after the check", async () => {
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(
      makeCheck({
        contradictions: [
          makeItem({
            materials: { claim: "Old claim", passage_id: null, location: null, quote: "gone" },
          }),
        ],
      }),
    );
    renderScreen();
    expect(await screen.findByText(/Source file deleted since this check/)).toBeInTheDocument();
    expect(screen.getByText("notes.txt", { exact: false })).toBeInTheDocument();
  });

  it("shows no stale notice for a fresh check", async () => {
    renderScreen();
    await screen.findByText("LRU eviction");
    expect(screen.queryByText(/Your files changed after this check/)).toBeNull();
  });
});

describe("deciding which source is right", () => {
  it.each([
    ["My notes are right", "trust_notes", "You chose your notes."],
    ["The slides are right", "trust_materials", "You chose the slides or syllabus."],
    ["Ask at office hours", "office_hours", "You will ask at office hours."],
  ] as const)("'%s' saves %s and explains the choice", async (label, value, text) => {
    const user = userEvent.setup();
    renderScreen();
    const card = (await screen.findByText("LRU eviction")).closest("li")!;
    await user.click(choice(card, label));
    expect(api.resolveContradiction).toHaveBeenCalledWith(21, value);
    expect(await within(card).findByText(new RegExp(text))).toBeInTheDocument();
    expect(choice(card, label)).toHaveAttribute("aria-pressed", "true");
    expect(within(card).getByText("Decided")).toBeInTheDocument();
    expect(screen.getByText("0 of 1 still to decide")).toBeInTheDocument();
  });

  it("clicking the chosen option again clears it", async () => {
    const user = userEvent.setup();
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(
      makeCheck({ contradictions: [makeItem({ resolution: "trust_materials" })] }),
    );
    renderScreen();
    const card = (await screen.findByText("LRU eviction")).closest("li")!;
    await user.click(choice(card, "The slides are right"));
    expect(api.resolveContradiction).toHaveBeenCalledWith(21, null);
    await waitFor(() => expect(within(card).queryByText("Decided")).toBeNull());
    expect(choice(card, "The slides are right")).toHaveAttribute("aria-pressed", "false");
  });

  it("switching to another option sends the new choice, not a clear", async () => {
    const user = userEvent.setup();
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(
      makeCheck({ contradictions: [makeItem({ resolution: "trust_notes" })] }),
    );
    renderScreen();
    const card = (await screen.findByText("LRU eviction")).closest("li")!;
    await user.click(choice(card, "Ask at office hours"));
    expect(api.resolveContradiction).toHaveBeenCalledWith(21, "office_hours");
  });

  it("disables only the card being saved", async () => {
    const user = userEvent.setup();
    const save = deferred<ContradictionItem>();
    vi.mocked(api.resolveContradiction).mockReturnValue(save.promise);
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(
      makeCheck({ contradictions: [makeItem(), makeItem({ id: 22, topic: "Write-back" })] }),
    );
    renderScreen();
    const first = (await screen.findByText("LRU eviction")).closest("li")!;
    const second = screen.getByText("Write-back").closest("li")!;
    await user.click(choice(first, "My notes are right"));
    expect(choice(first, "The slides are right")).toBeDisabled();
    expect(choice(second, "The slides are right")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Run a new check" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete this check" })).toBeDisabled();
    await act(async () => save.resolve(makeItem({ resolution: "trust_notes" })));
    expect(choice(first, "The slides are right")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Run a new check" })).toBeEnabled();
  });

  it("updates only the card the server returned", async () => {
    const user = userEvent.setup();
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(
      makeCheck({ contradictions: [makeItem(), makeItem({ id: 22, topic: "Write-back" })] }),
    );
    vi.mocked(api.resolveContradiction).mockResolvedValueOnce(
      makeItem({ id: 22, topic: "Write-back", resolution: "trust_materials" }),
    );
    renderScreen();
    const second = (await screen.findByText("Write-back")).closest("li")!;
    await user.click(choice(second, "The slides are right"));
    expect(api.resolveContradiction).toHaveBeenCalledWith(22, "trust_materials");
    expect(await within(second).findByText("Decided")).toBeInTheDocument();
    const first = screen.getByText("LRU eviction").closest("li")!;
    expect(within(first).queryByText("Decided")).toBeNull();
    expect(screen.getByText("1 of 2 still to decide")).toBeInTheDocument();
  });

  it("shows a save error and keeps the choice open", async () => {
    const user = userEvent.setup();
    vi.mocked(api.resolveContradiction).mockRejectedValue(
      new ApiError("This disagreement was deleted.", 404),
    );
    renderScreen();
    const card = (await screen.findByText("LRU eviction")).closest("li")!;
    await user.click(choice(card, "My notes are right"));
    expect(await screen.findByRole("alert")).toHaveTextContent("This disagreement was deleted.");
    expect(choice(card, "My notes are right")).toBeEnabled();
    expect(choice(card, "My notes are right")).toHaveAttribute("aria-pressed", "false");
  });

  it("signs out when saving a choice returns 401", async () => {
    const user = userEvent.setup();
    vi.mocked(api.resolveContradiction).mockRejectedValue(new ApiError("Expired", 401));
    const { onSessionExpired } = renderScreen();
    const card = (await screen.findByText("LRU eviction")).closest("li")!;
    await user.click(choice(card, "My notes are right"));
    await waitFor(() => expect(onSessionExpired).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a new choice clears the previous error", async () => {
    const user = userEvent.setup();
    vi.mocked(api.resolveContradiction).mockRejectedValueOnce(new ApiError("Try later", 409));
    renderScreen();
    const card = (await screen.findByText("LRU eviction")).closest("li")!;
    await user.click(choice(card, "My notes are right"));
    await screen.findByRole("alert");
    await user.click(choice(card, "My notes are right"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("running a check", () => {
  it.each([
    [502, "The model returned an unusable answer. Nothing was saved. Try the check again."],
    [503, "The model is unavailable right now. Nothing was saved. Try again in a minute."],
    [500, "The server could not run the check. Try again in a moment."],
    [504, "The server could not run the check. Try again in a moment."],
    [0, "The check response was lost or took too long. Reload the latest check before running another: the server may already have saved it."],
    [429, "Daily AI limit reached."],
    [422, "Add a notes file first."],
  ])("explains a %i failure", async (status, text) => {
    const user = userEvent.setup();
    vi.mocked(api.runContradictionCheck).mockRejectedValue(
      new ApiError(status === 422 ? "Add a notes file first." : "Daily AI limit reached.", status),
    );
    renderScreen();
    await user.click(await screen.findByRole("button", { name: "Run a new check" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    // The saved check stays on screen.
    expect(screen.getByText("LRU eviction")).toBeInTheDocument();
  });

  it("shows a plain error's own message", async () => {
    const user = userEvent.setup();
    vi.mocked(api.runContradictionCheck).mockRejectedValue(new TypeError("Failed to fetch"));
    renderScreen();
    await user.click(await screen.findByRole("button", { name: "Run a new check" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to fetch");
  });

  it("signs out when running returns 401", async () => {
    const user = userEvent.setup();
    vi.mocked(api.runContradictionCheck).mockRejectedValue(new ApiError("Expired", 401));
    const { onSessionExpired } = renderScreen();
    await user.click(await screen.findByRole("button", { name: "Run a new check" }));
    await waitFor(() => expect(onSessionExpired).toHaveBeenCalledOnce());
  });

  it("locks every control while running, then shows the new check", async () => {
    const user = userEvent.setup();
    const run = deferred<ContradictionCheck>();
    vi.mocked(api.runContradictionCheck).mockReturnValue(run.promise);
    renderScreen();
    await user.click(await screen.findByRole("button", { name: "Run a new check" }));
    expect(screen.getByRole("button", { name: "Checking… this can take a minute" })).toBeDisabled();
    expect(screen.getByText(/Reading your notes against your slides/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete this check" })).toBeDisabled();
    const card = screen.getByText("LRU eviction").closest("li")!;
    expect(choice(card, "My notes are right")).toBeDisabled();
    await act(async () => run.resolve(makeCheck({ id: 4, contradictions: [] })));
    expect(screen.getByText(/Saved check #4/)).toBeInTheDocument();
    expect(screen.getByText("No disagreements")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run a new check" })).toBeEnabled();
  });

  it("a fresh check uses the secondary run button; a stale or missing one uses primary", async () => {
    renderScreen();
    const fresh = await screen.findByRole("button", { name: "Run a new check" });
    expect(fresh.className).toContain("secondary");
    cleanup();
    vi.mocked(api.latestContradictionCheck).mockResolvedValue(makeCheck({ stale: true }));
    renderScreen();
    const stale = await screen.findByRole("button", { name: "Run a new check" });
    expect(stale.className).toContain("primary");
  });

  it("explains why running is blocked while uploads are pending", async () => {
    renderScreen({ uploadsPending: true });
    const button = await screen.findByRole("button", { name: "Run a new check" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", "Wait for this course’s uploads to finish first.");
  });

  it("starting a run closes an open delete confirmation", async () => {
    const user = userEvent.setup();
    renderScreen();
    await user.click(await screen.findByRole("button", { name: "Delete this check" }));
    expect(screen.getByText(/Delete check #3 and your choices/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Run a new check" }));
    await waitFor(() => expect(screen.queryByText(/Delete check #3 and your choices/)).toBeNull());
  });

  it("does nothing after unmount, even if the run then fails with 401", async () => {
    const user = userEvent.setup();
    const run = deferred<ContradictionCheck>();
    vi.mocked(api.runContradictionCheck).mockReturnValue(run.promise);
    const { unmount, onSessionExpired } = renderScreen();
    await user.click(await screen.findByRole("button", { name: "Run a new check" }));
    unmount();
    await act(async () => run.reject(new ApiError("Expired", 401)));
    expect(onSessionExpired).not.toHaveBeenCalled();
  });
});

describe("deleting a check", () => {
  it("cancel closes the confirmation without deleting", async () => {
    const user = userEvent.setup();
    renderScreen();
    await user.click(await screen.findByRole("button", { name: "Delete this check" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Confirm delete check" })).toBeNull();
    expect(api.deleteContradictionCheck).not.toHaveBeenCalled();
  });

  it("after deleting, shows the next older saved check", async () => {
    const user = userEvent.setup();
    vi.mocked(api.latestContradictionCheck)
      .mockResolvedValueOnce(makeCheck())
      .mockResolvedValueOnce(makeCheck({ id: 2, contradictions: [] }));
    renderScreen();
    await user.click(await screen.findByRole("button", { name: "Delete this check" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete check" }));
    expect(api.deleteContradictionCheck).toHaveBeenCalledWith(3);
    expect(await screen.findByText(/Saved check #2/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm delete check" })).toBeNull();
  });

  it("shows 'Deleting…' and locks the dialog while the delete runs", async () => {
    const user = userEvent.setup();
    const pending = deferred<void>();
    vi.mocked(api.deleteContradictionCheck).mockReturnValue(pending.promise);
    renderScreen();
    await user.click(await screen.findByRole("button", { name: "Delete this check" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete check" }));
    expect(screen.getByRole("button", { name: "Deleting…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Run a new check" })).toBeDisabled();
    await act(async () => pending.resolve());
    await loaded();
  });

  it("keeps the confirmation open and shows an error when delete fails", async () => {
    const user = userEvent.setup();
    vi.mocked(api.deleteContradictionCheck).mockRejectedValue(new ApiError("Already deleted.", 404));
    renderScreen();
    await user.click(await screen.findByRole("button", { name: "Delete this check" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete check" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Already deleted.");
    expect(screen.getByRole("button", { name: "Confirm delete check" })).toBeEnabled();
    expect(api.latestContradictionCheck).toHaveBeenCalledOnce();
  });

  it("signs out when delete returns 401", async () => {
    const user = userEvent.setup();
    vi.mocked(api.deleteContradictionCheck).mockRejectedValue(new ApiError("Expired", 401));
    const { onSessionExpired } = renderScreen();
    await user.click(await screen.findByRole("button", { name: "Delete this check" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete check" }));
    await waitFor(() => expect(onSessionExpired).toHaveBeenCalledOnce());
  });
});
