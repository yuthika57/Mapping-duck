/**
 * Real Chromium checks with deterministic synthetic API fixtures. No model call
 * or production account is used. Touch uses Chrome CDP emulation, not hardware.
 *
 * MAP_UI_BASE_URL=http://127.0.0.1:5186 \
 * PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs \
 * CHROME_EXECUTABLE='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
 * node frontend/tests/map-ui.browser.mjs
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const moduleName = process.env.PLAYWRIGHT_MODULE ?? "playwright";
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const baseURL = process.env.MAP_UI_BASE_URL ?? "http://127.0.0.1:5186";
const output = process.env.MAP_UI_BROWSER_OUTPUT ?? "/private/tmp/mappingduck-map-ui-browser";
await mkdir(output, { recursive: true });
const checks = [];
const failures = [];
const passage = {
  id: "p1", document_id: 1, unit: null, location: "synthetic-notes.txt, section A",
  text: "A cache stores copies of frequently used data. LRU evicts the least recently used entry. This is synthetic browser-test material.",
};
const citation = { passage_id: passage.id, location: passage.location, quote: "A cache stores copies of frequently used data." };
const labels = [
  "Caching", "Least recently used replacement", "Memory hierarchy",
  "Shared concepts with a deliberately long descriptive label that must wrap without hiding text or overflowing the page",
  "A disconnected concept",
];
function fixture(complex = true) {
  const nodes = labels.slice(0, complex ? 5 : 2).map((label, index) => ({
    id: `n${index + 1}`, label, summary: `Synthetic summary for ${label}.`,
    confidence: index === 1 ? 0.55 : 0.95, check_this: index === 1,
    citations: [citation, { ...citation, quote: "LRU evicts the least recently used entry." }],
  }));
  const link = (source, target, relation) => ({ source, target, relation, confidence: 0.9, citations: [citation] });
  const edges = complex ? [
    link("n1", "n2", "uses"), link("n1", "n2", "also relates to"),
    link("n1", "n3", "fits within"), link("n2", "n4", "explains"),
    link("n3", "n4", "shares"), link("n4", "n1", "returns to"),
  ] : [link("n1", "n2", "uses")];
  return { id: 5, course_id: 1, created_at: "2026-11-29T10:00:00", node_count: nodes.length,
    edge_count: edges.length, stale: false, removed_count: 0, nodes, edges };
}

async function installFixture(page, complex = true) {
  const map = fixture(complex);
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const response = {
      "/api/auth/me": { id: 999, email: "synthetic-browser@example.test", role: "student" },
      "/api/health": { status: "ok", database: "ok" },
      "/api/courses": [{ id: 1, name: "Synthetic map browser checks", document_count: 1 }],
      "/api/courses/1/maps": [map],
      "/api/courses/1/documents": [{ id: 1, course_id: 1, filename: "synthetic-notes.txt", file_type: "txt", kind: "notes", size_bytes: 170, unit_count: 1, passage_count: 1 }],
      "/api/courses/1/passages": [passage],
      "/api/courses/1/notebook": { course_id: 1, open_count: 0, fixed_count: 0, open: [], fixed: [] },
      "/api/courses/1/review": { course_id: 1, open_count: 0, skipped_count: 0, items: [] },
      "/api/passages/p1": passage,
      "/api/maps/5": map,
    }[path];
    if (route.request().method() !== "GET" || response === undefined) {
      failures.push(`Unexpected fixture request: ${route.request().method()} ${path}`);
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ detail: "Unexpected browser-test request" }) });
    } else await route.fulfill({ contentType: "application/json", body: JSON.stringify(response) });
  });
  page.on("pageerror", error => failures.push(error.message));
  await page.goto(`${baseURL}/#map`);
  await page.locator(".map-concept-label").first().waitFor();
  await page.locator(".map-canvas").scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector(".react-flow__viewport")?.style.transform.includes("scale("));
  return map;
}

function button(page, name) { return page.getByRole("button", { name, exact: true }); }
function inspect(page, index = 0) { return button(page, `Inspect ${labels[index]}`); }
function topic(page, index = 0) { return page.getByRole("checkbox", { name: `Include ${labels[index]} in explanation`, exact: true }); }
async function sourceTitle(page) { return page.locator(".map-sources h2").innerText(); }
async function viewport(page) { return page.locator(".react-flow__viewport").evaluate(el => el.style.transform); }
async function matrix(page) { return page.locator(".react-flow__viewport").evaluate(el => { const m = new DOMMatrix(getComputedStyle(el).transform); return { x: m.e, y: m.f, zoom: m.a }; }); }
async function center(locator) {
  const box = await locator.boundingBox();
  assert(box, "Control must have a browser bounding box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
async function noOverflow(page, label) {
  const sizes = await page.evaluate(() => ({ width: window.innerWidth, scroll: document.documentElement.scrollWidth }));
  assert(sizes.scroll <= sizes.width + 1, `${label}: page overflow ${sizes.scroll}px > ${sizes.width}px`);
}
async function screenshot(page, name) {
  await page.screenshot({ path: join(output, name), fullPage: true, animations: "disabled" });
}
async function blankPoint(page) {
  return page.locator(".map-canvas").evaluate(el => {
    const box = el.getBoundingClientRect();
    for (let y = Math.max(box.top + 25, 20); y < Math.min(box.bottom - 25, innerHeight - 20); y += 25) {
      for (let x = box.left + 25; x < box.right - 25; x += 25) {
        const target = document.elementFromPoint(x, y);
        if (target?.classList.contains("react-flow__pane")) return { x, y };
      }
    }
    throw new Error("No visible empty graph point available for a pan");
  });
}
async function mouseDragLoop(page, locator) {
  const point = await center(locator);
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 36, point.y + 12, { steps: 8 });
  await page.mouse.move(point.x, point.y, { steps: 8 });
  await page.mouse.up();
}

const browser = await chromium.launch({
  headless: process.env.HEADFUL !== "1",
  ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}),
});

try {
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await desktop.newPage();
  const map = await installFixture(page);
  await noOverflow(page, "Desktop graph");
  const graphLabels = await page.locator(".map-concept-label").allTextContents();
  const graphRelations = await page.locator(".map-relation-label").evaluateAll(elements => elements.map(el => el.getAttribute("aria-label")).sort());
  assert.equal(graphLabels.length, map.nodes.length);
  assert.equal(graphRelations.length, map.edges.length, "Parallel relationships must remain separate");
  assert.equal(await page.locator(".map-concept--uncertain").count(), 1);
  await inspect(page).click();
  assert.equal(await sourceTitle(page), labels[0]);
  assert.equal(await page.locator(".map-citation").count(), 2, "All available citations are shown");
  await button(page, "Read full passage 1").click();
  assert.equal(await page.locator(".map-passage-text").innerText(), passage.text);
  await topic(page).check();
  await screenshot(page, "desktop-graph.png");

  // Keyboard switches views, inspects sources, includes a topic, and expands.
  await button(page, "Outline").focus();
  await page.keyboard.press("Enter");
  await page.locator(".map-outline").waitFor();
  assert.deepEqual((await page.locator(".map-outline-concept > button:first-child").allTextContents()).sort(), graphLabels.sort());
  assert.deepEqual(await page.locator(".map-outline-relation").evaluateAll(elements => elements.map(el => el.getAttribute("aria-label")).sort()), graphRelations);
  assert.equal(await topic(page).isChecked(), true, "Topic survives view changes");
  assert.equal(await sourceTitle(page), labels[0], "Inspection survives view changes");
  assert.equal(await page.locator(".map-outline-concept--uncertain").count(), 1);
  await inspect(page, 1).focus();
  await page.keyboard.press("Enter");
  assert.equal(await sourceTitle(page), labels[1]);
  const focus = await inspect(page, 1).evaluate(el => ({ active: document.activeElement === el, visible: el.matches(":focus-visible"), style: getComputedStyle(el).outlineStyle, width: getComputedStyle(el).outlineWidth }));
  assert(focus.active && focus.visible && focus.style !== "none" && parseFloat(focus.width) >= 2, `Keyboard focus must be visible: ${JSON.stringify(focus)}`);
  await topic(page, 1).focus();
  await page.keyboard.press("Space");
  assert.equal(await topic(page, 1).isChecked(), true);
  await button(page, `Collapse ${labels[1]}`).focus();
  await page.keyboard.press("Enter");
  assert.equal(await inspect(page, 3).count(), 0, "Collapse hides the shared child's navigation subtree");
  await button(page, `Reveal ${labels[3]}`).focus();
  await page.keyboard.press("Enter");
  assert.equal(await inspect(page, 3).count(), 1, "Cross-link reveal opens its ancestor path");
  assert.equal(await sourceTitle(page), labels[3]);
  await noOverflow(page, "Desktop outline");
  await screenshot(page, "desktop-outline.png");
  checks.push("Desktop Graph/Outline label, relationship, uncertainty, citation, topic and keyboard parity; diamond/cycle/parallel cross-link reveal; visible focus; full passage; no overflow.");
  await desktop.close();

  const pointerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const pointerPage = await pointerContext.newPage();
  await installFixture(pointerPage, false);
  const initialTitle = await sourceTitle(pointerPage);
  const start = await blankPoint(pointerPage);
  const beforePan = await viewport(pointerPage);
  await pointerPage.mouse.move(start.x, start.y);
  await pointerPage.mouse.down();
  await pointerPage.mouse.move(start.x + 90, start.y + 45, { steps: 12 });
  await pointerPage.mouse.up();
  assert.notEqual(await viewport(pointerPage), beforePan, "Mouse canvas pan changes viewport");
  assert.equal(await sourceTitle(pointerPage), initialTitle);
  assert.equal(await topic(pointerPage).isChecked(), false);
  await button(pointerPage, "Fit map").click();
  await mouseDragLoop(pointerPage, inspect(pointerPage));
  assert.equal(await sourceTitle(pointerPage), initialTitle, "Mouse drag ending over node label must not inspect it");
  await inspect(pointerPage).click();
  assert.equal(await sourceTitle(pointerPage), labels[0], "Deliberate click after dragging still works");
  const beforeControl = await viewport(pointerPage);
  await mouseDragLoop(pointerPage, topic(pointerPage));
  assert.equal(await topic(pointerPage).isChecked(), false, "Mouse drag ending over checkbox must not toggle it");
  assert.equal(await viewport(pointerPage), beforeControl, "Explicit control drag does not pan canvas");
  await topic(pointerPage).check();
  assert.equal(await topic(pointerPage).isChecked(), true);
  await screenshot(pointerPage, "desktop-pointer.png");
  checks.push("Mouse canvas pan, drags ending over concept label and topic checkbox, deliberate click after drag, and no canvas drag from explicit controls.");
  await pointerContext.close();

  const touchContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  const touchPage = await touchContext.newPage();
  await installFixture(touchPage, false);
  const cdp = await touchContext.newCDPSession(touchPage);
  const sendTouch = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p, i) => ({ x: p.x, y: p.y, id: i, radiusX: 2, radiusY: 2, force: 1 })) });
  async function tap(locator) {
    const point = await center(locator);
    await sendTouch("touchStart", [point]);
    await sendTouch("touchEnd", []);
  }
  async function touchDragLoop(locator) {
    const point = await center(locator);
    await sendTouch("touchStart", [point]);
    for (let step = 1; step <= 8; step++) await sendTouch("touchMove", [{ x: point.x + step * 4, y: point.y + step }]);
    for (let step = 7; step >= 0; step--) await sendTouch("touchMove", [{ x: point.x + step * 4, y: point.y + step }]);
    await sendTouch("touchEnd", []);
  }
  await noOverflow(touchPage, "390px graph");
  const untouchedTitle = await sourceTitle(touchPage);
  const pan = await blankPoint(touchPage);
  const beforeTouchPan = await matrix(touchPage);
  await sendTouch("touchStart", [pan]);
  for (let step = 1; step <= 10; step++) await sendTouch("touchMove", [{ x: pan.x + step * 5, y: pan.y + step * 3 }]);
  await sendTouch("touchEnd", []);
  const afterTouchPan = await matrix(touchPage);
  assert(Math.abs(afterTouchPan.x - beforeTouchPan.x) > 10 || Math.abs(afterTouchPan.y - beforeTouchPan.y) > 10, "Single-finger canvas pan must move the viewport");
  assert.equal(await sourceTitle(touchPage), untouchedTitle);
  assert.equal(await topic(touchPage).isChecked(), false);
  await button(touchPage, "Fit map").click();
  await touchPage.locator(".map-canvas").scrollIntoViewIfNeeded();
  const canvas = await touchPage.locator(".map-canvas").boundingBox();
  assert(canvas);
  const pinchCenter = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height / 2 };
  const beforePinch = await matrix(touchPage);
  await sendTouch("touchStart", [{ x: pinchCenter.x - 30, y: pinchCenter.y }, { x: pinchCenter.x + 30, y: pinchCenter.y }]);
  for (let step = 1; step <= 12; step++) await sendTouch("touchMove", [{ x: pinchCenter.x - 30 - step * 4, y: pinchCenter.y }, { x: pinchCenter.x + 30 + step * 4, y: pinchCenter.y }]);
  await sendTouch("touchEnd", []);
  const afterPinch = await matrix(touchPage);
  assert(afterPinch.zoom > beforePinch.zoom + 0.05, `Pinch must zoom graph (${beforePinch.zoom} → ${afterPinch.zoom})`);
  assert.equal(await sourceTitle(touchPage), untouchedTitle);
  assert.equal(await topic(touchPage).isChecked(), false);
  await button(touchPage, "Fit map").click();
  await touchPage.locator(".map-canvas").scrollIntoViewIfNeeded();
  await touchDragLoop(inspect(touchPage));
  assert.equal(await sourceTitle(touchPage), untouchedTitle, "Touch drag ending over concept label must not inspect it");
  await tap(inspect(touchPage));
  await touchPage.waitForFunction(label => document.querySelector(".map-sources h2")?.textContent === label, labels[0]);
  const beforeTouchControl = await matrix(touchPage);
  await touchDragLoop(topic(touchPage));
  assert.equal(await topic(touchPage).isChecked(), false, "Touch drag ending over checkbox must not toggle it");
  const afterTouchControl = await matrix(touchPage);
  assert.deepEqual(afterTouchControl, beforeTouchControl, "Touching an explicit control must not pan graph");
  await tap(topic(touchPage));
  await touchPage.waitForFunction(() => document.querySelector('.map-topic input')?.checked === true);
  await button(touchPage, "Zoom in").click();
  const zoomed = await matrix(touchPage);
  assert(zoomed.zoom > afterTouchControl.zoom, "Zoom button works at narrow width");
  await button(touchPage, "Fit map").click();
  await noOverflow(touchPage, "390px graph after touch gestures");
  const positions = await touchPage.evaluate(() => ({ graph: document.querySelector(".map-main").getBoundingClientRect().bottom, source: document.querySelector(".map-sources").getBoundingClientRect().top }));
  assert(positions.source > positions.graph, "Narrow sources stack below the graph");
  await screenshot(touchPage, "narrow-touch-graph.png");
  await button(touchPage, "Outline").click();
  await noOverflow(touchPage, "390px outline");
  await screenshot(touchPage, "narrow-outline.png");
  const narrowComplex = await touchContext.newPage();
  await installFixture(narrowComplex, true);
  await noOverflow(narrowComplex, "390px complex graph with long labels");
  const longLabel = await inspect(narrowComplex, 3).evaluate(el => ({ width: el.clientWidth, contentWidth: el.scrollWidth, height: el.clientHeight, contentHeight: el.scrollHeight }));
  assert(longLabel.contentWidth <= longLabel.width + 1 && longLabel.contentHeight <= longLabel.height + 1, "Graph long label wraps without clipping");
  await screenshot(narrowComplex, "narrow-long-label-graph.png");
  await button(narrowComplex, "Outline").click();
  await inspect(narrowComplex, 3).click();
  assert.equal(await sourceTitle(narrowComplex), labels[3]);
  await noOverflow(narrowComplex, "390px nested outline and sources with long labels");
  await screenshot(narrowComplex, "narrow-long-label-outline.png");
  checks.push("390px Chrome CDP touch emulation: single-finger pan, two-finger pinch zoom, label/checkbox drags, subsequent deliberate taps, usable zoom/fit, stacked sources and no overflow. Physical touch hardware was not tested.");
  checks.push("390px complex graph and nested outline with a 117-character label: wrapped labels, accessible source panel, no clipping or page overflow.");
  await touchContext.close();

  assert.deepEqual(failures, [], "No page exceptions or unexpected fixture requests");
  const report = { browser: await browser.version(), baseURL, checks, limitations: ["Deterministic synthetic API fixtures; real API smoke is a separate check.", "Touch gestures use Chrome CDP emulation, not a physical touchscreen or Safari."], screenshots: output };
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  let index = 0;
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      await page.screenshot({ path: join(output, `failure-${index++}.png`), fullPage: true }).catch(() => {});
    }
  }
  await writeFile(join(output, "failure.json"), JSON.stringify({ error: error.stack, passedChecks: checks, pageFailures: failures }, null, 2) + "\n");
  throw error;
} finally {
  await browser.close();
}
