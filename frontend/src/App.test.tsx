// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import type { ConceptMap, Course, CourseDocument, Explanation, Notebook, Passage, Quiz, QuizAttempt } from "./lib/api";

const student = { id: 1, email: "duck@example.test", role: "student" };
const course: Course = { id: 1, name: "Intro to Systems", document_count: 0 };
const notes: CourseDocument = {
  id: 10, course_id: 1, filename: "notes.txt", file_type: "txt", kind: "notes",
  size_bytes: 35, unit_count: 1, passage_count: 1,
};
const passage: Passage = {
  id: "p10", document_id: 10, unit: null, location: "notes.txt",
  text: "LRU evicts the entry unused for the longest time.",
};

const conceptMap: ConceptMap = {
  id: 5, course_id: 1, created_at: "2026-11-25T10:00:00", node_count: 2, edge_count: 0, stale: false,
  removed_count: 0, edges: [],
  nodes: [
    { id: "n1", label: "Eviction policy", summary: "Picks what to remove.", confidence: 1, check_this: false,
      citations: [{ passage_id: "p10", location: "notes.txt", quote: "an eviction policy picks which entry to remove" }] },
    { id: "n2", label: "LRU", summary: "Evicts the entry unused longest.", confidence: 1, check_this: false,
      citations: [{ passage_id: "p10", location: "notes.txt", quote: "LRU evicts the entry unused for the longest time" }] },
  ],
};
const explanation: Explanation = {
  id: 7, map_id: 5, course_id: 1, topic: ["n1", "n2"], created_at: "2026-11-25T10:05:00",
  counts: { correct: 1, incorrect: 1, missing: 0, not_covered: 0, disputed: 0, unjudged: 0 },
  text: "When the cache is full an eviction policy picks what to remove. LRU removes the oldest item added.",
  unjudged: [], changed_count: 0,
  flags: [
    { id: 1, node_id: "n1", label: "Eviction policy", status: "correct", reason: "This matches your notes.",
      citation: { passage_id: "p10", location: "notes.txt", quote: "an eviction policy picks which entry to remove" },
      student_quote: "an eviction policy picks what to remove", confidence: 0.9, disputed: false },
    { id: 2, node_id: "n2", label: "LRU", status: "incorrect",
      reason: "You wrote that LRU removes the oldest item; your notes say the one unused longest.",
      citation: { passage_id: "p10", location: "notes.txt", quote: "LRU evicts the entry unused for the longest time" },
      student_quote: "LRU removes the oldest item added", confidence: 0.9, disputed: false },
  ],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const deferredResponses = new Set<() => void>();
function deferredResponse() {
  let resolve!: () => void;
  const response = new Promise<void>((done) => { resolve = done; });
  const release = () => { deferredResponses.delete(release); resolve(); };
  deferredResponses.add(release);
  return { response, release };
}

function server(options: { signedIn?: boolean; courses?: Course[]; documents?: CourseDocument[] } = {}) {
  const state = {
    signedIn: options.signedIn ?? true,
    courses: options.courses ?? [{ ...course }],
    documents: options.documents ?? [],
    failedLogin: false,
    failUpload: "",
    failDocuments: false,
    expiredPassages: false,
    uploaded: [] as FormData[],
    maps: [] as ConceptMap[],
    failCompare: false,
    failBuild: false,
    builtWith: [] as (number[] | undefined)[],
    failMap: false,
    failExplanation: false,
    explanation: structuredClone(explanation),
    compared: [] as { topic: string[]; text: string; follow_up?: { question: string; answer: string } }[],
    followUp: { question: null, node_id: null, label: null } as { question: string | null; node_id: string | null; label: string | null },
    askedFollowUp: 0,
    hinted: [] as number[],
    notebooks: {} as Record<number, Notebook>,
    quizzes: [] as Quiz[],
    quizAttempts: [] as { quizId: number; answers: number[] }[],
    passedQuizzes: new Set<number>(),
    failQuizGeneration: false,
    failProgress: false,
    loseDisputeResponse: false,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/health") return json({ status: "ok", database: "ok" });
    if (url === "/api/auth/me") return state.signedIn ? json(student) : json({ detail: "Not signed in." }, 401);
    if (url === "/api/auth/login" || url === "/api/auth/register") {
      if (state.failedLogin) return json({ detail: "Wrong email or password." }, 401);
      state.signedIn = true;
      return json(student, url.endsWith("register") ? 201 : 200);
    }
    if (url === "/api/auth/logout") {
      state.signedIn = false;
      return new Response(null, { status: 204 });
    }
    if (url === "/api/courses" && method === "GET") return json(state.courses);
    if (url === "/api/courses" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { name: string };
      const added = { id: 1, name: body.name, document_count: 0 };
      state.courses.push(added);
      return json(added, 201);
    }
    const courseRoute = url.match(/^\/api\/courses\/(\d+)$/);
    if (courseRoute && method === "DELETE") {
      const id = Number(courseRoute[1]);
      state.courses = state.courses.filter((item) => item.id !== id);
      state.documents = state.documents.filter((item) => item.course_id !== id);
      return new Response(null, { status: 204 });
    }
    const documentRoute = url.match(/^\/api\/documents\/(\d+)$/);
    if (documentRoute && method === "DELETE") {
      state.documents = state.documents.filter((item) => item.id !== Number(documentRoute[1]));
      state.maps = state.maps.map((map) => ({
        ...map, stale: true,
        nodes: map.nodes.map((node) => ({ ...node, citations: [] })),
        edges: map.edges.map((edge) => ({ ...edge, citations: [] })),
      }));
      state.explanation = { ...state.explanation, flags: state.explanation.flags.map((flag) => ({ ...flag, citation: null })) };
      for (const notebook of Object.values(state.notebooks)) {
        notebook.open = notebook.open.map((item) => ({ ...item, citation: null }));
      }
      return new Response(null, { status: 204 });
    }
    const documentsRoute = url.match(/^\/api\/courses\/(\d+)\/documents$/);
    if (documentsRoute && method === "GET") {
      if (state.failDocuments) return json({ detail: "Unavailable" }, 503);
      return json(state.documents.filter((item) => item.course_id === Number(documentsRoute[1])));
    }
    if (documentsRoute && method === "POST") {
      const body = init?.body as FormData;
      state.uploaded.push(body);
      const file = body.get("file") as File;
      if (file.name === state.failUpload) return json({ detail: "This file could not be read." }, 422);
      const added: CourseDocument = {
        ...notes, id: state.documents.length + 10, course_id: Number(documentsRoute[1]),
        filename: file.name, kind: body.get("kind") as CourseDocument["kind"], size_bytes: file.size,
      };
      state.documents.push(added);
      return json(added, 201);
    }
    const passagesRoute = url.match(/^\/api\/courses\/(\d+)\/passages$/);
    if (passagesRoute) {
      return state.expiredPassages ? json({ detail: "Not signed in." }, 401)
        : json(state.documents.some((doc) => doc.course_id === Number(passagesRoute[1])) ? [passage] : []);
    }
    if (url === "/api/passages/p10") return state.documents.some((doc) => doc.id === 10)
      ? json(passage) : json({ detail: "Passage not found." }, 404);
    const mapsRoute = url.match(/^\/api\/courses\/(\d+)\/maps$/);
    if (mapsRoute && method === "GET") return json(state.maps.filter((map) => map.course_id === Number(mapsRoute[1])));
    if (mapsRoute && method === "POST") {
      if (state.failBuild) return json({ detail: "Model unavailable" }, 503);
      const ids: number[] | undefined = init?.body ? JSON.parse(String(init.body)).document_ids : undefined;
      state.builtWith.push(ids);
      const sources = (ids ?? state.documents.filter((doc) => doc.course_id === Number(mapsRoute[1])).map((doc) => doc.id))
        .map((id) => ({ document_id: id, filename: state.documents.find((doc) => doc.id === id)?.filename ?? "", deleted: false }));
      const built = { ...structuredClone(conceptMap), id: Math.max(4, ...state.maps.map((map) => map.id)) + 1, course_id: Number(mapsRoute[1]), sources };
      state.maps = [built, ...state.maps];
      return json(built, 201);
    }
    const mapRoute = url.match(/^\/api\/maps\/(\d+)$/);
    if (mapRoute) {
      const id = Number(mapRoute[1]);
      if (method === "DELETE") {
        state.maps = state.maps.filter((map) => map.id !== id);
        return new Response(null, { status: 204 });
      }
      if (state.failMap) return json({ detail: "Unavailable" }, 503);
      const map = state.maps.find((map) => map.id === id);
      return map ? json(map) : json({ detail: "Map not found." }, 404);
    }
    if (url === `/api/explanations/${explanation.id}`) return state.failExplanation
      ? json({ detail: "Unavailable" }, 503) : json(state.explanation);
    const disputeRoute = url.match(/^\/api\/flags\/(\d+)\/dispute$/);
    if (disputeRoute && method === "POST") {
      const flag = state.explanation.flags.find((item) => item.id === Number(disputeRoute[1]));
      if (!flag) return json({ detail: "Finding not found." }, 404);
      if (!flag.disputed) {
        flag.disputed = true;
        state.explanation.counts[flag.status] -= 1;
        state.explanation.counts.disputed += 1;
        const notebook = state.notebooks[state.explanation.course_id];
        if (notebook) {
          notebook.open = notebook.open.filter((item) => item.node_id !== flag.node_id);
          notebook.open_count = notebook.open.length;
          // This fixture has one saved comparison; excluding its correct flag
          // also removes that concept from the next authoritative progress GET.
          if (flag.status === "correct")
            notebook.correct_count = Math.max(0, notebook.correct_count - 1);
        }
      }
      return state.loseDisputeResponse ? json({ detail: "Unavailable" }, 503) : json(state.explanation);
    }
    if (/^\/api\/maps\/\d+\/explanations$/.test(url) && method === "GET") {
      // Saved comparisons for this map, newest first (only after a compare).
      const mapId = Number(url.split("/")[3]);
      const { text: _text, flags: _flags, unjudged: _unjudged, changed_count: _changed, follow_up: _followUp, ...summary } = state.explanation;
      return json(state.compared.length ? [{ ...summary, map_id: mapId }] : []);
    }
    if (/^\/api\/maps\/\d+\/explanations$/.test(url) && method === "POST") {
      state.compared.push(JSON.parse(String(init?.body)) as { topic: string[]; text: string; follow_up?: { question: string; answer: string } });
      return state.failCompare
        ? json({ detail: "The duck could not reach the AI right now." }, 503)
        : json({ ...state.explanation, map_id: Number(url.split("/")[3]) }, 201);
    }
    const notebookRoute = url.match(
      /^\/api\/courses\/(\d+)\/(notebook|review)$/,
    );
    if (notebookRoute && method === "GET") {
      if (state.failProgress) return json({ detail: "Unavailable" }, 503);
      const id = Number(notebookRoute[1]);
      const notebook = state.notebooks[id] ?? {
        course_id: id,
        open_count: 0,
        fixed_count: 0,
        concept_count: 2,
        correct_count: 0,
        open: [],
        fixed: [],
      };
      const newestMap = state.maps.find((map) => map.course_id === id)?.id;
      // As the backend does: progress is counted on the newest map.
      notebook.concept_count =
        state.maps.find((map) => map.id === newestMap)?.nodes.length ?? 0;
      const eligible = notebook.open.filter(
        (item) => item.map_id === newestMap,
      );
      return notebookRoute[2] === "notebook"
        ? json(notebook)
        : json({
            course_id: id,
            open_count: notebook.open_count,
            skipped_count: notebook.open.length - eligible.length,
            items: eligible.slice(0, 10).map((item) => ({
              ...item,
              quiz_id:
                [...state.quizzes]
                  .reverse()
                  .find(
                    (quiz) =>
                      quiz.map_id === item.map_id &&
                      quiz.node_id === item.node_id &&
                      !state.passedQuizzes.has(quiz.id),
                  )?.id ?? null,
            })),
          });
    }
    const createQuizRoute = url.match(
      /^\/api\/maps\/(\d+)\/nodes\/([^/]+)\/quiz$/,
    );
    if (createQuizRoute && method === "POST") {
      if (state.failQuizGeneration)
        return json({ detail: "Model unavailable" }, 503);
      const quiz: Quiz = {
        id: 12 + state.quizzes.length,
        map_id: Number(createQuizRoute[1]),
        node_id: decodeURIComponent(createQuizRoute[2]),
        created_at: "2026-12-02T10:00:00",
        removed_count: 0,
        questions: [
          {
            position: 0,
            node_id: "n2",
            question: "What does LRU remove?",
            choices: ["Least recently used", "Oldest inserted"],
          },
          {
            position: 1,
            node_id: "n1",
            question: "What does an eviction policy decide?",
            choices: ["Which entry to remove", "Which file to upload"],
          },
        ],
      };
      state.quizzes.push(quiz);
      return json(quiz, 201);
    }
    const quizRoute = url.match(/^\/api\/quizzes\/(\d+)$/);
    if (quizRoute) {
      const quiz = state.quizzes.find(
        (item) => item.id === Number(quizRoute[1]),
      );
      return quiz ? json(quiz) : json({ detail: "Quiz not found" }, 404);
    }
    const attemptRoute = url.match(/^\/api\/quizzes\/(\d+)\/attempts$/);
    if (attemptRoute && method === "POST") {
      const quiz = state.quizzes.find(
        (item) => item.id === Number(attemptRoute[1]),
      );
      if (!quiz) return json({ detail: "Quiz not found" }, 404);
      const { answers } = JSON.parse(String(init?.body)) as {
        answers: number[];
      };
      state.quizAttempts.push({ quizId: quiz.id, answers });
      const results = quiz.questions.map((question, index) => ({
        position: question.position,
        chosen: answers[index],
        correct: answers[index] === 0,
        answer_index: 0,
        explanation:
          index === 0
            ? "LRU uses access recency."
            : "The policy selects the entry to remove.",
        source: {
          passage_id: state.documents.length ? passage.id : null,
          location: state.documents.length ? passage.location : null,
          quote: "Saved grading source quotation.",
        },
      }));
      const score = results.filter((result) => result.correct).length;
      if (score === results.length) state.passedQuizzes.add(quiz.id);
      const id =
        state.maps.find((map) => map.id === quiz.map_id)?.course_id ?? 1;
      const notebook = state.notebooks[id];
      if (notebook) {
        const fixedNodes = quiz.questions
          .filter((_question, index) => results[index].correct)
          .map((question) => question.node_id);
        const newlyFixed = notebook.open.filter(
          (item) =>
            item.map_id === quiz.map_id && fixedNodes.includes(item.node_id),
        );
        notebook.fixed.push(
          ...newlyFixed.map((item) => ({
            map_id: item.map_id,
            node_id: item.node_id,
            label: item.label,
            fixed_at: "2026-12-02T10:05:00",
          })),
        );
        notebook.open = notebook.open.filter(
          (item) => !newlyFixed.includes(item),
        );
        notebook.open_count = notebook.open.length;
        notebook.fixed_count = notebook.fixed.length;
        notebook.correct_count += newlyFixed.length;
      }
      const attempt: QuizAttempt = {
        id: 40 + state.quizAttempts.length,
        score,
        total: results.length,
        passed: score === results.length,
        results,
      };
      return json(attempt, 201);
    }
    if (/^\/api\/maps\/\d+\/follow-up$/.test(url) && method === "POST") {
      state.askedFollowUp += 1;
      return json(state.followUp);
    }
    const hintRoute = url.match(/^\/api\/flags\/(\d+)\/hint$/);
    if (hintRoute && method === "POST") {
      state.hinted.push(Number(hintRoute[1]));
      return json({
        flag_id: Number(hintRoute[1]), nudge: "Think about when items get removed.",
        location: state.documents.length ? "notes.txt" : null, source: "model",
      });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { state, fetchMock };
}

function practiceServer(
  courses: Course[] = [{ ...course, document_count: 1 }],
) {
  const fixture = server({ documents: [notes], courses });
  fixture.state.maps = [structuredClone(conceptMap)];
  fixture.state.explanation.flags[0].status = "missing";
  fixture.state.explanation.counts = {
    correct: 0,
    incorrect: 1,
    missing: 1,
    not_covered: 0,
    disputed: 0,
    unjudged: 0,
  };
  fixture.state.notebooks[1] = {
    course_id: 1,
    open_count: 2,
    fixed_count: 0,
    concept_count: 2,
    correct_count: 0,
    fixed: [],
    open: [
      fixture.state.explanation.flags[1],
      fixture.state.explanation.flags[0],
    ].map((flag) => ({
      map_id: 5,
      node_id: flag.node_id,
      label: flag.label,
      color: flag.status === "incorrect" ? "red" : "gray",
      reason: flag.reason,
      citation: flag.citation,
      student_quote: flag.student_quote,
      explanation_id: 7,
      opened_at: "2026-12-02",
      times_red: flag.status === "incorrect" ? 1 : 0,
      times_gray: flag.status === "missing" ? 1 : 0,
      quiz_misses: 0,
    })),
  };
  return fixture;
}

async function openNotebookPractice(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole("heading", { name: "Upload your class materials" });
  await user.click(screen.getByRole("button", { name: "Notebook" }));
  await user.click(
    (await screen.findAllByRole("button", { name: "Fix this concept" }))[0],
  );
  await user.click(await screen.findByRole("button", { name: "Create quiz" }));
  await screen.findByRole("group", { name: "1. What does LRU remove?" });
}

async function answerPractice(
  user: ReturnType<typeof userEvent.setup>,
  pass = false,
) {
  await user.click(
    screen.getByRole("radio", {
      name: pass ? "Least recently used" : "Oldest inserted",
    }),
  );
  await user.click(
    screen.getByRole("radio", { name: "Which entry to remove" }),
  );
  await user.click(screen.getByRole("button", { name: "Check my answers" }));
  await screen.findByRole("heading", {
    name: `Your result: ${pass ? 2 : 1} / 2`,
  });
  await screen.findByText(
    `Notebook now: ${pass ? 0 : 1} open · ${pass ? 2 : 1} fixed.`,
  );
}

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  // jsdom has no layout. Exercise the real outline for these state checks;
  // canvas geometry, focus appearance, and gestures are checked in a browser.
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(async () => {
  cleanup();
  // Release mock responses even if an assertion fails before the normal release.
  await act(async () => { for (const release of deferredResponses) release(); });
  vi.unstubAllGlobals();
});

describe("Mapping Duck app shell", () => {
  it("reloads a disputed comparison on the remembered second course with GET only and clears identity on logout", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = practiceServer();
    state.courses.push({ ...course, id: 2, name: "Second course", document_count: 1 });
    state.maps = state.maps.map((map) => ({ ...map, course_id: 2 }));
    state.documents = state.documents.map((document) => ({ ...document, course_id: 2 }));
    state.explanation.course_id = 2;
    state.notebooks[2] = { ...state.notebooks[1], course_id: 2 };
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "2");
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    await user.click(await screen.findByRole("button", { name: "Dispute this flag" }));
    await waitFor(() => expect(document.querySelector(".compare-score")).toHaveTextContent("1 skipped · 1 disputed"));
    const key = "mapping-duck-comparisons-v1:1";
    expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual({
      selectedCourseId: 2, comparisons: [{ courseId: 2, explanationId: 7, mapId: 5 }],
    });
    cleanup();
    render(<App />);
    await screen.findByRole("heading", { name: "Compare your explanation" });
    expect(screen.getByRole("combobox", { name: "Course" })).toHaveValue("2");
    expect(document.querySelector(".compare-score")).toHaveTextContent("1 skipped · 1 disputed");
    expect(state.compared).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/dispute"))).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/explanations/7")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("button", { name: "Sign in" });
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("validates a remembered course against the owned course list before restoring its comparison", async () => {
    window.history.replaceState(null, "", "/#compare");
    sessionStorage.setItem("mapping-duck-comparisons-v1:1", JSON.stringify({
      selectedCourseId: 999,
      comparisons: [{ courseId: 999, explanationId: 7, mapId: 5 }],
    }));
    const { fetchMock } = server();
    render(<App />);
    await screen.findByText("No comparison yet");
    expect(screen.getByRole("combobox", { name: "Course" })).toHaveValue("1");
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/explanations/7")).toBe(false);
  });

  it("keeps a quiz and choices through a dispute, refreshes progress, and retries failed GETs from Compare", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = practiceServer();
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    await screen.findByRole("heading", { name: "Compare your explanation" });
    await user.click(screen.getByRole("button", { name: "Get a hint" }));
    await user.click(await screen.findByRole("button", { name: "Show the passage" }));
    await user.click(screen.getByRole("button", { name: "Fix this concept" }));
    await user.click(await screen.findByRole("button", { name: "Create quiz" }));
    await user.click(await screen.findByRole("radio", { name: "Oldest inserted" }));
    await user.click(screen.getByRole("button", { name: "Back to comparison" }));
    state.failProgress = true;
    await user.click(await screen.findByRole("button", { name: "Dispute this flag" }));
    await waitFor(() => expect(document.querySelector(".compare-score")).toHaveTextContent("1 skipped · 1 disputed"));
    expect(await screen.findByText(/Dispute saved. Progress couldn’t be updated/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Fix this concept" })).not.toBeInTheDocument();
    state.failProgress = false;
    await user.click(screen.getByRole("button", { name: "Refresh results" }));
    await screen.findByText("Dispute status refreshed.");
    await user.click(screen.getByRole("button", { name: "Fix" }));
    expect(await screen.findByRole("radio", { name: "Oldest inserted" })).toBeChecked();
    expect(screen.getByText(/original flag is disputed/)).toBeVisible();
    expect(screen.getByText("Notebook now: 1 open · 0 fixed.")).toBeVisible();
    expect(screen.getByText(/No current Notebook status/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Notebook" }));
    expect(await screen.findByText("1 topic to review")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "LRU" })).not.toBeInTheDocument();
    expect(state.quizAttempts).toHaveLength(0);
    expect(state.quizzes).toHaveLength(1);
    expect(state.compared).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/dispute"))).toHaveLength(1);
  });

  it("clears stale header progress after disputing a correct flag and restores fresh counts on retry", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = practiceServer();
    state.explanation.flags[0].status = "correct";
    state.explanation.counts.correct = 1;
    state.explanation.counts.missing = 0;
    state.notebooks[1].correct_count = 1;
    state.notebooks[1].open = state.notebooks[1].open.filter((item) => item.node_id !== "n1");
    state.notebooks[1].open_count = 1;
    render(<App />);
    const header = () => within(screen.getByRole("region", { name: "Growing duck progress" }));
    await screen.findByRole("heading", { name: "Upload your class materials" });
    expect(await header().findByText("1 of 2 concepts correct")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    const findings = await screen.findByRole("list", { name: "Flags" });
    await user.click(within(findings).getByRole("button", { name: "Eviction policy : Correct" }));
    state.failProgress = true;
    await user.click(screen.getByRole("button", { name: "Dispute this flag" }));
    expect(await screen.findByText(/Dispute saved. Progress couldn’t be updated/)).toBeVisible();
    expect(header().queryByText("1 of 2 concepts correct")).not.toBeInTheDocument();
    expect(header().getByRole("progressbar", { name: "Correct concepts" })).toHaveAttribute("value", "0");
    state.failProgress = false;
    await user.click(screen.getByRole("button", { name: "Refresh results" }));
    expect(await header().findByText("0 of 2 concepts correct")).toBeVisible();
    expect(state.notebooks[1].fixed_count).toBe(0);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/dispute"))).toHaveLength(1);
  });

  it("recovers a lost dispute response by GET without a second mutation or comparison", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = practiceServer();
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    await screen.findByRole("heading", { name: "Compare your explanation" });
    state.loseDisputeResponse = true;
    await user.click(screen.getByRole("button", { name: "Dispute this flag" }));
    expect(await screen.findByText(/dispute response was lost/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Refresh results" }));
    expect(await screen.findByText("Dispute status refreshed.")).toBeVisible();
    expect(document.querySelector(".compare-score")).toHaveTextContent("1 skipped · 1 disputed");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/dispute"))).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/explanations/7")).toBe(true);
    expect(state.compared).toHaveLength(1);
    expect(state.hinted).toHaveLength(0);
  });
  it("restores the session and reads the student's documents and cited passages", async () => {
    const user = userEvent.setup();
    const { fetchMock } = server({ documents: [notes] });
    render(<App />);
    expect(await screen.findByText(student.email)).toBeVisible();
    expect(await screen.findByRole("button", { name: "View passages from notes.txt" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "View passages from notes.txt" }));
    expect(await screen.findByText(passage.text)).toBeVisible();
    // The location only: an internal id like p10 reads as a page number.
    expect(screen.getByText("notes.txt", { selector: ".source-location" })).toBeVisible();
    expect(screen.queryByText(/p10/)).not.toBeInTheDocument();
    // Enabled once the course's maps and passages load, which can lag on a busy CI runner.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Build my map" })).toBeEnabled(),
    );
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/passages/p10")).toBe(true);
  });

  it("keeps a failed sign-in recoverable and opens the workspace after a successful retry", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = server({ signedIn: false });
    state.failedLogin = true;
    render(<App />);
    await user.type(await screen.findByLabelText("Email"), student.email);
    await user.type(screen.getByLabelText("Password"), "synthetic-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText("Wrong email or password.")).toBeVisible();
    expect(screen.getByLabelText("Email")).toHaveValue(student.email);
    state.failedLogin = false;
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Upload your class materials" })).toBeVisible();
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/auth/login")).toHaveLength(2);
  });

  it("registers an account, creates a course and uploads a classified source file", async () => {
    const user = userEvent.setup();
    const { state } = server({ signedIn: false, courses: [] });
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Create an account" }));
    await user.type(screen.getByLabelText("Email"), student.email);
    await user.type(screen.getByLabelText("Password"), "synthetic-password");
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    await user.type(await screen.findByLabelText("Course name"), "Intro to Systems");
    await user.click(screen.getByRole("button", { name: "Create course" }));
    const input = await screen.findByLabelText("Choose files");
    await waitFor(() => expect(input).toBeEnabled());
    await user.upload(input, new File([passage.text], "notes.txt", { type: "text/plain" }));
    await user.selectOptions(screen.getByLabelText("Material type for notes.txt"), "syllabus");
    await user.click(screen.getByRole("button", { name: "Upload files" }));
    expect(await screen.findByRole("button", { name: "View passages from notes.txt" })).toBeVisible();
    expect(state.uploaded).toHaveLength(1);
    expect(state.uploaded[0].get("kind")).toBe("syllabus");
    expect(screen.getByRole("combobox", { name: "Course" })).toHaveValue("1");
  });

  it("retains failed files for retry without uploading successful files twice", async () => {
    const user = userEvent.setup();
    const { state } = server();
    state.failUpload = "broken.txt";
    render(<App />);
    const input = await screen.findByLabelText("Choose files");
    await waitFor(() => expect(input).toBeEnabled());
    await user.upload(input, [new File(["First source"], "notes.txt"), new File(["Second source"], "broken.txt")]);
    await user.click(screen.getByRole("button", { name: "Upload files" }));
    expect(await screen.findByText("This file could not be read.")).toBeVisible();
    expect(screen.getByRole("button", { name: "View passages from notes.txt" })).toBeVisible();
    state.failUpload = "";
    await user.click(screen.getByRole("button", { name: "Upload files" }));
    expect(await screen.findByRole("button", { name: "View passages from broken.txt" })).toBeVisible();
    expect(state.uploaded.map((body) => (body.get("file") as File).name)).toEqual(["notes.txt", "broken.txt", "broken.txt"]);
  });

  it.each(["Map", "Go to your map"])("finishes a batch upload after navigating with %s", async (navigation) => {
    const user = userEvent.setup();
    const { state, fetchMock } = server();
    const original = fetchMock.getMockImplementation()!;
    const { response: firstResponse, release: releaseFirst } = deferredResponse();
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/courses/1/documents" && init?.method === "POST"
        && ((init.body as FormData).get("file") as File).name === "first.txt") {
        await firstResponse;
      }
      return original(input, init);
    });
    render(<App />);
    const input = await screen.findByLabelText("Choose files");
    await waitFor(() => expect(input).toBeEnabled());
    await user.upload(input, [new File(["First source"], "first.txt"), new File(["Second source"], "second.txt")]);
    await user.click(screen.getByRole("button", { name: "Upload files" }));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Delete course" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: navigation }));
    expect(screen.getByRole("heading", { name: "Your reference map" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Build my map" })).toBeDisabled();
    await act(async () => { releaseFirst(); });
    await waitFor(() => expect(state.uploaded.map((body) => (body.get("file") as File).name)).toEqual(["first.txt", "second.txt"]));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect(await screen.findByRole("button", { name: "View passages from first.txt" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "View passages from second.txt" })).toBeVisible();
    expect(state.documents).toHaveLength(2);
  });

  it("keeps an upload batch on its original course and retains failures across course switches", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = server({ courses: [course, { id: 2, name: "Biology", document_count: 0 }] });
    state.failUpload = "broken.txt";
    const original = fetchMock.getMockImplementation()!;
    const { response: firstResponse, release: releaseFirst } = deferredResponse();
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/courses/1/documents" && init?.method === "POST"
        && ((init.body as FormData).get("file") as File).name === "notes.txt") {
        await firstResponse;
      }
      return original(input, init);
    });
    render(<App />);
    const input = await screen.findByLabelText("Choose files");
    await waitFor(() => expect(input).toBeEnabled());
    await user.upload(input, [new File(["First source"], "notes.txt"), new File(["Second source"], "broken.txt")]);
    await user.selectOptions(screen.getByLabelText("Material type for broken.txt"), "syllabus");
    await user.click(screen.getByRole("button", { name: "Upload files" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "2");
    await act(async () => { releaseFirst(); });
    await waitFor(() => expect(state.uploaded).toHaveLength(2));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url)).toEqual(["/api/courses/1/documents", "/api/courses/1/documents"]);
    expect(screen.queryByRole("button", { name: "View passages from notes.txt" })).not.toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "1");
    expect(await screen.findByRole("button", { name: "View passages from notes.txt" })).toBeVisible();
    expect(await screen.findByText("This file could not be read.")).toBeVisible();
    expect(screen.getByLabelText("Material type for broken.txt")).toHaveValue("syllabus");
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect(await screen.findByText("This file could not be read.")).toBeVisible();
    state.failUpload = "";
    await user.click(screen.getByRole("button", { name: "Upload files" }));
    expect(await screen.findByRole("button", { name: "View passages from broken.txt" })).toBeVisible();
    expect(state.uploaded.map((body) => (body.get("file") as File).name)).toEqual(["notes.txt", "broken.txt", "broken.txt"]);
    expect(state.documents.map((document) => document.course_id)).toEqual([1, 1]);
  });

  it("keeps an active batch running while retrying the connection", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = server();
    const original = fetchMock.getMockImplementation()!;
    const { response: firstResponse, release: releaseFirst } = deferredResponse();
    let healthChecks = 0;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/health") {
        healthChecks += 1;
        return json({ status: "ok", database: healthChecks === 1 ? "unavailable" : "ok" });
      }
      if (String(input) === "/api/courses/1/documents" && init?.method === "POST"
        && ((init.body as FormData).get("file") as File).name === "first.txt") {
        await firstResponse;
      }
      return original(input, init);
    });
    render(<App />);
    const input = await screen.findByLabelText("Choose files");
    await waitFor(() => expect(input).toBeEnabled());
    await user.upload(input, [new File(["First source"], "first.txt"), new File(["Second source"], "second.txt")]);
    await user.click(screen.getByRole("button", { name: "Upload files" }));
    await user.click(screen.getByRole("button", { name: "Retry connection" }));
    await waitFor(() => expect(healthChecks).toBe(2));
    await act(async () => { releaseFirst(); });
    expect(await screen.findByRole("button", { name: "View passages from first.txt" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "View passages from second.txt" })).toBeVisible();
    expect(state.uploaded.map((body) => (body.get("file") as File).name)).toEqual(["first.txt", "second.txt"]);
  });

  it("preserves selected files and material types across pages and courses before upload", async () => {
    const user = userEvent.setup();
    const { state } = server({ courses: [course, { id: 2, name: "Biology", document_count: 0 }] });
    render(<App />);
    const input = await screen.findByLabelText("Choose files");
    await waitFor(() => expect(input).toBeEnabled());
    await user.upload(input, [new File(["First source"], "first.txt"), new File(["Second source"], "second.txt")]);
    await user.selectOptions(screen.getByLabelText("Material type for first.txt"), "syllabus");
    await user.selectOptions(screen.getByLabelText("Material type for second.txt"), "slides");
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect(await screen.findByLabelText("Material type for first.txt")).toHaveValue("syllabus");
    expect(screen.getByLabelText("Material type for second.txt")).toHaveValue("slides");
    await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "2");
    await waitFor(() => expect(screen.getByLabelText("Choose files")).toBeEnabled());
    expect(screen.queryByLabelText("Material type for first.txt")).not.toBeInTheDocument();
    await user.upload(screen.getByLabelText("Choose files"), new File(["Cells have membranes."], "biology.txt"));
    await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "1");
    expect(await screen.findByLabelText("Material type for first.txt")).toHaveValue("syllabus");
    expect(screen.getByLabelText("Material type for second.txt")).toHaveValue("slides");
    expect(screen.queryByLabelText("Material type for biology.txt")).not.toBeInTheDocument();
    expect(state.uploaded).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole("button", { name: "Upload files" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Upload files" }));
    expect(await screen.findByRole("button", { name: "View passages from second.txt" })).toBeVisible();
    expect(state.uploaded.map((body) => [((body.get("file") as File).name), body.get("kind")])).toEqual([["first.txt", "syllabus"], ["second.txt", "slides"]]);
    expect(state.documents.map((document) => document.course_id)).toEqual([1, 1]);
    await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "2");
    expect(await screen.findByLabelText("Material type for biology.txt")).toHaveValue("notes");
  });

  it("stops a batch on sign-out and ignores its stale response after another account signs in", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = server();
    const original = fetchMock.getMockImplementation()!;
    const nextStudent = { id: 2, email: "another-duck@example.test", role: "student" };
    const { response: firstResponse, release: releaseFirst } = deferredResponse();
    let uploadSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/courses/1/documents" && init?.method === "POST") {
        // The server may have stored the in-flight file before sign-out. Its
        // delayed response must not restore client state in the new session.
        const response = await original(input, init);
        uploadSignal = init.signal;
        await firstResponse;
        return response;
      }
      if (String(input) === "/api/auth/login") {
        state.signedIn = true;
        state.courses = [{ id: 2, name: "Biology", document_count: 0 }];
        state.documents = [];
        return json(nextStudent);
      }
      return original(input, init);
    });
    render(<App />);
    const input = await screen.findByLabelText("Choose files");
    await waitFor(() => expect(input).toBeEnabled());
    await user.upload(input, [new File(["Private first source"], "private-first.txt"), new File(["Private second source"], "private-second.txt")]);
    await user.click(screen.getByRole("button", { name: "Upload files" }));
    expect(state.uploaded).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("button", { name: "Sign in" });
    expect(uploadSignal?.aborted).toBe(true);
    await user.type(screen.getByLabelText("Email"), nextStudent.email);
    await user.type(screen.getByLabelText("Password"), "synthetic-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(nextStudent.email)).toBeVisible();
    await screen.findByText("No materials yet. Add your first file above to get started.");
    await act(async () => { releaseFirst(); });
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/documents") && init?.method === "POST")).toHaveLength(1);
    expect(state.uploaded.map((body) => (body.get("file") as File).name)).toEqual(["private-first.txt"]);
    expect(screen.getByRole("combobox", { name: "Course" })).toHaveValue("2");
    expect(screen.queryByText("private-first.txt")).not.toBeInTheDocument();
    expect(screen.queryByText("private-second.txt")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Upload files" })).not.toBeInTheDocument();
    expect(screen.getByText("No materials yet. Add your first file above to get started.")).toBeVisible();
  });

  it("requires deletion confirmation, selects the remaining course, and clears drafts on sign-out", async () => {
    const user = userEvent.setup();
    const { fetchMock } = server({
      courses: [course, { id: 2, name: "Biology", document_count: 0 }],
      documents: [notes],
    });
    const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE");
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "View passages from notes.txt" }));
    await screen.findByText(passage.text);
    await user.click(screen.getByRole("button", { name: "Delete notes.txt" }));
    expect(deletes()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "View passages from notes.txt" })).toBeVisible();
    expect(deletes()).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Delete notes.txt" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "View passages from notes.txt" })).not.toBeInTheDocument());
    expect(screen.queryByText(passage.text)).not.toBeInTheDocument();
    expect(deletes().map(([url]) => url)).toEqual(["/api/documents/10"]);

    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.type(screen.getByLabelText("Your explanation"), "Private systems draft");
    await user.click(screen.getByRole("button", { name: "Delete course" }));
    expect(deletes()).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Confirm delete course" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Course" })).toHaveValue("2"));
    expect(screen.queryByRole("option", { name: "Intro to Systems" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Your explanation")).toHaveValue("");
    expect(deletes().map(([url]) => url)).toEqual(["/api/documents/10", "/api/courses/1"]);

    await user.type(screen.getByLabelText("Your explanation"), "Private biology draft");
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByRole("button", { name: "Sign in" });
    expect(screen.queryByText(student.email)).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Course" })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url, init]) => url === "/api/auth/logout" && init?.method === "POST")).toHaveLength(1);
    await user.type(screen.getByLabelText("Email"), student.email);
    await user.type(screen.getByLabelText("Password"), "synthetic-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    expect(screen.getByLabelText("Your explanation")).toHaveValue("");
  });

  it("clears private material and draft state when a protected request reports an expired session", async () => {
    const user = userEvent.setup();
    const { state } = server({ documents: [notes] });
    render(<App />);
    await screen.findByRole("button", { name: "View passages from notes.txt" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.type(screen.getByLabelText("Your explanation"), "Private draft about caching");
    await user.click(screen.getByRole("button", { name: "Upload" }));
    state.expiredPassages = true;
    await user.click(await screen.findByRole("button", { name: "View passages from notes.txt" }));
    expect(await screen.findByText("Your session has expired. Sign in again to continue.")).toBeVisible();
    expect(screen.queryByText(student.email)).not.toBeInTheDocument();
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
    state.expiredPassages = false;
    await user.type(screen.getByLabelText("Email"), student.email);
    await user.type(screen.getByLabelText("Password"), "synthetic-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    expect(screen.getByLabelText("Your explanation")).toHaveValue("");
  });

  it("keeps drafts separate by course and exposes honest empty states for every later step", async () => {
    const user = userEvent.setup();
    const { fetchMock } = server({ courses: [course, { id: 2, name: "Biology", document_count: 0 }] });
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.type(screen.getByLabelText("Your explanation"), "Caching keeps useful data nearby.");
    expect(screen.getByRole("button", { name: "Compare with my materials" })).toBeDisabled();
    await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "2");
    expect(screen.getByLabelText("Your explanation")).toHaveValue("");
    await user.type(screen.getByLabelText("Your explanation"), "Cells have membranes.");
    await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "1");
    expect(screen.getByLabelText("Your explanation")).toHaveValue("Caching keeps useful data nearby.");
    await user.click(screen.getByRole("button", { name: "Fix" }));
    expect(screen.getByRole("heading", { name: "Choose a concept to practice" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Add materials" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Fix" })).toHaveAttribute("aria-current", "step");
    await user.click(screen.getByRole("button", { name: "Notebook" }));
    expect(await screen.findByText("Nothing to revisit yet")).toBeVisible();
    expect(screen.getByRole("button", { name: "Notebook" })).toHaveAttribute("aria-current", "step");
    await user.click(screen.getByRole("button", { name: "Compare" }));
    expect(screen.getByText("No comparison yet")).toBeVisible();
    // Nothing was compared: no map exists yet, so the button stayed disabled.
    expect(fetchMock.mock.calls.some(([url]) => /\/explanations|\/quiz/.test(String(url)))).toBe(false);
  });

  it("retries unavailable material loading without pretending the course is empty", async () => {
    const user = userEvent.setup();
    const { state } = server({ documents: [notes] });
    state.failDocuments = true;
    render(<App />);
    expect(await screen.findByText("The server is having trouble. Please try again in a moment.")).toBeVisible();
    expect(screen.queryByText("No materials yet. Add your first file above to get started.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose files" })).toBeDisabled();
    state.failDocuments = false;
    await user.click(screen.getByRole("button", { name: "Reload materials" }));
    expect(await screen.findByRole("button", { name: "View passages from notes.txt" })).toBeVisible();
  });

  it("ignores an old course response that finishes after the student switches courses", async () => {
    const user = userEvent.setup();
    const { fetchMock } = server({ courses: [course, { id: 2, name: "Biology", document_count: 0 }] });
    const original = fetchMock.getMockImplementation()!;
    let resolveOld!: (response: Response) => void;
    fetchMock.mockImplementation((input, init) => String(input) === "/api/courses/1/documents"
      ? new Promise<Response>((resolve) => { resolveOld = resolve; })
      : original(input, init));
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "2");
    await screen.findByText("No materials yet. Add your first file above to get started.");
    await act(async () => { resolveOld(json([notes])); });
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Course" })).toHaveValue("2");
  });

  it("builds a map, compares an explanation and shows each flag with its source", async () => {
    const user = userEvent.setup();
    const { state } = server({ documents: [notes] });
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(await screen.findByRole("button", { name: "Build my map" }));
    await user.click(await screen.findByRole("button", { name: "Build map from 1 file" }));
    await screen.findByRole("button", { name: "Outline" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "Eviction policy" }));
    await user.click(screen.getByRole("checkbox", { name: "LRU" }));
    const compare = screen.getByRole("button", { name: "Compare with my materials" });
    expect(compare).toBeDisabled(); // no explanation yet
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(compare);

    expect(await screen.findByRole("heading", { name: "Compare your explanation" })).toBeVisible();
    expect(state.compared).toEqual([{ topic: ["n1", "n2"], text: explanation.text }]);
    const flags = within(screen.getByRole("list", { name: "Flags" })).getAllByRole("listitem");
    expect(flags[0]).toHaveTextContent("LRU: Contradicts your materials"); // mistakes first
    expect(flags[1]).toHaveTextContent("Eviction policy: Correct");
    // The first mistake is shown until the student picks another finding.
    const note = screen.getByRole("region", { name: "Selected finding" });
    expect(note).toHaveTextContent("Contradicts your materials");
    expect(note).toHaveTextContent("You wrote: “LRU removes the oldest item added”");
    // A red finding hides its answer (reason and passage) until asked.
    expect(note).not.toHaveTextContent("LRU evicts the entry unused for the longest time");
    expect(note).not.toHaveTextContent("your notes say the one unused longest");
    expect(within(note).queryByRole("button", { name: "Show the passage" })).not.toBeInTheDocument();
    await user.click(within(note).getByRole("button", { name: "Get a hint" }));
    expect(await within(note).findByText("Think about when items get removed.")).toBeVisible();
    expect(note).toHaveTextContent("Re-read notes.txt.");
    expect(state.hinted).toEqual([2]);
    expect(note).not.toHaveTextContent("LRU evicts the entry unused for the longest time");
    await user.click(within(note).getByRole("button", { name: "Show the passage" }));
    expect(note).toHaveTextContent("LRU evicts the entry unused for the longest time");
    expect(note).toHaveTextContent("notes.txt");
    await user.click(within(flags[1]).getByRole("button"));
    expect(note).toHaveTextContent("This matches your notes.");
    expect(screen.getByRole("button", { name: "Compare" })).toHaveAttribute("aria-current", "step");

    // The same flags color the map: read-only, no topic checkboxes.
    const overlay = within(screen.getByRole("region", { name: "Your map with this comparison" }));
    await user.click(overlay.getByRole("button", { name: "Outline" }));
    expect(overlay.getByRole("button", { name: "Inspect LRU (Contradicts your materials)" })).toBeVisible();
    expect(overlay.getByRole("button", { name: "Inspect Eviction policy (Correct)" })).toBeVisible();
    expect(overlay.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(overlay.queryByRole("button", { name: "Explain selected concepts" })).not.toBeInTheDocument();
    // Inspecting a colored concept shows its finding in the sidebar.
    await user.click(overlay.getByRole("button", { name: "Inspect LRU (Contradicts your materials)" }));
    expect(screen.getByRole("region", { name: "Selected finding" })).toHaveTextContent(
      "LRU evicts the entry unused for the longest time");
    expect(within(flags[0]).getByRole("button")).toHaveAttribute("aria-pressed", "true");
  });

  it("falls back to the newest saved comparison when a new tab has no remembered explanation", async () => {
    const user = userEvent.setup();
    const { fetchMock } = server({ documents: [notes] });
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(await screen.findByRole("button", { name: "Build my map" }));
    await user.click(await screen.findByRole("button", { name: "Build map from 1 file" }));
    await screen.findByRole("button", { name: "Outline" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    await screen.findByRole("heading", { name: "Compare your explanation" });

    cleanup();
    // A fresh tab has no remembered comparison identity, so discovery must use
    // the saved-comparison list instead of the exact-ID reload path above.
    sessionStorage.removeItem("mapping-duck-comparisons-v1:1");
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Compare your explanation" })).toBeVisible();
    expect(screen.getByText(explanation.text)).toBeInTheDocument();
    expect(screen.queryByText("No comparison yet")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url, init]) =>
      String(url).endsWith("/explanations") && (init?.method ?? "GET") === "GET")).toBe(true);
  });

  it("keeps the explanation when the AI is unavailable", async () => {
    const user = userEvent.setup();
    const { state } = server({ documents: [notes] });
    state.maps = [conceptMap];
    state.failCompare = true;
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/unavailable|try again|could not/i);
    expect(screen.getByLabelText("Your explanation")).toHaveValue(explanation.text);
    expect(screen.getByRole("button", { name: "Explain" })).toHaveAttribute("aria-current", "step");
  });

  it("opens saved versions without a model call, keeps drafts, and confirms map deletion", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = server({ documents: [notes] });
    state.maps = [{ ...structuredClone(conceptMap), id: 6 }, structuredClone(conceptMap)];
    state.failBuild = true;
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Map" }));
    expect(await screen.findByRole("combobox", { name: "Saved map" })).toHaveValue("6");
    await user.selectOptions(screen.getByRole("combobox", { name: "Saved map" }), "5");
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Saved map" }), "6");
    await user.click(screen.getByRole("button", { name: "Explain" }));
    expect(await screen.findByRole("checkbox", { name: "LRU" })).not.toBeChecked();
    expect(screen.getByLabelText("Your explanation")).toHaveValue(explanation.text);
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.click(screen.getByRole("button", { name: "Delete saved map" }));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Confirm delete map" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Saved map" })).toHaveValue("5"));
    expect(state.maps.map((map) => map.id)).toEqual([5]);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });

  it("builds from the chosen files and restores each map's sources", async () => {
    const user = userEvent.setup();
    const slides: CourseDocument = { ...notes, id: 11, filename: "photosynthesis.pptx", file_type: "pptx", kind: "slides" };
    const { state } = server({ documents: [notes, slides] });
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(await screen.findByRole("button", { name: "Build my map" }));
    // Every ready file starts selected; choose only the slides.
    expect(await screen.findByRole("checkbox", { name: "All course materials" })).toBeChecked();
    expect(screen.getByText("2 of 2 files selected")).toBeVisible();
    await user.click(screen.getByRole("checkbox", { name: "notes.txt" }));
    expect(screen.getByRole("checkbox", { name: "All course materials" })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Build map from 1 file" }));
    expect(await screen.findByText(/Built from 1 file:/)).toHaveTextContent("photosynthesis.pptx");
    expect(state.builtWith).toEqual([[11]]);

    // Rebuild starts from this map's files; build a second map from both.
    await user.click(screen.getByRole("button", { name: "Rebuild my map" }));
    expect(await screen.findByRole("checkbox", { name: "photosynthesis.pptx" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "notes.txt" })).not.toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: "All course materials" }));
    await user.click(screen.getByRole("button", { name: "Build map from 2 files" }));
    expect(await screen.findByText(/Built from 2 files:/)).toBeVisible();
    expect(state.builtWith).toEqual([[11], [10, 11]]);

    // After a reload, each saved map shows its own files.
    cleanup();
    render(<App />); // reopens on Map, with the newest map selected
    expect(await screen.findByText(/Built from 2 files:/)).toBeVisible();
    await user.selectOptions(screen.getByRole("combobox", { name: "Saved map" }), "5");
    expect(await screen.findByText(/Built from 1 file:/)).toHaveTextContent("photosynthesis.pptx");
  });

  it("keeps the saved map readable after a failed rebuild", async () => {
    const user = userEvent.setup();
    const { state } = server({ documents: [notes] });
    state.maps = [{ ...structuredClone(conceptMap), stale: true }];
    state.failBuild = true;
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.click(await screen.findByRole("button", { name: "Rebuild my map" }));
    await user.click(await screen.findByRole("button", { name: "Build map from 1 file" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/unavailable|try again|could not/i);
    expect(screen.getByRole("combobox", { name: "Saved map" })).toHaveValue("5");
    expect(screen.getByRole("button", { name: "Outline" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Explain" }));
    expect(await screen.findByRole("checkbox", { name: "LRU" })).toBeEnabled();
  });

  it("caps a topic at 30 concepts and submits the older selected map", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = server({ documents: [notes] });
    const many = { ...structuredClone(conceptMap), node_count: 31, nodes: Array.from({ length: 31 }, (_, index) => ({
      ...conceptMap.nodes[0], id: `n${index + 1}`, label: `Concept ${index + 1}`,
    })) };
    state.maps = [{ ...structuredClone(conceptMap), id: 6 }, many];
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.selectOptions(await screen.findByRole("combobox", { name: "Saved map" }), "5");
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await screen.findByRole("checkbox", { name: "Concept 31" });
    for (let i = 1; i <= 30; i++) await user.click(screen.getByRole("checkbox", { name: `Concept ${i}` }));
    expect(screen.getByRole("checkbox", { name: "Concept 31" })).toBeDisabled();
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    await screen.findByRole("heading", { name: "Compare your explanation" });
    const calls = fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/explanations") && init?.method === "POST");
    expect(calls[0][0]).toBe("/api/maps/5/explanations");
    expect(state.compared[0].topic).toEqual(Array.from({ length: 30 }, (_, index) => `n${index + 1}`));
  });

  it.each(["course switch", "sign-out"])("ignores a delayed comparison after %s", async (action) => {
    const user = userEvent.setup();
    const { state, fetchMock } = server({ documents: [notes], courses: [course, { id: 2, name: "Biology", document_count: 0 }] });
    state.maps = [structuredClone(conceptMap)];
    const original = fetchMock.getMockImplementation()!;
    const { response, release } = deferredResponse();
    let compareSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementation(async (input, init) => {
      const result = await original(input, init);
      if (String(input).endsWith("/explanations") && init?.method === "POST") {
        compareSignal = init.signal;
        await response;
      }
      return result;
    });
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    await waitFor(() => expect(state.compared).toHaveLength(1));
    if (action === "course switch") await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "2");
    else await user.click(screen.getByRole("button", { name: "Sign out" }));
    // Leaving a course keeps the write alive to refresh its progress when it
    // commits; signing out aborts all session-owned work. Neither shows it here.
    expect(compareSignal?.aborted).toBe(action === "sign-out");
    await act(async () => { release(); });
    expect(screen.queryByRole("heading", { name: "Compare your explanation" })).not.toBeInTheDocument();
    if (action === "course switch") {
      expect(screen.getByRole("combobox", { name: "Course" })).toHaveValue("2");
      expect(screen.getByLabelText("Your explanation")).toHaveValue("");
      expect(screen.getByRole("button", { name: "Explain" })).toHaveAttribute("aria-current", "step");
    } else expect(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
  });

  it.each([false, true])("refreshes a comparison committed after leaving Explain without replacing history (switch course: %s)", async (switchCourse) => {
    const user = userEvent.setup();
    const { state, fetchMock } = practiceServer([
      course, { id: 2, name: "Biology", document_count: 0 },
    ]);
    const committedNotebook = structuredClone(state.notebooks[1]);
    state.notebooks[1] = { course_id: 1, open_count: 0, fixed_count: 0, concept_count: 2, correct_count: 0, open: [], fixed: [] };
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    const historical = await screen.findByRole("region", { name: "Selected finding" });
    expect(historical).toHaveTextContent("Contradicts your materials");
    const original = fetchMock.getMockImplementation()!;
    const { response, release } = deferredResponse();
    let pending = false;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/explanations") && init?.method === "POST") {
        pending = true;
        await response;
        // Simulate the server committing after Notebook's first GET completed.
        state.notebooks[1] = committedNotebook;
        return json({ ...explanation, id: 8, flags: [] }, 201);
      }
      return original(input, init);
    });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    await waitFor(() => expect(pending).toBe(true));
    await user.click(screen.getByRole("button", { name: "Notebook" }));
    await screen.findByRole("heading", { name: "Nothing to revisit yet" });

    // Remounting Explain cannot start a duplicate write while one is pending.
    await user.click(screen.getByRole("button", { name: "Explain" }));
    expect(screen.getByRole("button", { name: "Compare with my materials" })).toBeDisabled();
    expect(screen.getByText("Your comparison is still being saved…")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Notebook" }));
    if (switchCourse) {
      await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "2");
      await screen.findByRole("heading", { name: "Nothing to revisit yet" });
    }
    await act(async () => { release(); });
    expect(screen.getByRole("button", { name: "Notebook" })).toHaveAttribute("aria-current", "step");
    if (switchCourse) {
      expect(screen.getByRole("combobox", { name: "Course" })).toHaveValue("2");
      expect(screen.queryByRole("list", { name: "Topics to review" })).not.toBeInTheDocument();
      await user.selectOptions(screen.getByRole("combobox", { name: "Course" }), "1");
    }
    const topics = await screen.findByRole("list", { name: "Topics to review" });
    expect(within(topics).getAllByRole("listitem")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Compare" }));
    expect(await screen.findByRole("region", { name: "Selected finding" })).toHaveTextContent("Contradicts your materials");
    expect(screen.getByRole("region", { name: "Selected finding" })).toHaveTextContent("LRU removes the oldest item added");
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/explanations") && init?.method === "POST")).toHaveLength(2);
  });


  it("refreshes historical comparison evidence after source deletion without running compare again", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = server({ documents: [notes] });
    state.maps = [structuredClone(conceptMap)];
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    const note = await screen.findByRole("region", { name: "Selected finding" });
    expect(note).not.toHaveTextContent(conceptMap.nodes[1].citations[0].quote);
    await user.click(within(note).getByRole("button", { name: "Get a hint" }));
    await user.click(await within(note).findByRole("button", { name: "Show the passage" }));
    expect(note).toHaveTextContent(conceptMap.nodes[1].citations[0].quote);
    await user.click(screen.getByRole("button", { name: "Upload" }));
    await user.click(await screen.findByRole("button", { name: "View passages from notes.txt" }));
    expect(await screen.findByText(passage.text)).toBeVisible();
    state.failExplanation = true;
    await user.click(screen.getByRole("button", { name: "Delete notes.txt" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(state.documents).toHaveLength(0));
    expect(screen.queryByText(passage.text)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Compare" }));
    const retry = await screen.findByRole("button", { name: /retry.*(comparison|evidence)/i });
    expect(screen.queryByText(conceptMap.nodes[1].citations[0].quote, { exact: false })).not.toBeInTheDocument();
    expect(state.compared).toHaveLength(1);
    state.failExplanation = false;
    await user.click(retry);
    const refreshed = await screen.findByRole("region", { name: "Selected finding" });
    if (within(refreshed).queryByRole("button", { name: "Get a hint" })) {
      await user.click(within(refreshed).getByRole("button", { name: "Get a hint" }));
      await user.click(await within(refreshed).findByRole("button", { name: "Show the passage" }));
    }
    expect(refreshed).toHaveTextContent("Source no longer available");
    expect(refreshed).toHaveTextContent("Contradicts your materials");
    expect(refreshed).toHaveTextContent("LRU removes the oldest item added");
    expect(refreshed).not.toHaveTextContent(conceptMap.nodes[1].citations[0].quote);
    expect(state.compared).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/explanations/7").length).toBeGreaterThanOrEqual(2);
    await user.click(screen.getByRole("button", { name: "Explain" }));
    expect(screen.getByLabelText("Your explanation")).toHaveValue(explanation.text);
    await user.click(screen.getByRole("button", { name: "Upload" }));
    expect(screen.queryByText(passage.text)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "View passages from notes.txt" })).not.toBeInTheDocument();
  });


  it.each([false, true])("distinguishes no materials from no map (materials: %s)", async (hasMaterials) => {
    const user = userEvent.setup();
    server({ documents: hasMaterials ? [notes] : [] });
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Map" }));
    expect(await screen.findByRole("heading", { name: hasMaterials ? "Your materials are ready" : "Start with your materials" })).toBeVisible();
    const build = screen.getByRole("button", { name: "Build my map" });
    if (hasMaterials) expect(build).toBeEnabled();
    else expect(build).toBeDisabled();
  });

  it("requires an explicit saved-map deletion to make room at the 20-map cap", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = server({ documents: [notes] });
    state.maps = Array.from({ length: 20 }, (_, index) => ({ ...structuredClone(conceptMap), id: 25 - index }));
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Map" }));
    await screen.findByRole("combobox", { name: "Saved map" });
    expect(screen.getByRole("button", { name: "Rebuild my map" })).toBeDisabled();
    expect(screen.getByText(/20 saved maps/)).toBeVisible();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Delete saved map" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete map" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Rebuild my map" })).toBeEnabled());
    expect(state.maps).toHaveLength(19);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });


  it("hands the Outline topic to Explain without coupling inspection to topic membership", async () => {
    const user = userEvent.setup();
    const { state } = server({ documents: [notes] });
    state.maps = [structuredClone(conceptMap)];
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.click(await screen.findByRole("button", { name: "Outline" }));
    await user.click(screen.getByRole("button", { name: "Inspect LRU" }));
    expect(screen.getByRole("checkbox", { name: "Include LRU in explanation" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Explain selected concepts" })).toBeDisabled();
    expect(screen.getByText(conceptMap.nodes[1].summary)).toBeVisible();
    await user.click(screen.getByRole("checkbox", { name: "Include LRU in explanation" }));
    await user.click(screen.getByRole("button", { name: "Explain selected concepts" }));
    expect(await screen.findByRole("checkbox", { name: "LRU" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Eviction policy" })).not.toBeChecked();
    expect(screen.getByText(/Using saved map #5/)).toBeVisible();
    expect(screen.queryByText(conceptMap.nodes[1].summary)).not.toBeInTheDocument();
    expect(screen.queryByText(conceptMap.nodes[1].citations[0].quote, { exact: false })).not.toBeInTheDocument();
  });

  it("evicts cached map and full-passage quotes on source deletion, including failed refreshes", async () => {
    const user = userEvent.setup();
    const { state } = server({ documents: [notes] });
    state.maps = [structuredClone(conceptMap)];
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.click(await screen.findByRole("button", { name: "Outline" }));
    await user.click(screen.getByRole("button", { name: "Inspect LRU" }));
    await user.click(screen.getByRole("button", { name: "Read full passage 1" }));
    expect(await screen.findByText(passage.text)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Upload" }));
    state.failMap = true;
    await user.click(await screen.findByRole("button", { name: "Delete notes.txt" }));
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(state.documents).toHaveLength(0));
    await user.click(screen.getByRole("button", { name: "Map" }));
    await screen.findByRole("button", { name: "Retry map loading" });
    expect(screen.queryByText(passage.text)).not.toBeInTheDocument();
    expect(screen.queryByText(conceptMap.nodes[1].citations[0].quote, { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Outline" })).not.toBeInTheDocument();
    state.failMap = false;
    await user.click(screen.getByRole("button", { name: "Retry map loading" }));
    await user.click(await screen.findByRole("button", { name: "Outline" }));
    await user.click(screen.getByRole("button", { name: "Inspect LRU" }));
    expect(screen.getByText(/^Source no longer available/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Read full passage 1" })).not.toBeInTheDocument();
    expect(screen.queryByText(passage.text)).not.toBeInTheDocument();
    expect(screen.getByText("Files changed", { exact: true })).toBeVisible();
  });


  it("lets the duck ask one question first, and sends the answer with the explanation", async () => {
    const user = userEvent.setup();
    const { state } = server({ documents: [notes] });
    state.maps = [conceptMap];
    state.followUp = {
      question: "Oldest by when it was added, or by when it was last used?", node_id: "n2", label: "LRU",
    };
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));

    const asks = await screen.findByRole("region", { name: "The duck asks" });
    expect(within(asks).getByText(state.followUp.question!)).toBeVisible();
    expect(within(asks).getByText("About LRU")).toBeVisible();
    expect(state.compared).toEqual([]); // nothing compared yet
    const send = within(asks).getByRole("button", { name: "Answer and compare" });
    expect(send).toBeDisabled();
    await user.type(within(asks).getByLabelText("Your answer"), "By when it was added.");
    await user.click(send);

    expect(await screen.findByRole("heading", { name: "Compare your explanation" })).toBeVisible();
    expect(state.compared).toEqual([{
      topic: ["n2"], text: explanation.text,
      follow_up: { question: state.followUp.question, answer: "By when it was added." },
    }]);
  });

  it("can skip the duck's question, and asks again after the draft changes", async () => {
    const user = userEvent.setup();
    const { state } = server({ documents: [notes] });
    state.maps = [conceptMap];
    state.followUp = { question: "Which one do you mean, the first or the last?", node_id: "n2", label: "LRU" };
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    await screen.findByRole("region", { name: "The duck asks" });

    // Editing the draft drops the question: it was about the old text.
    await user.type(screen.getByLabelText("Your explanation"), " More.");
    expect(screen.queryByRole("region", { name: "The duck asks" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    expect(state.askedFollowUp).toBe(2);
    await user.click(await screen.findByRole("button", { name: "Skip the question" }));
    expect(await screen.findByRole("heading", { name: "Compare your explanation" })).toBeVisible();
    expect(state.compared).toEqual([{ topic: ["n2"], text: `${explanation.text} More.` }]);
  });

  it("keeps green findings open and lets a failed hint still reveal the passage", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = server({ documents: [notes] });
    state.maps = [structuredClone(conceptMap)];
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => String(input).endsWith("/hint")
      ? Promise.resolve(json({ detail: "Unavailable" }, 503))
      : original(input, init));
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(screen.getByLabelText("Your explanation"), explanation.text);
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    const flags = within(await screen.findByRole("list", { name: "Flags" })).getAllByRole("listitem");
    const note = screen.getByRole("region", { name: "Selected finding" });
    await user.click(within(note).getByRole("button", { name: "Get a hint" }));
    expect(await within(note).findByRole("alert")).toBeVisible();
    await user.click(within(note).getByRole("button", { name: "Show the passage" }));
    expect(note).toHaveTextContent("LRU evicts the entry unused for the longest time");
    // A green finding never hides its passage and offers no hint.
    await user.click(within(flags[1]).getByRole("button"));
    expect(note).toHaveTextContent("This matches your notes.");
    expect(within(note).queryByRole("button", { name: "Get a hint" })).not.toBeInTheDocument();
  });

  it("fixes a historical comparison on its exact map, refreshes partial progress, and preserves every historical field and overlay", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = practiceServer();
    state.maps[0].nodes.push({
      ...conceptMap.nodes[0],
      id: "n3",
      label: "Unjudged concept",
    });
    state.maps[0].node_count = 3;
    state.explanation.unjudged = ["n3"];
    state.explanation.counts.unjudged = 1;
    state.maps.unshift({
      ...structuredClone(conceptMap),
      id: 6,
      nodes: conceptMap.nodes.map((node) => ({
        ...node,
        label: `Other ${node.label}`,
      })),
    });
    const history = structuredClone(state.explanation);
    render(<App />);
    await screen.findByRole("heading", { name: "Upload your class materials" });
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.selectOptions(
      await screen.findByRole("combobox", { name: "Saved map" }),
      "5",
    );
    await user.click(screen.getByRole("button", { name: "Explain" }));
    await user.click(await screen.findByRole("checkbox", { name: "LRU" }));
    await user.type(
      screen.getByLabelText("Your explanation"),
      explanation.text,
    );
    await user.click(
      screen.getByRole("button", { name: "Compare with my materials" }),
    );
    await screen.findByRole("heading", { name: "Compare your explanation" });
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Saved map" }),
      "6",
    );
    await user.click(screen.getByRole("button", { name: "Compare" }));
    expect(screen.getByText(/checked against map #5/)).toBeVisible();
    const finding = screen.getByRole("region", { name: "Selected finding" });
    expect(
      within(finding).getByRole("button", { name: "Fix this concept" }),
    ).toBeVisible();
    await user.click(
      within(finding).getByRole("button", { name: "Get a hint" }),
    );
    await user.click(
      await within(finding).findByRole("button", { name: "Show the passage" }),
    );
    await user.click(
      within(finding).getByRole("button", { name: "Fix this concept" }),
    );
    expect(screen.getByText(/^Map #5$/)).toBeVisible();
    await user.click(
      await screen.findByRole("button", { name: "Create quiz" }),
    );
    await screen.findByRole("radio", { name: "Oldest inserted" });
    await answerPractice(user);
    expect(state.quizAttempts).toEqual([{ quizId: 12, answers: [1, 0] }]);
    expect(
      fetchMock.mock.calls
        .filter(
          ([url, init]) =>
            String(url).endsWith("/quiz") && init?.method === "POST",
        )
        .map(([url]) => url),
    ).toEqual(["/api/maps/5/nodes/n2/quiz"]);
    await user.click(
      screen.getByRole("button", { name: "Back to comparison" }),
    );
    expect(
      await screen.findByText("Saved explanation #7 · Map #5"),
    ).toBeVisible();
    expect(screen.getByText("1 wrong · 1 skipped")).toBeVisible();
    expect(
      screen.getByText(/could not check 1 concept this time/),
    ).toBeVisible();
    expect(screen.getByText(explanation.text)).toBeInTheDocument();
    expect(state.explanation).toEqual(history);
    await user.click(screen.getByRole("button", { name: "Map" }));
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Saved map" }),
      "5",
    );
    await user.click(screen.getByRole("button", { name: "Compare" }));
    const overlay = within(
      await screen.findByRole("region", {
        name: "Your map with this comparison",
      }),
    );
    await user.click(overlay.getByRole("button", { name: "Outline" }));
    expect(
      overlay.getByRole("button", { name: "Inspect LRU (Contradicts your materials)" }),
    ).toBeVisible();
    expect(
      overlay.getByRole("button", {
        name: "Inspect Eviction policy (Skipped)",
      }),
    ).toBeVisible();
    expect(
      overlay.getByRole("button", { name: /Inspect Unjudged concept/ }),
    ).toHaveTextContent("Unjudged concept");
    await user.click(screen.getByRole("button", { name: "Notebook" }));
    expect(await screen.findByText("1 topic to review")).toBeVisible();
    expect(screen.getByText("Fixed since (1 concept)")).toBeVisible();
    expect(
      within(
        screen.getByRole("list", { name: "Topics to review" }),
      ).getAllByRole("listitem"),
    ).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Fix" }));
    await user.click(screen.getByRole("button", { name: "Retake" }));
    await answerPractice(user, true);
    await user.click(
      screen.getByRole("button", { name: "Back to comparison" }),
    );
    expect(
      await screen.findByText("Saved explanation #7 · Map #5"),
    ).toBeVisible();
    expect(screen.getByText("1 wrong · 1 skipped")).toBeVisible();
    expect(
      screen.getByText(/could not check 1 concept this time/),
    ).toBeVisible();
    expect(screen.getByText(explanation.text)).toBeInTheDocument();
    const passedOverlay = within(
      screen.getByRole("region", { name: "Your map with this comparison" }),
    );
    await user.click(passedOverlay.getByRole("button", { name: "Outline" }));
    expect(
      passedOverlay.getByRole("button", { name: "Inspect LRU (Contradicts your materials)" }),
    ).toBeVisible();
    expect(
      passedOverlay.getByRole("button", {
        name: "Inspect Eviction policy (Skipped)",
      }),
    ).toBeVisible();
    expect(state.explanation).toEqual(history);
    expect(state.quizzes).toHaveLength(1);
    expect(state.quizAttempts).toHaveLength(2);
    expect(state.compared).toHaveLength(1);
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes("recheck")),
    ).toBe(false);
  });

  it("recovers a saved weak-topic quiz after reload, passes with the model unavailable, and explicitly finishes the refreshed review", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = practiceServer();
    render(<App />);
    await openNotebookPractice(user);
    await answerPractice(user);
    await user.click(screen.getByRole("button", { name: "Back to notebook" }));
    expect(await screen.findByText("1 topic to review")).toBeVisible();
    expect(screen.getByText("Saved quiz ready")).toBeVisible();
    cleanup();
    state.failQuizGeneration = true;
    render(<App />);
    await user.click(
      await screen.findByRole("button", { name: "Start weak topic review" }),
    );
    await screen.findByRole("radio", { name: "Least recently used" });
    expect(
      fetchMock.mock.calls.filter(([url]) => url === "/api/quizzes/12"),
    ).toHaveLength(1);
    expect(screen.getByText(/Saved quiz ·/)).toBeVisible();
    await answerPractice(user, true);
    expect(
      screen.getByText("This concept is fixed in your current notebook."),
    ).toBeVisible();
    expect(
      screen.queryByText(/This review session is complete/),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next topic" }));
    expect(
      await screen.findByText(/This review session is complete/),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Back to notebook" }));
    expect(await screen.findByText("Nothing left to revisit")).toBeVisible();
    expect(state.quizzes).toHaveLength(1);
    expect(state.quizAttempts.map((item) => item.answers)).toEqual([
      [1, 0],
      [0, 0],
    ]);
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith("/quiz") && init?.method === "POST",
      ),
    ).toHaveLength(1);
  });

  it("counts correct concepts out of the whole map in the header duck, on every step and after reload", async () => {
    const user = userEvent.setup();
    const { state } = practiceServer();
    // A concept that was never wrong still counts toward the total.
    state.maps[0].nodes.push({
      ...conceptMap.nodes[0],
      id: "n3",
      label: "Never flagged",
    });
    state.maps[0].node_count = 3;
    render(<App />);
    const header = () =>
      within(screen.getByRole("region", { name: "Growing duck progress" }));
    await screen.findByRole("heading", { name: "Upload your class materials" });
    expect(await header().findByText("0 of 3 concepts correct")).toBeVisible();
    await openNotebookPractice(user);
    // One answer right makes that one concept correct.
    await answerPractice(user);
    expect(await header().findByText("1 of 3 concepts correct")).toBeVisible();
    expect(header().getByText("Young Duck")).toBeVisible();
    const bar = header().getByRole("progressbar", { name: "Correct concepts" });
    expect(bar).toHaveAttribute("value", "1");
    expect(bar).toHaveAttribute("max", "3");
    await user.click(screen.getByRole("button", { name: "Back to notebook" }));
    expect(await screen.findByText("Fixed since (1 concept)")).toBeVisible();
    cleanup();
    render(<App />);
    await screen.findByRole("button", { name: "Sign out" });
    expect(await header().findByText("1 of 3 concepts correct")).toBeVisible();
    // Passing the retake makes the other flagged concept correct too.
    await user.click(screen.getByRole("button", { name: "Notebook" }));
    await user.click(
      await screen.findByRole("button", { name: "Start weak topic review" }),
    );
    await screen.findByRole("radio", { name: "Least recently used" });
    await answerPractice(user, true);
    expect(await header().findByText("2 of 3 concepts correct")).toBeVisible();
    expect(state.notebooks[1].correct_count).toBe(2);
  });

  it("evicts cached Fix context, full passages and grading sources after inactive-screen document deletion while preserving the saved score", async () => {
    const user = userEvent.setup();
    const { state, fetchMock } = practiceServer();
    render(<App />);
    await openNotebookPractice(user);
    await answerPractice(user);
    const feedback = within(
      screen.getByRole("region", { name: "Saved quiz feedback" }),
    );
    expect(
      feedback.getAllByText("“Saved grading source quotation.”"),
    ).toHaveLength(2);
    await user.click(
      feedback.getAllByRole("button", { name: "Read full passage" })[0],
    );
    expect(await screen.findByText(passage.text)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Upload" }));
    state.failMap = true;
    await user.click(
      await screen.findByRole("button", { name: "Delete notes.txt" }),
    );
    await user.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(state.documents).toHaveLength(0));
    await user.click(screen.getByRole("button", { name: "Fix" }));
    expect(
      await screen.findByRole("heading", { name: "Your result: 1 / 2" }),
    ).toBeVisible();
    await screen.findByRole("button", { name: "Retry reference sources" });
    expect(screen.queryByText(passage.text)).not.toBeInTheDocument();
    expect(
      screen.queryByText("“Saved grading source quotation.”"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(conceptMap.nodes[1].citations[0].quote, {
        exact: false,
      }),
    ).not.toBeInTheDocument();
    state.failMap = false;
    await user.click(
      screen.getByRole("button", { name: "Retry reference sources" }),
    );
    expect(
      await screen.findByText(/No reference passages are available/),
    ).toBeVisible();
    expect(
      screen.getAllByText(/^Source unavailable\.$/),
    ).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Back to notebook" }));
    expect(
      await screen.findByText(/Source file deleted/),
    ).toBeVisible();
    expect(state.quizAttempts).toHaveLength(1);
    expect(state.quizzes).toHaveLength(1);
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(2);
  });

  it.each(["course switch", "sign-out"])(
    "keeps a delayed Fix generation scoped to its course after %s",
    async (action) => {
      const user = userEvent.setup();
      const { state, fetchMock } = practiceServer([
        { ...course, document_count: 1 },
        { id: 2, name: "Biology", document_count: 0 },
      ]);
      const original = fetchMock.getMockImplementation()!;
      const { response, release } = deferredResponse();
      let generationSignal: AbortSignal | null | undefined;
      fetchMock.mockImplementation(async (input, init) => {
        const result = await original(input, init);
        if (String(input).endsWith("/quiz") && init?.method === "POST") {
          generationSignal = init.signal;
          await response;
        }
        return result;
      });
      render(<App />);
      await screen.findByRole("heading", {
        name: "Upload your class materials",
      });
      await user.click(screen.getByRole("button", { name: "Notebook" }));
      await user.click(
        (await screen.findAllByRole("button", { name: "Fix this concept" }))[0],
      );
      await user.click(
        await screen.findByRole("button", { name: "Create quiz" }),
      );
      await waitFor(() => expect(state.quizzes).toHaveLength(1));
      if (action === "course switch")
        await user.selectOptions(
          screen.getByRole("combobox", { name: "Course" }),
          "2",
        );
      else {
        await user.click(screen.getByRole("button", { name: "Sign out" }));
        await screen.findByRole("button", { name: "Sign in" });
        expect(generationSignal?.aborted).toBe(true);
      }
      await act(async () => {
        release();
      });
      expect(
        screen.queryByRole("radio", { name: "Least recently used" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/Saved quiz ·/)).not.toBeInTheDocument();
      if (action === "course switch") {
        expect(screen.getByRole("combobox", { name: "Course" })).toHaveValue(
          "2",
        );
        expect(
          screen.getByRole("heading", { name: "Choose a concept to practice" }),
        ).toBeVisible();
        await user.selectOptions(
          screen.getByRole("combobox", { name: "Course" }),
          "1",
        );
        await user.click(
          await screen.findByRole("radio", { name: "Oldest inserted" }),
        );
        await user.selectOptions(
          screen.getByRole("combobox", { name: "Course" }),
          "2",
        );
        expect(screen.queryByRole("radio")).not.toBeInTheDocument();
        await user.selectOptions(
          screen.getByRole("combobox", { name: "Course" }),
          "1",
        );
        expect(
          await screen.findByRole("radio", { name: "Oldest inserted" }),
        ).toBeChecked();
      } else {
        await user.type(screen.getByLabelText("Email"), student.email);
        await user.type(
          screen.getByLabelText("Password"),
          "synthetic-password",
        );
        await user.click(screen.getByRole("button", { name: "Sign in" }));
        await screen.findByRole("heading", {
          name: "Upload your class materials",
        });
        await user.click(screen.getByRole("button", { name: "Fix" }));
        expect(
          screen.getByRole("heading", { name: "Choose a concept to practice" }),
        ).toBeVisible();
        expect(screen.queryByRole("radio")).not.toBeInTheDocument();
      }
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) =>
            String(url).endsWith("/quiz") && init?.method === "POST",
        ),
      ).toHaveLength(1);
      expect(state.quizAttempts).toHaveLength(0);
    },
  );
});
