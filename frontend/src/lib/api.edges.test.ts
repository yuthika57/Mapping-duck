import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  api,
  errorMessage,
  operationError,
  validateUpload,
} from "./api";

// More API client cases: the message for every status, validation detail
// handling, request headers, network failures and operationError wording.

function respond(status: number, body: unknown, contentType = "application/json") {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return vi.fn().mockResolvedValue(
    new Response(status === 204 ? null : text, {
      status,
      headers: { "Content-Type": contentType },
    }),
  );
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected the request to fail");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("error messages by status", () => {
  it.each([
    [401, "Please sign in again to continue."],
    [403, "You do not have access to this action."],
    [404, "This item could not be found. Refresh and try again."],
    [413, "This file is larger than 20 MB."],
    [429, "Too many requests. Please wait and try again."],
    [500, "The server is having trouble. Please try again in a moment."],
    [502, "The server is having trouble. Please try again in a moment."],
    [503, "The server is having trouble. Please try again in a moment."],
    [409, "The request could not be completed. Please try again."],
    [418, "The request could not be completed. Please try again."],
  ])("uses a fixed message for %i without a detail", async (status, message) => {
    vi.stubGlobal("fetch", respond(status, {}));
    const error = await failure(api.me());
    expect(error.status).toBe(status);
    expect(error.message).toBe(message);
  });

  it("prefers the server's detail text for client errors", async () => {
    vi.stubGlobal("fetch", respond(409, { detail: "An account with this email already exists." }));
    expect((await failure(api.me())).message).toBe("An account with this email already exists.");
  });

  it("never shows a 5xx detail, which may hold internals", async () => {
    vi.stubGlobal("fetch", respond(500, { detail: "Traceback: KeyError at line 42" }));
    const error = await failure(api.me());
    expect(error.message).not.toContain("Traceback");
  });

  it("joins distinct validation messages once each", async () => {
    vi.stubGlobal("fetch", respond(422, {
      detail: [
        { loc: ["body", "email"], msg: "Field required", type: "missing" },
        { loc: ["body", "password"], msg: "Field required", type: "missing" },
        { loc: ["body", "name"], msg: "String too long", type: "too_long" },
      ],
    }));
    expect((await failure(api.me())).message).toBe("Field required String too long");
  });

  it("falls back when validation items have no message", async () => {
    vi.stubGlobal("fetch", respond(422, { detail: [{ loc: ["body"] }, "text", null, 7] }));
    expect((await failure(api.me())).message).toBe(
      "The request could not be completed. Please try again.",
    );
  });

  it("ignores a detail that is neither text nor a list", async () => {
    vi.stubGlobal("fetch", respond(400, { detail: { nested: true } }));
    expect((await failure(api.me())).message).toBe(
      "The request could not be completed. Please try again.",
    );
  });

  it("does not show an HTML error page from a proxy", async () => {
    vi.stubGlobal("fetch", respond(404, "<html><body>nginx</body></html>", "text/html"));
    const error = await failure(api.me());
    expect(error.message).not.toContain("nginx");
    expect(error.message).toBe("This item could not be found. Refresh and try again.");
  });
});

