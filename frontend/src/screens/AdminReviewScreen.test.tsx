// @vitest-environment jsdom
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type AdminReview } from "../lib/api";
import AdminReviewScreen from "./AdminReviewScreen";

const review: AdminReview = {
  flag_count: 12,
  disputed_count: 3,
  disputed_by_status: { correct: 1, incorrect: 1, missing: 1, not_covered: 0 },
  node_count: 24,
  check_this_count: 4,
  disputes: [
    {
      flag_id: 103,
      original_status: "incorrect",
      disputed_at: "2026-12-02T10:30:00",
    },
  ],
  next_cursor: "next-page",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function setup() {
  const onSessionExpired = vi.fn();
  const onBackToStudy = vi.fn();
  return {
    ...render(
      <AdminReviewScreen
        onSessionExpired={onSessionExpired}
        onBackToStudy={onBackToStudy}
      />,
    ),
    onSessionExpired,
    onBackToStudy,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AdminReviewScreen", () => {
  it("renders only allowed metadata, neutral original statuses and honest aggregate labels", async () => {
    const response = {
      ...review,
      text: "PRIVATE_EXPLANATION",
      disputes: [
        {
          ...review.disputes[0],
          reason: "PRIVATE_REASON",
          student_quote: "PRIVATE_QUOTE",
        },
      ],
    };
    const get = vi.spyOn(api, "getAdminReview").mockResolvedValue(response);
    setup();
    const table = await screen.findByRole("table");
    expect(
      within(table).getByRole("columnheader", { name: "Original status" }),
    ).toBeVisible();
    expect(within(table).getByRole("rowheader", { name: "103" })).toBeVisible();
    expect(within(table).getByText("Incorrect")).toBeVisible();
    expect(screen.getByText("24")).toBeVisible();
    expect(
      screen.getByText(/Counts include all retained map versions/),
    ).toBeVisible();
    expect(document.body.textContent).not.toMatch(/PRIVATE_/);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(null, expect.any(AbortSignal));
  });

  it("loads pages without duplicate rows and restarts at the first page on Refresh", async () => {
    const user = userEvent.setup();
    const older = {
      flag_id: 101,
      original_status: "missing" as const,
      disputed_at: "2026-12-01T10:30:00Z",
    };
    const get = vi
      .spyOn(api, "getAdminReview")
      .mockResolvedValueOnce(review)
      .mockResolvedValueOnce({
        ...review,
        disputes: [review.disputes[0], older],
        next_cursor: null,
      })
      .mockResolvedValueOnce({
        ...review,
        disputes: [{ ...older, flag_id: 104 }],
        next_cursor: null,
      });
    setup();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    await screen.findByRole("rowheader", { name: "101" });
    expect(screen.getAllByRole("rowheader", { name: "103" })).toHaveLength(1);
    expect(get).toHaveBeenNthCalledWith(
      2,
      "next-page",
      expect.any(AbortSignal),
    );
    expect(
      screen.queryByRole("button", { name: "Load more" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("rowheader", { name: "104" });
    expect(
      screen.queryByRole("rowheader", { name: "101" }),
    ).not.toBeInTheDocument();
    expect(get).toHaveBeenNthCalledWith(3, null, expect.any(AbortSignal));
  });

  it("does not let a delayed page replace a refreshed list", async () => {
    const user = userEvent.setup();
    const pending = deferred<AdminReview>();
    const get = vi
      .spyOn(api, "getAdminReview")
      .mockResolvedValueOnce(review)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...review, disputes: [], next_cursor: null });
    setup();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    const oldSignal = get.mock.calls[1][1];
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("heading", { name: "No disputes recorded" });
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => pending.resolve(review));
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("offers GET-only refresh after an error and never renders raw error bodies", async () => {
    const user = userEvent.setup();
    const get = vi
      .spyOn(api, "getAdminReview")
      .mockRejectedValueOnce(new ApiError("PRIVATE_SERVER_BODY", 500))
      .mockResolvedValueOnce({ ...review, disputes: [], next_cursor: null });
    setup();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn’t load admin review. Try again.",
    );
    expect(document.body.textContent).not.toContain("PRIVATE_SERVER_BODY");
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("heading", { name: "No disputes recorded" });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("retains loaded metadata on a recoverable page error and retries the same cursor", async () => {
    const user = userEvent.setup();
    const get = vi
      .spyOn(api, "getAdminReview")
      .mockResolvedValueOnce(review)
      .mockRejectedValueOnce(new ApiError("Unavailable", 503))
      .mockResolvedValueOnce({ ...review, disputes: [], next_cursor: null });
    setup();
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn’t load more disputes",
    );
    expect(screen.getByRole("rowheader", { name: "103" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    expect(get).toHaveBeenNthCalledWith(
      3,
      "next-page",
      expect.any(AbortSignal),
    );
  });

  it.each([401, 403])(
    "clears cached rows and counts after a %s",
    async (status) => {
      const user = userEvent.setup();
      vi.spyOn(api, "getAdminReview")
        .mockResolvedValueOnce(review)
        .mockRejectedValueOnce(new ApiError("PRIVATE_DENIAL", status));
      const { onSessionExpired } = setup();
      await user.click(
        await screen.findByRole("button", { name: "Load more" }),
      );
      await waitFor(() =>
        expect(screen.queryByRole("table")).not.toBeInTheDocument(),
      );
      expect(screen.queryByRole("definition")).not.toBeInTheDocument();
      expect(document.body.textContent).not.toContain("PRIVATE_DENIAL");
      if (status === 401) expect(onSessionExpired).toHaveBeenCalledOnce();
      else {
        expect(
          screen.getByText("Admin review is available to administrators only."),
        ).toBeVisible();
        expect(
          screen.queryByRole("button", { name: "Refresh" }),
        ).not.toBeInTheDocument();
        expect(onSessionExpired).not.toHaveBeenCalled();
      }
    },
  );

  it("aborts on leaving and ignores a late expired-session response", async () => {
    const pending = deferred<AdminReview>();
    const get = vi
      .spyOn(api, "getAdminReview")
      .mockReturnValue(pending.promise);
    const { unmount, onSessionExpired } = setup();
    const signal = get.mock.calls[0][1];
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.reject(new ApiError("Expired", 401)));
    expect(onSessionExpired).not.toHaveBeenCalled();
  });
});
