"""Database tables.

Add new tables here (or in a module imported here) so Alembic sees them,
then create a migration: `alembic revision --autogenerate -m "..."`.
"""

from datetime import datetime

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base

ROLE_STUDENT = "student"
ROLE_ADMIN = "admin"  # the review / admin view (proposal: should-have)
# A study partner or TA: sees only maps shared with their email, read-only,
# and cannot create courses of their own (app/sharing).
ROLE_VIEWER = "viewer"


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    # Stored lower-cased, so sign-in is case-insensitive.
    email: Mapped[str] = mapped_column(String(255), unique=True, index=True)
    # Argon2 hash; the password itself is never stored.
    password_hash: Mapped[str] = mapped_column(String(255))
    role: Mapped[str] = mapped_column(String(20), default=ROLE_STUDENT)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    sessions: Mapped[list["AuthSession"]] = relationship(
        back_populates="user", cascade="all, delete-orphan"
    )


class AuthSession(Base):
    """A signed-in browser. The cookie holds a random token; only its
    SHA-256 is stored, so a leaked database does not leak live sessions."""

    __tablename__ = "auth_sessions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    # Naive UTC datetimes (MySQL DATETIME has no time zone).
    created_at: Mapped[datetime] = mapped_column(DateTime)
    expires_at: Mapped[datetime] = mapped_column(DateTime)

    user: Mapped[User] = relationship(back_populates="sessions")


# --- Courses, uploaded documents and their passages -----------------------
#
# Every row carries user_id, so every query can be scoped to the signed-in
# student (threat model: cross-user access). Deleting a course deletes its
# documents and passages (proposal: "Students can delete a course and all
# its files, passages and maps").

DOC_KINDS = ("syllabus", "slides", "notes")


class Course(Base):
    __tablename__ = "courses"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    documents: Mapped[list["Document"]] = relationship(
        back_populates="course", cascade="all, delete-orphan"
    )
    maps: Mapped[list["CourseMap"]] = relationship(
        back_populates="course", cascade="all, delete-orphan"
    )
    contradiction_checks: Mapped[list["ContradictionCheck"]] = relationship(
        cascade="all, delete-orphan", order_by="ContradictionCheck.id"
    )
    exam_requests: Mapped[list["ExamRequest"]] = relationship(cascade="all, delete-orphan")


class Document(Base):
    __tablename__ = "documents"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    course_id: Mapped[int] = mapped_column(ForeignKey("courses.id", ondelete="CASCADE"), index=True)
    # Display name only; files are stored under a generated name.
    filename: Mapped[str] = mapped_column(String(255))
    file_type: Mapped[str] = mapped_column(String(10))  # pdf, pptx, txt, md
    kind: Mapped[str] = mapped_column(String(20))  # syllabus, slides, notes
    size_bytes: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64))
    storage_path: Mapped[str] = mapped_column(String(255))
    # Pages (PDF), slides (PPTX) or 1 (text).
    unit_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    course: Mapped[Course] = relationship(back_populates="documents")
    passages: Mapped[list["Passage"]] = relationship(
        back_populates="document", cascade="all, delete-orphan", order_by="Passage.ordinal"
    )


class Passage(Base):
    """A citable piece of a document: one page or slide, or part of one."""

    __tablename__ = "passages"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    course_id: Mapped[int] = mapped_column(ForeignKey("courses.id", ondelete="CASCADE"), index=True)
    document_id: Mapped[int] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), index=True
    )
    ordinal: Mapped[int] = mapped_column(Integer)  # order within the document
    # Page or slide number (1-based); None for text files.
    unit: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Human-readable source, e.g. "week5-slides.pptx, slide 18".
    location: Mapped[str] = mapped_column(String(300))
    text: Mapped[str] = mapped_column(Text)
    # Filled by the embedding step (Nov 29); a list of floats.
    embedding: Mapped[list[float] | None] = mapped_column(JSON, nullable=True)

    document: Mapped[Document] = relationship(back_populates="passages")

    @property
    def public_id(self) -> str:
        """The ID the model cites and the validator checks, e.g. "p42"."""
        return f"p{self.id}"


# --- Concept maps ------------------------------------------------------------
#
# A map is built from one course's passages (app/maps/router.py). Only the
# map row carries user_id: nodes, edges and citations are reached through
# their map, never looked up on their own. Every node and edge has at least
# one citation, already checked by the validator (app/ai/validator.py).