describe("requests", () => {
  it("sends Accept and the session cookie on reads, with no JSON content type", async () => {
    const fetch = respond(200, { id: 1, email: "a@example.edu", role: "student" });
    vi.stubGlobal("fetch", fetch);
    await api.me();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("/api/auth/me");
    expect(init.credentials).toBe("include");
    const headers = new Headers(init.headers);
    expect(headers.get("Accept")).toBe("application/json");
    expect(headers.get("Content-Type")).toBeNull();
  });

  it("trims a course name before creating it", async () => {
    const fetch = respond(201, { id: 3, name: "OS", document_count: 0 });
    vi.stubGlobal("fetch", fetch);
    await api.createCourse("   OS   ");
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("/api/courses");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ name: "OS" });
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });

  it("deletes a course with DELETE and no body", async () => {
    const fetch = respond(204, null);
    vi.stubGlobal("fetch", fetch);
    await expect(api.deleteCourse(4)).resolves.toBeUndefined();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("/api/courses/4");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();
  });

  it("reads a course and its documents by id", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 4, name: "OS", document_count: 1 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    expect(await api.getCourse(4)).toEqual({ id: 4, name: "OS", document_count: 1 });
    expect(await api.listDocuments(4)).toEqual([]);
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(["/api/courses/4", "/api/courses/4/documents"]);
  });

  it("reports an unreachable server as status 0", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const error = await failure(api.me());
    expect(error.status).toBe(0);
    expect(error.message).toBe("The server is not reachable right now. Try again in a moment.");
  });

  it("rejects a successful reply whose body is not JSON", async () => {
    vi.stubGlobal("fetch", respond(200, "not json", "text/plain"));
    const error = await failure(api.me());
    expect(error.message).toBe("The server returned an unreadable response. Please try again.");
    expect(error.status).toBe(200);
  });

  it("does not start a request whose signal is already aborted as a network error", async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) =>
      init.signal?.aborted
        ? Promise.reject(new DOMException("Aborted", "AbortError"))
        : Promise.resolve(new Response("{}"))));
    await expect(api.me(controller.signal)).rejects.toThrow("Aborted");
  });
});

describe("errorMessage", () => {
  it("uses an Error's message", () => {
    expect(errorMessage(new Error("Boom."))).toBe("Boom.");
    expect(errorMessage(new ApiError("Nope.", 400))).toBe("Nope.");
  });

  it("uses a general message for anything else", () => {
    for (const value of ["text", 42, null, undefined, { message: "fake" }])
      expect(errorMessage(value)).toBe("Something went wrong. Please try again.");
  });
});

describe("operationError", () => {
  it.each([
    [413, "build", /too large to process together/],
    [502, "build", /unusable answer while trying to build the map/],
    [502, "compare", /unusable answer while trying to check your explanation/],
    [503, "build", /model is unavailable and could not build the map/],
    [503, "compare", /could not check your explanation/],
    [500, "build", /server could not build the map/],
    [504, "compare", /server could not check your explanation/],
    [0, "build", /build response was lost/],
    [0, "compare", /compare response was lost/],
  ] as const)("status %i while trying to %s", (status, operation, pattern) => {
    expect(operationError(new ApiError("raw", status), operation)).toMatch(pattern);
  });

  it("keeps the server's message for other client errors", () => {
    expect(operationError(new ApiError("Map not found.", 404), "build")).toBe("Map not found.");
  });

  it("handles failures that are not API errors", () => {
    expect(operationError(new Error("Oops."), "compare")).toBe("Oops.");
    expect(operationError("weird", "build")).toBe("Something went wrong. Please try again.");
  });

  it("never repeats raw server text for server errors", () => {
    expect(operationError(new ApiError("<html>502</html>", 502), "build")).not.toContain("<html>");
  });
});

describe("validateUpload", () => {
  const file = (name: string, size = 100) => ({ name, size });

  it.each(["a.pdf", "A.PDF", "deck.pptx", "w.DocX", "n.txt", "r.md"])("accepts %s", (name) => {
    expect(validateUpload(file(name))).toBeNull();
  });

  it.each(["a.doc", "a.ppt", "a", "a.pdf.exe", "image.png", "notes.TXT.zip"])("refuses %s", (name) => {
    expect(validateUpload(file(name))).toMatch(/not supported/);
  });

  it("checks the type before the size", () => {
    expect(validateUpload(file("a.exe", 0))).toMatch(/not supported/);
  });

  it("allows exactly 20 MB and refuses one byte more", () => {
    const limit = 20 * 1024 * 1024;
    expect(validateUpload(file("a.pdf", limit))).toBeNull();
    expect(validateUpload(file("a.pdf", limit + 1))).toBe("This file is larger than 20 MB.");
  });

  it("refuses an empty file", () => {
    expect(validateUpload(file("a.txt", 0))).toBe("This file is empty.");
  });
});
