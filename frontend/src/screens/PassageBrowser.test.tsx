// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { api, ApiError, type CourseDocument, type Passage } from "../lib/api";
import PassageBrowser from "./PassageBrowser";

// The side panel that shows one uploaded file's source passages: which
// passages belong to the file, picking one, labels for pages and slides,
// errors, retry, session expiry and late answers.

const notes: CourseDocument = {
  id: 3,
  course_id: 1,
  filename: "week1-notes.pdf",
  file_type: "pdf",
  kind: "notes",
  size_bytes: 4096,
  unit_count: 2,
  passage_count: 2,
};

function passage(id: string, documentId: number, unit: number | null, text: string): Passage {
  return {
    id,
    document_id: documentId,
    unit,
    location: `${documentId === notes.id ? notes.filename : "other.pdf"}${unit ? `, page ${unit}` : ""}`,
    text,
  };
}

const p1 = passage("p1", 3, 1, "A cache stores copies of frequently used data.");
const p2 = passage("p2", 3, 2, "Write-through caches write every store to memory.");
const other = passage("p9", 4, 1, "This passage is from another file.");
const byId: Record<string, Passage> = { p1, p2, p9: other };

let list: MockInstance<typeof api.listPassages>;
let get: MockInstance<typeof api.getPassage>;

function show(overrides: Partial<Parameters<typeof PassageBrowser>[0]> = {}) {
  const props = {
    courseId: 1,
    document: notes,
    onClose: vi.fn(),
    onSessionExpired: vi.fn(),
    ...overrides,
  };
  const view = render(<PassageBrowser {...props} />);
  return { ...view, props };
}

async function settle() {
  await act(async () => {});
  await act(async () => {});
}

const picker = () => screen.getByRole("combobox", { name: "Passage" }) as HTMLSelectElement;