class CourseMap(Base):
    __tablename__ = "course_maps"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    course_id: Mapped[int] = mapped_column(ForeignKey("courses.id", ondelete="CASCADE"), index=True)
    # sha256 of the passage ids the map was built from. When the course's
    # files change, the hash no longer matches and the map is shown as stale.
    passages_hash: Mapped[str] = mapped_column(String(64))
    passage_count: Mapped[int] = mapped_column(Integer)
    # Nodes, edges and citations the validator removed (for the UI and eval).
    removed_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    course: Mapped[Course] = relationship(back_populates="maps")
    nodes: Mapped[list["MapNode"]] = relationship(
        back_populates="map", cascade="all, delete-orphan", order_by="MapNode.id"
    )
    edges: Mapped[list["MapEdge"]] = relationship(
        back_populates="map", cascade="all, delete-orphan", order_by="MapEdge.id"
    )
    quizzes: Mapped[list["FixQuiz"]] = relationship(
        back_populates="map", cascade="all, delete-orphan", order_by="FixQuiz.id"
    )
    exams: Mapped[list["Exam"]] = relationship(cascade="all, delete-orphan")
    # Deleting a map deletes the explanations checked against it.
    explanations: Mapped[list["Explanation"]] = relationship(
        cascade="all, delete-orphan", order_by="Explanation.id"
    )
    shares: Mapped[list["MapShare"]] = relationship(
        back_populates="map", cascade="all, delete-orphan", order_by="MapShare.id"
    )
    # The files the student chose to build from. Empty for maps built before
    # sources were saved: those use every file in the course.
    sources: Mapped[list["MapSource"]] = relationship(
        back_populates="map", cascade="all, delete-orphan", order_by="MapSource.id"
    )


class MapSource(Base):
    """One file a map was built from. The filename is copied so the map can
    still say what it was built from after the file is deleted."""

    __tablename__ = "map_sources"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    map_id: Mapped[int] = mapped_column(
        ForeignKey("course_maps.id", ondelete="CASCADE"), index=True
    )
    # Null once the file is deleted; the map is then stale.
    document_id: Mapped[int | None] = mapped_column(
        ForeignKey("documents.id", ondelete="SET NULL"), nullable=True, index=True
    )
    filename: Mapped[str] = mapped_column(String(255))

    map: Mapped[CourseMap] = relationship(back_populates="sources")


class MapNode(Base):
    __tablename__ = "map_nodes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    map_id: Mapped[int] = mapped_column(
        ForeignKey("course_maps.id", ondelete="CASCADE"), index=True
    )
    key: Mapped[str] = mapped_column(String(20))  # "n1", "n2", ... within its map
    label: Mapped[str] = mapped_column(String(120))
    summary: Mapped[str] = mapped_column(String(500))
    confidence: Mapped[float] = mapped_column(Float)
    check_this: Mapped[bool] = mapped_column(Boolean, default=False)  # fade in the UI

    map: Mapped[CourseMap] = relationship(back_populates="nodes")
    citations: Mapped[list["MapCitation"]] = relationship(
        foreign_keys="MapCitation.node_id", cascade="all, delete-orphan",
        order_by="MapCitation.id",
    )


class MapEdge(Base):
    __tablename__ = "map_edges"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    map_id: Mapped[int] = mapped_column(
        ForeignKey("course_maps.id", ondelete="CASCADE"), index=True
    )
    source_id: Mapped[int] = mapped_column(ForeignKey("map_nodes.id", ondelete="CASCADE"))
    target_id: Mapped[int] = mapped_column(ForeignKey("map_nodes.id", ondelete="CASCADE"))
    relation: Mapped[str] = mapped_column(String(60))
    confidence: Mapped[float] = mapped_column(Float)

    map: Mapped[CourseMap] = relationship(back_populates="edges")
    source: Mapped[MapNode] = relationship(foreign_keys=[source_id])
    target: Mapped[MapNode] = relationship(foreign_keys=[target_id])
    citations: Mapped[list["MapCitation"]] = relationship(
        foreign_keys="MapCitation.edge_id", cascade="all, delete-orphan",
        order_by="MapCitation.id",
    )


