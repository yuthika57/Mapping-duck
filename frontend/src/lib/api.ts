/** Contracts from backend/app/auth/router.py and backend/app/uploads/router.py. */
export type User = {
  id: number;
  email: string;
  role: "student" | "viewer" | "admin";
};
export type Credentials = { email: string; password: string };
/** Sign-up only: a study partner or TA signs up as a viewer. */
export type Registration = Credentials & { role?: "student" | "viewer" };
export type Health = { status: string; database: "ok" | "unavailable" };
export type Course = { id: number; name: string; document_count: number };
export type DocumentKind = "syllabus" | "slides" | "notes";
export type CourseDocument = {
  id: number;
  course_id: number;
  filename: string;
  file_type: "pdf" | "pptx" | "docx" | "txt" | "md";
  kind: DocumentKind;
  size_bytes: number;
  unit_count: number;
  passage_count: number;
  /** Upload response only: pages or slides whose text was read from pictures. */
  ocr_units?: number;
  /** Upload response only: picture-only pages past the per-file limit, not read. */
  ocr_skipped?: number;
};
export type Passage = {
  id: string;
  document_id: number;
  unit: number | null;
  location: string;
  text: string;
};

/** Contracts from backend/app/maps/router.py and backend/app/explain/router.py. */
export type MapCitation = {
  passage_id: string;
  location: string;
  quote: string;
};
export type MapNode = {
  id: string;
  label: string;
  summary: string;
  confidence: number;
  check_this: boolean;
  citations: MapCitation[];
};
export type MapEdge = {
  /** Stable server identity; absent in older saved/mock responses. */
  edge_id?: number;
  source: string;
  target: string;
  relation: string;
  confidence: number;
  citations: MapCitation[];
};
export type MapSummary = {
  id: number;
  course_id: number;
  created_at: string;
  node_count: number;
  edge_count: number;
  stale: boolean;
};
/** A file a map was built from. `deleted`: the file is gone (the map is stale). */
export type MapSource = {
  document_id: number | null;
  filename: string;
  deleted: boolean;
};
export type ConceptMap = MapSummary & {
  removed_count: number;
  /** The files the map was built from; null (or absent in older replies) for
   * maps built before sources were saved, which use every file in the course. */
  sources?: MapSource[] | null;
  nodes: MapNode[];
  edges: MapEdge[];
};
/** Contracts from backend/app/sharing/router.py: read-only map sharing. */
export type MapShare = {
  id: number;
  map_id: number;
  email: string;
  created_at: string;
};
export type SharedMapSummary = {
  map_id: number;
  course_name: string;
  /** Who shared it. */
  owner_email: string;
  shared_at: string;
  node_count: number;
  edge_count: number;
};
export const MAX_SHARES_PER_MAP = 20;
export type FlagStatus = "correct" | "incorrect" | "missing" | "not_covered";
export type Flag = {
  id: number;
  node_id: string;
  label: string;
  status: FlagStatus;
  reason: string;
  citation: MapCitation | null;
  student_quote: string | null;
  confidence: number;
  disputed: boolean;
};
/** One saved comparison, without its text and flags (newest first). */
export type ExplanationSummary = {
  id: number;
  map_id: number;
  course_id: number;
  topic: string[];
  created_at: string;
  counts: Record<FlagStatus | "unjudged" | "disputed", number>;
};
export type Explanation = {
  id: number;
  map_id: number;
  course_id: number;
  topic: string[];
  created_at: string;
  counts: Record<FlagStatus | "unjudged" | "disputed", number>;
  text: string;
  follow_up?: FollowUpPair | null;
  flags: Flag[];
  unjudged: string[];
  changed_count: number;
};
/** The duck's clarifying question before a compare (null: none needed). */
export type FollowUp = {
  question: string | null;
  node_id: string | null;
  label: string | null;
};
export type FollowUpPair = { question: string; answer: string };
/** A nudge for a red or gray concept, shown before its passage. */
export type Hint = {
  flag_id: number;
  nudge: string;
  location: string | null;
  source: "model" | "cached" | "fallback";
};
export const MAX_FOLLOW_UP_ANSWER_CHARS = 1000;

