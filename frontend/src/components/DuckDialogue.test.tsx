// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import DuckDialogue from "./DuckDialogue";
import { duckScenes } from "./duckScenes";
import { steps } from "./AppLayout";

afterEach(cleanup);

describe("DuckDialogue", () => {
  it("answers the reply the student picks", async () => {
    render(<DuckDialogue {...duckScenes.map} />);
    expect(
      screen.getByRole("img", { name: /points at a route/ }),
    ).toBeInTheDocument();
    expect(screen.getByText(/follow it back to your notes/)).toBeVisible();

    const reply = screen.getByRole("button", {
      name: "Can I read it as a list?",
    });
    await userEvent.click(reply);

    expect(reply).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/Same ideas, no map folding/)).toBeVisible();
    expect(screen.queryByText(/follow it back to your notes/)).toBeNull();
    expect(screen.getByText("You").parentElement).toHaveTextContent(
      "Can I read it as a list?",
    );
  });

  it("has a scene with at least one reply for every screen", () => {
    for (const step of steps) expect(duckScenes[step.id]).toBeDefined();
    for (const scene of Object.values(duckScenes)) {
      expect(scene.line).not.toBe("");
      expect(scene.replies.length).toBeGreaterThan(0);
    }
  });
  it("explains exam submission and untested coverage without a clue action", async () => {
    render(<DuckDialogue {...duckScenes.exam} />);
    expect(screen.queryByRole("button", { name: /clue/i })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "When are my answers checked?" }));
    expect(screen.getByText(/After you submit all three/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Does this test the whole map?" }));
    expect(screen.getByText(/untested ideas listed on their own/)).toBeVisible();
  });
});