class MapCitation(Base):
    """One checked citation of a node or an edge (exactly one of the two)."""

    __tablename__ = "map_citations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    node_id: Mapped[int | None] = mapped_column(
        ForeignKey("map_nodes.id", ondelete="CASCADE"), nullable=True, index=True
    )
    edge_id: Mapped[int | None] = mapped_column(
        ForeignKey("map_edges.id", ondelete="CASCADE"), nullable=True, index=True
    )
    passage_id: Mapped[int] = mapped_column(
        ForeignKey("passages.id", ondelete="CASCADE"), index=True
    )
    quote: Mapped[str] = mapped_column(String(500))

    passage: Mapped[Passage] = relationship()


# --- Explanations and their flags -------------------------------------------
#
# An explanation is what a student typed about a topic of one map, and its
# flags are the validated result of the compare step (app/explain/router.py).
# Like maps, only the parent row carries user_id: flags are reached through
# their explanation, never looked up on their own.

FLAG_STATUSES = ("correct", "incorrect", "missing", "not_covered")


class Explanation(Base):
    __tablename__ = "explanations"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    course_id: Mapped[int] = mapped_column(ForeignKey("courses.id", ondelete="CASCADE"), index=True)
    map_id: Mapped[int] = mapped_column(
        ForeignKey("course_maps.id", ondelete="CASCADE"), index=True
    )
    # Node keys ("n1", ...) of the topic the student chose to explain.
    topic: Mapped[list[str]] = mapped_column(JSON)
    text: Mapped[str] = mapped_column(Text)
    # The duck's follow-up question and the student's answer, if one was
    # asked and answered before the compare (both None otherwise).
    follow_up_question: Mapped[str | None] = mapped_column(String(300), nullable=True)
    follow_up_answer: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Topic nodes the model gave no flag: shown neutral, never gray.
    unjudged: Mapped[list[str]] = mapped_column(JSON, default=list)
    # Flags the validator dropped or downgraded (for the UI and eval).
    changed_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    flags: Mapped[list["ExplanationFlag"]] = relationship(
        back_populates="explanation", cascade="all, delete-orphan",
        order_by="ExplanationFlag.id",
    )


class ExplanationFlag(Base):
    """One green / red / gray / not-covered flag on one map node."""

    __tablename__ = "flags"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    explanation_id: Mapped[int] = mapped_column(
        ForeignKey("explanations.id", ondelete="CASCADE"), index=True
    )
    node_id: Mapped[int] = mapped_column(
        ForeignKey("map_nodes.id", ondelete="CASCADE"), index=True
    )
    status: Mapped[str] = mapped_column(String(20))  # one of FLAG_STATUSES
    reason: Mapped[str] = mapped_column(String(400))
    # The cited passage; None for "not_covered", or if its file was deleted.
    passage_id: Mapped[int | None] = mapped_column(
        ForeignKey("passages.id", ondelete="SET NULL"), nullable=True, index=True
    )
    quote: Mapped[str | None] = mapped_column(String(500), nullable=True)
    student_quote: Mapped[str | None] = mapped_column(String(500), nullable=True)
    confidence: Mapped[float] = mapped_column(Float)
    # First owner dispute; excludes this judgment from progress, preserving evidence.
    disputed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # The hint shown before the answer (app/ai/hint.py), cached after the
    # first request; None until asked. Only model hints are cached.
    hint: Mapped[str | None] = mapped_column(String(300), nullable=True)

    explanation: Mapped[Explanation] = relationship(back_populates="flags")
    node: Mapped[MapNode] = relationship()
    passage: Mapped[Passage | None] = relationship()


# --- Fix quizzes ---------------------------------------------------------------
#
# A quiz is written for one node of a map and its neighbours (app/quizzes/).
# The quiz row carries user_id; questions and attempts are reached through
# it. Answers stay on the server: the browser gets the choices, sends its
# picks, and the server grades them, so the answer key is never sent first.


class FixQuiz(Base):
    __tablename__ = "fix_quizzes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    map_id: Mapped[int] = mapped_column(
        ForeignKey("course_maps.id", ondelete="CASCADE"), index=True
    )
    node_id: Mapped[int] = mapped_column(
        ForeignKey("map_nodes.id", ondelete="CASCADE"), index=True
    )
    # Questions the validator removed (for logs and eval).
    removed_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    map: Mapped[CourseMap] = relationship(back_populates="quizzes")
    node: Mapped[MapNode] = relationship()
    questions: Mapped[list["FixQuizQuestion"]] = relationship(
        cascade="all, delete-orphan", order_by="FixQuizQuestion.position"
    )
    attempts: Mapped[list["QuizAttempt"]] = relationship(
        cascade="all, delete-orphan", order_by="QuizAttempt.id"
    )