/** Admin review deliberately contains no student or generated prose. */
export type AdminReview = {
  flag_count: number;
  disputed_count: number;
  disputed_by_status: Record<FlagStatus, number>;
  node_count: number;
  check_this_count: number;
  disputes: {
    flag_id: number;
    original_status: FlagStatus;
    disputed_at: string;
  }[];
  next_cursor: string | null;
};

/** Contracts from backend/app/contradictions/router.py. */
export type ContradictionResolution =
  | "trust_notes"
  | "trust_materials"
  | "office_hours";
export type ContradictionSide = {
  claim: string;
  passage_id: string | null; // null once the cited file is deleted
  location: string | null;
  quote: string;
};
export type ContradictionItem = {
  id: number;
  topic: string;
  notes: ContradictionSide;
  materials: ContradictionSide; // slides or syllabus
  confidence: number;
  resolution: ContradictionResolution | null;
  resolved_at: string | null;
};
export type ContradictionCheck = {
  id: number;
  course_id: number;
  created_at: string;
  stale: boolean;
  notes_count: number;
  materials_count: number;
  removed_count: number;
  contradictions: ContradictionItem[];
};

/** Contracts from backend/app/notebook/router.py. */
export type NotebookColor = "red" | "gray";
export type NotebookOpenItem = {
  map_id: number;
  node_id: string;
  label: string;
  color: NotebookColor;
  reason: string;
  citation: MapCitation | null;
  student_quote: string | null;
  explanation_id: number;
  opened_at: string;
  times_red: number;
  times_gray: number;
  quiz_misses: number;
};
export type NotebookFixedItem = {
  map_id: number;
  node_id: string;
  label: string;
  fixed_at: string;
};
export type Notebook = {
  course_id: number;
  open_count: number;
  fixed_count: number;
  /** Concepts on the newest map, and how many are right most recently. */
  concept_count: number;
  correct_count: number;
  open: NotebookOpenItem[];
  fixed: NotebookFixedItem[];
};
export type ReviewItem = {
  map_id: number;
  node_id: string;
  label: string;
  color: NotebookColor;
  quiz_id: number | null;
  times_red: number;
  times_gray: number;
  quiz_misses: number;
};
export type Review = {
  course_id: number;
  open_count: number;
  skipped_count: number;
  items: ReviewItem[];
};

/** Saved quizzes intentionally contain no answer key or grading sources. */
export type QuizQuestion = {
  position: number;
  node_id: string;
  question: string;
  choices: string[];
};
export type Quiz = {
  id: number;
  map_id: number;
  node_id: string;
  created_at: string;
  removed_count: number;
  questions: QuizQuestion[];
};
export type QuizSource = {
  passage_id: string | null;
  location: string | null;
  quote: string;
};
export type QuizQuestionResult = {
  position: number;
  chosen: number;
  correct: boolean;
  answer_index: number;
  explanation: string;
  source: QuizSource;
};
export type QuizAttempt = {
  id: number;
  score: number;
  total: number;
  passed: boolean;
  results: QuizQuestionResult[];
};

