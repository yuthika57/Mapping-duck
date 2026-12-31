// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { api, ApiError, type AdminReview, type User } from "./lib/api";

const workspace = vi.hoisted(() => ({
  mounted: vi.fn(),
  unmounted: vi.fn(),
  write: vi.fn(),
}));
vi.mock("./screens/Workspace", async () => {
  const { useEffect, useState } = await import("react");
  return {
    default: function Workspace({
      step,
      onStepChange,
    }: {
      step: string;
      onStepChange: (step: string) => void;
    }) {
      const [draft, setDraft] = useState("");
      const [saved, setSaved] = useState(false);
      useEffect(() => {
        workspace.mounted();
        return () => {
          workspace.unmounted();
        };
      }, []);
      return (
        <section aria-label="Study workspace">
          <p>Study step: {step}</p>
          <textarea
            aria-label="Study draft"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button
            onClick={async () => {
              await workspace.write();
              setSaved(true);
              onStepChange("fix");
            }}
          >
            Save draft
          </button>
          {saved && <p>Draft saved</p>}
        </section>
      );
    },
  };
});
vi.mock("./screens/AuthPanel", () => ({
  default: function AuthPanel({
    onSignedIn,
    notices,
  }: {
    onSignedIn: (user: User) => void;
    notices: React.ReactNode;
  }) {
    return (
      <div>
        {notices}
        <h1>Sign in</h1>
        <button
          onClick={() =>
            onSignedIn({ id: 2, email: "admin2@example.test", role: "admin" })
          }
        >
          Sign in as another admin
        </button>
      </div>
    );
  },
}));

const admin: User = { id: 1, email: "admin@example.test", role: "admin" };
const review: AdminReview = {
  flag_count: 12,
  disputed_count: 1,
  disputed_by_status: { correct: 0, incorrect: 1, missing: 0, not_covered: 0 },
  node_count: 24,
  check_this_count: 4,
  disputes: [
    {
      flag_id: 103,
      original_status: "incorrect",
      disputed_at: "2026-12-02T10:30:00Z",
    },
  ],
  next_cursor: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, "", "/#admin-review");
  vi.spyOn(api, "me").mockResolvedValue(admin);
  vi.spyOn(api, "health").mockResolvedValue({ status: "ok", database: "ok" });
  vi.spyOn(api, "logout").mockResolvedValue(undefined);
  workspace.mounted.mockClear();
  workspace.unmounted.mockClear();
  workspace.write.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("Admin route", () => {
  it("opens for an admin without mounting a course workspace or adding a study step", async () => {
    const get = vi.spyOn(api, "getAdminReview").mockResolvedValue(review);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dispute review" });
    expect(
      screen.queryByRole("navigation", { name: "Study workflow" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "Study workspace" }),
    ).not.toBeInTheDocument();
    expect(workspace.mounted).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Back to study" }));
    expect(await screen.findByText("Study step: upload")).toBeVisible();
    expect(
      screen
        .getByRole("navigation", { name: "Study workflow" })
        .querySelectorAll("li"),
    ).toHaveLength(8);
  });

  it("sends a viewer on the admin route to their shared maps, without admin data", async () => {
    vi.mocked(api.me).mockResolvedValue({ ...admin, role: "viewer" });
    const get = vi.spyOn(api, "getAdminReview").mockResolvedValue(review);
    vi.spyOn(api, "listSharedMaps").mockResolvedValue([]);
    render(<App />);
    expect(
      await screen.findByRole("heading", { name: "Shared with me" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Admin review" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("navigation", { name: "Study workflow" }),
    ).not.toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
    expect(workspace.mounted).not.toHaveBeenCalled();
  });

  it.each(["student"] as const)(
    "blocks a direct %s route without requesting admin data",
    async (role) => {
      vi.mocked(api.me).mockResolvedValue({ ...admin, role });
      const get = vi.spyOn(api, "getAdminReview").mockResolvedValue(review);
      render(<App />);
      expect(
        await screen.findByText(
          "Admin review is available to administrators only.",
        ),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Admin review" }),
      ).not.toBeInTheDocument();
      expect(get).not.toHaveBeenCalled();
      expect(workspace.mounted).not.toHaveBeenCalled();
    },
  );

  it("preserves the mounted workspace, its selected step, draft and pending write", async () => {
    window.history.replaceState(null, "", "/#compare");
    vi.spyOn(api, "getAdminReview").mockResolvedValue(review);
    const pending = deferred<void>();
    workspace.write.mockReturnValue(pending.promise);
    const user = userEvent.setup();
    render(<App />);
    await user.type(
      await screen.findByRole("textbox", { name: "Study draft" }),
      "Keep my explanation",
    );
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await user.click(screen.getByRole("button", { name: "Admin review" }));
    await screen.findByRole("heading", { name: "Dispute review" });
    expect(screen.getByLabelText("Study draft")).not.toBeVisible();
    expect(workspace.unmounted).not.toHaveBeenCalled();
    await act(async () => pending.resolve());
    expect(
      screen.getByRole("heading", { name: "Dispute review" }),
    ).toBeVisible();
    expect(window.location.hash).toBe("#admin-review");
    await user.click(screen.getByRole("button", { name: "Back to study" }));
    expect(screen.getByRole("textbox", { name: "Study draft" })).toHaveValue(
      "Keep my explanation",
    );
    expect(screen.getByText("Study step: compare")).toBeVisible();
    expect(screen.getByText("Draft saved")).toBeVisible();
    expect(workspace.mounted).toHaveBeenCalledOnce();
  });

  it("expires an admin session when review returns 401", async () => {
    sessionStorage.setItem(
      "mapping-duck-comparisons-v1:1",
      JSON.stringify({ selectedCourseId: 2, comparisons: [] }),
    );
    vi.spyOn(api, "getAdminReview").mockRejectedValue(
      new ApiError("Expired", 401),
    );
    render(<App />);
    await screen.findByText(
      "Your session has expired. Sign in again to continue.",
    );
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Dispute review" }),
    ).not.toBeInTheDocument();
    expect(sessionStorage.getItem("mapping-duck-comparisons-v1:1")).toBeNull();
  });

  it("discards pending admin data when signing out and another account signs in", async () => {
    const pending = deferred<AdminReview>();
    const get = vi
      .spyOn(api, "getAdminReview")
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...review, disputes: [], disputed_count: 0 });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { name: "Dispute review" });
    const oldSignal = get.mock.calls[0][1];
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await user.click(
      await screen.findByRole("button", { name: "Sign in as another admin" }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Admin review" }),
    );
    await screen.findByRole("heading", { name: "No disputes recorded" });
    expect(oldSignal?.aborted).toBe(true);
    await act(async () => pending.resolve(review));
    await waitFor(() =>
      expect(
        screen.queryByRole("rowheader", { name: "103" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText("admin2@example.test")).toBeVisible();
  });
});