class FixQuizQuestion(Base):
    __tablename__ = "fix_quiz_questions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    quiz_id: Mapped[int] = mapped_column(
        ForeignKey("fix_quizzes.id", ondelete="CASCADE"), index=True
    )
    position: Mapped[int] = mapped_column(Integer)  # 0-based order in the quiz
    node_key: Mapped[str] = mapped_column(String(20))  # the node it tests, "n3"
    question: Mapped[str] = mapped_column(String(300))
    choices: Mapped[list[str]] = mapped_column(JSON)
    answer_index: Mapped[int] = mapped_column(Integer)
    explanation: Mapped[str] = mapped_column(String(400))
    # Checked citation. If its file is deleted the passage goes, the quote stays.
    passage_id: Mapped[int | None] = mapped_column(
        ForeignKey("passages.id", ondelete="SET NULL"), nullable=True, index=True
    )
    quote: Mapped[str] = mapped_column(String(500))

    passage: Mapped[Passage | None] = relationship()


class QuizAttempt(Base):
    """One graded submission. Kept for the notebook and weak-topic review."""

    __tablename__ = "quiz_attempts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    quiz_id: Mapped[int] = mapped_column(
        ForeignKey("fix_quizzes.id", ondelete="CASCADE"), index=True
    )
    answers: Mapped[list[int]] = mapped_column(JSON)  # chosen index per question
    score: Mapped[int] = mapped_column(Integer)
    total: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


# --- Contradiction checks -------------------------------------------------------
#
# A check compares one course's notes with its slides and syllabus
# (app/contradictions/). The duck only points out a disagreement; the
# student resolves it by trusting one side or marking it for office hours.

RESOLUTIONS = ("trust_notes", "trust_materials", "office_hours")


class ContradictionCheck(Base):
    __tablename__ = "contradiction_checks"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    course_id: Mapped[int] = mapped_column(ForeignKey("courses.id", ondelete="CASCADE"), index=True)
    # Same hash as CourseMap.passages_hash: the check is stale once files change.
    passages_hash: Mapped[str] = mapped_column(String(64))
    notes_count: Mapped[int] = mapped_column(Integer)  # passages on each side
    materials_count: Mapped[int] = mapped_column(Integer)
    # Contradictions the validator removed (for logs and eval).
    removed_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    items: Mapped[list["ContradictionItem"]] = relationship(
        back_populates="check", cascade="all, delete-orphan", order_by="ContradictionItem.id"
    )


