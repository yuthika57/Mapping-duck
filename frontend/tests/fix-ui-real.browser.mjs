/** Real API/storage smoke. Start fix-ui-server.py and Vite proxy first.
 * Requires PLAYWRIGHT_MODULE; artifacts and synthetic DB use FIX_UI_SMOKE_DIR.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
const moduleName = process.env.PLAYWRIGHT_MODULE ?? "playwright";
const { chromium } = await import(
  isAbsolute(moduleName) ? pathToFileURL(moduleName).href : moduleName
);
const base = process.env.FIX_UI_BASE_URL ?? "http://127.0.0.1:5189";
const out =
  process.env.FIX_UI_SMOKE_DIR ?? "/private/tmp/mappingduck-fix-ui-real";
await mkdir(out, { recursive: true });
await unlink(join(out, "model-off")).catch(() => {});
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_EXECUTABLE,
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
});
let page = await context.newPage();
page.setDefaultTimeout(15000);
const errors = [],
  requests = [],
  checks = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("request", (request) => {
  if (request.url().includes("/api/"))
    requests.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
    });
});
const btn = (name) => page.getByRole("button", { name, exact: true });
const get = async (path) => {
  const response = await page.request.get(`${base}/api${path}`);
  assert.equal(response.status(), 200, path);
  return response.json();
};
const choose = async (choices) => {
  const groups = page.locator("fieldset.fix-question");
  assert.equal(await groups.count(), choices.length);
  for (let i = 0; i < choices.length; i++)
    await groups.nth(i).getByRole("radio").nth(choices[i]).check();
};
try {
  await page.goto(base);
  await btn("Create an account").click();
  await page
    .getByLabel("Email", { exact: true })
    .fill(`fix-smoke-${Date.now()}@example.test`);
  await page
    .getByLabel("Password", { exact: true })
    .fill("Synthetic-browser-password-123");
  await btn("Create an account").click();
  await page
    .getByLabel("Course name", { exact: true })
    .fill("Synthetic Fix API verification");
  await btn("Create course").click();
  await page.waitForFunction(() => {
    const input = document.querySelector("input[type=file]");
    return input && !input.disabled;
  });
  await page.getByLabel("Choose files").setInputFiles({
    name: "fix-notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(
      "A cache stores copies of frequently used data. Caching uses an eviction policy to choose which stored data to remove. This synthetic material supports twelve named study concepts for repeatable UI verification.",
    ),
  });
  await btn("Upload files").click();
  await btn("View passages from fix-notes.txt").waitFor();
  await btn("Build my map").click();
  await page.getByRole("combobox", { name: /Saved map/ }).waitFor();
  const courseId = Number(
    await page
      .getByRole("combobox", { name: "Course", exact: true })
      .inputValue(),
  );
  const mapId = Number(
    await page.getByRole("combobox", { name: /Saved map/ }).inputValue(),
  );
  await btn("Explain").click();
  for (const checkbox of await page.getByRole("checkbox").all())
    await checkbox.check();
  await page
    .getByLabel("Your explanation", { exact: true })
    .fill(
      "I remember the title of these notes but have left out how caching works.",
    );
  await btn("Compare with my materials").click();
  await page
    .getByRole("heading", { name: "Compare your explanation", exact: true })
    .waitFor();
  const resultRequest = requests.findLast(
    (r) => /\/explanations$/.test(r.path) && r.method === "POST",
  );
  assert.equal(resultRequest.path, `/api/maps/${mapId}/explanations`);
  await btn("Get a hint").click();
  await btn("Show the passage").click();
  await btn("Fix this concept").click();
  await btn("Create quiz").waitFor();
  assert.equal(
    requests.filter((r) => r.method === "POST" && /\/quiz$/.test(r.path))
      .length,
    0,
  );
  await page
    .getByRole("button", { name: "Read full passage", exact: true })
    .first()
    .click();
  await page
    .getByText("Full passage · fix-notes.txt", { exact: false })
    .waitFor();
  await btn("Create quiz").click();
  await page.locator("fieldset.fix-question").nth(2).waitFor();
  const reviewBefore = await get(`/courses/${courseId}/review`);
  assert.equal(reviewBefore.open_count, 12);
  assert.equal(reviewBefore.items.length, 10);
  const quizId = reviewBefore.items.find(
    (item) => item.node_id === "n1",
  ).quiz_id;
  assert(quizId);
  const nbBefore = await get(`/courses/${courseId}/notebook`);
  const explanationId = nbBefore.open[0].explanation_id;
  const historyBefore = await get(`/explanations/${explanationId}`);
  await choose([1, 1, 0]);
  await btn("Check my answers").click();
  await page.getByRole("heading", { name: /1 \/ 3/ }).waitFor();
  await page
    .getByText("Notebook now: 11 open · 1 fixed.", { exact: true })
    .waitFor();
  const partial = await get(`/courses/${courseId}/notebook`);
  assert(partial.open.some((x) => x.node_id === "n1"));
  assert(partial.fixed.some((x) => x.node_id === "n2"));
  await page.screenshot({
    path: join(out, "partial-feedback.png"),
    fullPage: true,
  });
  await btn("Back to comparison").click();
  assert.deepEqual(await get(`/explanations/${explanationId}`), historyBefore);
  checks.push(
    "UI upload/build/explain/reveal/generate; partial failure fixes neighbor; historical comparison unchanged; 12 open topics capped at 10",
  );
  await btn("Notebook").click();
  await btn("Start weak topic review").click();
  await page.getByText("Saved quiz · 3 questions", { exact: false }).waitFor();
  await writeFile(join(out, "model-off"), "synthetic model outage");
  const originalPage = page;
  page = await page.context().newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.url().includes("/api/"))
      requests.push({
        method: request.method(),
        path: new URL(request.url()).pathname,
      });
  });
  await page.goto(`${base}/#fix`);
  await btn("Start weak topic review").click();
  await page.getByText("Saved quiz · 3 questions", { exact: false }).waitFor();
  await choose([0, 0, 0]);
  await btn("Check my answers").click();
  await page.getByRole("heading", { name: /3 \/ 3/ }).waitFor();
  await page
    .getByText("Notebook now: 10 open · 2 fixed.", { exact: true })
    .waitFor();
  assert.equal(
    requests.filter((r) => r.method === "POST" && /\/quiz$/.test(r.path))
      .length,
    1,
  );
  await btn("Next topic").click();
  await btn("Create quiz").waitFor();
  assert(
    !(await page
      .getByRole("heading", { name: "Caching", exact: true })
      .count()),
  );
  checks.push(
    "Saved quiz rediscovered in a fresh page (same session cookie) and graded with model unavailable; pass refreshes queue and explicit Next skips fixed neighbor",
  );
  await page.close();
  page = originalPage;
  await unlink(join(out, "model-off"));
  await btn("Map").click();
  await btn("Rebuild my map").click();
  await page.waitForFunction(
    (old) =>
      [...document.querySelectorAll("select")].some(
        (select) =>
          select.closest("label")?.textContent.includes("Saved map") &&
          Number(select.value) > old,
      ),
    mapId,
  );
  const newer = (await get(`/courses/${courseId}/maps`))[0];
  assert.notEqual(newer.id, mapId);
  await btn("Compare").click();
  await btn("Get a hint").click();
  await btn("Show the passage").click();
  await btn("Fix this concept").click();
  await page.getByText(`Map #${mapId}`, { exact: false }).waitFor();
  await page.getByText("Saved quiz · 3 questions", { exact: false }).waitFor();
  assert.equal(
    requests.filter((r) => r.method === "POST" && /\/quiz$/.test(r.path))
      .length,
    1,
  );
  assert.deepEqual(await get(`/explanations/${explanationId}`), historyBefore);
  checks.push(
    "Rebuilt map selected while historical Compare practice retains original map and known quiz",
  );
  await btn("Upload").click();
  await btn("Delete fix-notes.txt").click();
  await btn("Confirm delete").click();
  await page
    .getByText("No materials yet", { exact: false })
    .waitFor()
    .catch(() => {});
  await btn("Fix").click();
  await page
    .getByText("No reference passages are available.", { exact: false })
    .waitFor();
  assert.equal(await page.locator(".fix-source").count(), 0);
  if (await btn("Retake").count()) await btn("Retake").click();
  await choose([0, 0, 0]);
  await btn("Check my answers").click();
  await page.getByRole("heading", { name: /3 \/ 3/ }).waitFor();
  assert.equal(await page.locator(".fix-feedback .fix-source").count(), 0);
  await page.screenshot({
    path: join(out, "deleted-source-feedback.png"),
    fullPage: true,
  });
  checks.push(
    "Real document deletion removes live source context; server grades saved quiz with unavailable sources and no archived quote rendered",
  );
  assert.deepEqual(errors, []);
  await writeFile(
    join(out, "report.json"),
    JSON.stringify(
      {
        browser: browser.version(),
        base,
        courseId,
        mapId,
        quizId,
        checks,
        requests,
        errors,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        checks,
        requests: requests.length,
        output: out,
      },
      null,
      2,
    ),
  );
} catch (error) {
  await page.screenshot({ path: join(out, "failure.png"), fullPage: true });
  await writeFile(
    join(out, "failure.json"),
    JSON.stringify(
      { message: error.message, checks, errors, requests },
      null,
      2,
    ),
  );
  throw error;
} finally {
  await unlink(join(out, "model-off")).catch(() => {});
  await browser.close();
}
