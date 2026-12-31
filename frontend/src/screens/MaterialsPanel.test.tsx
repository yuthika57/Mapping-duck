// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  api,
  ApiError,
  MAX_DOCUMENTS_PER_COURSE,
  type Course,
  type CourseDocument,
} from "../lib/api";
import {
  EMPTY_UPLOAD_QUEUE,
  type UploadQueue,
  type UploadQueues,
} from "../lib/useUploadQueues";
import MaterialsPanel from "./MaterialsPanel";

// The upload page on its own: the file list, the pending queue it is handed,
// the 40-file limit, deleting, load errors and the build button rules.
// The queue itself is tested in useUploadQueues.edges.test.tsx, so here it is
// a plain object with spies.

const course: Course = { id: 7, name: "Systems", document_count: 0 };

function doc(id: number, extra: Partial<CourseDocument> = {}): CourseDocument {
  return {
    id,
    course_id: course.id,
    filename: `file-${id}.txt`,
    file_type: "txt",
    kind: "notes",
    size_bytes: 2048,
    unit_count: 1,
    passage_count: 3,
    ...extra,
  };
}

function pendingFile(
  id: number,
  name: string,
  extra: Partial<UploadQueue["pending"][number]> = {},
) {
  return {
    id,
    file: new File(["Caches keep recent data close."], name),
    kind: "notes" as const,
    ...extra,
  };
}

function fakeUploads(queue: Partial<UploadQueue> = {}): UploadQueues {
  return {
    queues: { [course.id]: { ...EMPTY_UPLOAD_QUEUE, ...queue } },
    addFiles: vi.fn(),
    setKind: vi.fn(),
    removeFile: vi.fn(),
    clearCourse: vi.fn(),
    uploadFiles: vi.fn(async () => {}),
  };
}

type Overrides = Partial<Parameters<typeof MaterialsPanel>[0]>;

function props(overrides: Overrides = {}) {
  return {
    course,
    onSessionExpired: vi.fn(),
    onStepChange: vi.fn(),
    onCountChange: vi.fn(),
    uploads: fakeUploads(),
    mutationsDisabled: false,
    evidenceRevision: 0,
    buildDisabled: false,
    building: false,
    onBuild: vi.fn(),
    onDeleted: vi.fn(),
    ...overrides,
  };
}

async function show(overrides: Overrides = {}) {
  const all = props(overrides);
  const view = render(<MaterialsPanel {...all} />);
  // Let the document list request settle.
  await act(async () => {});
  return { ...view, props: all };
}

const chooser = () => screen.getByLabelText("Choose files") as HTMLInputElement;
const button = (name: string | RegExp) => screen.getByRole("button", { name });