/** Exam assessment is independent of Compare flags and Notebook progress. */
export type ExamTargetStatus = "understood" | "needs_practice" | "untested";
export type ExamState = "pending" | "completed" | "failed" | "cancelled";
export type ExamQuestion = { id: string; position: number; prompt: string };
export type Exam = {
  id: number;
  map_id: number;
  course_id: number;
  created_at: string;
  evidence_available: boolean;
  questions: ExamQuestion[];
};
export type ExamSummary = Omit<Exam, "questions" | "evidence_available"> & {
  attempt_count: number;
};
export type ExamAnswer = { question_id: string; text: string };
export type ExamCriterionResult = {
  id: string;
  target_id: string;
  status: ExamTargetStatus;
  reason: string;
  feedback: string;
  expected: string;
  student_quote: string | null;
  citation: MapCitation | null;
  evidence_available: boolean;
};
export type ExamTargetResult = {
  id: string;
  kind: "concept" | "relationship";
  node_id?: string;
  edge_id?: number;
  label: string;
  source?: string;
  target?: string;
  source_label?: string;
  target_label?: string;
  relation?: string;
  status: ExamTargetStatus;
  reason: string;
  criterion_ids: string[];
};
export type ExamCoverage = {
  total: number;
  asked: number;
  reliably_assessed: number;
  understood: number;
  needs_practice: number;
  untested: number;
};
export type ExamAttempt = {
  id: number;
  /** Accepted request identity supports recovery after browser markers are lost. */
  request_id?: string | null;
  exam_id: number;
  map_id: number;
  course_id: number;
  state: ExamState;
  answers: ExamAnswer[];
  created_at: string;
  completed_at: string | null;
  grading_complete: boolean;
  results: {
    questions: { question_id: string; status: ExamTargetStatus; criteria: ExamCriterionResult[] }[];
    targets: ExamTargetResult[];
    coverage: { concepts: ExamCoverage; relationships: ExamCoverage };
  } | null;
};
export type ExamAttemptSummary = Pick<ExamAttempt, "id" | "exam_id" | "state" | "created_at" | "grading_complete">;
export type ExamPage<T> = { items: T[]; next_cursor: number | null };
export type ExamRequestContext = {
  operation: "generate" | "grade";
  course_id: number;
  map_id: number;
  exam_id?: number;
};
export type ExamRequestReceipt = {
  request_id: string;
  operation: "generate" | "grade";
  state: ExamState;
  map_id: number;
  course_id: number;
  exam_id: number | null;
  attempt_id: number | null;
  error: string | null;
  /** "grading_unavailable" when a grade request failed and can be retried
   * with the same answers. Decide on this, never on the wording of `error`. */
  error_code?: "grading_unavailable" | null;
};
export const MAX_EXAM_ANSWER_CHARS = 2000;

export const MIN_EXPLANATION_CHARS = 20;
export const MAX_EXPLANATION_CHARS = 4000;
export const MAX_TOPIC_NODES = 30;

export const UPLOAD_ACCEPT = ".pdf,.pptx,.docx,.txt,.md";
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_DOCUMENTS_PER_COURSE = 40;
export const MAX_COURSES_PER_USER = 50;

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}

/** Early feedback only; the backend remains responsible for validating files. */
export function validateUpload(
  file: Pick<File, "name" | "size">,
): string | null {
  if (!/\.(pdf|pptx|docx|txt|md)$/i.test(file.name)) {
    return "This file type is not supported. Use PDF, PPTX, DOCX, TXT or MD.";
  }
  if (file.size > MAX_UPLOAD_BYTES) return "This file is larger than 20 MB.";
  if (file.size === 0) return "This file is empty.";
  return null;
}

function responseMessage(body: unknown, status: number): string {
  // FastAPI errors are either a fixed detail string or a list of validation
  // messages. Do not display a proxy's HTML response or validation input values.
  if (status < 500 && body && typeof body === "object" && "detail" in body) {
    const detail = body.detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      const messages = detail.flatMap((item: unknown) => {
        if (
          item &&
          typeof item === "object" &&
          "msg" in item &&
          typeof item.msg === "string"
        ) {
          return [item.msg];
        }
        return [];
      });
      if (messages.length) return [...new Set(messages)].join(" ");
    }
  }
  if (status === 401) return "Please sign in again to continue.";
  if (status === 403) return "You do not have access to this action.";
  if (status === 404)
    return "This item could not be found. Refresh and try again.";
  if (status === 413) return "This file is larger than 20 MB.";
  if (status === 429) return "Too many requests. Please wait and try again.";
  if (status >= 500)
    return "The server is having trouble. Please try again in a moment.";
  return "The request could not be completed. Please try again.";
}

type RequestOptions = RequestInit & { timeoutMs?: number };

