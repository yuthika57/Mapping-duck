/** Browser fault injection for cached evidence and course-scoped mutations.
 * Use the same PLAYWRIGHT_MODULE, CHROME_EXECUTABLE, MAP_UI_BASE_URL and
 * MAP_UI_BROWSER_OUTPUT variables as map-ui.browser.mjs. All data is synthetic.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
const moduleName = process.env.PLAYWRIGHT_MODULE ?? "playwright";
const { chromium } = await import(
  isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName
);
const baseURL = process.env.MAP_UI_BASE_URL ?? "http://127.0.0.1:5186";
const output =
  process.env.MAP_UI_BROWSER_OUTPUT ??
  "/private/tmp/mappingduck-map-ui-browser";
const quote = "A cache stores copies of frequently used data.";
const passage = {
  id: "p1",
  document_id: 1,
  unit: null,
  location: "notes.txt",
  text: quote,
};
const citation = { passage_id: "p1", location: "notes.txt", quote };
const map = {
  id: 5,
  course_id: 1,
  created_at: "2026-11-29T10:00:00Z",
  node_count: 1,
  edge_count: 0,
  stale: false,
  removed_count: 0,
  nodes: [
    {
      id: "n1",
      label: "Caching",
      summary: "A synthetic concept summary.",
      confidence: 0.9,
      check_this: false,
      citations: [citation],
    },
  ],
  edges: [],
};
const explanation = {
  id: 7,
  map_id: 5,
  course_id: 1,
  topic: ["n1"],
  created_at: map.created_at,
  text: "A cache keeps copies of data for faster access.",
  changed_count: 0,
  unjudged: [],
  counts: { correct: 1, incorrect: 0, missing: 0, not_covered: 0, unjudged: 0 },
  flags: [
    {
      id: 8,
      node_id: "n1",
      label: "Caching",
      status: "correct",
      reason: "The historical judgment is preserved.",
      citation,
      student_quote: null,
      confidence: 0.9,
      disputed: false,
    },
  ],
};
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_EXECUTABLE
    ? { executablePath: process.env.CHROME_EXECUTABLE }
    : {}),
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(15000);
const state = {
  deleted: false,
  failRefresh: false,
  holdMap: false,
  holdPassage: false,
  holdBuild: false,
  compares: 0,
  builds: 0,
};
const held = {};
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const button = (name) => page.getByRole("button", { name, exact: true });
async function response(route, body, status = 200) {
  await route
    .fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(body),
    })
    .catch(() => {});
}
async function release(name) {
  if (held[name]) {
    held[name]();
    delete held[name];
  }
}
async function untilHeld(name) {
  for (let i = 0; i < 100 && !held[name]; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert(held[name], `${name} request should be pending`);
}
await page.route("**/api/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  const method = route.request().method();
  const cleanMap = () =>
    state.deleted
      ? {
          ...map,
          stale: true,
          nodes: map.nodes.map((node) => ({ ...node, citations: [] })),
        }
      : map;
  const second = {
    ...map,
    id: 6,
    course_id: 2,
    nodes: [{ ...map.nodes[0], label: "Biology" }],
  };
  const courseId = path.includes("/courses/2/") ? 2 : 1;
  if (path === "/api/auth/me")
    return response(route, {
      id: 999,
      email: "synthetic-faults@example.test",
      role: "student",
    });
  if (path === "/api/health")
    return response(route, { status: "ok", database: "ok" });
  if (path === "/api/courses")
    return response(route, [
      { id: 1, name: "Systems", document_count: state.deleted ? 0 : 1 },
      { id: 2, name: "Biology", document_count: 1 },
    ]);
  if (/\/courses\/\d+\/documents$/.test(path))
    return response(
      route,
      state.deleted || courseId === 2
        ? []
        : [
            {
              id: 1,
              course_id: 1,
              filename: "notes.txt",
              file_type: "txt",
              kind: "notes",
              size_bytes: 100,
              unit_count: 1,
              passage_count: 1,
            },
          ],
    );
  if (/\/courses\/\d+\/passages$/.test(path)) return response(route, [passage]);
  if (method === "GET" && /\/courses\/\d+\/notebook$/.test(path))
    return response(route, { course_id: courseId, open_count: 0, fixed_count: 0, open: [], fixed: [] });
  if (method === "GET" && /\/courses\/\d+\/review$/.test(path))
    return response(route, { course_id: courseId, open_count: 0, skipped_count: 0, items: [] });
  if (path === "/api/documents/1" && method === "DELETE") {
    state.deleted = true;
    return route.fulfill({ status: 204 });
  }
  if (path === "/api/maps/5/follow-up" && method === "POST")
    return response(route, { question: null, node_id: null, label: null });
  if (path === "/api/maps/5/explanations" && method === "POST") {
    state.compares++;
    return response(route, explanation, 201);
  }
  if (path === "/api/explanations/7")
    return state.failRefresh
      ? response(route, {}, 503)
      : response(route, {
          ...explanation,
          flags: explanation.flags.map((flag) => ({
            ...flag,
            citation: state.deleted ? null : citation,
          })),
        });
  if (/\/courses\/\d+\/maps$/.test(path)) {
    if (method === "POST") {
      state.builds++;
      if (state.holdBuild)
        await new Promise((resolve) => {
          held.build = resolve;
        });
      return response(route, { ...map, id: 9 }, 201);
    }
    return response(route, [courseId === 2 ? second : cleanMap()]);
  }
  if (path === "/api/maps/6") return response(route, second);
  if (path === "/api/maps/5") {
    const snapshot = cleanMap();
    if (state.holdMap) {
      state.holdMap = false;
      await new Promise((resolve) => {
        held.map = resolve;
      });
      return response(route, snapshot);
    }
    return state.failRefresh
      ? response(route, {}, 503)
      : response(route, snapshot);
  }
  if (path === "/api/passages/p1") {
    if (state.holdPassage) {
      state.holdPassage = false;
      await new Promise((resolve) => {
        held.passage = resolve;
      });
      return response(route, passage);
    }
    return response(
      route,
      state.deleted ? {} : passage,
      state.deleted ? 404 : 200,
    );
  }
  errors.push(`Unexpected ${method} ${path}`);
  return response(route, {}, 404);
});
try {
  await page.goto(`${baseURL}/#map`);
  await button("Outline").click();
  await page
    .getByRole("checkbox", { name: "Include Caching in explanation" })
    .check();
  await button("Explain selected concepts").click();
  await page
    .getByLabel("Your explanation", { exact: true })
    .fill(explanation.text);
  await button("Compare with my materials").click();
  await page.locator(".finding-note blockquote").waitFor();
  await button("Map").click();
  await button("Inspect Caching").click();
  state.holdPassage = true;
  await button("Read full passage 1").click();
  await untilHeld("passage");
  state.holdMap = true;
  await button("Reload saved maps").click();
  await untilHeld("map");
  await button("Upload").click();
  await button("Delete notes.txt").click();
  state.failRefresh = true;
  await button("Confirm delete").click();
  await page.getByText("notes.txt was deleted.", { exact: true }).waitFor();
  await release("map");
  await release("passage");
  await button("Compare").click();
  await button("Retry comparison sources").waitFor();
  assert.equal(await page.locator(".finding-note blockquote").count(), 0);
  assert.equal(await page.getByText(quote, { exact: true }).count(), 0);
  await button("Map").click();
  await button("Retry map loading").waitFor();
  assert.equal(
    await page.locator(".map-citation, .map-passage-text").count(),
    0,
  );
  state.failRefresh = false;
  await button("Retry map loading").click();
  await button("Inspect Caching").click();
  assert.match(
    await page.locator(".map-sources").innerText(),
    /Source no longer available/,
  );
  await button("Compare").click();
  await button("Retry comparison sources").click();
  await page
    .getByText(/Source no longer available. This historical judgment/)
    .waitFor();
  assert.equal(state.compares, 1, "Source refresh must not rerun Compare POST");
  await page
    .getByText("Saved explanation #7 · Map #5", { exact: true })
    .waitFor();
  await button("Map").click();
  state.holdBuild = true;
  await button("Rebuild my map").click();
  await untilHeld("build");
  await page
    .getByRole("combobox", { name: "Course", exact: true })
    .selectOption("2");
  await button("Inspect Biology").waitFor();
  await release("build");
  await page.waitForTimeout(100);
  assert.equal(
    await page
      .getByRole("combobox", { name: "Course", exact: true })
      .inputValue(),
    "2",
  );
  assert.equal(await button("Inspect Caching").count(), 0);
  assert.equal(state.builds, 1);
  assert.deepEqual(errors, []);
  await mkdir(output, { recursive: true });
  const report = {
    browser: await browser.version(),
    checks: [
      "Delayed pre-deletion map and full-passage responses cannot restore evidence after source deletion.",
      "Failed map and historical comparison refreshes suppress evidence and offer working Retry; original explanation/map identity is retained with no Compare POST rerun.",
      "Switching courses during a pending build retains the destination course and map.",
    ],
    limitations: ["Synthetic API fault injection; real API smoke is separate."],
  };
  await page.screenshot({
    path: join(output, "lifecycle-course-isolation.png"),
    fullPage: true,
  });
  await writeFile(
    join(output, "lifecycle-report.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await mkdir(output, { recursive: true });
  await page.screenshot({
    path: join(output, "lifecycle-failure.png"),
    fullPage: true,
  });
  throw error;
} finally {
  for (const name of Object.keys(held)) await release(name);
  await browser.close();
}
