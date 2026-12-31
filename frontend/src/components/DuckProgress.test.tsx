// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DuckProgress } from "./DuckProgress";

afterEach(cleanup);

describe("DuckProgress", () => {
  it.each([
    [0, 0, "Young Duck", "Pass quick checks to grow"],
    [1, 6, "Young Duck", "1 of 6 concepts correct"],
    [5, 6, "Growing Duck", "5 of 6 concepts correct"],
    [6, 6, "Master Duck", "6 of 6 concepts correct"],
    [1, 1, "Master Duck", "1 of 1 concept correct"],
  ])("shows %i of %i as %s", (correct, total, stage, caption) => {
    render(<DuckProgress correct={correct} total={total} />);
    expect(screen.getByText(stage)).toBeVisible();
    expect(screen.getByText(caption)).toBeVisible();
    expect(
      screen.getByRole("progressbar", { name: "Correct concepts" }),
    ).toHaveAttribute("value", String(total ? correct : 0));
  });
});