async function request<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const { timeoutMs = 30_000, signal, ...init } = options;
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (typeof init.body === "string")
    headers.set("Content-Type", "application/json");

  try {
    // Keep the HttpOnly session in the browser's cookie jar. There is no token
    // or CSRF header in the current API contract. Relative URLs use Vite's proxy.
    const response = await fetch(`/api${path}`, {
      ...init,
      headers,
      credentials: "include",
      signal: controller.signal,
    });
    if (response.status === 204) return undefined as T;
    const body: unknown = await response.json().catch((error: unknown) => {
      if (controller.signal.aborted) throw error;
      return null;
    });
    if (!response.ok)
      throw new ApiError(
        responseMessage(body, response.status),
        response.status,
      );
    if (body === null) {
      throw new ApiError(
        "The server returned an unreadable response. Please try again.",
        response.status,
      );
    }
    return body as T;
  } catch (error) {
    if (timedOut) {
      throw new ApiError(
        "The request took too long. Refresh before trying again.",
        0,
      );
    }
    if (signal?.aborted || error instanceof ApiError) throw error;
    throw new ApiError(
      "The server is not reachable right now. Try again in a moment.",
      0,
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export const api = {
  health: (signal?: AbortSignal) => request<Health>("/health", { signal }),
  me: (signal?: AbortSignal) => request<User>("/auth/me", { signal }),
  register: (credentials: Registration) =>
    request<User>("/auth/register", {
      method: "POST",
      body: JSON.stringify(credentials),
    }),
  login: (credentials: Credentials) =>
    request<User>("/auth/login", {
      method: "POST",
      body: JSON.stringify(credentials),
    }),
  logout: () => request<void>("/auth/logout", { method: "POST" }),
  listCourses: (signal?: AbortSignal) =>
    request<Course[]>("/courses", { signal }),
  createCourse: (name: string) =>
    request<Course>("/courses", {
      method: "POST",
      body: JSON.stringify({ name: name.trim() }),
    }),
  getCourse: (id: number, signal?: AbortSignal) =>
    request<Course>(`/courses/${id}`, { signal }),
  deleteCourse: (id: number) =>
    request<void>(`/courses/${id}`, { method: "DELETE" }),
  listDocuments: (courseId: number, signal?: AbortSignal) =>
    request<CourseDocument[]>(`/courses/${courseId}/documents`, { signal }),
  uploadDocument: (
    courseId: number,
    file: File,
    kind: DocumentKind,
    signal?: AbortSignal,
  ) => {
    const validationError = validateUpload(file);
    if (validationError)
      return Promise.reject(new ApiError(validationError, 422));
    const body = new FormData();
    body.append("file", file);
    body.append("kind", kind);
    // The browser adds the multipart boundary. Do not set Content-Type here.
    return request<CourseDocument>(`/courses/${courseId}/documents`, {
      method: "POST",
      body,
      signal,
      // Scanned pages are read by the model: up to two calls, under nginx's 200 s.
      timeoutMs: 195_000,
    });
  },
  deleteDocument: (id: number) =>
    request<void>(`/documents/${id}`, { method: "DELETE" }),
  listPassages: (courseId: number, signal?: AbortSignal) =>
    request<Passage[]>(`/courses/${courseId}/passages`, { signal }),
  getPassage: (id: string, signal?: AbortSignal) =>
    request<Passage>(`/passages/${encodeURIComponent(id)}`, { signal }),
  listMaps: (courseId: number, signal?: AbortSignal) =>
    request<MapSummary[]>(`/courses/${courseId}/maps`, { signal }),
  getMap: (id: number, signal?: AbortSignal) =>
    request<ConceptMap>(`/maps/${id}`, { signal }),
  // Map building reads every file and can take a few minutes (two model
  // attempts of up to 90 s each, behind a 200 s proxy timeout).
  deleteMap: (id: number, signal?: AbortSignal) =>
    request<void>(`/maps/${id}`, { method: "DELETE", signal }),
  /** `documentIds`: the files to build from; omitted, every file in the course. */
  buildMap: (
    courseId: number,
    signal?: AbortSignal,
    documentIds?: number[],
  ) =>
    request<ConceptMap>(`/courses/${courseId}/maps`, {
      method: "POST",
      timeoutMs: 210_000,
      signal,
      ...(documentIds && {
        body: JSON.stringify({ document_ids: documentIds }),
      }),
    }),
  createExplanation: (
    mapId: number,
    topic: string[],
    text: string,
    signal?: AbortSignal,
    followUp?: FollowUpPair,
  ) =>
    request<Explanation>(`/maps/${mapId}/explanations`, {
      method: "POST",
      body: JSON.stringify(
        followUp ? { topic, text, follow_up: followUp } : { topic, text },
      ),
      timeoutMs: 120_000,
      signal,
    }),
  askFollowUp: (
    mapId: number,
    topic: string[],
    text: string,
    signal?: AbortSignal,
  ) =>
    request<FollowUp>(`/maps/${mapId}/follow-up`, {
      method: "POST",
      body: JSON.stringify({ topic, text }),
      timeoutMs: 70_000,
      signal,
    }),
  listExplanations: (mapId: number, signal?: AbortSignal) =>
    request<ExplanationSummary[]>(`/maps/${mapId}/explanations`, { signal }),
  getExplanation: (id: number, signal?: AbortSignal) =>
    request<Explanation>(`/explanations/${id}`, { signal }),
  disputeFlag: (flagId: number, signal?: AbortSignal) =>
    request<Explanation>(`/flags/${flagId}/dispute`, {
      method: "POST",
      signal,
    }),
  listShares: (mapId: number, signal?: AbortSignal) =>
    request<MapShare[]>(`/maps/${mapId}/shares`, { signal }),
  /** Sharing again with the same email returns the existing share. */
  createShare: (mapId: number, email: string, signal?: AbortSignal) =>
    request<MapShare>(`/maps/${mapId}/shares`, {
      method: "POST",
      body: JSON.stringify({ email: email.trim() }),
      signal,
    }),
  deleteShare: (shareId: number, signal?: AbortSignal) =>
    request<void>(`/shares/${shareId}`, { method: "DELETE", signal }),
  listSharedMaps: (signal?: AbortSignal) =>
    request<SharedMapSummary[]>("/shared-maps", { signal }),
  getSharedMap: (mapId: number, signal?: AbortSignal) =>
    request<ConceptMap>(`/shared-maps/${mapId}`, { signal }),
  /** Only passages the shared map cites; anything else is 404. */
  getSharedPassage: (mapId: number, passageId: string, signal?: AbortSignal) =>
    request<Passage>(
      `/shared-maps/${mapId}/passages/${encodeURIComponent(passageId)}`,
      { signal },
    ),
  getAdminReview: (cursor?: string | null, signal?: AbortSignal) =>
    request<AdminReview>(
      `/admin/review${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      { signal },
    ),
  getHint: (flagId: number, signal?: AbortSignal) =>
    request<Hint>(`/flags/${flagId}/hint`, {
      method: "POST",
      timeoutMs: 70_000,
      signal,
    }),
  latestContradictionCheck: (courseId: number, signal?: AbortSignal) =>
    request<ContradictionCheck>(
      `/courses/${courseId}/contradiction-checks/latest`,
      { signal },
    ),
  // Reads the whole course like a map build, so it gets the same long timeout.
  runContradictionCheck: (courseId: number, signal?: AbortSignal) =>
    request<ContradictionCheck>(`/courses/${courseId}/contradiction-checks`, {
      method: "POST",
      timeoutMs: 210_000,
      signal,
    }),
  deleteContradictionCheck: (id: number, signal?: AbortSignal) =>
    request<void>(`/contradiction-checks/${id}`, { method: "DELETE", signal }),
  resolveContradiction: (
    id: number,
    resolution: ContradictionResolution | null,
    signal?: AbortSignal,
  ) =>
    request<ContradictionItem>(`/contradictions/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ resolution }),
      signal,
    }),
  /** `flagId`: the Compare finding that opened Fix. A red one makes the
   * first question test that mistake. */
  createQuiz: (
    mapId: number,
    nodeKey: string,
    signal?: AbortSignal,
    flagId?: number,
  ) =>
    request<Quiz>(`/maps/${mapId}/nodes/${encodeURIComponent(nodeKey)}/quiz`, {
      method: "POST",
      // Two 30-second model attempts plus retry delay; nginx permits 200 s.
      timeoutMs: 70_000,
      signal,
      ...(flagId !== undefined && {
        body: JSON.stringify({ flag_id: flagId }),
      }),
    }),
  getQuiz: (id: number, signal?: AbortSignal) =>
    request<Quiz>(`/quizzes/${id}`, { signal }),
  submitQuizAttempt: (id: number, answers: number[], signal?: AbortSignal) =>
    request<QuizAttempt>(`/quizzes/${id}/attempts`, {
      method: "POST",
      body: JSON.stringify({ answers }),
      signal,
    }),
  getNotebook: (courseId: number, signal?: AbortSignal) =>
    request<Notebook>(`/courses/${courseId}/notebook`, { signal }),
  getReview: (courseId: number, signal?: AbortSignal) =>
    request<Review>(`/courses/${courseId}/review`, { signal }),
  createExam: (mapId: number, requestId: string, signal?: AbortSignal) =>
    request<Exam | ExamRequestReceipt>(`/maps/${mapId}/exams`, {
      method: "POST", body: JSON.stringify({ request_id: requestId }),
      timeoutMs: 70_000, signal,
    }),
  listExams: (mapId: number, cursor?: number | null, signal?: AbortSignal) =>
    request<ExamPage<ExamSummary>>(`/maps/${mapId}/exams${cursor ? `?cursor=${cursor}` : ""}`, { signal }),
  getExam: (id: number, signal?: AbortSignal) =>
    request<Exam>(`/exams/${id}`, { signal }),
  submitExamAttempt: (id: number, requestId: string, answers: ExamAnswer[], signal?: AbortSignal) =>
    request<ExamAttempt | ExamRequestReceipt>(`/exams/${id}/attempts`, {
      method: "POST", body: JSON.stringify({ request_id: requestId, answers }),
      timeoutMs: 70_000, signal,
    }),
  listExamAttempts: (id: number, cursor?: number | null, signal?: AbortSignal) =>
    request<ExamPage<ExamAttemptSummary>>(`/exams/${id}/attempts${cursor ? `?cursor=${cursor}` : ""}`, { signal }),
  getExamAttempt: (id: number, signal?: AbortSignal) =>
    request<ExamAttempt>(`/exam-attempts/${id}`, { signal }),
  getExamRequest: (id: string, signal?: AbortSignal) =>
    request<ExamRequestReceipt>(`/exam-requests/${encodeURIComponent(id)}`, { signal }),
  cancelExamRequest: (id: string, context: ExamRequestContext, signal?: AbortSignal) =>
    request<ExamRequestReceipt>(`/exam-requests/${encodeURIComponent(id)}/cancel`, {
      method: "POST", body: JSON.stringify(context), signal,
    }),
};

/** Safe context for masked proxy/model failures; never display raw server HTML. */
export function operationError(
  failure: unknown,
  operation: "build" | "compare",
): string {
  if (!(failure instanceof ApiError)) return errorMessage(failure);
  const action =
    operation === "build" ? "build the map" : "check your explanation";
  if (failure.status === 413)
    return "These materials are too large to process together. Use a smaller set of source files and try again.";
  if (failure.status === 502)
    return `The model returned an unusable answer while trying to ${action}. Your work is still here. Try again when ready.`;
  if (failure.status === 503)
    return `The model is unavailable and could not ${action}. Your work is still here. Try again in a moment.`;
  if (failure.status >= 500)
    return `The server could not ${action}. Your work is still here. Try again in a moment.`;
  if (failure.status === 0 && operation === "build")
    return "The build response was lost or took too long. Reload saved maps before building again: the server may already have saved it.";
  if (failure.status === 0 && operation === "compare")
    return "The compare response was lost or took too long. Your draft is still here. The server may have saved a result; retrying can create another comparison.";
  return errorMessage(failure);
}
