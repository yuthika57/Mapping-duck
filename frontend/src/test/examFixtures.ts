import type { Exam, ExamAttempt, ExamSummary, MapSummary } from "../lib/api";
export const examFixture: Exam = {
  id: 21,
  map_id: 5,
  course_id: 1,
  created_at: "2026-12-04T12:00:00",
  evidence_available: true,
  questions: [
    { id: "q1", position: 0, prompt: "Explain caching in your own words." },
    { id: "q2", position: 1, prompt: "How does caching relate to memory?" },
    {
      id: "q3",
      position: 2,
      prompt: "Apply memory and caching to a repeated read.",
    },
  ],
};
export const examSummary: ExamSummary = {
  id: 21,
  map_id: 5,
  course_id: 1,
  created_at: examFixture.created_at,
  attempt_count: 1,
};
export const examMapFixture: MapSummary = {
  id: 5,
  course_id: 1,
  created_at: examFixture.created_at,
  stale: false,
  node_count: 3,
  edge_count: 1,
};
export const examAttemptFixture: ExamAttempt = {
  id: 42,
  exam_id: 21,
  map_id: 5,
  course_id: 1,
  state: "completed",
  created_at: "2026-12-04T12:01:00",
  completed_at: "2026-12-04T12:01:05",
  grading_complete: true,
  answers: examFixture.questions.map((q) => ({
    question_id: q.id,
    text: `Answer to ${q.id}`,
  })),
  results: {
    questions: examFixture.questions.map((q, index) => ({
      question_id: q.id,
      status: index === 1 ? "needs_practice" : "understood",
      criteria: [
        {
          id: `${q.id}c1`,
          target_id: index === 1 ? "edge:1" : `node:n${index === 0 ? 1 : 2}`,
          status: index === 1 ? "needs_practice" : "understood",
          reason: index === 1 ? "contradiction" : "demonstrated",
          feedback:
            index === 1
              ? "The relationship needs another look."
              : "The requested idea is demonstrated.",
          expected: "Caching stores data for quicker repeated access.",
          student_quote: index === 1 ? "Answer to q2" : null,
          evidence_available: true,
          citation: {
            passage_id: "p1",
            location: "systems.txt, paragraph 1",
            quote: "Caching stores data for quicker repeated access.",
          },
        },
      ],
    })),
    targets: [
      {
        id: "node:n1",
        kind: "concept",
        node_id: "n1",
        label: "Caching",
        status: "understood",
        reason: "demonstrated",
        criterion_ids: ["q1c1"],
      },
      {
        id: "node:n2",
        kind: "concept",
        node_id: "n2",
        label: "Memory",
        status: "understood",
        reason: "demonstrated",
        criterion_ids: ["q3c1"],
      },
      {
        id: "node:n3",
        kind: "concept",
        node_id: "n3",
        label: "Scheduling",
        status: "untested",
        reason: "not_asked",
        criterion_ids: [],
      },
      {
        id: "edge:1",
        kind: "relationship",
        edge_id: 1,
        source: "n1",
        target: "n2",
        source_label: "Caching",
        target_label: "Memory",
        label: "Caching uses Memory",
        relation: "uses",
        status: "needs_practice",
        reason: "contradiction",
        criterion_ids: ["q2c1"],
      },
    ],
    coverage: {
      concepts: {
        total: 3,
        asked: 2,
        reliably_assessed: 2,
        understood: 2,
        needs_practice: 0,
        untested: 1,
      },
      relationships: {
        total: 1,
        asked: 1,
        reliably_assessed: 1,
        understood: 0,
        needs_practice: 1,
        untested: 0,
      },
    },
  },
};
