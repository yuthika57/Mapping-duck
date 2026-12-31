// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContradictionCheck, Course } from "../lib/api";
import ContradictionScreen from "./ContradictionScreen";

const course: Course = { id: 1, name: "Intro to Systems", document_count: 2 };

function makeCheck(overrides: Partial<ContradictionCheck> = {}): ContradictionCheck {
  return {
    id: 3, course_id: 1, created_at: "2026-11-30T10:00:00", stale: false,
    notes_count: 4, materials_count: 9, removed_count: 1,
    contradictions: [{
      id: 21, topic: "LRU eviction", confidence: 0.9, resolution: null, resolved_at: null,
      notes: { claim: "LRU removes the oldest entry.", passage_id: "p1", location: "notes.txt", quote: "LRU kicks out the oldest" },
      materials: { claim: "LRU removes the least recently used entry.", passage_id: "p7",
        location: "week5-slides.pdf, page 18", quote: "evicts the entry unused for the longest time" },
    }],
    ...overrides,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function server(initial: ContradictionCheck | null, options: { failRun?: number } = {}) {
  const state = { checks: initial ? [initial] : [] as ContradictionCheck[], patches: [] as unknown[] };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/courses/1/contradiction-checks/latest") {
      const latest = state.checks.at(-1);
      return latest ? json(latest) : json({ detail: "No contradiction check yet." }, 404);
    }
    if (url === "/api/courses/1/contradiction-checks" && method === "POST") {
      if (options.failRun) return json({ detail: "x" }, options.failRun);
      const added = makeCheck({ id: 4, contradictions: [] , removed_count: 0 });
      state.checks.push(added);
      return json(added, 201);
    }
    const item = url.match(/^\/api\/contradictions\/(\d+)$/);
    if (item && method === "PATCH") {
      const { resolution } = JSON.parse(String(init?.body)) as { resolution: string | null };
      state.patches.push(resolution);
      const base = state.checks.at(-1)!.contradictions[0];
      return json({ ...base, resolution, resolved_at: resolution ? "2026-11-30T10:05:00" : null });
    }
    const check = url.match(/^\/api\/contradiction-checks\/(\d+)$/);
    if (check && method === "DELETE") {
      state.checks = state.checks.filter((c) => c.id !== Number(check[1]));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { state, fetchMock };
}

function renderScreen(props: Partial<Parameters<typeof ContradictionScreen>[0]> = {}) {
  const onSessionExpired = vi.fn();
  render(
    <ContradictionScreen course={course} uploadsPending={false} onUpload={vi.fn()}
      onSessionExpired={onSessionExpired} {...props} />,
  );
  return { onSessionExpired };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Notes check", () => {
  it("shows both cited sides of a saved disagreement and records the student's choice", async () => {
    const user = userEvent.setup();
    const { state } = server(makeCheck());
    renderScreen();
    const card = within(await screen.findByRole("listitem"));
    expect(card.getByText("LRU eviction")).toBeVisible();
    expect(card.getByText(/LRU kicks out the oldest/)).toBeVisible();
    expect(card.getByText(/week5-slides.pdf, page 18/)).toBeVisible();
    expect(screen.getByText("1 of 1 still to decide")).toBeVisible();
    expect(screen.getByText(/left out 1 possible disagreement/)).toBeVisible();

    await user.click(card.getByRole("button", { name: "Ask at office hours" }));
    expect(await card.findByText(/You will ask at office hours/)).toBeVisible();
    expect(card.getByRole("button", { name: "Ask at office hours" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("0 of 1 still to decide")).toBeVisible();

    // Clicking the same choice again clears it.
    await user.click(card.getByRole("button", { name: "Ask at office hours" }));
    expect(await screen.findByText("1 of 1 still to decide")).toBeVisible();
    expect(state.patches).toEqual(["office_hours", null]);
  });

  it("runs a first check from the empty state and reports agreement", async () => {
    const user = userEvent.setup();
    server(null);
    renderScreen();
    await screen.findByText("No check yet");
    await user.click(screen.getByRole("button", { name: "Check my notes" }));
    expect(await screen.findByText(/Your notes and your slides agree/)).toBeVisible();
    expect(screen.getByText("No disagreements")).toBeVisible();
  });

  it("does not run while uploads are pending", async () => {
    server(null);
    renderScreen({ uploadsPending: true });
    expect(await screen.findByRole("button", { name: "Check my notes" })).toBeDisabled();
  });

  it("keeps the saved check when the model is unavailable", async () => {
    const user = userEvent.setup();
    server(makeCheck(), { failRun: 503 });
    renderScreen();
    await screen.findByText("LRU eviction");
    await user.click(screen.getByRole("button", { name: "Run a new check" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/model is unavailable/);
    expect(screen.getByText("LRU eviction")).toBeVisible();
  });

  it("flags a stale check and deletes a check only after confirmation", async () => {
    const user = userEvent.setup();
    const { state } = server(makeCheck({ stale: true }));
    renderScreen();
    expect(await screen.findByText(/Your files changed after this check/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Delete this check" }));
    expect(state.checks).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Confirm delete check" }));
    expect(await screen.findByText("No check yet")).toBeVisible();
    expect(state.checks).toHaveLength(0);
  });

  it("signs the student out when the session has expired", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ detail: "Not signed in." }, 401)));
    const { onSessionExpired } = renderScreen();
    await vi.waitFor(() => expect(onSessionExpired).toHaveBeenCalled());
  });
});
