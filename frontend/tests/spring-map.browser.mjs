/** Real Chrome checks for the settled Spring view. HTTP data is synthetic.
 * MAP_UI_BASE_URL=http://127.0.0.1:5192 PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs
 * CHROME_EXECUTABLE=/path/to/chrome node frontend/tests/spring-map.browser.mjs
 * Touch is Chrome CDP emulation, not physical-device verification.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
const moduleName = process.env.PLAYWRIGHT_MODULE ?? "playwright";
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const baseURL = process.env.MAP_UI_BASE_URL ?? "http://127.0.0.1:5192";
const output = process.env.MAP_UI_BROWSER_OUTPUT ?? (process.env.SPRING_BROWSER_PHASE ? `/private/tmp/mappingduck-spring-browser/${process.env.SPRING_BROWSER_PHASE}` : "/private/tmp/mappingduck-spring-browser");
await mkdir(output, { recursive: true });
const checks = [], performance = [], failures = [];
const phase = process.env.SPRING_BROWSER_PHASE ?? "all";
const runPhase = name => phase === "all" || phase === name || (["text", "loops"].includes(phase) && name === "matrix");
const labels = ["Caching", "Least recently used replacement", "Memory hierarchy", "Shared concepts with a deliberately long descriptive label that must wrap without hiding text or overflowing the page", "A disconnected concept", "Outside the explanation", "An isolated idea"];
const passage = { id: "p1", document_id: 1, unit: null, location: "synthetic-notes.txt", text: "A cache stores copies of frequently used data. LRU evicts the least recently used entry." };
const citation = { passage_id: "p1", location: passage.location, quote: passage.text };
const wrongQuote = "LRU evicts the least recently used entry.";
function mapFixture(count = 7, edgeCount) {
  const nodes = Array.from({ length: count }, (_, i) => ({ id: `n${i + 1}`, label: labels[i] ?? `Concept ${i + 1}`, summary: `Synthetic summary ${i + 1}.`, confidence: i === 1 ? 0.55 : 0.95, check_this: i === 1, citations: [citation] }));
  const link = (a, b, relation) => ({ source: `n${a}`, target: `n${b}`, relation, confidence: 0.9, citations: [citation] });
  let edges = count === 1 ? [link(1, 1, "refers to itself")] : count === 2 ? [link(1, 2, "uses")] : [link(1, 2, "uses"), link(1, 2, "also relates to"), link(1, 3, "fits within"), link(2, 4, "explains"), link(3, 4, "shares"), link(4, 1, "returns to"), link(3, 3, "refers to itself"), link(2, 1, "informs")].filter(e => Number(e.source.slice(1)) <= count && Number(e.target.slice(1)) <= count);
  if (edgeCount !== undefined) edges = Array.from({ length: edgeCount }, (_, i) => link(i % count + 1, Math.floor((i % count) / 10) * 10 + ((i % 10) + Math.floor(i / count) + 1) % 10 + 1, `relation ${i + 1}`));
  return { id: 5, course_id: 1, created_at: "2026-12-02T10:00:00", node_count: count, edge_count: edges.length, stale: false, removed_count: 0, nodes, edges };
}
function resultFixture(map) {
  const statuses = ["correct", "incorrect", "missing", "not_covered"];
  return { id: 7, map_id: map.id, course_id: map.course_id, topic: map.nodes.slice(0, 5).map(n => n.id), text: "A cache keeps copies of data for faster access. LRU removes the oldest entry added.", created_at: map.created_at, changed_count: 0, counts: { correct: 1, incorrect: 1, missing: 1, not_covered: 1, unjudged: 1 }, unjudged: ["n5"], flags: statuses.map((status, i) => ({ id: i + 1, node_id: `n${i + 1}`, label: map.nodes[i].label, status, reason: `Synthetic ${status} reason.`, citation: status === "not_covered" ? null : { ...citation, quote: i === 1 ? wrongQuote : `Evidence for ${status}.` }, student_quote: i === 1 ? "LRU removes the oldest entry added" : null, confidence: 0.9, disputed: false })) };
}
function observeWorkers() {
  const NativeWorker = window.Worker;
  const state = window.__springWorkers = { mode: "normal", created: 0, posted: 0, terminated: 0, held: [], bypass: false };
  state.release = () => { const held = state.held.splice(0); state.bypass = true; for (const [worker, data] of held) worker.dispatchEvent(new MessageEvent("message", { data })); state.bypass = false; };
  window.Worker = class extends NativeWorker {
    constructor(...args) { super(...args); state.created++; this.addEventListener("message", event => { if (state.mode === "hold" && !state.bypass) { event.stopImmediatePropagation(); state.held.push([this, event.data]); } }); }
    postMessage(...args) { state.posted++; if (state.mode === "hang") return; if (state.mode === "error") { queueMicrotask(() => this.dispatchEvent(new ErrorEvent("error", { message: "Synthetic worker failure" }))); return; } super.postMessage(...args); }
    terminate() { state.terminated++; return super.terminate(); }
  };
}
async function install(page, { count = 7, edgeCount, theme = "light", workerMode = "normal" } = {}) {
  await page.addInitScript(observeWorkers);
  await page.addInitScript(value => localStorage.setItem("mapping-duck-theme", value), theme);
  const map = mapFixture(count, edgeCount);
  const second = { ...map, id: 9, created_at: "2026-12-01T10:00:00", nodes: map.nodes.map(n => ({ ...n, label: `New ${n.label}` })) };
  const biology = { ...mapFixture(2), id: 6, course_id: 2, nodes: mapFixture(2).nodes.map(n => ({ ...n, label: `Biology ${n.label}` })) };
  const state = { map, second, biology, maps: [map, second], courses: [{ id: 1, name: "Synthetic Spring checks", document_count: 1 }, { id: 2, name: "Biology", document_count: 1 }], result: count >= 5 ? resultFixture(map) : null, requests: [], deleted: false, failRefresh: false, signedIn: true, holdPassage: false, heldPassage: null };
  const json = (route, data, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) }).catch(() => {});
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url()), path = url.pathname, method = route.request().method();
    state.requests.push({ path, method });
    if (path === "/api/health") return json(route, { status: "ok", database: "ok" });
    if (path === "/api/auth/me") return json(route, { id: 999, email: "spring@example.test", role: "student" });
    if (path === "/api/auth/logout") { state.signedIn = false; return route.fulfill({ status: 204 }); }
    if (path === "/api/courses") return json(route, state.courses);
    if (/^\/api\/courses\/\d+$/.test(path) && method === "DELETE") { state.courses = state.courses.filter(c => c.id !== Number(path.split("/")[3])); return route.fulfill({ status: 204 }); }
    if (/\/documents$/.test(path)) return json(route, state.deleted ? [] : [{ id: 1, course_id: 1, filename: "synthetic-notes.txt", file_type: "txt", kind: "notes", size_bytes: 200, unit_count: 1, passage_count: 1 }]);
    if (path === "/api/documents/1" && method === "DELETE") { state.deleted = true; return route.fulfill({ status: 204 }); }
    if (/\/courses\/\d+\/passages$/.test(path)) return json(route, state.deleted ? [] : [passage]);
    const progressCourse = path.match(/^\/api\/courses\/(\d+)\/(notebook|review)$/);
    if (method === "GET" && progressCourse) return json(route, progressCourse[2] === "notebook"
      ? { course_id: Number(progressCourse[1]), open_count: 0, fixed_count: 0, open: [], fixed: [] }
      : { course_id: Number(progressCourse[1]), open_count: 0, skipped_count: 0, items: [] });
    if (path === "/api/passages/p1") { if (state.holdPassage) { state.holdPassage = false; await new Promise(resolve => { state.heldPassage = resolve; }); return json(route, passage); } return json(route, state.deleted ? {} : passage, state.deleted ? 404 : 200); }
    if (/\/courses\/\d+\/maps$/.test(path)) return json(route, path.includes("/2/") ? [biology] : state.maps);
    const mapId = path.match(/^\/api\/maps\/(\d+)$/);
    if (mapId) {
      if (method === "DELETE") { state.maps = state.maps.filter(m => m.id !== Number(mapId[1])); return route.fulfill({ status: 204 }); }
      const value = [map, second, biology].find(m => m.id === Number(mapId[1]));
      if (state.failRefresh) return json(route, { detail: "Synthetic unavailable" }, 503);
      return json(route, state.deleted ? { ...value, stale: true, nodes: value.nodes.map(n => ({ ...n, citations: [] })), edges: value.edges.map(e => ({ ...e, citations: [] })) } : value);
    }
    if (/\/follow-up$/.test(path)) return json(route, { question: null, node_id: null, label: null });
    if (/\/explanations$/.test(path) && method === "POST") return json(route, state.result, 201);
    if (path === "/api/explanations/7") return state.failRefresh ? json(route, {}, 503) : json(route, { ...state.result, flags: state.result.flags.map(f => ({ ...f, citation: state.deleted ? null : f.citation })) });
    if (/\/flags\/\d+\/hint$/.test(path)) return json(route, { nudge: "Think about which entry was used most recently.", location: passage.location });
    failures.push(`Unexpected ${method} ${path}`); return json(route, { detail: "Unexpected fixture request" }, 404);
  });
  page.on("pageerror", e => failures.push(e.message));
  await page.goto(`${baseURL}/#map`);
  await button(page, "Graph").waitFor();
  await page.evaluate(mode => { window.__springWorkers.mode = mode; }, workerMode);
  return state;
}
const button = (page, name) => page.getByRole("button", { name, exact: true });
const inspect = (page, index = 0, status) => button(page, `Inspect ${labels[index]}${status ? ` (${status})` : ""}`);
const topic = (page, index = 0) => page.getByRole("checkbox", { name: `Include ${labels[index]} in explanation`, exact: true });
const source = page => page.locator(".map-sources h2");
const nodeElements = page => page.locator(".map-canvas .react-flow__node");
async function view(page, name) { await button(page, name).click(); if (name === "Outline") await page.locator(".map-outline").waitFor(); else { await page.locator(".map-canvas").waitFor(); await nodeElements(page).first().waitFor(); await page.waitForFunction(() => [...document.querySelectorAll(".map-canvas .react-flow__node")].every(n => n.getBoundingClientRect().width > 0)); } await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); }
async function coordinates(page) { return nodeElements(page).evaluateAll(nodes => Object.fromEntries(nodes.map(n => { const m = new DOMMatrix(getComputedStyle(n).transform); return [n.dataset.id, [m.e, m.f]]; }).sort(([a], [b]) => a.localeCompare(b)))); }
async function camera(page) { return page.locator(".map-canvas .react-flow__viewport").evaluate(n => { const m = new DOMMatrix(getComputedStyle(n).transform); return [m.e, m.f, m.a]; }); }
function close(actual, expected, label) { assert.equal(actual.length, expected.length); actual.forEach((n, i) => assert(Math.abs(n - expected[i]) < 0.1, `${label}: ${actual} vs ${expected}`)); }
async function noOverflow(page, label) { const size = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]); assert(size[0] <= size[1] + 1, `${label}: ${size}`); }
async function cardsDoNotOverlap(page) { const boxes = await nodeElements(page).evaluateAll(nodes => nodes.map(n => { const b = n.getBoundingClientRect(); return { id: n.dataset.id, x: b.x, y: b.y, r: b.right, b: b.bottom }; })); for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) { const a = boxes[i], b = boxes[j]; assert(!(a.x < b.r - 0.5 && a.r > b.x + 0.5 && a.y < b.b - 0.5 && a.b > b.y + 0.5), `Cards overlap: ${a.id}/${b.id}`); } }
async function verifySelfLoop(page, id = "n3") {
  const loop = page.locator(".map-canvas .map-relation-label").filter({ hasText: "refers to itself" });
  const edgeId = await loop.getAttribute("data-edge-id"); assert(edgeId, "Relationship label identifies its edge");
  const geometry = await page.evaluate(({ id, edgeId }) => {
    const node = document.querySelector(`.map-canvas .react-flow__node[data-id="${id}"]`), label = document.querySelector(`.map-canvas .map-relation-label[data-edge-id="${edgeId}"]`), path = document.querySelector(`.map-canvas .react-flow__edge[data-id="${edgeId}"] .react-flow__edge-path`);
    if (!node || !label || !path) throw Error("Self-loop geometry missing");
    const box = el => { const b = el.getBoundingClientRect(); return { x:b.x,y:b.y,r:b.right,b:b.bottom }; }, card = box(node), badge = box(label), length = path.getTotalLength(), matrix = path.getScreenCTM();
    const inside = []; for(let i=2;i<99;i++){const p=path.getPointAtLength(length*i/100), q=new DOMPoint(p.x,p.y).matrixTransform(matrix);if(q.x>card.x+1&&q.x<card.r-1&&q.y>card.y+1&&q.y<card.b-1)inside.push([q.x,q.y]);}
    return {card,badge,inside,canvas:box(document.querySelector('.map-canvas'))};
  }, {id,edgeId});
  assert.deepEqual(geometry.inside, [], "Self-loop path must stay outside its card interior");
  const {card,badge,canvas}=geometry; assert(!(badge.x<card.r&&badge.r>card.x&&badge.y<card.b&&badge.b>card.y), "Self-loop label must not cover its card");
  assert(badge.x>=canvas.x&&badge.r<=canvas.r&&badge.y>=canvas.y&&badge.b<=canvas.b, "Fit must keep the self-loop label visible");
  await loop.click(); const path=page.locator(`.map-canvas .react-flow__edge[data-id="${edgeId}"] .react-flow__edge-path`); assert.equal(await path.evaluate(el=>getComputedStyle(el).strokeWidth), "3px", "Self-loop can be inspected by pointer");
  return geometry;
}
async function shot(page, name) { await noOverflow(page, name); await page.screenshot({ path: join(output, `${name}.png`), fullPage: true, animations: "disabled" }); }
async function makeComparison(page, state) { await button(page, "Explain").click(); for (let i = 0; i < 5; i++) await page.getByRole("checkbox", { name: labels[i], exact: true }).check(); await page.getByRole("textbox", { name: "Your explanation", exact: true }).fill(state.result.text); await button(page, "Compare with my materials").click(); await page.getByRole("heading", { name: "Compare your explanation", exact: true }).waitFor(); }
async function workerStats(page) { return page.evaluate(() => ({ created: __springWorkers.created, posted: __springWorkers.posted, terminated: __springWorkers.terminated, held: __springWorkers.held.length })); }
const mutations = state => state.requests.filter(r => r.method !== "GET");
const browser = await chromium.launch({ headless: process.env.HEADFUL !== "1", ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });
try {
  for (const [width, theme] of (runPhase("matrix") ? (["text", "loops"].includes(phase) ? [[390, "dark"]] : [[1440, "light"], [1440, "dark"], [390, "light"], [390, "dark"], [320, "light"]]) : [])) {
    const context = await browser.newContext({ viewport: { width, height: width > 500 ? 1000 : 844 }, reducedMotion: "reduce" });
    const page = await context.newPage(), state = await install(page, { theme });
    await view(page, "Graph"); await button(page, "Zoom in").click(); const graphCamera = await camera(page);
    await view(page, "Spring"); await cardsDoNotOverlap(page); assert.equal(await nodeElements(page).count(), state.map.nodes.length); assert.equal(await page.locator(".map-canvas .map-relation-label").count(), state.map.edges.length);
    const stable = await coordinates(page), stats = await workerStats(page);
    const relationship = page.locator(".map-canvas .map-relation-label").first(), relationTitle = await relationship.innerText(); await relationship.focus(); await page.keyboard.press("Enter"); assert.equal(await source(page).innerText(), relationTitle);
    await inspect(page).focus(); await page.keyboard.press("Enter"); assert.equal(await source(page).innerText(), labels[0]);
    await topic(page).check(); await button(page, "Read full passage 1").click(); await page.locator(".map-passage-text").waitFor();
    assert.deepEqual(await coordinates(page), stable, "Inspection/topic/passage must not move Spring nodes");
    await button(page, "Collapse Least recently used replacement").click(); const collapsed = await coordinates(page); Object.entries(collapsed).forEach(([id, xy]) => assert.deepEqual(xy, stable[id]));
    await button(page, "Expand all").click(); assert.deepEqual(await coordinates(page), stable);
    await button(page, "Zoom in").click(); const springCamera = await camera(page);
    await shot(page, `map-spring-${theme}-${width}`);
    await view(page, "Outline"); assert.equal(await topic(page).isChecked(), true); assert.equal(await source(page).innerText(), labels[0]); await shot(page, `map-outline-${theme}-${width}`);
    await view(page, "Graph"); close(await camera(page), graphCamera, "Graph camera round trip"); await shot(page, `map-graph-${theme}-${width}`);
    await view(page, "Spring"); close(await camera(page), springCamera, "Spring camera round trip"); assert.deepEqual(await coordinates(page), stable); assert.equal((await workerStats(page)).posted, stats.posted, "Interactions/view switches must reuse the solve");
    assert.deepEqual(mutations(state), [], "Reference view actions must not mutate APIs");
    await makeComparison(page, state); const saved = JSON.stringify(state.result), before = mutations(state).length;
    const note = page.getByRole("region", { name: "Selected finding", exact: true }); assert(!(await note.innerText()).includes(wrongQuote));
    for (const name of ["Graph", "Spring", "Outline", "Spring"]) {
      await view(page, name); assert.equal(await page.locator(".map-viewer").getByRole("checkbox").count(), 0); assert.equal(await page.locator(".map-sources").count(), 0);
      for (const [i, status] of [[0, "Correct"], [1, "Wrong link"], [2, "Skipped"], [3, "Not covered"], [4, "Not checked"]]) await inspect(page, i, status).waitFor();
      await inspect(page, 5).waitFor(); assert(!(await note.innerText()).includes(wrongQuote)); await shot(page, `compare-${name.toLowerCase()}-${theme}-${width}`);
    }
    assert.equal(mutations(state).length, before, "View switches must not request hints or model work");
    const comparePositions = await coordinates(page), compareWorkers = await workerStats(page);
    await button(page, "Collapse Least recently used replacement").click();
    await page.getByRole("list", { name: "Flags", exact: true }).getByRole("button", { name: /Not covered/ }).click();
    await inspect(page, 3, "Not covered").waitFor(); assert.deepEqual(await coordinates(page), comparePositions);
    await inspect(page, 1, "Wrong link").click(); await button(page, "Get a hint").click(); await button(page, "Show the passage").click(); assert((await note.innerText()).includes(wrongQuote));
    await view(page, "Outline"); await view(page, "Spring"); assert((await note.innerText()).includes(wrongQuote)); assert.deepEqual(await coordinates(page), comparePositions); assert.equal((await workerStats(page)).posted, compareWorkers.posted); assert.equal(JSON.stringify(state.result), saved);
    if (width === 1440 && theme === "light") {
      await button(page, "Map").click(); await page.getByRole("combobox", { name: "Saved map", exact: true }).selectOption("9"); await button(page, "Compare").click(); await page.locator(".compare-empty").waitFor(); assert.equal(await button(page, "Spring").count(), 0);
      await button(page, "Map").click(); await page.getByRole("combobox", { name: "Saved map", exact: true }).selectOption("5"); await button(page, "Compare").click(); await view(page, "Spring");
    }
    if (width === 390 && theme === "dark") {
      await page.setViewportSize({ width: 844, height: 390 }); await noOverflow(page, "Landscape");
      await page.setViewportSize({ width: 390, height: 844 }); await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
      await page.waitForTimeout(300); await view(page, "Graph"); await view(page, "Spring"); await cardsDoNotOverlap(page); await button(page, "Fit map").click(); await verifySelfLoop(page); await shot(page, "compare-text-200-dark-390");
    }
    checks.push(`${width}px ${theme}: three-way Map/Compare parity, geometry/camera stability, sources/topic, all statuses, hint/reveal boundary, no unsolicited writes, readable layout.`);
    await context.close();
  }

  if (phase === "all" || phase === "loops") {
    const page = await browser.newPage({viewport:{width:390,height:844},reducedMotion:"reduce"});await install(page,{count:1,theme:"dark"});await page.addStyleTag({content:"html { font-size: 200% !important; }"});await view(page,"Spring");await button(page,"Fit map").click();const geometry=await verifySelfLoop(page,"n1");await shot(page,"singleton-self-loop-text-200-390");checks.push("200% singleton self-loop path and label clear the card, fit inside canvas and accept pointer inspection.");await page.close();
  }

  // Real pointer and CDP touch gestures on a small map keep targets reachable.
  for (const touch of (runPhase("gestures") ? [false, true] : [])) {
    const context = await browser.newContext({ viewport: { width: touch ? 390 : 1440, height: touch ? 844 : 1000 }, isMobile: touch, hasTouch: touch });
    const page = await context.newPage(); await install(page, { count: 2 }); await view(page, "Spring"); await page.locator(".map-canvas").scrollIntoViewIfNeeded();
    const initial = await source(page).innerText();
    const blank = await page.locator(".map-canvas").evaluate(el => { const b = el.getBoundingClientRect(); for (let y = Math.max(20, b.top + 20); y < Math.min(innerHeight - 20, b.bottom - 20); y += 20) for (let x = b.left + 20; x < b.right - 20; x += 20) if (document.elementFromPoint(x, y)?.classList.contains("react-flow__pane")) return { x, y }; throw Error("No blank pan target"); });
    const cdp = touch ? await context.newCDPSession(page) : null;
    const send = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map((p, id) => ({ ...p, id, radiusX: 2, radiusY: 2, force: 1 })) });
    async function drag(point, loop = false) { if (touch) { await send("touchStart", [point]); for (let i = 1; i <= 8; i++) await send("touchMove", [{ x: point.x + i * 5, y: point.y + i * 2 }]); if (loop) for (let i = 7; i >= 0; i--) await send("touchMove", [{ x: point.x + i * 5, y: point.y + i * 2 }]); await send("touchEnd", []); } else { await page.mouse.move(point.x, point.y); await page.mouse.down(); await page.mouse.move(point.x + 40, point.y + 16, { steps: 8 }); if (loop) await page.mouse.move(point.x, point.y, { steps: 8 }); await page.mouse.up(); } }
    async function center(locator) { const b = await locator.boundingBox(); assert(b); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }
    const before = await camera(page); await drag(blank); assert.notDeepEqual(await camera(page), before); assert.equal(await source(page).innerText(), initial); await button(page, "Fit map").click();
    if (touch) {
      const b = await page.locator(".map-canvas").boundingBox(), c = { x: b.x + b.width / 2, y: b.y + b.height / 2 }, previous = await camera(page);
      await send("touchStart", [{ x: c.x - 25, y: c.y }, { x: c.x + 25, y: c.y }]); for (let i = 1; i <= 10; i++) await send("touchMove", [{ x: c.x - 25 - i * 3, y: c.y }, { x: c.x + 25 + i * 3, y: c.y }]); await send("touchEnd", []); assert((await camera(page))[2] > previous[2]); await button(page, "Fit map").click();
    }
    await drag(await center(inspect(page)), true); assert.equal(await source(page).innerText(), initial);
    await inspect(page).click(); assert.equal(await source(page).innerText(), labels[0]); const position = await camera(page);
    await drag(await center(topic(page)), true); assert.equal(await topic(page).isChecked(), false); close(await camera(page), position, "Control drag must not pan"); await topic(page).check(); assert.equal(await topic(page).isChecked(), true);
    await drag(await center(button(page, "Collapse Caching")), true); assert.equal(await inspect(page, 1).count(), 1, "Branch drag must not collapse");
    const cancelPoint = await center(inspect(page));
    if (touch) { await send("touchStart", [cancelPoint]); await send("touchMove", [{ x: cancelPoint.x + 30, y: cancelPoint.y + 10 }]); await send("touchCancel", []); }
    else { await page.mouse.move(cancelPoint.x, cancelPoint.y); await page.mouse.down(); await page.mouse.move(2, 2, { steps: 8 }); await page.mouse.up(); }
    assert.equal(await source(page).innerText(), labels[0]);
    await inspect(page, 1).focus(); await page.keyboard.press("Enter"); assert.equal(await source(page).innerText(), labels[1]);
    const focus = await inspect(page, 1).evaluate(el => ({ visible: el.matches(":focus-visible"), width: getComputedStyle(el).outlineWidth })); assert(focus.visible && parseFloat(focus.width) >= 2);
    await shot(page, touch ? "spring-touch-390" : "spring-pointer-1440"); checks.push(`${touch ? "CDP touch" : "Mouse"}: pan${touch ? ", pinch" : ""}, label/topic/branch drag suppression, deliberate activation, keyboard focus.`); await context.close();
  }

  // Control worker completion without replacing the actual solver or app.
  for (const mode of (runPhase("lifecycle") ? ["error", "hang"] : [])) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); await install(page, { workerMode: mode }); await button(page, "Spring").click(); await page.getByText("Spring unavailable.", { exact: true }).waitFor();
    await page.evaluate(() => { __springWorkers.mode = "normal"; }); await button(page, "Try again").click(); await page.locator(".map-canvas").waitFor(); await cardsDoNotOverlap(page); await view(page, "Outline"); await inspect(page).click(); await view(page, "Spring"); checks.push(`Worker ${mode}: bounded unavailable state, usable Outline, explicit recovery.`); await page.close();
  }
  for (const action of (runPhase("lifecycle") ? ["view", "map", "course", "delete-map", "delete-course", "signout"] : [])) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); await install(page, { workerMode: "hold" }); await button(page, "Spring").click(); await page.waitForFunction(() => __springWorkers.held.length > 0);
    if (action === "view") await view(page, "Outline");
    if (action === "map") await page.getByRole("combobox", { name: "Saved map", exact: true }).selectOption("9");
    if (action === "course") await page.getByRole("combobox", { name: "Course", exact: true }).selectOption("2");
    if (action === "delete-map") { await button(page, "Delete saved map").click(); await button(page, "Confirm delete map").click(); }
    if (action === "delete-course") { await button(page, "Delete course").click(); await button(page, "Confirm delete course").click(); }
    if (action === "signout") await button(page, "Sign out").click();
    await page.evaluate(() => __springWorkers.release()); await page.waitForTimeout(60); assert((await workerStats(page)).terminated >= 1);
    if (action === "view") { assert.equal(await page.locator(".map-outline").count(), 1); assert.equal(await page.locator(".map-canvas").count(), 0); }
    else if (action === "signout") assert.equal(await button(page, "Spring").count(), 0);
    else { await button(page, "Graph").waitFor(); assert.equal(await button(page, "Graph").getAttribute("aria-pressed"), "true"); assert.equal(await page.getByText("Spring unavailable.", { exact: true }).count(), 0); }
    checks.push(`Late solved worker delivery after ${action} cannot restore Spring or replace destination.`); await page.close();
  }

  // Real source invalidation with an old passage response still pending.
  if (runPhase("lifecycle")) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), state = await install(page); await makeComparison(page, state); await button(page, "Map").click(); await view(page, "Spring"); await inspect(page).click(); state.holdPassage = true; await button(page, "Read full passage 1").click();
    while (!state.heldPassage) await page.waitForTimeout(10);
    await button(page, "Upload").click(); await button(page, "Delete synthetic-notes.txt").click(); state.failRefresh = true; await button(page, "Confirm delete").click(); await page.getByText("synthetic-notes.txt was deleted.", { exact: true }).waitFor(); state.heldPassage();
    await button(page, "Map").click(); await button(page, "Retry map loading").waitFor(); assert.equal(await page.locator(".map-citation, .map-passage-text").count(), 0); state.failRefresh = false; await button(page, "Retry map loading").click(); await view(page, "Spring"); await inspect(page).click(); assert((await page.locator(".map-sources").innerText()).includes("Source no longer available"));
    await button(page, "Compare").click(); if (await button(page, "Retry comparison sources").count()) await button(page, "Retry comparison sources").click(); await view(page, "Spring"); assert.equal(state.requests.filter(r => r.method === "POST" && r.path.endsWith("/explanations")).length, 1); assert.equal(await page.locator(".map-sources").count(), 0);
    await shot(page, "spring-deleted-source"); checks.push("Source deletion rejects delayed passage, failed refresh hides evidence, GET retry restores source-unavailable Spring and historical Compare without a second POST."); await page.close();
  }
  for (const [count, edges] of (runPhase("performance") ? [[100, 300], [500, 1500], [800, 2400]] : [])) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); await install(page, { count, edgeCount: edges }); const start = Date.now(); await button(page, "Spring").click();
    await page.waitForFunction(() => document.querySelector(".map-canvas") || [...document.querySelectorAll("*")].some(el => el.childElementCount === 0 && el.textContent === "Spring unavailable."), undefined, { timeout: 15000 });
    const elapsedMs = Date.now() - start, available = await page.locator(".map-canvas").count() > 0;
    if (available) { await cardsDoNotOverlap(page); assert.equal(await nodeElements(page).count(), count); const stats = await workerStats(page), cached = Date.now(); await view(page, "Outline"); await view(page, "Spring"); assert.equal((await workerStats(page)).posted, stats.posted); performance.push({ nodes: count, edges, elapsedMs, cachedSwitchMs: Date.now() - cached, result: "settled" }); }
    else performance.push({ nodes: count, edges, elapsedMs, result: "bounded unavailable" });
    await shot(page, `performance-${count}`); await page.close();
  }
  assert.deepEqual(failures, []);
  const report = { phase, browser: await browser.version(), node: process.version, platform: process.platform, baseURL, checks, performance, limitations: ["Synthetic HTTP fixtures, not real API/storage coverage.", "Chrome CDP touch emulation, not physical touch hardware or mobile Safari.", "No live-model or production deployment coverage."], screenshots: output };
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n"); console.log(JSON.stringify(report, null, 2));
} catch (error) {
  let index = 0; for (const context of browser.contexts()) for (const page of context.pages()) await page.screenshot({ path: join(output, `failure-${index++}.png`), fullPage: true }).catch(() => {});
  await writeFile(join(output, "failure.json"), JSON.stringify({ error: error.stack, checks, performance, failures }, null, 2) + "\n"); throw error;
} finally { await browser.close(); }
