// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  api,
  ApiError,
  MAX_UPLOAD_BYTES,
  type CourseDocument,
} from "./api";
import {
  EMPTY_UPLOAD_QUEUE,
  guessKind,
  scannedNote,
  useUploadQueues,
} from "./useUploadQueues";

/** A small file with real text so validateUpload accepts it. */
function file(name: string, text = "Caches keep recent data close.") {
  return new File([text], name);
}

/** A file that reports any size without allocating it. */
function sizedFile(name: string, size: number) {
  const item = new File(["x"], name);
  Object.defineProperty(item, "size", { value: size });
  return item;
}

function document(
  id: number,
  filename: string,
  extra: Partial<CourseDocument> = {},
): CourseDocument {
  return {
    id,
    course_id: 1,
    filename,
    file_type: "txt",
    kind: "notes",
    size_bytes: 30,
    unit_count: 1,
    passage_count: 1,
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function setup() {
  const uploaded = vi.fn();
  const expired = vi.fn();
  const hook = renderHook(() =>
    useUploadQueues({ onUploaded: uploaded, onSessionExpired: expired }),
  );
  return { ...hook, uploaded, expired };
}

/** The queue for one course, or the empty queue if it has none yet. */
function queueOf(
  result: { current: ReturnType<typeof useUploadQueues> },
  courseId = 1,
) {
  return result.current.queues[courseId] ?? EMPTY_UPLOAD_QUEUE;
}

let upload: MockInstance<typeof api.uploadDocument>;

beforeEach(() => {
  let nextId = 1;
  upload = vi
    .spyOn(api, "uploadDocument")
    .mockImplementation(async (_course, item) =>
      document(nextId++, item.name),
    );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("guessKind more names", () => {
  it.each([
    ["SYLLABUS.PDF", "syllabus", false],
    ["syllabus-notes.pdf", "syllabus", false],
    ["notes.md", "notes", false],
    ["NOTE.txt", "notes", false],
    ["footnotes.pdf", "slides", true],
    ["notebook.pdf", "slides", true],
    ["Lecture 12 - Caches.PDF", "slides", false],
    ["pitch-deck.pdf", "slides", false],
    ["Week1.PPTX", "slides", false],
    ["slides-notes.pptx", "notes", false],
    ["README", "notes", false],
    ["", "notes", false],
  ] as const)("guesses %j as %s (unsure: %s)", (name, kind, unsure) => {
    expect(guessKind(name)).toEqual({ kind, unsure });
  });
});

describe("scannedNote wording", () => {
  it("joins both sentences when pages were read and skipped", () => {
    expect(scannedNote(2, 1)).toBe(
      " The duck read 2 scanned pages from pictures; check those passages for mistakes." +
        " 1 more picture-only page was not read. Split the file to include it.",
    );
  });

  it("talks only about skipped pages when none were read", () => {
    expect(scannedNote(0, 4)).toBe(
      " 4 more picture-only pages were not read. Split the file to include them.",
    );
  });

  it("starts with a space so it can follow another sentence", () => {
    expect(scannedNote(1, 0).startsWith(" ")).toBe(true);
  });
});

describe("useUploadQueues adding files", () => {
  it("starts with no queues", () => {
    const { result } = setup();
    expect(result.current.queues).toEqual({});
    expect(queueOf(result)).toEqual(EMPTY_UPLOAD_QUEUE);
  });

  it("adds files with a guessed kind and gives each its own id", () => {
    const { result } = setup();
    act(() =>
      result.current.addFiles(1, [
        file("syllabus.pdf"),
        file("lecture1.pdf"),
        file("misc.pdf"),
      ]),
    );
    const pending = queueOf(result).pending;
    expect(pending.map((item) => item.kind)).toEqual([
      "syllabus",
      "slides",
      "slides",
    ]);
    expect(pending.map((item) => item.kindUnsure)).toEqual([
      false,
      false,
      true,
    ]);
    expect(new Set(pending.map((item) => item.id)).size).toBe(3);
  });

  it("marks files the browser can already reject", () => {
    const { result } = setup();
    act(() =>
      result.current.addFiles(1, [
        file("photo.png"),
        new File([], "empty.txt"),
        sizedFile("huge.pdf", MAX_UPLOAD_BYTES + 1),
        file("fine.txt"),
      ]),
    );
    expect(queueOf(result).pending.map((item) => item.error)).toEqual([
      "This file type is not supported. Use PDF, PPTX, DOCX, TXT or MD.",
      "This file is empty.",
      "This file is larger than 20 MB.",
      undefined,
    ]);
  });

  it("keeps earlier files when more are added and clears the old status", async () => {
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.txt")]));
    await act(() => result.current.uploadFiles(1));
    expect(queueOf(result).status).toContain("1 file uploaded.");
    act(() => result.current.addFiles(1, [file("b.txt")]));
    act(() => result.current.addFiles(1, [file("c.txt")]));
    expect(queueOf(result).status).toBe("");
    expect(queueOf(result).pending.map((item) => item.file.name)).toEqual([
      "b.txt",
      "c.txt",
    ]);
  });

  it("keeps each course's files apart", () => {
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("one.txt")]));
    act(() => result.current.addFiles(2, [file("two.txt")]));
    expect(queueOf(result, 1).pending.map((item) => item.file.name)).toEqual([
      "one.txt",
    ]);
    expect(queueOf(result, 2).pending.map((item) => item.file.name)).toEqual([
      "two.txt",
    ]);
  });

  it("adding no files still makes an empty queue for the course", () => {
    const { result } = setup();
    act(() => result.current.addFiles(3, []));
    expect(result.current.queues[3]).toEqual(EMPTY_UPLOAD_QUEUE);
  });
});

describe("useUploadQueues editing the list", () => {
  it("changing the kind clears the unsure mark on that file only", () => {
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.pdf"), file("b.pdf")]));
    const [first, second] = queueOf(result).pending;
    act(() => result.current.setKind(1, first.id, "notes"));
    const [a, b] = queueOf(result).pending;
    expect(a).toMatchObject({ kind: "notes", kindUnsure: false });
    expect(b).toMatchObject({ id: second.id, kind: "slides", kindUnsure: true });
  });

  it("setting a kind for an unknown id changes nothing", () => {
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.pdf")]));
    const before = queueOf(result).pending;
    act(() => result.current.setKind(1, 999, "syllabus"));
    expect(queueOf(result).pending).toEqual(before);
  });

  it("removes one file and leaves the rest in order", () => {
    const { result } = setup();
    act(() =>
      result.current.addFiles(1, [file("a.txt"), file("b.txt"), file("c.txt")]),
    );
    const middle = queueOf(result).pending[1];
    act(() => result.current.removeFile(1, middle.id));
    expect(queueOf(result).pending.map((item) => item.file.name)).toEqual([
      "a.txt",
      "c.txt",
    ]);
  });

  it("removing from another course leaves this one alone", () => {
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.txt")]));
    const only = queueOf(result).pending[0];
    act(() => result.current.removeFile(2, only.id));
    expect(queueOf(result, 1).pending).toHaveLength(1);
  });

  it("clearing a course drops its queue but keeps other courses", () => {
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.txt")]));
    act(() => result.current.addFiles(2, [file("b.txt")]));
    act(() => result.current.clearCourse(1));
    expect(result.current.queues[1]).toBeUndefined();
    expect(queueOf(result, 2).pending).toHaveLength(1);
  });

  it("clearing a course that has no queue is harmless", () => {
    const { result } = setup();
    act(() => result.current.clearCourse(42));
    expect(result.current.queues).toEqual({});
  });
});

describe("useUploadQueues uploading", () => {
  it("does nothing when the course has no files", async () => {
    const { result } = setup();
    await act(() => result.current.uploadFiles(1));
    expect(upload).not.toHaveBeenCalled();
    expect(result.current.queues[1]).toBeUndefined();
  });

  it("does nothing when every file is invalid", async () => {
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.png"), new File([], "b.txt")]));
    await act(() => result.current.uploadFiles(1));
    expect(upload).not.toHaveBeenCalled();
    expect(queueOf(result).uploading).toBe(false);
    expect(queueOf(result).pending).toHaveLength(2);
  });

  it("skips invalid files and uploads the rest with their chosen kind", async () => {
    const { result, uploaded } = setup();
    act(() =>
      result.current.addFiles(1, [file("a.pdf"), file("bad.png"), file("c.txt")]),
    );
    const first = queueOf(result).pending[0];
    act(() => result.current.setKind(1, first.id, "notes"));
    await act(() => result.current.uploadFiles(1));

    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls.map((call) => [call[0], call[1].name, call[2]])).toEqual([
      [1, "a.pdf", "notes"],
      [1, "c.txt", "notes"],
    ]);
    expect(uploaded).toHaveBeenCalledTimes(2);
    // The rejected file stays so the student can see why.
    expect(queueOf(result).pending.map((item) => item.file.name)).toEqual([
      "bad.png",
    ]);
    expect(queueOf(result).status).toBe(
      "2 files uploaded. 1 still need attention. Review the selected files.",
    );
  });

  it("says one file in the singular and points to the passages", async () => {
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.txt")]));
    await act(() => result.current.uploadFiles(1));
    expect(queueOf(result)).toMatchObject({
      pending: [],
      uploading: false,
      revision: 1,
      status: "1 file uploaded. You can now read the source passages.",
    });
  });

  it("counts a revision for every stored file", async () => {
    const { result } = setup();
    act(() =>
      result.current.addFiles(1, [file("a.txt"), file("b.txt"), file("c.txt")]),
    );
    await act(() => result.current.uploadFiles(1));
    expect(queueOf(result).revision).toBe(3);
  });

  it("adds up scanned and skipped pages from every file", async () => {
    upload
      .mockResolvedValueOnce(document(1, "a.pdf", { ocr_units: 2, ocr_skipped: 1 }))
      .mockResolvedValueOnce(document(2, "b.pdf", { ocr_units: 3 }));
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.pdf"), file("b.pdf")]));
    await act(() => result.current.uploadFiles(1));
    expect(queueOf(result).status).toBe(
      "2 files uploaded. You can now read the source passages." + scannedNote(5, 1),
    );
  });

  it("shows which file is being read while it uploads", async () => {
    const wait = deferred<CourseDocument>();
    upload.mockReturnValueOnce(wait.promise);
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("chapter.txt")]));
    let job!: Promise<void>;
    act(() => {
      job = result.current.uploadFiles(1);
    });
    expect(queueOf(result)).toMatchObject({
      uploading: true,
      status: "Reading chapter.txt…",
    });
    await act(async () => {
      wait.resolve(document(1, "chapter.txt"));
      await job;
    });
    expect(queueOf(result).uploading).toBe(false);
  });

  it("keeps a failed file with the server's reason and goes on", async () => {
    upload
      .mockRejectedValueOnce(new ApiError("This PDF has no readable text.", 422))
      .mockResolvedValueOnce(document(2, "b.txt"));
    const { result, uploaded, expired } = setup();
    act(() => result.current.addFiles(1, [file("a.pdf"), file("b.txt")]));
    await act(() => result.current.uploadFiles(1));

    expect(uploaded).toHaveBeenCalledTimes(1);
    expect(expired).not.toHaveBeenCalled();
    expect(queueOf(result).pending).toHaveLength(1);
    expect(queueOf(result).pending[0]).toMatchObject({
      error: "This PDF has no readable text.",
    });
    expect(queueOf(result).status).toBe(
      "1 file uploaded. 1 still need attention. Review the selected files.",
    );
  });

  it("uses a plain message for errors that are not Errors", async () => {
    upload.mockRejectedValueOnce("boom");
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.txt")]));
    await act(() => result.current.uploadFiles(1));
    expect(queueOf(result).pending[0].error).toBe(
      "Something went wrong. Please try again.",
    );
    expect(queueOf(result).status).toContain("0 files uploaded.");
  });

  it("stops everything and signs out when the session expires", async () => {
    upload.mockRejectedValueOnce(new ApiError("Please sign in again.", 401));
    const { result, uploaded, expired } = setup();
    act(() => result.current.addFiles(1, [file("a.txt"), file("b.txt")]));
    await act(() => result.current.uploadFiles(1));
    expect(expired).toHaveBeenCalledTimes(1);
    expect(uploaded).not.toHaveBeenCalled();
    // The second file is never sent.
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("a 403 is shown on the file, not treated as signed out", async () => {
    upload.mockRejectedValueOnce(new ApiError("You cannot add files here.", 403));
    const { result, expired } = setup();
    act(() => result.current.addFiles(1, [file("a.txt")]));
    await act(() => result.current.uploadFiles(1));
    expect(expired).not.toHaveBeenCalled();
    expect(queueOf(result).pending[0].error).toBe("You cannot add files here.");
  });

  it("can upload again after a finished run", async () => {
    const { result } = setup();
    act(() => result.current.addFiles(1, [file("a.txt")]));
    await act(() => result.current.uploadFiles(1));
    act(() => result.current.addFiles(1, [file("b.txt")]));
    await act(() => result.current.uploadFiles(1));
    expect(upload).toHaveBeenCalledTimes(2);
    expect(queueOf(result).revision).toBe(2);
  });
});

