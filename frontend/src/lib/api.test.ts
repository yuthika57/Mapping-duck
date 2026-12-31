import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, MAX_UPLOAD_BYTES, operationError, validateUpload } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("API client", () => {
  it("disputes by numeric flag ID with no text body and reads encoded admin cursors", async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", fetch);
    await api.disputeFlag(12);
    await api.getAdminReview();
    await api.getAdminReview("next+/=");
    expect(fetch.mock.calls[0][0]).toBe("/api/flags/12/dispute");
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: "POST", credentials: "include" });
    expect(fetch.mock.calls[0][1].body).toBeUndefined();
    expect(fetch.mock.calls[1][0]).toBe("/api/admin/review");
    expect(fetch.mock.calls[2][0]).toBe("/api/admin/review?cursor=next%2B%2F%3D");
    expect(fetch.mock.calls[2][1].method).toBeUndefined();
  });
  it("sends JSON and the session cookie when signing in", async () => {
    const user = { id: 7, email: "student@example.edu", role: "student" };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(user)));
    vi.stubGlobal("fetch", fetch);

    await expect(api.login({ email: user.email, password: "a test password" })).resolves.toEqual(user);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe("/api/auth/login");
    expect(options.credentials).toBe("include");
    expect(options.method).toBe("POST");
    expect(options.headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(options.body)).toEqual({ email: user.email, password: "a test password" });
  });

  it("lets the browser set the multipart boundary and includes the document kind", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 3 })));
    vi.stubGlobal("fetch", fetch);
    const file = new File(["A cache stores copies of frequently used data."], "notes.txt");

    await api.uploadDocument(2, file, "notes");
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe("/api/courses/2/documents");
    expect(options.body.get("file")).toBe(file);
    expect(options.body.get("kind")).toBe("notes");
    expect(options.headers.has("Content-Type")).toBe(false);
    expect(options.credentials).toBe("include");
  });

  it("accepts empty successful responses when signing out and deleting", async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal("fetch", fetch);

    await expect(api.logout()).resolves.toBeUndefined();
    await expect(api.deleteDocument(3)).resolves.toBeUndefined();
    await expect(api.deleteCourse(2)).resolves.toBeUndefined();
    await expect(api.deleteMap(5)).resolves.toBeUndefined();
    expect(fetch.mock.calls[fetch.mock.calls.length - 1][0]).toBe("/api/maps/5");
    expect(fetch.mock.calls[fetch.mock.calls.length - 1][1]).toMatchObject({ method: "DELETE", credentials: "include" });
  });

  it("preserves a session-expiry status and backend error message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: "Please sign in." }), { status: 401 }),
    ));

    await expect(api.listCourses()).rejects.toMatchObject({
      name: "ApiError", status: 401, message: "Please sign in.",
    });
  });

  it("extracts validation messages without displaying submitted values", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      detail: [{ loc: ["body", "name"], msg: "String should have at least 1 character", input: "private input" }],
    }), { status: 422 })));

    await expect(api.createCourse("")).rejects.toMatchObject({
      status: 422, message: "String should have at least 1 character",
    });
  });

  it("provides a useful message for non-JSON proxy failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<h1>Bad Gateway</h1>", { status: 502 })));

    await expect(api.me()).rejects.toMatchObject({
      status: 502, message: "The server is having trouble. Please try again in a moment.",
    });
  });

  it.each([502, 503])("provides operation-specific recovery for %s without exposing model/proxy details", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: "private model text <h1>proxy</h1>" }), { status })));
    let failure: unknown;
    try { await api.createExplanation(5, ["n1"], "My explanation about LRU."); } catch (error) { failure = error; }
    const message = operationError(failure, "compare");
    expect(message).toContain("check your explanation");
    expect(message).toContain("Your work is still here");
    expect(message).not.toContain("private model text");
    expect(message).not.toContain("<h1>");
  });

  it("rejects malformed successful responses instead of rendering them as data", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<!doctype html>")));
    await expect(api.listCourses()).rejects.toBeInstanceOf(ApiError);
  });

  it("allows an obsolete read to be cancelled without reporting a network failure", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    })));
    const controller = new AbortController();
    const result = api.listDocuments(2, controller.signal);
    controller.abort();

    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });

  it("times out a slow request without automatically resubmitting it", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    vi.stubGlobal("fetch", fetch);
    const result = expect(api.createCourse("Systems")).rejects.toMatchObject({ status: 0, message: expect.stringContaining("too long") });
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["build", 210_000],
    ["compare", 120_000],
  ] as const)("retains the %s timeout and never retries the POST", async (operation, timeout) => {
    vi.useFakeTimers();
    const fetch = vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    vi.stubGlobal("fetch", fetch);
    const request = operation === "build" ? api.buildMap(2) : api.createExplanation(5, ["n1"], "A sufficiently long explanation.");
    const result = expect(request).rejects.toMatchObject({ status: 0, message: expect.stringContaining("too long") });
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses encoded quiz targets, saved GETs and ordered zero-based attempt answers", async () => {
    const fetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify({ id: 21 }))),
      );
    vi.stubGlobal("fetch", fetch);
    await api.createQuiz(5, "node / one");
    await api.getQuiz(21);
    await api.submitQuizAttempt(21, [0, 3, 1]);
    expect(fetch.mock.calls[0][0]).toBe(
      "/api/maps/5/nodes/node%20%2F%20one/quiz",
    );
    expect(fetch.mock.calls[0][1]).toMatchObject({
      method: "POST",
      credentials: "include",
    });
    expect(fetch.mock.calls[0][1].body).toBeUndefined();
    expect(fetch.mock.calls[1][0]).toBe("/api/quizzes/21");
    expect(fetch.mock.calls[1][1].method).toBeUndefined();
    expect(fetch.mock.calls[2][0]).toBe("/api/quizzes/21/attempts");
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({
      answers: [0, 3, 1],
    });
  });

  it.each([
    ["generation", 70_000],
    ["saved read", 30_000],
    ["grading", 30_000],
  ] as const)(
    "uses the %s timeout without retrying",
    async (operation, timeout) => {
      vi.useFakeTimers();
      const fetch = vi.fn(
        (_url: string, options: RequestInit) =>
          new Promise((_resolve, reject) => {
            options.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      );
      vi.stubGlobal("fetch", fetch);
      const pending =
        operation === "generation"
          ? api.createQuiz(5, "n1")
          : operation === "saved read"
            ? api.getQuiz(21)
            : api.submitQuizAttempt(21, [0]);
      const result = expect(pending).rejects.toMatchObject({ status: 0 });
      await vi.advanceTimersByTimeAsync(timeout - 1);
      expect(fetch.mock.calls[0][1].signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("submits a topic to its selected map and permits cancellation on session changes", async () => {
    const fetch = vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const request = api.createExplanation(12, ["n2"], "My explanation about LRU.", controller.signal);
    expect(fetch.mock.calls[0][0]).toBe("/api/maps/12/explanations");
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ topic: ["n2"], text: "My explanation about LRU." });
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects unsupported, empty and oversized uploads before making a request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(validateUpload({ name: "notes.PDF", size: MAX_UPLOAD_BYTES })).toBeNull();
    expect(validateUpload({ name: "essay.docx", size: 1000 })).toBeNull();
    expect(validateUpload({ name: "old-essay.doc", size: 1000 })).toContain("DOCX");
    expect(validateUpload({ name: "notes.txt", size: MAX_UPLOAD_BYTES + 1 })).toContain("20 MB");
    expect(validateUpload({ name: "notes.txt", size: 0 })).toContain("empty");
    await expect(api.uploadDocument(2, new File(["text"], "notes.exe"), "notes")).rejects.toMatchObject({ status: 422 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
