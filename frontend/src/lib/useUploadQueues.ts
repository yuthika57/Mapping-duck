import { useEffect, useRef, useState } from "react";
import {
  api,
  ApiError,
  errorMessage,
  validateUpload,
  type CourseDocument,
  type DocumentKind,
} from "./api";

type PendingFile = {
  id: number;
  file: File;
  kind: DocumentKind;
  /** The name did not say what the file is: ask the student to check. */
  kindUnsure?: boolean;
  error?: string;
};

/** A first guess at a file's material type from its name. A PDF can be
 * slides or notes, so a PDF whose name says neither is marked unsure. */
export function guessKind(name: string): {
  kind: DocumentKind;
  unsure: boolean;
} {
  if (/syllabus/i.test(name)) return { kind: "syllabus", unsure: false };
  // "notes" as its own word: my-notes.pdf, Notes week 3.pdf, not keynote.pdf.
  if (/(^|[^a-z])notes?([^a-z]|$)/i.test(name))
    return { kind: "notes", unsure: false };
  if (/\.pptx$/i.test(name) || /slide|lecture|deck/i.test(name))
    return { kind: "slides", unsure: false };
  if (/\.pdf$/i.test(name)) return { kind: "slides", unsure: true };
  return { kind: "notes", unsure: false };
}

export type UploadQueue = {
  pending: PendingFile[];
  uploading: boolean;
  status: string;
  revision: number;
};

export const EMPTY_UPLOAD_QUEUE: UploadQueue = {
  pending: [],
  uploading: false,
  status: "",
  revision: 0,
};

/** Owned by the signed-in workspace, never by a route or the selected course. */
export function useUploadQueues({
  onUploaded,
  onSessionExpired,
}: {
  onUploaded: (document: CourseDocument) => void;
  onSessionExpired: () => void;
}) {
  const [queues, setQueues] = useState<Record<number, UploadQueue>>({});
  const current = useRef(queues);
  const running = useRef(new Map<number, AbortController>());
  const nextId = useRef(0);
  const callbacks = useRef({ onUploaded, onSessionExpired });
  callbacks.current = { onUploaded, onSessionExpired };

  function stopAll() {
    for (const controller of running.current.values()) controller.abort();
    running.current.clear();
  }

  useEffect(() => stopAll, []);

  function update(
    courseId: number,
    change: (queue: UploadQueue) => UploadQueue,
  ) {
    // The ref also makes duplicate starts and queue edits safe before React renders.
    current.current = {
      ...current.current,
      [courseId]: change(current.current[courseId] ?? EMPTY_UPLOAD_QUEUE),
    };
    setQueues(current.current);
  }

  function addFiles(courseId: number, files: File[]) {
    if (running.current.has(courseId)) return;
    const pending = files.map((file) => {
      const guess = guessKind(file.name);
      return {
        id: nextId.current++,
        file,
        kind: guess.kind,
        kindUnsure: guess.unsure,
        error: validateUpload(file) ?? undefined,
      };
    });
    update(courseId, (queue) => ({
      ...queue,
      status: "",
      pending: [...queue.pending, ...pending],
    }));
  }

  function setKind(courseId: number, id: number, kind: DocumentKind) {
    if (running.current.has(courseId)) return;
    update(courseId, (queue) => ({
      ...queue,
      pending: queue.pending.map((item) =>
        item.id === id ? { ...item, kind, kindUnsure: false } : item,
      ),
    }));
  }

  function removeFile(courseId: number, id: number) {
    if (running.current.has(courseId)) return;
    update(courseId, (queue) => ({
      ...queue,
      pending: queue.pending.filter((item) => item.id !== id),
    }));
  }

  function clearCourse(courseId: number) {
    running.current.get(courseId)?.abort();
    running.current.delete(courseId);
    const next = { ...current.current };
    delete next[courseId];
    current.current = next;
    setQueues(next);
  }

  async function uploadFiles(courseId: number) {
    if (running.current.has(courseId)) return;
    const batch =
      current.current[courseId]?.pending.filter(
        (item) => !validateUpload(item.file),
      ) ?? [];
    if (!batch.length) return;
    const controller = new AbortController();
    running.current.set(courseId, controller);
    update(courseId, (queue) => ({
      ...queue,
      uploading: true,
      status: "Starting upload…",
    }));
    let uploaded = 0;
    let scanned = 0;
    let skipped = 0;

    // Capture the destination and files once. Route/course changes do not affect this job.
    for (const item of batch) {
      if (controller.signal.aborted) return;
      update(courseId, (queue) => ({
        ...queue,
        status: `Reading ${item.file.name}…`,
      }));
      try {
        const document = await api.uploadDocument(
          courseId,
          item.file,
          item.kind,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        uploaded += 1;
        scanned += document.ocr_units ?? 0;
        skipped += document.ocr_skipped ?? 0;
        update(courseId, (queue) => ({
          ...queue,
          pending: queue.pending.filter((entry) => entry.id !== item.id),
          revision: queue.revision + 1,
        }));
        callbacks.current.onUploaded(document);
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) {
          stopAll();
          callbacks.current.onSessionExpired();
          return;
        }
        update(courseId, (queue) => ({
          ...queue,
          pending: queue.pending.map((entry) =>
            entry.id === item.id
              ? { ...entry, error: errorMessage(failure) }
              : entry,
          ),
        }));
      }
    }
    if (controller.signal.aborted) return;
    running.current.delete(courseId);
    update(courseId, (queue) => ({
      ...queue,
      uploading: false,
      status: `${uploaded} ${uploaded === 1 ? "file" : "files"} uploaded.${queue.pending.length ? ` ${queue.pending.length} still need attention. Review the selected files.` : " You can now read the source passages."}${scannedNote(scanned, skipped)}`,
    }));
  }

  return { queues, addFiles, setKind, removeFile, clearCourse, uploadFiles };
}

export type UploadQueues = ReturnType<typeof useUploadQueues>;

/** Tells the student which text came from pictures, so they check it. */
export function scannedNote(scanned: number, skipped: number): string {
  let note = "";
  if (scanned)
    note += ` The duck read ${scanned} scanned ${scanned === 1 ? "page" : "pages"} from pictures; check ${scanned === 1 ? "that passage" : "those passages"} for mistakes.`;
  if (skipped)
    note += ` ${skipped} more picture-only ${skipped === 1 ? "page was" : "pages were"} not read. Split the file to include ${skipped === 1 ? "it" : "them"}.`;
  return note;
}
