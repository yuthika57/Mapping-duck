/** Real API/storage smoke; only the server's model is synthetic.
 * Terminal 1: SPRING_MAP_SMOKE_DIR=/private/tmp/spring-map-smoke \
 *   python frontend/tests/spring-map-server.py
 * Terminal 2: BACKEND_ORIGIN=http://127.0.0.1:18092 npm run dev --prefix frontend -- \
 *   --host 127.0.0.1 --port 5192 --strictPort
 * Terminal 3: SPRING_MAP_SMOKE_DIR=/private/tmp/spring-map-smoke \
 *   PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs \
 *   CHROME_EXECUTABLE=/path/to/chrome node frontend/tests/spring-map-real.browser.mjs
 */
import assert from "node:assert/strict";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const moduleName = process.env.PLAYWRIGHT_MODULE ?? "playwright";
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const baseURL = process.env.SPRING_MAP_BASE_URL ?? "http://127.0.0.1:5192";
const output = process.env.SPRING_MAP_SMOKE_DIR ?? "/private/tmp/mappingduck-spring-real";
await mkdir(output, { recursive: true });
const previousCalls = await readFile(join(output, "model-calls.jsonl"), "utf8").catch(() => "");
const modelCallOffset = previousCalls.trim() ? previousCalls.trim().split("\n").length : 0;
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_EXECUTABLE });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(15000);
const requests = [];
const errors = [];
const checks = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("request", (request) => {
  const path = new URL(request.url()).pathname;
  if (path.startsWith("/api/")) requests.push({ method: request.method(), path });
});
const button = (name) => page.getByRole("button", { name, exact: true });
const inspect = (label) => button(`Inspect ${label}`);
const viewer = () => page.locator(".map-viewer");
const finding = () => page.getByRole("region", { name: "Selected finding" });
const postCount = () => requests.filter((request) => request.method === "POST").length;
async function getJSON(path) {
  return page.evaluate(async (target) => {
    const response = await fetch(target);
    if (!response.ok) throw new Error(`${target}: ${response.status}`);
    return response.json();
  }, path);
}
async function mode(name) {
  await button(name).click();
  assert.equal(await button(name).getAttribute("aria-pressed"), "true");
  if (name === "Outline") await page.locator(".map-outline").waitFor();
  else {
    await page.locator(".map-canvas .react-flow__node").first().waitFor();
    await page.waitForFunction(() => {
      const viewport = document.querySelector(".map-canvas .react-flow__viewport");
      return viewport && viewport.style.transform.includes("scale(");
    });
  }
}
async function coordinates() {
  return page.locator(".map-canvas .react-flow__node").evaluateAll((nodes) =>
    Object.fromEntries(nodes.map((node) => [node.getAttribute("data-id"), node.style.transform])));
}
async function sameSavedResult(result) {
  assert.deepEqual(await getJSON(`/api/explanations/${result.id}`), result);
}
const notes = [
  "A cache stores recently used data close to the processor.",
  "Write-through caches write every store to memory immediately.",
  "An eviction policy selects which cached entry to remove.",
  "A benchmark measures cache performance using a repeatable workload.",
  "Memory hierarchy places small fast storage near the processor.",
  "A disconnected concept remains available for source inspection.",
].join(" ");
const explanation = "A cache stores recently used data close to the processor. "
  + "Write-through only writes to the cache and updates memory later. "
  + "Benchmark requires five seconds.";
