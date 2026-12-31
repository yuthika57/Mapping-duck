/** Real API/storage smoke with a synthetic model and disposable SQLite DB.
 * Start disputes-review-server.py, then Vite with BACKEND_ORIGIN pointing to it.
 * Set PLAYWRIGHT_MODULE, CHROME_EXECUTABLE, DISPUTES_SMOKE_DIR and optionally
 * DISPUTES_BASE_URL. Fault injection drops real committed writes/GET replies;
 * it never substitutes successful dispute or progress data.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const moduleName = process.env.PLAYWRIGHT_MODULE ?? "playwright";
const { chromium } = await import(isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName);
const base = process.env.DISPUTES_BASE_URL ?? "http://127.0.0.1:5194";
const out = process.env.DISPUTES_SMOKE_DIR ?? "/private/tmp/mappingduck-disputes-real";
await mkdir(out, { recursive: true });
const fixture = JSON.parse(await readFile(join(out, "fixture.json"), "utf8"));
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_EXECUTABLE });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.setDefaultTimeout(15000);
const requests = [], errors = [], checks = [], adminPayloads = [];
const observe = (surface, account) => {
  surface.setDefaultTimeout(15000);
  surface.on("pageerror", (error) => errors.push(`${account}: ${error.message}`));
  surface.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) requests.push({ account, method: request.method(), path: url.pathname });
  });
};
observe(page, "owner");
const button = (name, surface = page) => surface.getByRole("button", { name, exact: true });
const finding = () => page.getByRole("region", { name: "Selected finding" });
const json = async (path, surface = page) => {
  const response = await surface.request.get(`${base}/api${path}`);
  assert.equal(response.status(), 200, path);
  return response.json();
};
const postCount = (path) => requests.filter((r) => r.method === "POST" && r.path === path).length;
async function mode(name) {
  await button(name).click();
  if (name === "Outline") await page.locator(".map-outline").waitFor();
  else await page.locator(".map-canvas .react-flow__node").first().waitFor();
  assert.equal(await button(name).getAttribute("aria-pressed"), "true");
}
async function screenshot(surface, name, width, theme) {
  await surface.setViewportSize({ width, height: 1000 });
  if (await surface.locator("html").getAttribute("data-theme") !== theme)
    await button(theme === "dark" ? "Dark mode" : "Light mode", surface).click();
  await surface.evaluate(() => document.fonts.ready);
  if (await button("Fit map", surface).count()) await button("Fit map", surface).click();
  await surface.evaluate(() => {
    scrollTo({ top: 0, left: 0, behavior: "instant" });
    return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  assert(await surface.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), `${name}: page overflow`);
  await surface.screenshot({ path: join(out, `${name}.png`), fullPage: true });
}
async function signIn(surface, email) {
  await surface.goto(base);
  await surface.getByLabel("Email", { exact: true }).fill(email);
  await surface.getByLabel("Password", { exact: true }).fill(fixture.password);
  await button("Sign in", surface).click();
  await button("Sign out", surface).waitFor();
}
function assertMetadata(data) {
  assert.deepEqual(Object.keys(data).sort(), ["flag_count", "disputed_count", "disputed_by_status", "node_count", "check_this_count", "disputes", "next_cursor"].sort());
  assert.deepEqual(Object.keys(data.disputed_by_status).sort(), ["correct", "incorrect", "missing", "not_covered"].sort());
  assert.equal(Object.values(data.disputed_by_status).reduce((a, b) => a + b, 0), data.disputed_count);
  for (const row of data.disputes)
    assert.deepEqual(Object.keys(row).sort(), ["flag_id", "original_status", "disputed_at"].sort());
  assert(!JSON.stringify(data).includes(fixture.privateMarker));
  assert(!JSON.stringify(data).includes(fixture.owner));
}
let adminPage;
try {
  await page.goto(base);
  await button("Create an account").click();
  await page.getByLabel("Email", { exact: true }).fill(`dispute-owner-${Date.now()}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill(fixture.password);
  await button("Create an account").click();
  await page.getByLabel("Course name", { exact: true }).fill(`${fixture.privateMarker} browser course`);
  await button("Create course").click();
  await page.waitForFunction(() => !document.querySelector("input[type=file]")?.disabled);
  await page.getByLabel("Choose files").setInputFiles({ name: "private-review-notes.txt", mimeType: "text/plain",
    buffer: Buffer.from(`${fixture.privateMarker}: A cache stores copies of frequently used data. Caching uses an eviction policy to choose which stored data to remove. These are synthetic browser notes.`) });
  await button("Upload files").click();
  await button("View passages from private-review-notes.txt").waitFor();
  const mapResponse = page.waitForResponse((r) => r.request().method() === "POST" && /\/maps$/.test(new URL(r.url()).pathname));
  await button("Build my map").click();
  const map = await (await mapResponse).json();
  assert.equal(map.nodes.length, 4);
  assert.equal(map.nodes.filter((node) => node.check_this).length, 1);
  assert.equal(map.nodes.at(-1).label.length, 119);
  const courseId = map.course_id;
  await button("Explain").click();
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await page.getByLabel("Your explanation", { exact: true }).fill(`I remember the title of these notes but left out how caching works. ${fixture.privateMarker}`);
  const compareResponse = page.waitForResponse((r) => r.request().method() === "POST" && /\/explanations$/.test(new URL(r.url()).pathname));
  await button("Compare with my materials").click();
  const original = await (await compareResponse).json();
  assert.deepEqual(original.counts, { correct: 1, incorrect: 1, missing: 1, not_covered: 1, disputed: 0, unjudged: 0 });
  const wrong = original.flags.find((flag) => flag.status === "incorrect");
  const missing = original.flags.find((flag) => flag.status === "missing");
  await button("Get a hint").click();
  await button("Show the passage").click();
  await button("Fix this concept").click();
  await button("Create quiz").click();
  await page.locator("fieldset.fix-question").nth(2).waitFor();
  const questions = page.locator("fieldset.fix-question");
  for (let i = 0; i < 3; i++) await questions.nth(i).getByRole("radio").nth(i === 2 ? 0 : 1).check();
  await button("Back to comparison").click();
  await button("Dispute this flag").waitFor();
  assert.equal(await finding().locator("blockquote").count(), 0, "navigation retains hint-first boundary");
  const callsBefore = await readFile(join(out, "model-calls.jsonl"), "utf8");
  await button("Dispute this flag").click();
  await finding().getByText("Disputed", { exact: true }).waitFor();
  assert.equal(await finding().locator("blockquote").count(), 0, "disputing must not reveal an answer");
  assert.equal(await button("Get a hint").count(), 0);
  assert.equal(await button("Fix this concept").count(), 0);
  const saved = await json(`/explanations/${original.id}`);
  assert.equal(saved.flags.find((flag) => flag.id === wrong.id).status, "incorrect");
  assert.equal(saved.flags.find((flag) => flag.id === wrong.id).disputed, true);
  assert.equal(saved.counts.incorrect, 0);
  assert.equal(saved.counts.disputed, 1);
  assert.equal(saved.text, original.text);
  assert.equal(saved.map_id, original.map_id);
  const postsAfter = requests.filter((r) => r.method === "POST").length;
  for (const name of ["Graph", "Spring", "Outline", "Graph"]) {
    await mode(name);
    const inspect = button("Inspect Caching (Disputed)");
    await inspect.waitFor();
    await button(`Inspect ${map.nodes.at(-1).label} (Not covered)`).waitFor();
    assert.equal(await inspect.getAttribute("aria-pressed"), "true");
    assert.equal(await finding().locator("blockquote").count(), 0);
  }
  assert.equal(requests.filter((r) => r.method === "POST").length, postsAfter);
  await mode("Spring");
  await screenshot(page, "compare-spring-desktop-light", 1440, "light");
  await button("Original feedback").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  assert.notEqual(await button("Original feedback").evaluate((el) => getComputedStyle(el).outlineStyle), "none");
  await page.keyboard.press("Enter");
  await finding().getByText(/Original status: Wrong link/).waitFor();
  assert.match(await finding().innerText(), new RegExp(fixture.privateMarker));
  await mode("Graph");
  await screenshot(page, "compare-graph-desktop-dark", 1440, "dark");
  await mode("Outline");
  await screenshot(page, "compare-outline-narrow-dark", 390, "dark");
  await mode("Graph");
  await screenshot(page, "compare-graph-narrow-light", 390, "light");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await button("Fix").click();
  await page.getByText("The original flag is disputed. You can continue this quiz as practice.").waitFor();
  for (let i = 0; i < 3; i++) assert(await page.locator("fieldset.fix-question").nth(i).getByRole("radio").nth(i === 2 ? 0 : 1).isChecked());
  await page.getByText("Notebook now: 1 open · 0 fixed.", { exact: true }).waitFor();
  await button("Notebook").click();
  await page.getByRole("heading", { name: "Cache concept 3", exact: true }).waitFor();
  const notebook = await json(`/courses/${courseId}/notebook`);
  assert.equal(notebook.open_count, 1);
  assert.equal(notebook.fixed_count, 0);
  assert(!notebook.open.some((item) => item.node_id === wrong.node_id));
  assert.equal((await json(`/courses/${courseId}/review`)).items.length, 1);
  assert.equal(await readFile(join(out, "model-calls.jsonl"), "utf8"), callsBefore);
  checks.push("Real upload/build/compare; owner dispute neutral in Graph/Spring/Outline; explicit original feedback; saved raw status; no extra model calls; Fix choices and quiz retained; Notebook removes gap without awarding a fix");

  // A lost reply follows a real commit; progress fails until an explicit GET retry.
  await button("Compare").click();
  await page.getByRole("list", { name: "Flags" }).getByRole("button", { name: "Cache concept 3 : Skipped", exact: true }).click();
  let failProgress = true;
  const progressPattern = new RegExp(`/api/courses/${courseId}/(notebook|review)$`);
  await page.route(progressPattern, async (route) => {
    if (failProgress) await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ detail: "Synthetic unavailable" }) });
    else await route.continue();
  });
  await page.route(`**/api/flags/${missing.id}/dispute`, async (route) => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await route.abort("failed");
  }, { times: 1 });
  await button("Dispute this flag").click();
  await button("Refresh results").waitFor();
  assert.equal(postCount(`/api/flags/${missing.id}/dispute`), 1);
  failProgress = false;
  await button("Refresh results").click();
  await page.getByText("Dispute status refreshed.", { exact: true }).waitFor();
  assert.equal(postCount(`/api/flags/${missing.id}/dispute`), 1);
  await page.unroute(progressPattern);
  const compareWrites = postCount(`/api/maps/${map.id}/explanations`);
  const callsBeforeReload = await readFile(join(out, "model-calls.jsonl"), "utf8");
  assert(!(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).includes(fixture.privateMarker));
  await page.reload();
  await page.getByRole("heading", { name: "Compare your explanation", exact: true }).waitFor();
  await page.getByText(`Saved explanation #${original.id} · Map #${map.id}`, { exact: true }).waitFor();
  await page.getByRole("list", { name: "Flags" }).getByRole("button", { name: "Caching : Disputed", exact: true }).click();
  await finding().getByText("Disputed", { exact: true }).waitFor();
  assert.equal(postCount(`/api/maps/${map.id}/explanations`), compareWrites);
  assert.equal(await readFile(join(out, "model-calls.jsonl"), "utf8"), callsBeforeReload);
  await button("Notebook").click();
  await page.getByText("All caught up", { exact: true }).waitFor();
  assert.equal((await json(`/courses/${courseId}/notebook`)).fixed_count, 0);
  await page.reload();
  await page.getByText("All caught up", { exact: true }).waitFor();
  assert.equal((await json(`/explanations/${original.id}`)).counts.disputed, 2);
  assert.equal(requests.filter((r) => r.method === "POST" && /\/attempts$/.test(r.path)).length, 0);
  checks.push("Lost committed dispute reply plus failed progress GETs recovered through explicit GET-only retry; no repeated mutation, attempt, automatic quiz or fixed achievement; #compare reload restores exact historical explanation and neutral counts using only stored IDs, with no model/compare POST; Notebook reload persists derived progress");

  assert.equal((await page.request.post(`${base}/api/flags/${fixture.flagIds[0]}/dispute`)).status(), 404);
  assert.equal((await page.request.get(`${base}/api/admin/review`)).status(), 403);
  const adminReadsBefore = requests.filter((r) => r.account === "owner" && r.path === "/api/admin/review").length;
  await page.goto(`${base}/#admin-review`);
  await page.getByText("Admin review is available to administrators only.", { exact: true }).waitFor();
  assert.equal(requests.filter((r) => r.account === "owner" && r.path === "/api/admin/review").length, adminReadsBefore);
  assert.equal(await button("Admin review").count(), 0);
  const anonymous = await browser.newContext();
  assert.equal((await anonymous.request.get(`${base}/api/admin/review`)).status(), 401);
  assert.equal((await anonymous.request.post(`${base}/api/flags/${wrong.id}/dispute`)).status(), 401);
  await anonymous.close();
  const viewerContext = await browser.newContext();
  const viewerPage = await viewerContext.newPage();
  observe(viewerPage, "viewer");
  await signIn(viewerPage, fixture.viewer);
  assert.equal((await viewerPage.request.get(`${base}/api/shared-maps/${fixture.mapId}`)).status(), 200);
  assert.equal((await viewerPage.request.post(`${base}/api/flags/${fixture.flagIds[0]}/dispute`)).status(), 404);
  assert.equal((await viewerPage.request.get(`${base}/api/admin/review`)).status(), 403);
  await viewerPage.goto(`${base}/#admin-review`);
  await viewerPage.getByText("Admin review is available to administrators only.", { exact: true }).waitFor();
  assert(!requests.some((r) => r.account === "viewer" && r.path === "/api/admin/review"));
  await viewerContext.close();
  checks.push("Anonymous 401, foreign owner/admin-dispute privacy 404, student/viewer admin 403; shared-map viewer cannot dispute flags; direct non-admin hash makes no admin read");

  const adminContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  adminPage = await adminContext.newPage();
  observe(adminPage, "admin");
  adminPage.on("response", async (response) => {
    if (new URL(response.url()).pathname === "/api/admin/review" && response.ok()) {
      const body = await response.json();
      assertMetadata(body);
      adminPayloads.push(body);
    }
  });
  await signIn(adminPage, fixture.admin);
  assert.equal((await json("/courses", adminPage)).length, 0);
  assert.equal((await adminPage.request.post(`${base}/api/flags/${wrong.id}/dispute`)).status(), 404);
  const adminStart = requests.length;
  await button("Admin review", adminPage).click();
  await adminPage.getByRole("heading", { name: "Dispute review", exact: true }).waitFor();
  await adminPage.locator("tbody tr").nth(49).waitFor();
  assert.equal(await adminPage.locator("tbody tr").count(), 50);
  const totals = await json("/admin/review", adminPage);
  assertMetadata(totals);
  assert.equal(totals.disputed_count, 57);
  assert.equal(totals.flag_count, 59);
  assert.equal(totals.node_count, 5);
  assert.equal(totals.check_this_count, 2);
  assert(totals.next_cursor);
  await button("Load more", adminPage).click();
  await adminPage.locator("tbody tr").nth(56).waitFor();
  const ids = await adminPage.locator("tbody th").allTextContents();
  assert.equal(new Set(ids).size, 57);
  assert.equal(await button("Load more", adminPage).count(), 0);
  assert(!(await adminPage.locator(".admin-review").innerText()).includes(fixture.privateMarker));
  assert(requests.slice(adminStart).filter((r) => r.account === "admin").every((r) => r.method === "GET" && r.path === "/api/admin/review"));
  await screenshot(adminPage, "admin-desktop-light", 1440, "light");
  await screenshot(adminPage, "admin-narrow-dark", 390, "dark");
  const metadata = adminPage.getByRole("region", { name: "Recent dispute metadata", exact: true });
  await metadata.focus();
  for (let i = 0; i < 12; i++) await adminPage.keyboard.press("ArrowRight");
  await adminPage.waitForFunction(() => document.querySelector(".admin-review__table-wrap")?.scrollLeft > 0);
  await metadata.evaluate((region) => { region.scrollLeft = region.scrollWidth; });
  await adminPage.screenshot({ path: join(out, "admin-narrow-dark-scrolled.png"), fullPage: true });
  await button("Refresh", adminPage).click();
  await adminPage.locator("tbody tr").nth(49).waitFor();
  assert.equal(await adminPage.locator("tbody tr").count(), 50);
  assert.equal((await adminPage.request.get(`${base}/api/admin/review?cursor=invalid`)).status(), 422);
  assert.equal((await adminPage.request.get(`${base}/api/admin/review?limit=101`)).status(), 422);
  assert.equal((await page.request.delete(`${base}/api/maps/${map.id}`)).status(), 204);
  await button("Refresh", adminPage).click();
  await adminPage.locator("tbody tr").nth(49).waitFor();
  const afterDelete = await json("/admin/review", adminPage);
  assertMetadata(afterDelete);
  assert.equal(afterDelete.disputed_count, 55);
  assert.equal(afterDelete.flag_count, 55);
  assert.equal(afterDelete.node_count, 1);
  assert.equal(afterDelete.check_this_count, 1);
  await button("Load more", adminPage).click();
  await adminPage.locator("tbody tr").nth(54).waitFor();
  assert.equal(await adminPage.locator("tbody tr").count(), 55);
  checks.push("Admin without courses reads only strict metadata/counts; private sentinel absent from raw JSON and DOM; 50-row pagination with tied timestamps has no duplicates; Refresh resets pages; deletion updates retained totals; invalid cursors/limits rejected");
  checks.push("1440px desktop and 390px narrow light/dark screenshots: 119-character concept label wraps, neutral status and original feedback remain readable, no page overflow; explicit Fit map and keyboard-scrollable admin metadata region remain usable");
  assert.deepEqual(errors, []);
  const report = { browser: browser.version(), node: process.version,
    environment: JSON.parse(await readFile(join(out, "environment.json"), "utf8")),
    courseId, mapId: map.id, explanationId: original.id, checks, requests, errors,
    adminResponseCount: adminPayloads.length };
  await writeFile(join(out, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, requests: requests.length }, null, 2));
} catch (error) {
  await page.screenshot({ path: join(out, "failure-owner.png"), fullPage: true });
  if (adminPage) await adminPage.screenshot({ path: join(out, "failure-admin.png"), fullPage: true });
  await writeFile(join(out, "failure.json"), JSON.stringify({ message: String(error), checks, requests, errors,
    owner: await page.locator("body").innerText(), admin: adminPage ? await adminPage.locator("body").innerText() : null }, null, 2));
  throw error;
} finally {
  await browser.close();
}
