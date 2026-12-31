import { describe, expect, it } from "vitest";
import { parseCubic, placeLabel } from "./labelPlacement";

// A straight left-to-right "curve" from (0,0) to (400,0); its middle is (200,0).
const path = "M0,0 C100,0 300,0 400,0";
const size = { width: 80, height: 20 };
const mid = { x: 200, y: 0 };

describe("placeLabel", () => {
  it("keeps the label at the middle when nothing is in the way", () => {
    expect(placeLabel(path, mid, size, [])).toEqual(mid);
  });

  it("slides the label along the curve off a card covering the middle", () => {
    const card = { x: 150, y: -40, width: 100, height: 80 };
    const spot = placeLabel(path, mid, size, [card]);
    expect(spot.y).toBe(0);
    const clear = spot.x + size.width / 2 <= card.x || spot.x - size.width / 2 >= card.x + card.width;
    expect(clear).toBe(true);
  });

  it("applies the parallel-edge shift and falls back to the middle when blocked everywhere", () => {
    const wall = { x: -100, y: -100, width: 600, height: 300 };
    expect(placeLabel(path, mid, size, [wall], 42)).toEqual({ x: 200, y: 42 });
  });

  it("when blocked everywhere, picks the spot that covers the least card area", () => {
    // Two cards squeeze the curve. The left one is far wider than the right,
    // so near the middle and to the left the label always hits more card.
    const left = { x: -100, y: -30, width: 340, height: 60 };
    const right = { x: 260, y: -30, width: 240, height: 60 };
    const spot = placeLabel(path, mid, size, [left, right]);
    expect(spot).not.toEqual(mid);
    expect(spot.y).toBe(0);
    // The chosen spot sits in the gap between the two cards (x 240..260).
    expect(spot.x).toBeGreaterThan(220);
    expect(spot.x).toBeLessThan(280);
  });

  it("keeps the parallel-edge shift on the least-covered spot", () => {
    const left = { x: -100, y: 0, width: 340, height: 60 };
    const right = { x: 260, y: 0, width: 240, height: 60 };
    const spot = placeLabel(path, mid, size, [left, right], 30);
    expect(spot.y).toBe(30);
    expect(spot.x).toBeGreaterThan(220);
  });

  it("does not count a card that only touches the padded label box edge", () => {
    // GAP is 6, so a card starting exactly 46px right of the centre is clear.
    const card = { x: 246, y: -40, width: 50, height: 80 };
    expect(placeLabel(path, mid, size, [card])).toEqual(mid);
  });

  it("only reads single cubic paths", () => {
    expect(parseCubic(path)).not.toBeNull();
    expect(parseCubic("M0,0 L10,10")).toBeNull();
  });
});