beforeEach(() => {
  list = vi.spyOn(api, "listPassages").mockResolvedValue([p1, other, p2]);
  get = vi.spyOn(api, "getPassage").mockImplementation(async (id) => byId[id]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PassageBrowser loading", () => {
  it("shows the file name and focuses it for screen readers", () => {
    show();
    const heading = screen.getByRole("heading", { name: "week1-notes.pdf" });
    expect(heading).toHaveFocus();
  });

  it("says it is reading until the first passage arrives", async () => {
    show();
    expect(screen.getByText("Reading the source…")).toBeInTheDocument();
    await settle();
    expect(screen.queryByText("Reading the source…")).toBeNull();
  });

  it("asks for the course's passages with an abort signal", async () => {
    show({ courseId: 12 });
    await settle();
    expect(list).toHaveBeenCalledWith(12, expect.any(AbortSignal));
  });

  it("only offers passages from this file, in order", async () => {
    show();
    await settle();
    const options = Array.from(picker().options).map((option) => option.value);
    expect(options).toEqual(["p1", "p2"]);
  });

  it("opens the first passage with its text and location", async () => {
    show();
    await settle();
    expect(get).toHaveBeenCalledWith("p1", expect.any(AbortSignal));
    expect(screen.getByText(p1.text)).toBeInTheDocument();
    expect(screen.getByText("week1-notes.pdf, page 1")).toBeInTheDocument();
    expect(picker().value).toBe("p1");
  });

  it("says so when the file has no readable passages", async () => {
    list.mockResolvedValueOnce([other]);
    show();
    await settle();
    expect(screen.getByText("No readable passages were found in this file.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("says so when the course has no passages at all", async () => {
    list.mockResolvedValueOnce([]);
    show();
    await settle();
    expect(screen.getByText("No readable passages were found in this file.")).toBeInTheDocument();
  });
});

describe("PassageBrowser labels", () => {
  it("calls units pages for a PDF", async () => {
    show();
    await settle();
    expect(Array.from(picker().options).map((option) => option.text)).toEqual([
      "Passage 1 · page 1",
      "Passage 2 · page 2",
    ]);
  });

  it("calls units slides for a PowerPoint file", async () => {
    show({ document: { ...notes, file_type: "pptx", filename: "deck.pptx" } });
    await settle();
    expect(picker().options[1].text).toBe("Passage 2 · slide 2");
  });

  it("leaves out the unit for files without pages", async () => {
    list.mockResolvedValueOnce([passage("p5", 3, null, "Plain text notes."), passage("p6", 3, null, "More.")]);
    show({ document: { ...notes, file_type: "txt", filename: "notes.txt" } });
    await settle();
    expect(Array.from(picker().options).map((option) => option.text)).toEqual([
      "Passage 1",
      "Passage 2",
    ]);
  });

  it("numbers passages by position in this file, not in the course", async () => {
    list.mockResolvedValueOnce([other, passage("p7", 3, 5, "Late page.")]);
    show();
    await settle();
    expect(picker().options[0].text).toBe("Passage 1 · page 5");
  });
});

describe("PassageBrowser picking a passage", () => {
  it("loads and shows the chosen passage", async () => {
    show();
    await settle();
    await userEvent.selectOptions(picker(), "p2");
    await settle();
    expect(get).toHaveBeenLastCalledWith("p2", expect.any(AbortSignal));
    expect(screen.getByText(p2.text)).toBeInTheDocument();
    expect(screen.queryByText(p1.text)).toBeNull();
  });

  it("hides the old text while the next one loads", async () => {
    show();
    await settle();
    get.mockReturnValueOnce(new Promise(() => {}));
    await userEvent.selectOptions(picker(), "p2");
    expect(screen.queryByText(p1.text)).toBeNull();
    expect(screen.getByText("Reading the source…")).toBeInTheDocument();
  });

  it("drops a slow answer for a passage the student moved past", async () => {
    let finishFirst!: (item: Passage) => void;
    get.mockReset();
    get
      .mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(p2);
    show();
    await settle();
    await userEvent.selectOptions(picker(), "p2");
    await settle();
    await act(async () => finishFirst(p1));
    expect(screen.getByText(p2.text)).toBeInTheDocument();
    expect(screen.queryByText(p1.text)).toBeNull();
  });

  it("aborts the old request when the student picks another", async () => {
    get.mockReset();
    get.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(p2);
    show();
    await settle();
    const firstSignal = get.mock.calls[0][1] as AbortSignal;
    await userEvent.selectOptions(picker(), "p2");
    expect(firstSignal.aborted).toBe(true);
  });
});

describe("PassageBrowser errors", () => {
  it("shows a list error with a retry that loads again", async () => {
    list.mockRejectedValueOnce(new ApiError("The server is busy.", 503));
    show();
    await settle();
    expect(screen.getByText("The server is busy.")).toBeInTheDocument();
    expect(screen.queryByText("No readable passages were found in this file.")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry passages" }));
    await settle();
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("The server is busy.")).toBeNull();
    expect(screen.getByText(p1.text)).toBeInTheDocument();
  });

  it("shows a passage error and retry brings the text back", async () => {
    get.mockRejectedValueOnce(new ApiError("Passage not found.", 404));
    show();
    await settle();
    expect(screen.getByText("Passage not found.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry passages" }));
    await settle();
    expect(screen.getByText(p1.text)).toBeInTheDocument();
  });

  it("uses a plain message for errors that are not Errors", async () => {
    list.mockRejectedValueOnce("offline");
    show();
    await settle();
    expect(screen.getByText("Something went wrong. Please try again.")).toBeInTheDocument();
  });

  it("signs out when the list says the session expired", async () => {
    list.mockRejectedValueOnce(new ApiError("Please sign in again.", 401));
    const { props } = show();
    await settle();
    expect(props.onSessionExpired).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Please sign in again.")).toBeNull();
  });

  it("signs out when a passage says the session expired", async () => {
    get.mockRejectedValueOnce(new ApiError("Please sign in again.", 401));
    const { props } = show();
    await settle();
    expect(props.onSessionExpired).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Retry passages" })).toBeNull();
  });

  it("a 403 is shown, not treated as signed out", async () => {
    get.mockRejectedValueOnce(new ApiError("You cannot read this passage.", 403));
    const { props } = show();
    await settle();
    expect(props.onSessionExpired).not.toHaveBeenCalled();
    expect(screen.getByText("You cannot read this passage.")).toBeInTheDocument();
  });
});

describe("PassageBrowser changing file and closing", () => {
  it("loads the new file's passages when the file changes", async () => {
    const { rerender, props } = show();
    await settle();
    const slides: CourseDocument = { ...notes, id: 4, filename: "other.pdf" };
    rerender(<PassageBrowser {...props} document={slides} />);
    await settle();
    expect(list).toHaveBeenCalledTimes(2);
    expect(Array.from(picker().options).map((option) => option.value)).toEqual(["p9"]);
    expect(screen.getByText(other.text)).toBeInTheDocument();
  });

  it("drops the old list if the file changed before it arrived", async () => {
    let finishOld!: (items: Passage[]) => void;
    list.mockReset();
    list
      .mockReturnValueOnce(new Promise((resolve) => (finishOld = resolve)))
      .mockResolvedValueOnce([other]);
    const { rerender, props } = show();
    rerender(<PassageBrowser {...props} document={{ ...notes, id: 4, filename: "other.pdf" }} />);
    await settle();
    await act(async () => finishOld([p1, p2]));
    expect(Array.from(picker().options).map((option) => option.value)).toEqual(["p9"]);
  });

  it("does not reload when only the parent re-renders", async () => {
    const { rerender, props } = show();
    await settle();
    rerender(<PassageBrowser {...props} />);
    await settle();
    expect(list).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("the Close button tells the parent", async () => {
    const { props } = show();
    await settle();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("aborts its requests when it is closed", async () => {
    list.mockReset();
    list.mockReturnValueOnce(new Promise(() => {}));
    const { unmount } = show();
    const signal = list.mock.calls[0][1] as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
  });
});
