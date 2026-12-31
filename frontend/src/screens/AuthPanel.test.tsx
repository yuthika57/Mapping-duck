// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, type User } from "../lib/api";
import AuthPanel from "./AuthPanel";

// The signed-out page: sign in, create an account, switching between them,
// showing the password, errors, busy state and the theme button.

const ana: User = { id: 1, email: "ana@example.edu", role: "student" };
const PASSWORD = "correct horse battery";

const email = () => screen.getByRole("textbox", { name: "Email" });
const password = () => screen.getByLabelText("Password") as HTMLInputElement;
const submit = (name: string) =>
  screen.getAllByRole("button", { name }).find((b) => b.getAttribute("type") === "submit")!;

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AuthPanel sign in", () => {
  it("signs in with the trimmed email and reports the user", async () => {
    const login = vi.spyOn(api, "login").mockResolvedValue(ana);
    const onSignedIn = vi.fn();
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={onSignedIn} />);
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await user.type(email(), "  ana@example.edu  ");
    await user.type(password(), PASSWORD);
    await user.click(submit("Sign in"));
    expect(login).toHaveBeenCalledWith({ email: "ana@example.edu", password: PASSWORD });
    expect(onSignedIn).toHaveBeenCalledWith(ana);
    expect(password().value).toBe("");
  });

  it("shows the server's message when sign-in fails and keeps the email", async () => {
    vi.spyOn(api, "login").mockRejectedValue(new ApiError("Wrong email or password.", 401));
    const onSignedIn = vi.fn();
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={onSignedIn} />);
    await user.type(email(), "ana@example.edu");
    await user.type(password(), "wrong-pass");
    await user.click(submit("Sign in"));
    expect(await screen.findByText("Wrong email or password.")).toBeVisible();
    expect(onSignedIn).not.toHaveBeenCalled();
    expect(email()).toHaveValue("ana@example.edu");
  });

  it("shows a general message for an unexpected failure", async () => {
    vi.spyOn(api, "login").mockRejectedValue("network down");
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={vi.fn()} />);
    await user.type(email(), "ana@example.edu");
    await user.type(password(), PASSWORD);
    await user.click(submit("Sign in"));
    expect(await screen.findByText("Something went wrong. Please try again.")).toBeVisible();
  });

  it("disables the form while signing in", async () => {
    let finish: (u: User) => void = () => undefined;
    vi.spyOn(api, "login").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={vi.fn()} />);
    await user.type(email(), "ana@example.edu");
    await user.type(password(), PASSWORD);
    await user.click(submit("Sign in"));
    const busy = screen.getByRole("button", { name: "Opening your study space…" });
    expect(busy).toBeDisabled();
    expect(email()).toBeDisabled();
    expect(password()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Create an account" })).toBeDisabled();
    await act(async () => finish(ana));
    expect(submit("Sign in")).toBeEnabled();
    expect(email()).toBeEnabled();
  });

  it("clears an old error when trying again", async () => {
    const login = vi.spyOn(api, "login")
      .mockRejectedValueOnce(new ApiError("Wrong email or password.", 401))
      .mockResolvedValueOnce(ana);
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={vi.fn()} />);
    await user.type(email(), "ana@example.edu");
    await user.type(password(), "wrong-pass");
    await user.click(submit("Sign in"));
    await screen.findByText("Wrong email or password.");
    await user.clear(password());
    await user.type(password(), PASSWORD);
    await user.click(submit("Sign in"));
    expect(login).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Wrong email or password.")).not.toBeInTheDocument();
  });
});

describe("AuthPanel create account", () => {
  it("switches to sign-up with its own heading, hint and password rules", async () => {
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={vi.fn()} />);
    expect(password()).toHaveAttribute("autocomplete", "current-password");
    expect(password()).not.toHaveAttribute("minlength");
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    expect(screen.getByRole("heading", { name: "Start your notebook" })).toBeVisible();
    expect(screen.getByText(/Use at least 8 characters/)).toBeVisible();
    expect(password()).toHaveAttribute("autocomplete", "new-password");
    expect(password()).toHaveAttribute("minlength", "8");
    expect(password()).toHaveAttribute("aria-describedby", "password-hint");
  });

  it("registers and reports the new user", async () => {
    const register = vi.spyOn(api, "register").mockResolvedValue(ana);
    const login = vi.spyOn(api, "login");
    const onSignedIn = vi.fn();
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={onSignedIn} />);
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    await user.type(email(), "ana@example.edu");
    await user.type(password(), PASSWORD);
    await user.click(submit("Create an account"));
    // Sign-up sends the role; student unless the viewer box is ticked.
    expect(register).toHaveBeenCalledWith({
      email: "ana@example.edu", password: PASSWORD, role: "student",
    });
    expect(login).not.toHaveBeenCalled();
    expect(onSignedIn).toHaveBeenCalledWith(ana);
  });

  it("switching modes clears the password, error and shown password", async () => {
    vi.spyOn(api, "login").mockRejectedValue(new ApiError("Wrong email or password.", 401));
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={vi.fn()} />);
    await user.type(email(), "ana@example.edu");
    await user.type(password(), "wrong-pass");
    await user.click(screen.getByRole("button", { name: "Show password" }));
    await user.click(submit("Sign in"));
    await screen.findByText("Wrong email or password.");
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    expect(password().value).toBe("");
    expect(password().type).toBe("password");
    expect(screen.queryByText("Wrong email or password.")).not.toBeInTheDocument();
    expect(email()).toHaveValue("ana@example.edu");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  });
});

describe("AuthPanel details", () => {
  it("shows and hides the password", async () => {
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={vi.fn()} />);
    expect(password().type).toBe("password");
    await user.click(screen.getByRole("button", { name: "Show password" }));
    expect(password().type).toBe("text");
    await user.click(screen.getByRole("button", { name: "Hide password" }));
    expect(password().type).toBe("password");
  });

  it("limits field lengths like the server does", () => {
    render(<AuthPanel onSignedIn={vi.fn()} />);
    expect(email()).toHaveAttribute("maxlength", "255");
    expect(password()).toHaveAttribute("maxlength", "128");
    expect(email()).toBeRequired();
    expect(password()).toBeRequired();
  });

  it("shows a status instead of the form while the session is checked", () => {
    render(<AuthPanel onSignedIn={vi.fn()} checking />);
    expect(screen.getByRole("status")).toHaveTextContent("Opening your study space…");
    expect(screen.queryByRole("textbox", { name: "Email" })).not.toBeInTheDocument();
  });

  it("shows notices from the app", () => {
    render(<AuthPanel onSignedIn={vi.fn()} notices={<p>Your session expired.</p>} />);
    expect(screen.getByText("Your session expired.")).toBeVisible();
  });

  it("toggles the theme and names the mode it switches to", async () => {
    const user = userEvent.setup();
    render(<AuthPanel onSignedIn={vi.fn()} />);
    const toggle = screen.getByRole("button", { name: /mode$/ });
    const before = toggle.textContent;
    await user.click(toggle);
    expect(toggle.textContent).not.toBe(before);
    expect(document.documentElement.dataset.theme).toBe(before === "Dark mode" ? "dark" : "light");
  });

  it("lists the three study steps", () => {
    render(<AuthPanel onSignedIn={vi.fn()} />);
    for (const step of ["Bring your materials", "See how ideas connect", "Teach it to the duck"])
      expect(screen.getByRole("heading", { name: step })).toBeVisible();
  });
});
