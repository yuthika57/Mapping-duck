// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import AuthPanel from "./AuthPanel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const VIEWER_BOX = /I'm a study partner or TA/;

async function fillSignUp(viewer: boolean) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Create an account" }));
  await user.type(screen.getByLabelText("Email"), " ta@example.com ");
  await user.type(screen.getByLabelText("Password"), "a-long-password");
  if (viewer) await user.click(screen.getByRole("checkbox", { name: VIEWER_BOX }));
  return user;
}

describe("AuthPanel roles", () => {
  it("signs up as a student by default", async () => {
    const register = vi.spyOn(api, "register").mockResolvedValue({
      id: 1, email: "ta@example.com", role: "student",
    });
    const onSignedIn = vi.fn();
    render(<AuthPanel onSignedIn={onSignedIn} />);
    const user = await fillSignUp(false);
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    expect(register).toHaveBeenCalledWith({
      email: "ta@example.com", password: "a-long-password", role: "student",
    });
    expect(onSignedIn).toHaveBeenCalledWith(expect.objectContaining({ role: "student" }));
  });

  it("signs up a study partner or TA as a viewer", async () => {
    const register = vi.spyOn(api, "register").mockResolvedValue({
      id: 2, email: "ta@example.com", role: "viewer",
    });
    const onSignedIn = vi.fn();
    render(<AuthPanel onSignedIn={onSignedIn} />);
    const user = await fillSignUp(true);
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    expect(register).toHaveBeenCalledWith({
      email: "ta@example.com", password: "a-long-password", role: "viewer",
    });
    expect(onSignedIn).toHaveBeenCalledWith(expect.objectContaining({ role: "viewer" }));
  });

  it("offers the viewer choice only when signing up, and sign-in sends no role", async () => {
    const user = userEvent.setup();
    const login = vi.spyOn(api, "login").mockResolvedValue({
      id: 2, email: "ta@example.com", role: "viewer",
    });
    render(<AuthPanel onSignedIn={vi.fn()} />);
    expect(screen.queryByRole("checkbox", { name: VIEWER_BOX })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Email"), "ta@example.com");
    await user.type(screen.getByLabelText("Password"), "a-long-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(login).toHaveBeenCalledWith({
      email: "ta@example.com", password: "a-long-password",
    });
  });

  it("clears the viewer choice when switching back and forth", async () => {
    render(<AuthPanel onSignedIn={vi.fn()} />);
    const user = await fillSignUp(true);
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    expect(screen.getByRole("checkbox", { name: VIEWER_BOX })).not.toBeChecked();
  });
});