class ContradictionItem(Base):
    """One disagreement, citing a notes passage and a slides/syllabus passage.
    If a file is deleted its passage goes and the quote stays."""

    __tablename__ = "contradictions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    # Carried here too, so PATCH /api/contradictions/{id} is scoped directly.
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    check_id: Mapped[int] = mapped_column(
        ForeignKey("contradiction_checks.id", ondelete="CASCADE"), index=True
    )
    topic: Mapped[str] = mapped_column(String(120))
    notes_claim: Mapped[str] = mapped_column(String(300))
    notes_passage_id: Mapped[int | None] = mapped_column(
        ForeignKey("passages.id", ondelete="SET NULL"), nullable=True
    )
    notes_quote: Mapped[str] = mapped_column(String(500))
    materials_claim: Mapped[str] = mapped_column(String(300))
    materials_passage_id: Mapped[int | None] = mapped_column(
        ForeignKey("passages.id", ondelete="SET NULL"), nullable=True
    )
    materials_quote: Mapped[str] = mapped_column(String(500))
    confidence: Mapped[float] = mapped_column(Float)
    # None until the student chooses; one of RESOLUTIONS after.
    resolution: Mapped[str | None] = mapped_column(String(20), nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

    check: Mapped[ContradictionCheck] = relationship(back_populates="items")
    notes_passage: Mapped[Passage | None] = relationship(foreign_keys=[notes_passage_id])
    materials_passage: Mapped[Passage | None] = relationship(
        foreign_keys=[materials_passage_id]
    )


# --- Read-only sharing (viewer role) -----------------------------------------
#
# A student shares one map with an email address. Whoever signs in with that
# email sees the map and the passages it cites, read-only. The email does not
# need an account yet, so sharing never reveals whether an account exists.


class MapShare(Base):
    __tablename__ = "map_shares"
    __table_args__ = (UniqueConstraint("map_id", "viewer_email", name="uq_map_shares_map_email"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    map_id: Mapped[int] = mapped_column(
        ForeignKey("course_maps.id", ondelete="CASCADE"), index=True
    )
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    # Stored lower-cased, like users.email.
    viewer_email: Mapped[str] = mapped_column(String(255), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())

    map: Mapped[CourseMap] = relationship(back_populates="shares")
    owner: Mapped[User] = relationship()


# --- Short-answer exams: separate from comparison and Fix progress ----------


class Exam(Base):
    __tablename__ = "exams"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    course_id: Mapped[int] = mapped_column(ForeignKey("courses.id", ondelete="CASCADE"), index=True)
    map_id: Mapped[int] = mapped_column(ForeignKey("course_maps.id", ondelete="CASCADE"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    version: Mapped[str] = mapped_column(String(30))
    inventory: Mapped[list[dict]] = mapped_column(JSON)
    # Passage ids and content digests, never duplicate full source bodies.
    evidence: Mapped[dict] = mapped_column(JSON)
    questions: Mapped[list["ExamQuestion"]] = relationship(
        cascade="all, delete-orphan", order_by="ExamQuestion.position"
    )
    attempts: Mapped[list["ExamAttempt"]] = relationship(cascade="all, delete-orphan")


class ExamQuestion(Base):
    __tablename__ = "exam_questions"
    __table_args__ = (
        UniqueConstraint("exam_id", "key", name="uq_exam_question_key"),
        UniqueConstraint("exam_id", "position", name="uq_exam_question_position"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    exam_id: Mapped[int] = mapped_column(ForeignKey("exams.id", ondelete="CASCADE"), index=True)
    key: Mapped[str] = mapped_column(String(20))
    position: Mapped[int] = mapped_column(Integer)
    prompt: Mapped[str] = mapped_column(Text)
    criteria: Mapped[list[dict]] = mapped_column(JSON)
    citations: Mapped[list["ExamCitation"]] = relationship(cascade="all, delete-orphan")


class ExamCitation(Base):
    __tablename__ = "exam_citations"
    __table_args__ = (
        UniqueConstraint("question_id", "criterion_key", name="uq_exam_citation_criterion"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    question_id: Mapped[int] = mapped_column(
        ForeignKey("exam_questions.id", ondelete="CASCADE"), index=True
    )
    criterion_key: Mapped[str] = mapped_column(String(30))
    passage_id: Mapped[int | None] = mapped_column(
        ForeignKey("passages.id", ondelete="SET NULL"), nullable=True, index=True
    )
    quote: Mapped[str] = mapped_column(String(500))


class ExamAttempt(Base):
    __tablename__ = "exam_attempts"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    exam_id: Mapped[int] = mapped_column(ForeignKey("exams.id", ondelete="CASCADE"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
    completed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    state: Mapped[str] = mapped_column(String(20))
    answers: Mapped[list[dict]] = mapped_column(JSON)
    results: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    grading_complete: Mapped[bool] = mapped_column(Boolean, default=False)
    version: Mapped[str] = mapped_column(String(30))


class ExamRequest(Base):
    __tablename__ = "exam_requests"
    __table_args__ = (
        UniqueConstraint("user_id", "request_id", name="uq_exam_request_owner_key"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    course_id: Mapped[int] = mapped_column(ForeignKey("courses.id", ondelete="CASCADE"), index=True)
    request_id: Mapped[str] = mapped_column(String(36))
    operation: Mapped[str] = mapped_column(String(10))
    # Context ids deliberately survive deletion of the map/result. Receipts are
    # private to their owner and cascade only with the course/account.
    map_id: Mapped[int] = mapped_column(Integer, index=True)
    exam_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    attempt_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    digest: Mapped[str | None] = mapped_column(String(64), nullable=True)
    state: Mapped[str] = mapped_column(String(20))
    lease_token: Mapped[str | None] = mapped_column(String(36), nullable=True)
    lease_until: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    error: Mapped[str | None] = mapped_column(String(400), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())