let original;
let result;
let courseId;
let turnedModelOff = false;
try {
  await page.goto(baseURL);
  await button("Create an account").click();
  await page.getByLabel("Email", { exact: true }).fill(`spring-smoke-${Date.now()}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("Synthetic-browser-password-123");
  await button("Create an account").click();
  await page.getByLabel("Course name", { exact: true }).fill("Synthetic Spring smoke");
  const courseResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/api/courses");
  await button("Create course").click();
  courseId = (await (await courseResponse).json()).id;
  await page.waitForFunction(() => document.querySelector('input[aria-label="Choose files"]')?.disabled === false);
  await page.getByLabel("Choose files", { exact: true }).setInputFiles([
    { name: "primary.txt", mimeType: "text/plain", buffer: Buffer.from(notes) },
    { name: "remaining.txt", mimeType: "text/plain", buffer: Buffer.from(`${notes} This file remains for rebuilding.`) },
  ]);
  await button("Upload files").click();
  await button("View passages from primary.txt").waitFor();
  await button("View passages from remaining.txt").waitFor();
  const mapResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && /\/maps$/.test(new URL(response.url()).pathname));
  await button("Build my map").click();
  original = await (await mapResponse).json();
  assert.equal(original.nodes.length, 6);
  assert.equal(original.edges.length, 7);
  await inspect("Cache").waitFor();
  const mapPosts = postCount();
  for (const name of ["Graph", "Spring", "Outline"]) {
    await mode(name);
    await inspect("Cache").click();
    assert.match(await page.locator(".map-sources").innerText(), /A cache stores recently used data/);
    await button("Read full passage 1").click();
    await page.locator(".map-passage-text").waitFor();
    assert.match(await page.locator(".map-passage-text").innerText(), /Write-through caches write every store/);
    await button("Inspect relationship: Cache → uses → Write-through").click();
    assert.match(await page.locator(".map-sources").innerText(), /Cache → Write-through/);
    const before = name === "Spring" ? await coordinates() : null;
    await button("Collapse Cache").click();
    assert.equal(await inspect("Write-through").count(), 0);
    await button("Expand all").click();
    await inspect("Write-through").waitFor();
    if (before) assert.deepEqual(await coordinates(), before);
    await page.getByRole("checkbox", { name: "Include Cache in explanation", exact: true }).check();
  }
  assert.equal(postCount(), mapPosts, "Viewing the map must not make writes/model calls");
  for (const label of ["Write-through", "Eviction policy", "Benchmark", "Memory hierarchy"]) {
    await page.getByRole("checkbox", { name: `Include ${label} in explanation`, exact: true }).check();
  }
  checks.push("Real upload/build and Graph/Spring/Outline node/edge evidence, full passages, stable collapse/expand and topic membership");
  await button("Explain selected concepts").click();
  await page.getByLabel("Your explanation", { exact: true }).fill(explanation);
  const compareResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && /\/explanations$/.test(new URL(response.url()).pathname));
  await button("Compare with my materials").click();
  result = await (await compareResponse).json();
  assert.deepEqual(result.counts, { correct: 1, incorrect: 1, missing: 1, not_covered: 1, unjudged: 1 });
  assert.equal(result.map_id, original.id);
  await page.getByRole("list", { name: "Flags", exact: true }).waitFor();
  const comparePosts = postCount();
  for (const name of ["Graph", "Spring", "Outline"]) {
    await mode(name);
    assert.equal(await viewer().getByRole("checkbox").count(), 0);
    assert.equal(await page.locator(".map-sources").count(), 0);
    for (const status of ["Correct", "Wrong link", "Skipped", "Not covered", "Not checked"]) {
      assert.ok((await viewer().innerText()).includes(status), `Missing ${status} in ${name}`);
    }
    await inspect("Write-through (Wrong link)").click();
    assert.equal(await finding().locator("blockquote").count(), 0);
    assert.ok(!(await finding().innerText()).includes("Your notes say every store"));
    await inspect("Cache (Correct)").click();
    assert.match(await finding().innerText(), /Your explanation matches the cache notes/);
    await inspect("Write-through (Wrong link)").click();
  }
  assert.equal(postCount(), comparePosts, "Switching Compare views must not request hints or writes");
  await button("Get a hint").click();
  await button("Show the passage").waitFor();
  assert.equal(await finding().locator("blockquote").count(), 0);
  const hintText = await page.locator(".hint-box__nudge").innerText();
  const hintPosts = postCount();
  for (const name of ["Spring", "Graph", "Outline"]) {
    await mode(name);
    assert.equal(await page.locator(".hint-box__nudge").innerText(), hintText);
    assert.equal(await finding().locator("blockquote").count(), 0);
  }
  await button("Show the passage").click();
  for (const name of ["Graph", "Spring", "Outline"]) {
    await mode(name);
    assert.match(await finding().locator("blockquote").innerText(), /write every store to memory immediately/);
  }
  assert.equal(postCount(), hintPosts);
  await sameSavedResult(result);
  await mode("Spring");
  await page.screenshot({ path: join(output, "compare-spring-revealed.png"), fullPage: true });
  checks.push("All Compare statuses, unjudged/outside-topic nodes, read-only views and deliberate hint/reveal preserve saved explanation and make no layout writes");

  await button("Map").click();
  const rebuiltResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && /\/maps$/.test(new URL(response.url()).pathname));
  await button("Rebuild my map").click();
  const rebuilt = await (await rebuiltResponse).json();
  assert.notEqual(rebuilt.id, original.id);
  await inspect("Cache").waitFor();
  await button("Compare").click();
  await page.getByText(`This explanation was checked against map #${original.id}. Select that map on the Map step to see the colors on the map.`, { exact: true }).waitFor();
  assert.equal(await viewer().count(), 0);
  await button("Map").click();
  await page.getByRole("combobox", { name: /^Saved map/ }).selectOption(String(original.id));
  await inspect("Cache").waitFor();
  await button("Compare").click();
  await mode("Spring");
  await inspect("Write-through (Wrong link)").waitFor();
  await sameSavedResult(result);
  checks.push("Rebuilding creates a different persisted map; old Compare rejects it and restores Spring only after selecting its original map");

  await button("Upload").click();
  await button("Delete primary.txt").click();
  await button("Confirm delete").click();
  await page.getByText("primary.txt was deleted.", { exact: true }).waitFor();
  await button("Map").click();
  await mode("Spring");
  await inspect("Cache").click();
  assert.match(await page.locator(".map-sources").innerText(), /Source no longer available/);
  assert.equal(await page.locator(".map-citation").count(), 0);
  assert.equal(await page.locator(".map-passage-text").count(), 0);
  await button("Compare").click();
  await mode("Spring");
  await inspect("Cache (Correct)").click();
  await finding().getByText(/Source no longer available/).waitFor();
  assert.equal(await finding().locator("blockquote").count(), 0);
  const refreshed = await getJSON(`/api/explanations/${result.id}`);
  assert.equal(refreshed.id, result.id);
  assert.equal(refreshed.map_id, result.map_id);
  assert.equal(refreshed.text, result.text);
  assert.deepEqual(refreshed.counts, result.counts);
  assert.deepEqual(refreshed.flags.map(({ node_id, status }) => ({ node_id, status })),
    result.flags.map(({ node_id, status }) => ({ node_id, status })));
  assert.ok(refreshed.flags.every((flag) => flag.citation === null));
  assert.equal(requests.filter(({ method, path }) => method === "POST" && /\/explanations$/.test(path)).length, 1);
  await page.screenshot({ path: join(output, "compare-spring-deleted-source.png"), fullPage: true });
  checks.push("Source deletion refreshes Spring and saved Compare without rechecking; historical identities/statuses survive while removed quotes and passages stay absent");

  await writeFile(join(output, "model-off"), "off\n");
  turnedModelOff = true;
  await page.reload();
  await button("Map").click();
  await inspect("Cache").waitFor();
  await mode("Spring");
  await inspect("Cache").click();
  await page.screenshot({ path: join(output, "map-spring-model-off.png"), fullPage: true });
  checks.push("A full reload with the model unavailable still opens the persisted map in Spring");
  assert.deepEqual(errors, []);
  const environment = JSON.parse(await readFile(join(output, "environment.json"), "utf8"));
  const modelCalls = (await readFile(join(output, "model-calls.jsonl"), "utf8")).trim().split("\n").slice(modelCallOffset).map(JSON.parse);
  const report = { browser: browser.version(), node: process.version, environment, courseId,
    originalMapId: original.id, explanationId: result.id, checks, requests, errors, modelCalls };
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ ...report, requests: requests.length }, null, 2));
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png"), fullPage: true });
  await writeFile(join(output, "failure.json"), JSON.stringify({ message: String(error), checks, requests, errors,
    body: await page.locator("body").innerText() }, null, 2));
  throw error;
} finally {
  if (turnedModelOff) await unlink(join(output, "model-off"));
  await browser.close();
}
