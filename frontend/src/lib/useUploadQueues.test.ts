import { describe, expect, it } from "vitest";

import { guessKind, scannedNote } from "./useUploadQueues";

describe("scannedNote", () => {
  it("says nothing when no page was read from pictures", () => {
    expect(scannedNote(0, 0)).toBe("");
  });

  it("asks the student to check pages read from pictures", () => {
    expect(scannedNote(1, 0)).toContain(
      "1 scanned page from pictures; check that passage",
    );
    expect(scannedNote(8, 0)).toContain(
      "8 scanned pages from pictures; check those passages",
    );
  });

  it("says how many picture-only pages were skipped", () => {
    expect(scannedNote(24, 3)).toContain(
      "3 more picture-only pages were not read",
    );
    expect(scannedNote(24, 1)).toContain(
      "1 more picture-only page was not read",
    );
  });
});

describe("guessKind", () => {
  it.each([
    ["CS639 Syllabus.pdf", "syllabus", false],
    ["my-notes.pdf", "notes", false],
    ["Notes week 3.pdf", "notes", false],
    ["handwritten_note.pdf", "notes", false],
    ["lecture5.pdf", "slides", false],
    ["week2-slides.pdf", "slides", false],
    ["agents.pptx", "slides", false],
    ["keynote.pdf", "slides", true],
    ["mapping-duck-multipage-qa.pdf", "slides", true],
    ["summary.docx", "notes", false],
    ["todo.txt", "notes", false],
  ] as const)("guesses %s as %s (unsure: %s)", (name, kind, unsure) => {
    expect(guessKind(name)).toEqual({ kind, unsure });
  });
});