let list: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  list = vi.spyOn(api, "listDocuments").mockResolvedValue([]);
  vi.spyOn(api, "listPassages").mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MaterialsPanel loading the file list", () => {
  it("shows a loading line until the list arrives", async () => {
    let finish!: (items: CourseDocument[]) => void;
    list.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    render(<MaterialsPanel {...props()} />);
    expect(screen.getByText("Loading your materials…")).toBeInTheDocument();
    expect(chooser()).toBeDisabled();
    expect(button("Choose files")).toBeDisabled();
    await act(async () => finish([]));
    expect(screen.queryByText("Loading your materials…")).toBeNull();
    expect(chooser()).toBeEnabled();
  });

  it("asks for the right course with an abort signal", async () => {
    await show();
    expect(list).toHaveBeenCalledWith(course.id, expect.any(AbortSignal));
  });

  it("shows the empty message and a zero count", async () => {
    const { props: given } = await show();
    expect(
      screen.getByText("No materials yet. Add your first file above to get started."),
    ).toBeInTheDocument();
    expect(screen.getByText(`0 / ${MAX_DOCUMENTS_PER_COURSE} files`)).toBeInTheDocument();
    expect(given.onCountChange).toHaveBeenCalledWith(0);
  });

  it("lists each file with its type, kind, passages and size", async () => {
    list.mockResolvedValueOnce([
      doc(1, { filename: "syllabus.pdf", file_type: "pdf", kind: "syllabus", passage_count: 1, size_bytes: 500 }),
      doc(2, { filename: "deck.pptx", file_type: "pptx", kind: "slides", passage_count: 12, size_bytes: 3 * 1024 * 1024 }),
    ]);
    const { props: given } = await show();
    expect(screen.getByText("syllabus.pdf")).toBeInTheDocument();
    expect(screen.getByText("PDF")).toBeInTheDocument();
    expect(screen.getByText("PPTX")).toBeInTheDocument();
    expect(screen.getByText("syllabus · 1 passage · 1 KB")).toBeInTheDocument();
    expect(screen.getByText("slides · 12 passages · 3.0 MB")).toBeInTheDocument();
    expect(screen.getByText(`2 / ${MAX_DOCUMENTS_PER_COURSE} files`)).toBeInTheDocument();
    expect(given.onCountChange).toHaveBeenCalledWith(2);
  });

  it("rounds sizes up to whole kilobytes", async () => {
    list.mockResolvedValueOnce([
      doc(1, { size_bytes: 1 }),
      doc(2, { size_bytes: 1025 }),
      doc(3, { size_bytes: 1024 * 1024 - 1 }),
    ]);
    await show();
    expect(screen.getByText("notes · 3 passages · 1 KB")).toBeInTheDocument();
    expect(screen.getByText("notes · 3 passages · 2 KB")).toBeInTheDocument();
    expect(screen.getByText("notes · 3 passages · 1024 KB")).toBeInTheDocument();
  });

  it("shows a load error with a reload button that tries again", async () => {
    list
      .mockRejectedValueOnce(new ApiError("The server is busy.", 503))
      .mockResolvedValueOnce([doc(1)]);
    await show();
    expect(screen.getByText("The server is busy.")).toBeInTheDocument();
    expect(chooser()).toBeDisabled();
    await userEvent.click(button("Reload materials"));
    expect(await screen.findByText("file-1.txt")).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("signs out instead of showing an error when the session expired", async () => {
    list.mockRejectedValueOnce(new ApiError("Please sign in again.", 401));
    const { props: given } = await show();
    expect(given.onSessionExpired).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Please sign in again.")).toBeNull();
  });

  it("loads again when the queue or evidence revision changes", async () => {
    const { rerender, props: given } = await show();
    expect(list).toHaveBeenCalledTimes(1);
    rerender(<MaterialsPanel {...given} uploads={fakeUploads({ revision: 1 })} />);
    await act(async () => {});
    expect(list).toHaveBeenCalledTimes(2);
    rerender(
      <MaterialsPanel {...given} uploads={fakeUploads({ revision: 1 })} evidenceRevision={4} />,
    );
    await act(async () => {});
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("drops a late answer for a course the student left", async () => {
    let finishOld!: (items: CourseDocument[]) => void;
    list
      .mockReturnValueOnce(new Promise((resolve) => (finishOld = resolve)))
      .mockResolvedValueOnce([doc(9, { filename: "new-course.txt" })]);
    const given = props();
    const { rerender } = render(<MaterialsPanel {...given} />);
    rerender(<MaterialsPanel {...given} course={{ ...course, id: 8 }} />);
    await act(async () => {});
    await act(async () => finishOld([doc(1, { filename: "old-course.txt" })]));
    expect(screen.getByText("new-course.txt")).toBeInTheDocument();
    expect(screen.queryByText("old-course.txt")).toBeNull();
  });
});

describe("MaterialsPanel choosing files", () => {
  it("hands chosen files to the course's queue", async () => {
    const uploads = fakeUploads();
    await show({ uploads });
    const files = [new File(["a"], "a.txt"), new File(["b"], "b.pdf")];
    await userEvent.upload(chooser(), files);
    expect(uploads.addFiles).toHaveBeenCalledWith(course.id, files);
  });

  it("clears the input so the same file can be chosen again", async () => {
    await show();
    const input = chooser();
    await userEvent.upload(input, new File(["a"], "a.txt"));
    expect(input.value).toBe("");
  });

  it("the visible button opens the hidden file input", async () => {
    await show();
    const click = vi.spyOn(chooser(), "click");
    await userEvent.click(button("Choose files"));
    expect(click).toHaveBeenCalled();
  });

  it("accepts files dropped on the drop zone", async () => {
    const uploads = fakeUploads();
    await show({ uploads });
    const zone = screen.getByText("Drop your materials here").closest(".dropzone")!;
    const dropped = new File(["x"], "dropped.md");
    fireEvent.dragOver(zone);
    expect(zone).toHaveClass("is-dragging");
    fireEvent.drop(zone, { dataTransfer: { files: [dropped] } });
    expect(zone).not.toHaveClass("is-dragging");
    expect(uploads.addFiles).toHaveBeenCalledWith(course.id, [dropped]);
  });

  it("drops the highlight when the file leaves the drop zone", async () => {
    await show();
    const zone = screen.getByText("Drop your materials here").closest(".dropzone")!;
    fireEvent.dragOver(zone);
    fireEvent.dragLeave(zone);
    expect(zone).not.toHaveClass("is-dragging");
  });

  it("does not highlight or accept a drop while busy", async () => {
    const uploads = fakeUploads();
    await show({ uploads, mutationsDisabled: true });
    const zone = screen.getByText("Drop your materials here").closest(".dropzone")!;
    fireEvent.dragOver(zone);
    expect(zone).not.toHaveClass("is-dragging");
    fireEvent.drop(zone, { dataTransfer: { files: [new File(["x"], "x.txt")] } });
    expect(uploads.addFiles).not.toHaveBeenCalled();
  });

  it("ignores a drop while the list is still loading", async () => {
    list.mockReturnValueOnce(new Promise(() => {}));
    const uploads = fakeUploads();
    render(<MaterialsPanel {...props({ uploads })} />);
    const zone = screen.getByText("Drop your materials here").closest(".dropzone")!;
    fireEvent.drop(zone, { dataTransfer: { files: [new File(["x"], "x.txt")] } });
    expect(uploads.addFiles).not.toHaveBeenCalled();
  });

  it("ignores a drop after the list failed to load", async () => {
    list.mockRejectedValueOnce(new Error("offline"));
    const uploads = fakeUploads();
    await show({ uploads });
    const zone = screen.getByText("Drop your materials here").closest(".dropzone")!;
    fireEvent.drop(zone, { dataTransfer: { files: [new File(["x"], "x.txt")] } });
    expect(uploads.addFiles).not.toHaveBeenCalled();
  });
});

describe("MaterialsPanel file limit", () => {
  const limitMessage = `A course can have up to ${MAX_DOCUMENTS_PER_COURSE} files. Choose fewer files or delete an existing one.`;

  function manyDocs(count: number) {
    return Array.from({ length: count }, (_, index) => doc(index + 1));
  }

  it("allows exactly reaching the limit", async () => {
    list.mockResolvedValueOnce(manyDocs(MAX_DOCUMENTS_PER_COURSE - 1));
    const uploads = fakeUploads();
    await show({ uploads });
    await userEvent.upload(chooser(), new File(["a"], "last.txt"));
    expect(uploads.addFiles).toHaveBeenCalled();
    expect(screen.queryByText(limitMessage)).toBeNull();
  });

  it("refuses one file past the limit and explains why", async () => {
    list.mockResolvedValueOnce(manyDocs(MAX_DOCUMENTS_PER_COURSE));
    const uploads = fakeUploads();
    await show({ uploads });
    await userEvent.upload(chooser(), new File(["a"], "extra.txt"));
    expect(uploads.addFiles).not.toHaveBeenCalled();
    expect(screen.getByText(limitMessage)).toBeInTheDocument();
  });

  it("counts files already waiting in the queue", async () => {
    list.mockResolvedValueOnce(manyDocs(MAX_DOCUMENTS_PER_COURSE - 2));
    const uploads = fakeUploads({
      pending: [pendingFile(1, "a.txt"), pendingFile(2, "b.txt")],
    });
    await show({ uploads });
    await userEvent.upload(chooser(), new File(["a"], "c.txt"));
    expect(uploads.addFiles).not.toHaveBeenCalled();
    expect(screen.getByText(limitMessage)).toBeInTheDocument();
  });

  it("counts every file in one pick, not just the first", async () => {
    list.mockResolvedValueOnce(manyDocs(MAX_DOCUMENTS_PER_COURSE - 1));
    const uploads = fakeUploads();
    await show({ uploads });
    await userEvent.upload(chooser(), [new File(["a"], "a.txt"), new File(["b"], "b.txt")]);
    expect(uploads.addFiles).not.toHaveBeenCalled();
  });

  it("clears the limit message on the next good pick", async () => {
    list.mockResolvedValueOnce(manyDocs(MAX_DOCUMENTS_PER_COURSE - 1));
    await show();
    await userEvent.upload(chooser(), [new File(["a"], "a.txt"), new File(["b"], "b.txt")]);
    expect(screen.getByText(limitMessage)).toBeInTheDocument();
    await userEvent.upload(chooser(), new File(["a"], "a.txt"));
    expect(screen.queryByText(limitMessage)).toBeNull();
  });
});

describe("MaterialsPanel pending queue", () => {
  it("hides the queue section when nothing is waiting", async () => {
    await show();
    expect(screen.queryByText("Ready to upload")).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload files" })).toBeNull();
  });

  it("lists waiting files with their size and material type", async () => {
    await show({
      uploads: fakeUploads({
        pending: [pendingFile(1, "week1.pdf", { kind: "slides" })],
      }),
    });
    expect(screen.getByText("Ready to upload")).toBeInTheDocument();
    expect(screen.getByText("week1.pdf")).toBeInTheDocument();
    expect(screen.getByText("1 KB")).toBeInTheDocument();
    const select = screen.getByRole("combobox", {
      name: "Material type for week1.pdf",
    }) as HTMLSelectElement;
    expect(select.value).toBe("slides");
  });

  it("asks the student to check a PDF whose kind is a guess", async () => {
    await show({
      uploads: fakeUploads({
        pending: [pendingFile(1, "misc.pdf", { kind: "slides", kindUnsure: true })],
      }),
    });
    expect(
      screen.getByText("Is this PDF lecture slides or your notes? Check the material type."),
    ).toBeInTheDocument();
  });

  it("shows a file's error instead of the unsure hint", async () => {
    await show({
      uploads: fakeUploads({
        pending: [
          pendingFile(1, "bad.pdf", { kindUnsure: true, error: "This PDF has no readable text." }),
        ],
      }),
    });
    expect(screen.getByRole("alert")).toHaveTextContent("This PDF has no readable text.");
    expect(screen.queryByText(/Is this PDF lecture slides/)).toBeNull();
  });

  it("changes a file's kind through the queue", async () => {
    const uploads = fakeUploads({ pending: [pendingFile(4, "a.pdf")] });
    await show({ uploads });
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Material type for a.pdf" }),
      "syllabus",
    );
    expect(uploads.setKind).toHaveBeenCalledWith(course.id, 4, "syllabus");
  });

  it("removes a file through the queue", async () => {
    const uploads = fakeUploads({ pending: [pendingFile(4, "a.pdf")] });
    await show({ uploads });
    await userEvent.click(button("Remove a.pdf from upload"));
    expect(uploads.removeFile).toHaveBeenCalledWith(course.id, 4);
  });

  it("starts the upload for this course", async () => {
    const uploads = fakeUploads({ pending: [pendingFile(1, "a.txt")] });
    await show({ uploads });
    await userEvent.click(button("Upload files"));
    expect(uploads.uploadFiles).toHaveBeenCalledWith(course.id);
  });

  it("cannot upload when every waiting file has a problem", async () => {
    await show({
      uploads: fakeUploads({
        pending: [pendingFile(1, "photo.png"), { ...pendingFile(2, "x.txt"), file: new File([], "x.txt") }],
      }),
    });
    expect(button("Upload files")).toBeDisabled();
  });

  it("can upload when at least one waiting file is fine", async () => {
    await show({
      uploads: fakeUploads({
        pending: [pendingFile(1, "photo.png"), pendingFile(2, "ok.txt")],
      }),
    });
    expect(button("Upload files")).toBeEnabled();
  });

  it("locks the queue while it uploads and says so", async () => {
    await show({
      uploads: fakeUploads({
        uploading: true,
        status: "Reading a.txt…",
        pending: [pendingFile(1, "a.txt")],
      }),
    });
    expect(button("Uploading and reading…")).toBeDisabled();
    expect(button("Remove a.txt from upload")).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Material type for a.txt" })).toBeDisabled();
    expect(chooser()).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Reading a.txt…");
  });

  it("shows the queue's status line after a run", async () => {
    await show({ uploads: fakeUploads({ status: "2 files uploaded." }) });
    expect(screen.getByRole("status")).toHaveTextContent("2 files uploaded.");
  });

  it("only shows the queue for its own course", async () => {
    const uploads = fakeUploads();
    uploads.queues = { 99: { ...EMPTY_UPLOAD_QUEUE, pending: [pendingFile(1, "other.txt")] } };
    await show({ uploads });
    expect(screen.queryByText("other.txt")).toBeNull();
  });
});

describe("MaterialsPanel deleting a file", () => {
  beforeEach(() => {
    list.mockResolvedValue([doc(1, { filename: "keep.txt" }), doc(2, { filename: "old.txt" })]);
  });

  it("asks before deleting and can cancel", async () => {
    const remove = vi.spyOn(api, "deleteDocument").mockResolvedValue(undefined);
    await show();
    await userEvent.click(button("Delete old.txt"));
    expect(screen.getByText("Delete this file and its source passages?")).toBeInTheDocument();
    await userEvent.click(button("Cancel"));
    expect(screen.queryByText("Delete this file and its source passages?")).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });

  it("deletes the file, tells the caller and says it is gone", async () => {
    const remove = vi.spyOn(api, "deleteDocument").mockResolvedValue(undefined);
    const { props: given } = await show();
    await userEvent.click(button("Delete old.txt"));
    await userEvent.click(button("Confirm delete"));
    expect(remove).toHaveBeenCalledWith(2);
    expect(given.onDeleted).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }));
    expect(screen.queryByText("old.txt")).toBeNull();
    expect(screen.getByText("keep.txt")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("old.txt was deleted.");
  });

  it("keeps the file and shows the reason when delete fails", async () => {
    vi.spyOn(api, "deleteDocument").mockRejectedValue(new ApiError("That file is in use.", 409));
    const { props: given } = await show();
    await userEvent.click(button("Delete old.txt"));
    await userEvent.click(button("Confirm delete"));
    expect(screen.getByText("That file is in use.")).toBeInTheDocument();
    expect(screen.getByText("old.txt")).toBeInTheDocument();
    expect(given.onDeleted).not.toHaveBeenCalled();
    expect(button("Confirm delete")).toBeEnabled();
  });

  it("signs out when the session expired during delete", async () => {
    vi.spyOn(api, "deleteDocument").mockRejectedValue(new ApiError("Please sign in again.", 401));
    const { props: given } = await show();
    await userEvent.click(button("Delete old.txt"));
    await userEvent.click(button("Confirm delete"));
    expect(given.onSessionExpired).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Please sign in again.")).toBeNull();
  });

  it("locks the page while a delete is running", async () => {
    let finish!: () => void;
    vi.spyOn(api, "deleteDocument").mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    await show();
    await userEvent.click(button("Delete old.txt"));
    await userEvent.click(button("Confirm delete"));
    expect(button("Confirm delete")).toBeDisabled();
    expect(button("Delete keep.txt")).toBeDisabled();
    expect(chooser()).toBeDisabled();
    expect(button("Build my map")).toBeDisabled();
    await act(async () => finish());
    expect(button("Delete keep.txt")).toBeEnabled();
  });

  it("a new pick replaces the deleted message", async () => {
    vi.spyOn(api, "deleteDocument").mockResolvedValue(undefined);
    await show();
    await userEvent.click(button("Delete old.txt"));
    await userEvent.click(button("Confirm delete"));
    expect(screen.getByText("old.txt was deleted.")).toBeInTheDocument();
    await userEvent.upload(chooser(), new File(["a"], "a.txt"));
    expect(screen.queryByText("old.txt was deleted.")).toBeNull();
  });

  it("closes the passage view of the deleted file", async () => {
    vi.spyOn(api, "deleteDocument").mockResolvedValue(undefined);
    await show();
    await userEvent.click(button("View passages from old.txt"));
    expect(screen.queryByText("Good to know")).toBeNull();
    await userEvent.click(button("Delete old.txt"));
    await userEvent.click(button("Confirm delete"));
    expect(screen.getByText("Good to know")).toBeInTheDocument();
  });

  it("does not touch state if the page closed mid-delete", async () => {
    let finish!: () => void;
    vi.spyOn(api, "deleteDocument").mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const errors = vi.spyOn(console, "error");
    const { unmount, props: given } = await show();
    await userEvent.click(button("Delete old.txt"));
    await userEvent.click(button("Confirm delete"));
    unmount();
    await act(async () => finish());
    // The caller still hears about it so the course count stays right.
    expect(given.onDeleted).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("MaterialsPanel side column and build button", () => {
  it("shows tips until a file's passages are opened, then back on close", async () => {
    list.mockResolvedValueOnce([doc(1, { filename: "notes.txt" })]);
    await show();
    expect(screen.getByText("Good to know")).toBeInTheDocument();
    await userEvent.click(button("View passages from notes.txt"));
    expect(screen.queryByText("Good to know")).toBeNull();
    expect(api.listPassages).toHaveBeenCalled();
  });

  it("the Up next card moves to the map step", async () => {
    const { props: given } = await show();
    await userEvent.click(button("Go to your map"));
    expect(given.onStepChange).toHaveBeenCalledWith("map");
  });

  it("builds the map when nothing is waiting", async () => {
    const { props: given } = await show();
    expect(
      screen.getByText("Build a saved reference map from your uploaded source passages."),
    ).toBeInTheDocument();
    await userEvent.click(button("Build my map"));
    expect(given.onBuild).toHaveBeenCalledTimes(1);
  });

  it("blocks building while files are waiting and says why", async () => {
    await show({ uploads: fakeUploads({ pending: [pendingFile(1, "a.txt")] }) });
    expect(button("Build my map")).toBeDisabled();
    expect(
      screen.getByText("Finish or remove your pending uploads before building."),
    ).toBeInTheDocument();
  });

  it("explains the block while an upload runs even with an empty list", async () => {
    await show({ uploads: fakeUploads({ uploading: true }) });
    expect(
      screen.getByText("Finish or remove your pending uploads before building."),
    ).toBeInTheDocument();
    expect(button("Build my map")).toBeDisabled();
  });

  it("respects the caller turning building off", async () => {
    await show({ buildDisabled: true });
    expect(button("Build my map")).toBeDisabled();
  });

  it("says it is reading while a build runs", async () => {
    await show({ building: true });
    expect(button("Reading your materials…")).toBeInTheDocument();
  });

  it("locks delete buttons when the caller blocks changes", async () => {
    list.mockResolvedValueOnce([doc(1, { filename: "a.txt" })]);
    await show({ mutationsDisabled: true });
    expect(button("Delete a.txt")).toBeDisabled();
    // Reading passages is not a change, so it stays open.
    expect(button("View passages from a.txt")).toBeEnabled();
  });
});
