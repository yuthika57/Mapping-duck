/** Synthetic-browser Fix acceptance/fault fixtures. Real API/storage smoke is separate.
 * FIX_UI_BASE_URL (default http://127.0.0.1:5187), FIX_UI_BROWSER_OUTPUT,
 * PLAYWRIGHT_MODULE and CHROME_EXECUTABLE configure the external browser toolchain.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
const moduleName = process.env.PLAYWRIGHT_MODULE ?? "playwright";
const { chromium } = await import(
  isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName
);
const baseURL = process.env.FIX_UI_BASE_URL ?? "http://127.0.0.1:5187";
const output =
  process.env.FIX_UI_BROWSER_OUTPUT ??
  "/private/tmp/mappingduck-fix-ui-browser";
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_EXECUTABLE
    ? { executablePath: process.env.CHROME_EXECUTABLE }
    : {}),
});
const checks = [];
const pages = [];
const time = "2026-12-02T10:00:00Z";
const quote =
  "A cache stores frequently used data; LRU evicts the least recently used entry.";
const citation = { passage_id: "p1", location: "synthetic-notes.txt", quote };
const passage = {
  id: "p1",
  document_id: 1,
  unit: null,
  location: citation.location,
  text: `${quote} This is the complete synthetic passage.`,
};
const label = (i) =>
  i === 0 ? "LRU and cache replacement" : `Neighbor concept ${i}`;
const longText =
  " Explain how the source supports this choice across repeated cache accesses, including the consequences for neighboring concepts.".repeat(
    3,
  );
function makeMap(id = 5, count = 12, courseId = 1) {
  return {
    id,
    course_id: courseId,
    created_at: time,
    node_count: count,
    edge_count: count - 1,
    stale: false,
    removed_count: 0,
    nodes: Array.from({ length: count }, (_, i) => ({
      id: `n${i}`,
      label: label(i),
      summary: "A synthetic source-backed concept.",
      confidence: 1,
      check_this: false,
      citations: [citation],
    })),
    edges: Array.from({ length: count - 1 }, (_, i) => ({
      source: "n0",
      target: `n${i + 1}`,
      relation: "relates to",
      confidence: 1,
      citations: [citation],
    })),
  };
}
function makeQuiz(id, mapId, nodeId, long = false) {
  const neighbor = nodeId === "n0" ? "n1" : "n0";
  return {
    id,
    map_id: mapId,
    node_id: nodeId,
    created_at: time,
    removed_count: 1,
    questions: [
      {
        position: 1,
        node_id: neighbor,
        question: `What does ${neighbor} contribute?${long ? longText : ""}`,
        choices: [
          "It discards every copy.",
          `It supports reuse.${long ? longText : ""}`,
          "It has no relation.",
        ],
      },
      {
        position: 0,
        node_id: nodeId,
        question: `How does ${nodeId} work?${long ? longText : ""}`,
        choices: [
          `It uses recent accesses.${long ? longText : ""}`,
          "It always removes the oldest addition.",
        ],
      },
    ],
  };
}
async function scenario(options = {}) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const page = await context.newPage();
  pages.push(page);
  page.setDefaultTimeout(12000);
  const state = {
    courses: [
      { id: 1, name: "Synthetic systems", document_count: 1 },
      { id: 2, name: "Other course", document_count: 0 },
    ],
    maps: [makeMap()],
    open: new Set(
      Array.from({ length: options.topics ?? 3 }, (_, i) => `n${i}`),
    ),
    fixed: new Set(),
    quizzes: new Map(),
    nextQuiz: 20,
    generates: 0,
    attempts: 0,
    compares: 0,
    nextExplanationId: 7,
    explanations: new Map(),
    notebookOrigins: new Map(),
    comparisonOpens: null,
    gets: [],
    status: 0,
    failProgress: false,
    lostGeneration: false,
    lostAttempt: false,
    deleted: false,
    hold: "",
    pending: {},
    signedIn: true,
    long: !!options.long,
    errors: [],
    ...options,
  };
  if (options.saved) {
    const quiz = makeQuiz(19, 5, "n0", state.long);
    state.quizzes.set(19, quiz);
  }
  const reply = async (route, body, status = 200) =>
    route
      .fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      })
      .catch(() => {});
  const snapshotMap = (map) =>
    state.deleted
      ? {
          ...map,
          stale: true,
          nodes: map.nodes.map((node) => ({ ...node, citations: [] })),
          edges: map.edges.map((edge) => ({ ...edge, citations: [] })),
        }
      : map;
  const newest = () => state.maps[0]?.id ?? 5;
  const openItem = (id, mapId = newest()) => ({
    map_id: mapId,
    node_id: id,
    label: label(Number(id.slice(1))),
    color: "red",
    reason: "The earlier explanation confused insertion time with recent use.",
    citation: state.deleted ? null : citation,
    student_quote: "I remove the oldest addition.",
    explanation_id: state.notebookOrigins.get(id) ?? 7,
    opened_at: time,
    times_red: 2,
    times_gray: 0,
    quiz_misses: 0,
  });
  const notebook = (courseId) => ({
    course_id: courseId,
    open_count: courseId === 1 ? state.open.size : 0,
    fixed_count: courseId === 1 ? state.fixed.size : 0,
    open: courseId === 1 ? [...state.open].map((id) => openItem(id)) : [],
    fixed:
      courseId === 1
        ? [...state.fixed].map((id) => ({
            map_id: newest(),
            node_id: id,
            label: label(Number(id.slice(1))),
            fixed_at: time,
          }))
        : [],
  });
  const review = (courseId) => ({
    course_id: courseId,
    open_count: courseId === 1 ? state.open.size : 0,
    skipped_count: 0,
    items:
      courseId === 1
        ? [...state.open].slice(0, 10).map((id) => ({
            ...openItem(id),
            quiz_id:
              [...state.quizzes.values()]
                .reverse()
                .find((q) => q.map_id === newest() && q.node_id === id)?.id ??
              null,
          }))
        : [],
  });
  const explanation = () => ({
    id: 7,
    map_id: 5,
    course_id: 1,
    topic: ["n0", "n1"],
    created_at: time,
    counts: {
      correct: 0,
      incorrect: 1,
      missing: 1,
      not_covered: 0,
      unjudged: 0,
    },
    text: "I remove the oldest addition rather than tracking recent accesses.",
    unjudged: [],
    changed_count: 0,
    flags: [0, 1].map((i) => ({
      id: i + 1,
      node_id: `n${i}`,
      label: label(i),
      status: i ? "missing" : "incorrect",
      reason: openItem(`n${i}`).reason,
      citation: state.deleted ? null : citation,
      student_quote: null,
      confidence: 1,
      disputed: false,
    })),
  });
  async function hold(kind) {
    if (state.hold === kind) {
      state.hold = "";
      await new Promise((resolve) => {
        state.pending[kind] = resolve;
      });
    }
  }
  state.release = (kind) => {
    state.pending[kind]?.();
    delete state.pending[kind];
  };
  page.on("pageerror", (error) => state.errors.push(error.message));
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname,
      method = route.request().method();
    if (method === "GET") state.gets.push(path);
    if (path === "/api/health")
      return reply(route, { status: "ok", database: "ok" });
    if (path === "/api/auth/me")
      return reply(route, {
        id: 999,
        email: "synthetic-fix@example.test",
        role: "student",
      });
    if (path === "/api/auth/logout") {
      state.signedIn = false;
      return route.fulfill({ status: 204 });
    }
    if (path === "/api/courses") return reply(route, state.courses);
    const cr = path.match(/^\/api\/courses\/(\d+)$/);
    if (cr && method === "DELETE") {
      state.courses = state.courses.filter((c) => c.id !== Number(cr[1]));
      return route.fulfill({ status: 204 });
    }
    const courseId = Number(path.match(/\/courses\/(\d+)/)?.[1] ?? 1);
    if (path.endsWith("/notebook"))
      return reply(
        route,
        state.failProgress ? {} : notebook(courseId),
        state.failProgress ? 503 : 200,
      );
    if (path.endsWith("/review"))
      return reply(
        route,
        state.failProgress ? {} : review(courseId),
        state.failProgress ? 503 : 200,
      );
    if (path.endsWith("/documents"))
      return reply(
        route,
        state.deleted || courseId === 2
          ? []
          : [
              {
                id: 1,
                course_id: 1,
                filename: "synthetic-notes.txt",
                file_type: "txt",
                kind: "notes",
                size_bytes: 200,
                unit_count: 1,
                passage_count: 1,
              },
            ],
      );
    if (path === "/api/documents/1" && method === "DELETE") {
      state.deleted = true;
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/passages"))
      return reply(route, state.deleted || courseId === 2 ? [] : [passage]);
    if (path === "/api/passages/p1") {
      const body = state.deleted ? {} : passage;
      const status = state.deleted ? 404 : 200;
      await hold("passage");
      return reply(route, body, status);
    }
    if (/\/courses\/\d+\/maps$/.test(path)) {
      if (method === "POST") {
        const map = makeMap(newest() + 1);
        state.maps.unshift(map);
        return reply(route, map, 201);
      }
      return reply(route, courseId === 1 ? state.maps.map(snapshotMap) : []);
    }
    const mr = path.match(/^\/api\/maps\/(\d+)$/);
    if (mr) {
      if (method === "DELETE") {
        state.maps = state.maps.filter((map) => map.id !== Number(mr[1]));
        return route.fulfill({ status: 204 });
      }
      const map = state.maps.find((map) => map.id === Number(mr[1]));
      const snapshot = map && snapshotMap(map);
      await hold("map");
      return reply(route, snapshot ?? {}, map ? 200 : 404);
    }
    if (path.endsWith("/follow-up"))
      return reply(route, { question: null, node_id: null, label: null });
    if (path.endsWith("/explanations")) {
      state.compares++;
      const saved = {
        ...explanation(),
        id: state.nextExplanationId++,
        text: route.request().postDataJSON().text,
      };
      await hold("comparison");
      state.explanations.set(saved.id, saved);
      if (state.comparisonOpens) {
        state.open.add(state.comparisonOpens);
        state.fixed.delete(state.comparisonOpens);
        state.notebookOrigins.set(state.comparisonOpens, saved.id);
      }
      return reply(route, saved, 201);
    }
    const explanationRead = path.match(/^\/api\/explanations\/(\d+)$/);
    if (explanationRead) {
      const saved =
        state.explanations.get(Number(explanationRead[1])) ?? explanation();
      return reply(
        route,
        state.deleted
          ? {
              ...saved,
              flags: saved.flags.map((flag) => ({ ...flag, citation: null })),
            }
          : saved,
      );
    }
    if (/\/flags\/\d+\/hint$/.test(path))
      return reply(route, {
        flag_id: 1,
        nudge: "Think about recent use.",
        location: citation.location,
        source: "cached",
      });
    const generate = path.match(/^\/api\/maps\/(\d+)\/nodes\/([^/]+)\/quiz$/);
    if (generate) {
      state.generates++;
      await hold("generation");
      if (state.status)
        return reply(
          route,
          {
            detail:
              state.status === 422
                ? "This concept has reached the limit on quizzes. Retake one of its earlier quizzes instead."
                : state.status === 429
                  ? "Model quota reached. Try again later."
                  : "Synthetic safe failure.",
          },
          state.status,
        );
      const quiz = makeQuiz(
        state.nextQuiz++,
        Number(generate[1]),
        generate[2],
        state.long,
      );
      state.quizzes.set(quiz.id, quiz);
      if (state.lostGeneration) {
        state.lostGeneration = false;
        return route.abort("failed");
      }
      return reply(route, quiz, 201);
    }
    const qr = path.match(/^\/api\/quizzes\/(\d+)(\/attempts)?$/);
    if (qr) {
      const quiz = state.quizzes.get(Number(qr[1]));
      if (!quiz) return reply(route, {}, 404);
      if (!qr[2]) return reply(route, quiz);
      state.attempts++;
      const { answers } = route.request().postDataJSON();
      const results = [...quiz.questions]
        .sort((a, b) => a.position - b.position)
        .map((q, i) => ({
          position: q.position,
          chosen: answers[i],
          correct: answers[i] === i,
          answer_index: i,
          explanation: `Source-backed feedback for ${q.node_id}.`,
          source: {
            ...citation,
            ...(state.deleted ? { passage_id: null, location: null } : {}),
          },
        }));
      for (const result of results)
        if (result.correct) {
          const q = quiz.questions.find((q) => q.position === result.position);
          state.open.delete(q.node_id);
          state.fixed.add(q.node_id);
        }
      const score = results.filter((r) => r.correct).length;
      await hold("attempt");
      if (state.lostAttempt) {
        state.lostAttempt = false;
        return route.abort("failed");
      }
      return reply(
        route,
        {
          id: state.attempts,
          score,
          total: results.length,
          passed: score === results.length,
          results,
        },
        201,
      );
    }
    state.errors.push(`Unexpected ${method} ${path}`);
    return reply(route, {}, 404);
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const nav = (name) =>
    page
      .getByRole("navigation", { name: "Study workflow" })
      .getByRole("button", { name, exact: true });
  const choose = async (focus = 1, neighbor = 1) => {
    await page.locator('input[name="question-0"]').nth(focus).check();
    await page.locator('input[name="question-1"]').nth(neighbor).check();
  };
  const start = async (route = "notebook") => {
    await page.goto(`${baseURL}/#${route}`);
    await page.getByRole("combobox", { name: "Course", exact: true }).waitFor();
  };
  const openFirst = async () => {
    await button("Fix this concept").first().click();
    await page.getByRole("heading", { name: label(0), exact: true }).waitFor();
  };
  const waitHeld = async (name) => {
    for (let i = 0; i < 100 && !state.pending[name]; i++)
      await page.waitForTimeout(20);
    assert(state.pending[name], `${name} request pending`);
  };
  return {
    context,
    page,
    state,
    button,
    nav,
    choose,
    start,
    openFirst,
    waitHeld,
  };
}
try {
  {
    const s = await scenario();
    const { page, state, button, nav } = s;
    await s.start("fix");
    await page
      .getByRole("heading", { name: "Choose a concept to practice" })
      .waitFor();
    assert.equal(state.generates, 0);
    await nav("Notebook").click();
    await s.openFirst();
    await button("Create quiz").waitFor();
    assert.equal(state.generates, 0);
    for (const status of [413, 422, 429, 502, 503]) {
      state.status = status;
      await button("Create quiz").click();
      await page.getByRole("alert").waitFor();
      const text = await page.getByRole("alert").innerText();
      assert(!text.includes("20 MB"));
      assert(!text.includes("Synthetic safe failure"));
      assert.equal(
        state.generates,
        [413, 422, 429, 502, 503].indexOf(status) + 1,
      );
    }
    state.status = 0;
    state.lostGeneration = true;
    state.failProgress = true;
    await button("Create quiz").click();
    await button("Refresh saved progress").waitFor();
    assert(await button("Create quiz").isDisabled());
    const writes = state.generates;
    state.failProgress = false;
    await button("Refresh saved progress").click();
    await page.getByText(/Saved quiz ·/).waitFor();
    assert.equal(state.generates, writes);
    await s.choose();
    state.failProgress = true;
    await button("Check my answers").click();
    await page.getByRole("heading", { name: "Your result: 1 / 2" }).waitFor();
    await button("Retry progress refresh").waitFor();
    assert(
      await page
        .getByText(/Attempt saved. Progress couldn’t be updated/)
        .first()
        .isVisible(),
    );
    state.failProgress = false;
    await button("Retry progress refresh").click();
    await page.getByText("Notebook now: 2 open · 1 fixed.").waitFor();
    assert.equal(state.attempts, 1);
    await button("Retake").click();
    assert.equal(
      await page.getByRole("region", { name: "Saved quiz feedback" }).count(),
      0,
    );
    await s.choose(0, 1);
    state.lostAttempt = true;
    state.failProgress = true;
    await button("Check my answers").click();
    await button("Refresh saved progress").waitFor();
    assert(await button("Check my answers").isDisabled());
    state.failProgress = false;
    await button("Refresh saved progress").click();
    await page.getByText("Notebook now: 1 open · 2 fixed.").waitFor();
    assert.equal(state.attempts, 2);
    assert.equal(state.generates, writes);
    checks.push(
      "Direct Fix and topic selection do not generate; 413/422 cap/429/502/503 preserve context, lost generation discovers exact saved quiz with GET, partial grading refresh failure has GET-only recovery, lost attempt refresh does not resubmit.",
    );
    assert.deepEqual(state.errors, []);
    await s.context.close();
  }
  {
    const s = await scenario({ saved: true, topics: 12, status: 503 });
    const { state, page, button, nav } = s;
    await s.start();
    await page.getByText(/Showing up to 10 topics/).waitFor();
    await button("Start weak topic review").click();
    await page.getByText(/Saved quiz ·/).waitFor();
    assert.equal(state.generates, 0);
    await s.choose();
    await button("Check my answers").click();
    await page.getByRole("heading", { name: "Your result: 1 / 2" }).waitFor();
    await page.getByText("Notebook now: 11 open · 1 fixed.").waitFor();
    await button("Next topic").click();
    await page.getByRole("heading", { name: label(2), exact: true }).waitFor();
    assert.equal(state.generates, 0);
    assert(!state.open.has("n1"));
    await nav("Notebook").click();
    await button("Fix this concept").first().click();
    await page.getByText(/Saved quiz ·/).waitFor();
    assert.equal(state.generates, 0);
    await nav("Map").click();
    await button("Rebuild my map").click();
    await page
      .getByRole("combobox", { name: "Saved map", exact: true })
      .locator('option[value="6"]')
      .waitFor({ state: "attached" });
    await nav("Notebook").click();
    await button("Fix this concept").first().click();
    await button("Create quiz").waitFor();
    assert.equal(await page.getByText(/Saved quiz ·/).count(), 0);
    checks.push(
      "Review starts weakest-first from fresh queue; saved quiz works without generation; partial failure fixes neighbor and Next skips both visited focus and fixed neighbor; >10 queue explains cap; rebuilt map cannot reuse another map’s same node key.",
    );
    assert.deepEqual(state.errors, []);
    await s.context.close();
  }
  {
    const s = await scenario({ long: true });
    const { page, button, state } = s;
    await s.start();
    await s.openFirst();
    await button("Create quiz").click();
    await page.locator('input[name="question-0"]').first().waitFor();
    await button("Check my answers").click();
    assert.equal(
      await page.locator(":focus").getAttribute("name"),
      "question-0",
    );
    await page.keyboard.press("Space");
    await page.keyboard.press("Tab");
    await page.keyboard.press("ArrowDown");
    assert.equal(
      await page.locator('input[name="question-0"]:checked').count(),
      1,
    );
    assert.equal(
      await page.locator('input[name="question-1"]:checked').count(),
      1,
    );
    const focusedStyle = await page.locator(":focus").evaluate((element) => ({
      outline: getComputedStyle(element).outlineStyle,
      shadow: getComputedStyle(element).boxShadow,
    }));
    assert(
      focusedStyle.outline !== "none" || focusedStyle.shadow !== "none",
      "Keyboard focus must be visible",
    );
    for (const width of [1440, 390])
      for (const theme of ["light", "dark"]) {
        await page.setViewportSize({ width, height: 1000 });
        const toggle = button(theme === "dark" ? "Dark mode" : "Light mode");
        if (await toggle.count()) await toggle.click();
        const dimensions = await page.evaluate(() => ({
          width: document.documentElement.clientWidth,
          scroll: document.documentElement.scrollWidth,
        }));
        assert(
          dimensions.scroll <= dimensions.width + 1,
          `${theme}/${width} horizontal overflow`,
        );
        await page.screenshot({
          path: join(output, `fix-${theme}-${width}.png`),
          fullPage: true,
        });
      }
    await button("Check my answers").click();
    await page.getByRole("heading", { name: /Your result:/ }).waitFor();
    assert.match(await page.locator(":focus").innerText(), /Your result:/);
    checks.push(
      "Long content wraps at 1440px and 390px in light/dark themes; keyboard-only radio answering, visible focus, first-unanswered focus, and saved-feedback heading focus verified.",
    );
    assert.deepEqual(state.errors, []);
    await s.context.close();
  }
  {
    const s = await scenario({ saved: true });
    const { page, state, button, nav } = s;
    await s.start();
    await s.openFirst();
    await page.getByText(/Saved quiz ·/).waitFor();
    state.hold = "passage";
    await button("Read full passage").first().click();
    await s.waitHeld("passage");
    await nav("Upload").click();
    await button("Delete synthetic-notes.txt").click();
    await button("Confirm delete").click();
    await page
      .getByText("synthetic-notes.txt was deleted.", { exact: true })
      .waitFor();
    state.release("passage");
    await nav("Fix").click();
    await page.getByText(/No reference passages are available/).waitFor();
    assert.equal(
      await page.getByText(passage.text, { exact: true }).count(),
      0,
    );
    await s.choose();
    await button("Check my answers").click();
    await page.getByRole("heading", { name: "Your result: 1 / 2" }).waitFor();
    assert.equal(await page.locator(".fix-feedback blockquote").count(), 0);
    await page
      .getByText(/^Source unavailable\.$/)
      .first()
      .waitFor();
    checks.push(
      "Source deletion during a pending full-passage read discards late text; saved quiz grading remains available and archived null-passage result quotes are suppressed.",
    );
    assert.deepEqual(state.errors, []);
    await s.context.close();
  }
  {
    const s = await scenario();
    const { page, state, button, nav } = s;
    await s.start();
    await s.openFirst();
    state.hold = "generation";
    await button("Create quiz").click();
    await s.waitHeld("generation");
    await nav("Notebook").click();
    await nav("Fix").click();
    assert.equal(state.generates, 1);
    assert.equal(await button("Create quiz").count(), 0);
    await page
      .getByRole("combobox", { name: "Course", exact: true })
      .selectOption("2");
    state.release("generation");
    await page
      .getByRole("heading", { name: "Choose a concept to practice" })
      .waitFor();
    assert.equal(await page.getByText(/Saved quiz ·/).count(), 0);
    await page
      .getByRole("combobox", { name: "Course", exact: true })
      .selectOption("1");
    await page.getByText(/Saved quiz ·/).waitFor();
    await button("Delete course").click();
    await button("Confirm delete course").click();
    await page
      .getByRole("heading", { name: "Choose a concept to practice" })
      .waitFor();
    assert.equal(await page.getByText(/Saved quiz ·/).count(), 0);
    checks.push(
      "Pending generation survives step remount without duplicate POST; completion cannot navigate or leak into another course; returning recovers its saved quiz and course deletion clears it.",
    );
    assert.deepEqual(state.errors, []);
    await s.context.close();
  }
  {
    const s = await scenario();
    const { page, state, button, nav } = s;
    await s.start("explain");
    await page.getByRole("checkbox", { name: label(0), exact: true }).check();
    await page
      .getByLabel("Your explanation", { exact: true })
      .fill(
        "I remove the oldest addition rather than tracking recent accesses.",
      );
    await button("Compare with my materials").click();
    await page
      .getByText("Saved explanation #7 · Map #5", { exact: true })
      .waitFor();
    await nav("Map").click();
    await button("Rebuild my map").click();
    await page
      .getByRole("combobox", { name: "Saved map", exact: true })
      .selectOption("6");
    await nav("Compare").click();
    await button("Get a hint").click();
    await button("Show the passage").click();
    await button("Fix this concept").click();
    await page.getByText(/^Map #5$/).waitFor();
    await button("Create quiz").click();
    await page.getByText(/Saved quiz ·/).waitFor();
    assert.equal(state.quizzes.get(20).map_id, 5);
    await s.choose(0, 1);
    await button("Check my answers").click();
    await page.getByRole("heading", { name: "Your result: 2 / 2" }).waitFor();
    await button("Back to comparison").click();
    await page
      .getByText("Saved explanation #7 · Map #5", { exact: true })
      .waitFor();
    assert.match(
      await page.locator(".compare-score").innerText(),
      /1 wrong · 1 skipped/,
    );
    assert.equal(state.compares, 1);
    checks.push(
      "Older Compare after rebuild opens its original map despite a different selected map; passing returns to unchanged explanation identity/counts with no extra compare POST.",
    );
    assert.deepEqual(state.errors, []);
    await s.context.close();
  }
  {
    const s = await scenario();
    const { page, state, button, nav } = s;
    const originalText =
      "I remove the oldest addition rather than tracking recent accesses.";
    await s.start("explain");
    await page.getByRole("checkbox", { name: label(0), exact: true }).check();
    await page
      .getByLabel("Your explanation", { exact: true })
      .fill(originalText);
    await button("Compare with my materials").click();
    await page
      .getByText("Saved explanation #7 · Map #5", { exact: true })
      .waitFor();
    await nav("Notebook").click();
    await page.getByText("3 topics to review", { exact: true }).waitFor();

    state.hold = "comparison";
    state.comparisonOpens = "n3";
    await nav("Explain").click();
    await page
      .getByRole("textbox", { name: "Your explanation", exact: true })
      .fill("A new explanation opens another concept for practice.");
    await button("Compare with my materials").click();
    await s.waitHeld("comparison");
    await nav("Notebook").click();
    await page.getByText("3 topics to review", { exact: true }).waitFor();
    const notebookReads = state.gets.filter(
      (path) => path === "/api/courses/1/notebook",
    ).length;
    const reviewReads = state.gets.filter(
      (path) => path === "/api/courses/1/review",
    ).length;
    assert(
      notebookReads > 0 && reviewReads > 0,
      "Progress must have loaded before the delayed commit",
    );

    await nav("Explain").click();
    assert(
      await button("Compare with my materials").isDisabled(),
      "Remount must retain the pending comparison lock",
    );
    await page
      .getByText("Your comparison is still being saved…", { exact: true })
      .waitFor();
    assert.equal(state.compares, 2);
    await nav("Notebook").click();
    state.release("comparison");
    await page.getByText("4 topics to review", { exact: true }).waitFor();
    assert.equal(
      new URL(page.url()).hash,
      "#notebook",
      "Settling an obsolete screen must not redirect",
    );
    assert(
      state.gets.filter((path) => path === "/api/courses/1/notebook").length >
        notebookReads,
    );
    assert(
      state.gets.filter((path) => path === "/api/courses/1/review").length >
        reviewReads,
    );
    assert(
      state.explanations.has(8),
      "The delayed comparison should have committed",
    );

    await nav("Compare").click();
    await page
      .getByText("Saved explanation #7 · Map #5", { exact: true })
      .waitFor();
    assert.equal(
      await page.locator(".explanation-text").first().textContent(),
      originalText,
    );
    assert.equal(
      await page
        .getByText("Saved explanation #8 · Map #5", { exact: true })
        .count(),
      0,
    );
    assert.equal(
      state.compares,
      2,
      "Progress refresh must not repeat the comparison POST",
    );
    checks.push(
      "A comparison committed after navigating to Notebook refreshes both progress reads without redirecting or replacing the previous historical result; remounted Explain keeps its pending-write lock.",
    );
    assert.deepEqual(state.errors, []);
    await s.context.close();
  }
  for (const deletion of ["map", "course", "sign-out"]) {
    const s = await scenario();
    const { page, state, button, nav } = s;
    await s.start();
    await s.openFirst();
    state.hold = "generation";
    await button("Create quiz").click();
    await s.waitHeld("generation");
    if (deletion === "map") {
      await nav("Map").click();
      await button("Delete saved map").click();
      await button("Confirm delete map").click();
    } else if (deletion === "course") {
      await button("Delete course").click();
      await button("Confirm delete course").click();
    } else await button("Sign out").click();
    state.release("generation");
    if (deletion !== "sign-out") {
      await nav("Fix").click();
      await page
        .getByRole("heading", { name: "Choose a concept to practice" })
        .waitFor();
    } else
      await page
        .getByRole("button", { name: "Sign in", exact: true })
        .waitFor();
    assert.equal(await page.getByText(/Saved quiz ·/).count(), 0);
    assert.equal(state.generates, 1);
    checks.push(
      `Pending generation cannot resurrect a session after ${deletion} deletion/exit.`,
    );
    assert.deepEqual(state.errors, []);
    await s.context.close();
  }
  const report = {
    browser: await browser.version(),
    node: process.version,
    model: "Synthetic Playwright routes; no model service",
    checks,
    limitations: [
      "Real API/storage verification is recorded separately.",
      "Browser fixture routes model expected backend responses; production deployment and live-provider behavior are not exercised.",
    ],
  };
  await writeFile(
    join(output, "fix-ui-fixture-report.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  for (const [i, page] of pages.entries())
    if (!page.isClosed()) {
      await page
        .screenshot({
          path: join(output, `fix-failure-${i}.png`),
          fullPage: true,
        })
        .catch(() => {});
      await writeFile(
        join(output, `fix-failure-${i}.txt`),
        await page.locator("body").innerText(),
      ).catch(() => {});
    }
  throw error;
} finally {
  await browser.close();
}
