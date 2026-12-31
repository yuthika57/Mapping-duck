import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
afterEach(() => vi.unstubAllGlobals());
describe("Exam API contracts", () => {
  it("sends all three question-keyed answers and request identity with session cookies", async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    const answers = [1, 2, 3].map((n) => ({
      question_id: `q${n}`,
      text: `Answer ${n}`,
    }));
    await api.createExam(5, "create-id");
    await api.submitExamAttempt(21, "attempt-id", answers);
    expect(fetch.mock.calls[0][0]).toBe("/api/maps/5/exams");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      request_id: "create-id",
    });
    expect(fetch.mock.calls[1][0]).toBe("/api/exams/21/attempts");
    expect(fetch.mock.calls[1][1]).toMatchObject({
      method: "POST",
      credentials: "include",
    });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      request_id: "attempt-id",
      answers,
    });
  });
  it("uses read-only paginated history and operation-scoped cancellation", async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    await api.listExams(5, 9);
    await api.getExam(21);
    await api.listExamAttempts(21, 40);
    await api.getExamAttempt(42);
    await api.getExamRequest("a/b");
    const context = {
      operation: "grade" as const,
      course_id: 1,
      map_id: 5,
      exam_id: 21,
    };
    await api.cancelExamRequest("a/b", context);
    expect(fetch.mock.calls.map((call) => call[0])).toEqual([
      "/api/maps/5/exams?cursor=9",
      "/api/exams/21",
      "/api/exams/21/attempts?cursor=40",
      "/api/exam-attempts/42",
      "/api/exam-requests/a%2Fb",
      "/api/exam-requests/a%2Fb/cancel",
    ]);
    fetch.mock.calls
      .slice(0, 5)
      .forEach((call) => expect(call[1].method).toBeUndefined());
    expect(JSON.parse(fetch.mock.calls[5][1].body)).toEqual(context);
  });
});