describe("useUploadQueues while a course is uploading", () => {
  async function startSlowUpload() {
    const wait = deferred<CourseDocument>();
    upload.mockReturnValueOnce(wait.promise);
    const hook = setup();
    act(() => hook.result.current.addFiles(1, [file("a.pdf")]));
    let job!: Promise<void>;
    act(() => {
      job = hook.result.current.uploadFiles(1);
    });
    return { ...hook, wait, job: () => job };
  }

  it("ignores more files for that course", async () => {
    const { result } = await startSlowUpload();
    act(() => result.current.addFiles(1, [file("late.txt")]));
    expect(queueOf(result).pending.map((item) => item.file.name)).toEqual([
      "a.pdf",
    ]);
  });

  it("ignores kind changes and removals for that course", async () => {
    const { result } = await startSlowUpload();
    const item = queueOf(result).pending[0];
    act(() => result.current.setKind(1, item.id, "syllabus"));
    act(() => result.current.removeFile(1, item.id));
    expect(queueOf(result).pending).toEqual([item]);
  });

  it("ignores a second start for the same course", async () => {
    const { result, wait, job } = await startSlowUpload();
    await act(() => result.current.uploadFiles(1));
    expect(upload).toHaveBeenCalledTimes(1);
    await act(async () => {
      wait.resolve(document(1, "a.pdf"));
      await job();
    });
  });

  it("still lets another course add and upload files", async () => {
    const { result, wait, job } = await startSlowUpload();
    act(() => result.current.addFiles(2, [file("other.txt")]));
    await act(() => result.current.uploadFiles(2));
    expect(queueOf(result, 2).status).toContain("1 file uploaded.");
    expect(queueOf(result, 1).uploading).toBe(true);
    await act(async () => {
      wait.resolve(document(1, "a.pdf"));
      await job();
    });
  });

  it("passes an abort signal that fires when the course is cleared", async () => {
    const { result, wait, job, uploaded } = await startSlowUpload();
    const signal = upload.mock.calls[0][3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    act(() => result.current.clearCourse(1));
    expect(signal.aborted).toBe(true);
    await act(async () => {
      wait.resolve(document(1, "a.pdf"));
      await job();
    });
    // A late answer for a cleared course is dropped.
    expect(uploaded).not.toHaveBeenCalled();
    expect(result.current.queues[1]).toBeUndefined();
  });

  it("a late failure for a cleared course is dropped too", async () => {
    const { result, wait, job, expired } = await startSlowUpload();
    act(() => result.current.clearCourse(1));
    await act(async () => {
      wait.reject(new ApiError("Please sign in again.", 401));
      await job();
    });
    expect(expired).not.toHaveBeenCalled();
    expect(result.current.queues[1]).toBeUndefined();
  });

  it("aborts running uploads when the workspace goes away", async () => {
    const { unmount } = await startSlowUpload();
    const signal = upload.mock.calls[0][3] as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
  });

  it("after a clear the course can start a fresh queue", async () => {
    const { result, wait, job } = await startSlowUpload();
    act(() => result.current.clearCourse(1));
    await act(async () => {
      wait.resolve(document(1, "a.pdf"));
      await job();
    });
    act(() => result.current.addFiles(1, [file("new.txt")]));
    expect(queueOf(result).pending.map((item) => item.file.name)).toEqual([
      "new.txt",
    ]);
    expect(queueOf(result).revision).toBe(0);
  });
});

describe("useUploadQueues callbacks", () => {
  it("uses the newest callbacks passed in", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const { result, rerender } = renderHook(
      ({ onUploaded }: { onUploaded: (document: CourseDocument) => void }) =>
        useUploadQueues({ onUploaded, onSessionExpired: vi.fn() }),
      { initialProps: { onUploaded: first } },
    );
    rerender({ onUploaded: second });
    act(() => result.current.addFiles(1, [file("a.txt")]));
    await act(() => result.current.uploadFiles(1));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(
      expect.objectContaining({ filename: "a.txt" }),
    );
  });

  it("hands each stored document to the caller in upload order", async () => {
    const { result, uploaded } = setup();
    act(() => result.current.addFiles(1, [file("x.txt"), file("y.txt")]));
    await act(() => result.current.uploadFiles(1));
    expect(
      uploaded.mock.calls.map(([stored]) => (stored as CourseDocument).filename),
    ).toEqual(["x.txt", "y.txt"]);
  });
});
