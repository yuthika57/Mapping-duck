// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, MAX_SHARES_PER_MAP, type MapShare } from "../lib/api";
import ShareMapPanel from "./ShareMapPanel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const share = (id: number, email: string): MapShare => ({
  id,
  map_id: 5,
  email,
  created_at: "2026-12-07T10:00:00",
});

function renderPanel(onSessionExpired = vi.fn(), onClose = vi.fn()) {
  render(
    <ShareMapPanel
      mapId={5}
      onClose={onClose}
      onSessionExpired={onSessionExpired}
    />,
  );
  return { onSessionExpired, onClose };
}

describe("ShareMapPanel", () => {
  it("says only the owner can see an unshared map", async () => {
    const list = vi.spyOn(api, "listShares").mockResolvedValue([]);
    renderPanel();
    expect(await screen.findByText("Only you can see this map.")).toBeVisible();
    expect(list).toHaveBeenCalledWith(5, expect.any(AbortSignal));
  });

  it("lists the people a map is shared with", async () => {
    vi.spyOn(api, "listShares").mockResolvedValue([
      share(1, "ta@example.com"),
      share(2, "partner@example.com"),
    ]);
    renderPanel();
    const list = await screen.findByRole("list", {
      name: "People who can see this map",
    });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(list).toHaveTextContent("ta@example.com");
    expect(list).toHaveTextContent("partner@example.com");
  });

  it("shares with an email, adds it to the list and clears the form", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "listShares").mockResolvedValue([]);
    const create = vi
      .spyOn(api, "createShare")
      .mockResolvedValue(share(3, "ta@example.com"));
    renderPanel();
    await screen.findByText("Only you can see this map.");
    const input = screen.getByLabelText("Viewer's email");
    await user.type(input, "  TA@example.com ");
    await user.click(screen.getByRole("button", { name: "Share read-only" }));
    expect(create).toHaveBeenCalledWith(5, "TA@example.com");
    expect(
      await screen.findByText("ta@example.com can now open this map, read-only."),
    ).toBeVisible();
    expect(
      screen.getByRole("list", { name: "People who can see this map" }),
    ).toHaveTextContent("ta@example.com");
    expect(input).toHaveValue("");
  });

  it("does not list the same person twice when sharing again", async () => {
    const user = userEvent.setup();
    const existing = share(1, "ta@example.com");
    vi.spyOn(api, "listShares").mockResolvedValue([existing]);
    vi.spyOn(api, "createShare").mockResolvedValue(existing);
    renderPanel();
    await screen.findByRole("list", { name: "People who can see this map" });
    await user.type(screen.getByLabelText("Viewer's email"), "ta@example.com");
    await user.click(screen.getByRole("button", { name: "Share read-only" }));
    await screen.findByText("ta@example.com can now open this map, read-only.");
    expect(
      within(
        screen.getByRole("list", { name: "People who can see this map" }),
      ).getAllByRole("listitem"),
    ).toHaveLength(1);
  });

  it("shows the server's reason when sharing is refused", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "listShares").mockResolvedValue([]);
    vi.spyOn(api, "createShare").mockRejectedValue(
      new ApiError("This map is already yours. Share it with someone else.", 422),
    );
    renderPanel();
    await screen.findByText("Only you can see this map.");
    await user.type(screen.getByLabelText("Viewer's email"), "me@example.com");
    await user.click(screen.getByRole("button", { name: "Share read-only" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This map is already yours.",
    );
    expect(screen.getByLabelText("Viewer's email")).toHaveValue("me@example.com");
  });

  it("removes a person and confirms their access ended", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "listShares").mockResolvedValue([share(1, "ta@example.com")]);
    const remove = vi.spyOn(api, "deleteShare").mockResolvedValue(undefined);
    renderPanel();
    await user.click(
      await screen.findByRole("button", { name: "Remove ta@example.com" }),
    );
    expect(remove).toHaveBeenCalledWith(1);
    expect(
      await screen.findByText("ta@example.com can no longer open this map."),
    ).toBeVisible();
    expect(screen.getByText("Only you can see this map.")).toBeVisible();
  });

  it("drops a share that was already removed elsewhere", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "listShares").mockResolvedValue([share(1, "ta@example.com")]);
    vi.spyOn(api, "deleteShare").mockRejectedValue(
      new ApiError("Share not found.", 404),
    );
    renderPanel();
    await user.click(
      await screen.findByRole("button", { name: "Remove ta@example.com" }),
    );
    expect(await screen.findByText("Only you can see this map.")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("blocks the form at the share limit", async () => {
    vi.spyOn(api, "listShares").mockResolvedValue(
      Array.from({ length: MAX_SHARES_PER_MAP }, (_, index) =>
        share(index + 1, `viewer${index}@example.com`),
      ),
    );
    renderPanel();
    expect(
      await screen.findByText(/the most allowed\. Remove someone first\./),
    ).toBeVisible();
    expect(screen.getByLabelText("Viewer's email")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Share read-only" })).toBeDisabled();
  });

  it("offers a retry when the list cannot load", async () => {
    const user = userEvent.setup();
    const list = vi
      .spyOn(api, "listShares")
      .mockRejectedValueOnce(new ApiError("The server is having trouble.", 500))
      .mockResolvedValueOnce([]);
    renderPanel();
    await user.click(
      await screen.findByRole("button", { name: "Retry loading shares" }),
    );
    expect(await screen.findByText("Only you can see this map.")).toBeVisible();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("reports an expired session instead of showing an error", async () => {
    vi.spyOn(api, "listShares").mockRejectedValue(
      new ApiError("Please sign in again to continue.", 401),
    );
    const { onSessionExpired } = renderPanel();
    await vi.waitFor(() => expect(onSessionExpired).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("closes", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "listShares").mockResolvedValue([]);
    const { onClose } = renderPanel();
    await user.click(screen.getByRole("button", { name: "Close sharing" }));
    expect(onClose).toHaveBeenCalled();
  });
});
