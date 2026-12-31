// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import MapSourcePicker from "./MapSourcePicker";
import { api, ApiError, type CourseDocument } from "../lib/api";

function doc(
  id: number,
  filename: string,
  extra: Partial<CourseDocument> = {},
): CourseDocument {
  return {
    id,
    course_id: 1,
    filename,
    file_type: "pdf",
    kind: "slides",
    size_bytes: 100,
    unit_count: 1,
    passage_count: 2,
    ...extra,
  };
}

function setup(preselect: number[] | null, canBuild = true) {
  const onBuild = vi.fn();
  const onSessionExpired = vi.fn();
  render(
    <MapSourcePicker
      courseId={1}
      preselect={preselect}
      building={false}
      canBuild={canBuild}
      onBuild={onBuild}
      onCancel={vi.fn()}
      onSessionExpired={onSessionExpired}
    />,
  );
  return { onBuild, onSessionExpired };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MapSourcePicker", () => {
  it("groups files by type, skips unreadable ones and requires a choice", async () => {
    vi.spyOn(api, "listDocuments").mockResolvedValue([
      doc(1, "photosynthesis.pdf"),
      doc(2, "respiration notes.pdf", { kind: "notes" }),
      doc(3, "scan.pdf", { passage_count: 0 }),
    ]);
    const user = userEvent.setup();
    const { onBuild } = setup(null);
    expect(await screen.findByText("2 of 2 files selected")).toBeVisible();
    expect(screen.getByRole("group", { name: "Lecture slides" })).toBeVisible();
    expect(screen.getByRole("group", { name: "Notes" })).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /scan\.pdf/ })).toBeDisabled();
    expect(
      screen.getByRole("checkbox", { name: /scan\.pdf/ }),
    ).not.toBeChecked();

    await user.click(
      screen.getByRole("checkbox", { name: "All course materials" }),
    );
    expect(screen.getByText("0 of 2 files selected")).toBeVisible();
    expect(screen.getByText("Choose at least one file.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Build map from 0 files" }),
    ).toBeDisabled();

    await user.click(
      screen.getByRole("checkbox", { name: "respiration notes.pdf" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Build map from 1 file" }),
    );
    expect(onBuild).toHaveBeenCalledWith([2]);
  });

  it("preselects the current map's files and says when one is gone", async () => {
    vi.spyOn(api, "listDocuments").mockResolvedValue([
      doc(1, "a.pdf"),
      doc(2, "b.pdf"),
    ]);
    setup([2, 9]);
    expect(
      await screen.findByRole("checkbox", { name: "b.pdf" }),
    ).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "a.pdf" })).not.toBeChecked();
    expect(
      screen.getByText(/1 file from the current map is no longer/),
    ).toBeVisible();
  });

  it("falls back to every file when none of the map's files remain", async () => {
    vi.spyOn(api, "listDocuments").mockResolvedValue([
      doc(1, "a.pdf"),
      doc(2, "b.pdf"),
    ]);
    setup([9]);
    expect(await screen.findByText("2 of 2 files selected")).toBeVisible();
  });

  it("keeps Build disabled while building is blocked", async () => {
    vi.spyOn(api, "listDocuments").mockResolvedValue([doc(1, "a.pdf")]);
    setup(null, false);
    expect(
      await screen.findByRole("button", { name: "Build map from 1 file" }),
    ).toBeDisabled();
  });

  it("retries a failed load and signs out on 401", async () => {
    const list = vi
      .spyOn(api, "listDocuments")
      .mockRejectedValueOnce(new ApiError("Server error", 500))
      .mockResolvedValueOnce([doc(1, "a.pdf")]);
    const user = userEvent.setup();
    setup(null);
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("checkbox", { name: "a.pdf" }),
    ).toBeChecked();
    expect(list).toHaveBeenCalledTimes(2);

    cleanup();
    vi.spyOn(api, "listDocuments").mockRejectedValue(
      new ApiError("Sign in", 401),
    );
    const { onSessionExpired } = setup(null);
    await vi.waitFor(() => expect(onSessionExpired).toHaveBeenCalled());
  });
});
