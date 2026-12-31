"""Checks model output against the student's own passages before we act on it.

The schema has already been enforced when the reply was parsed (client.py).
This module checks what a schema cannot:

- Every citation names a passage in `passages`, and its quote really appears
  in that passage. `passages` must contain ONLY the signed-in student's
  passages (scope the query by owner before calling), so a citation of
  another student's passage fails, just like a made-up one.
- Map: a node or edge with no valid citation is dropped; edges to missing
  nodes are dropped; low-confidence nodes are listed in `check_this` so the
  UI can fade them.
- Compare: a green or red flag without a valid citation becomes
  "not_covered" (never red); a gray "missing" flag without one borrows its
  node's checked citation; a red flag must quote words the student wrote.
- Contradictions: each side must quote its own kind of source (notes vs
  slides/syllabus), the two quotes must differ, and unsure ones are dropped,
  because a false "your notes are wrong" costs more than a missed one.

Every change is recorded as an Issue, for logs and the evaluation report.
Inputs are never modified; cleaned copies are returned.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass, field

from .schemas import (
    Citation,
    CompareResult,
    ConceptMap,
    Contradiction,
    ContradictionReport,
    Flag,
    FlagStatus,
    Quiz,
    QuizQuestion,
)

DEFAULT_MIN_CONFIDENCE = 0.6
MIN_QUOTE_CHARS = 8  # shorter quotes match almost anywhere, so they prove nothing

_PUNCT = str.maketrans(
    {
        "‘": "'", "’": "'", "“": '"', "”": '"',
        "–": "-", "—": "-", "­": None,
    }
)
_SPACE = re.compile(r"\s+")


def normalize(text: str) -> str:
    """Make quote matching tolerant of case, spacing, and curly punctuation."""
    text = unicodedata.normalize("NFKC", text).translate(_PUNCT)
    return _SPACE.sub(" ", text).strip().casefold()


@dataclass(frozen=True)
class Issue:
    # node_dropped, edge_dropped, citation_dropped, citation_borrowed,
    # flag_dropped, flag_downgraded
    kind: str
    item: str  # the node id, edge "a->b", or flag node id
    reason: str


@dataclass
class MapValidation:
    concept_map: ConceptMap
    check_this: set[str] = field(default_factory=set)  # node ids to fade in the UI
    issues: list[Issue] = field(default_factory=list)


@dataclass
class CompareValidation:
    result: CompareResult
    issues: list[Issue] = field(default_factory=list)


def citation_problem(citation: Citation, passages: Mapping[str, str]) -> str | None:
    """Return why a citation is invalid, or None if it is valid."""
    text = passages.get(citation.passage_id)
    if text is None:
        return f"unknown passage {citation.passage_id!r}"
    quote = normalize(citation.quote)
    if len(quote) < MIN_QUOTE_CHARS:
        return "quote too short to verify"
    if quote not in normalize(text):
        return f"quote not found in passage {citation.passage_id!r}"
    return None


def _valid_citations(
    citations: list[Citation], passages: Mapping[str, str], item: str, issues: list[Issue]
) -> list[Citation]:
    kept = []
    for citation in citations:
        problem = citation_problem(citation, passages)
        if problem:
            issues.append(Issue("citation_dropped", item, problem))
        else:
            kept.append(citation)
    return kept


def validate_concept_map(
    concept_map: ConceptMap,
    passages: Mapping[str, str],
    *,
    min_confidence: float = DEFAULT_MIN_CONFIDENCE,
) -> MapValidation:
    issues: list[Issue] = []
    nodes = []
    seen: set[str] = set()

    for node in concept_map.nodes:
        if node.id in seen:
            issues.append(Issue("node_dropped", node.id, "duplicate node id"))
            continue
        citations = _valid_citations(node.citations, passages, node.id, issues)
        if not citations:
            issues.append(Issue("node_dropped", node.id, "no valid citation"))
            continue
        seen.add(node.id)
        nodes.append(node.model_copy(update={"citations": citations}))

    edges = []
    seen_edges: set[tuple[str, str, str]] = set()
    for edge in concept_map.edges:
        name = f"{edge.source}->{edge.target}"
        key = (edge.source, edge.target, normalize(edge.relation))
        if edge.source not in seen or edge.target not in seen:
            issues.append(Issue("edge_dropped", name, "points to a missing node"))
            continue
        if edge.source == edge.target:
            issues.append(Issue("edge_dropped", name, "edge from a node to itself"))
            continue
        if key in seen_edges:
            issues.append(Issue("edge_dropped", name, "duplicate edge"))
            continue
        citations = _valid_citations(edge.citations, passages, name, issues)
        if not citations:
            issues.append(Issue("edge_dropped", name, "no valid citation"))
            continue
        seen_edges.add(key)
        edges.append(edge.model_copy(update={"citations": citations}))

    check_this = {n.id for n in nodes if n.confidence < min_confidence}
    return MapValidation(ConceptMap(nodes=nodes, edges=edges), check_this, issues)


def validate_compare(
    result: CompareResult,
    passages: Mapping[str, str],
    concept_map: ConceptMap,
    *,
    explanation: str,
) -> CompareValidation:
    """Clean compare flags.

    `concept_map` is the student's map AFTER validate_concept_map, so every
    node in it already has checked citations. `explanation` is what the
    student wrote; it is required so the red-flag quote check always runs.
    """
    issues: list[Issue] = []
    flags: list[Flag] = []
    flagged: set[str] = set()
    node_citations = {n.id: n.citations for n in concept_map.nodes}
    explanation_norm = normalize(explanation)

    for flag in result.flags:
        node = flag.node_id
        if node not in node_citations:
            issues.append(Issue("flag_dropped", node, "unknown node"))
            continue
        if node in flagged:
            issues.append(Issue("flag_dropped", node, "second flag for the same node"))
            continue

        if flag.status is FlagStatus.NOT_COVERED:
            flag = flag.model_copy(update={"citation": None})
        else:
            problem = (
                citation_problem(flag.citation, passages)
                if flag.citation
                else "no citation"
            )
            if problem and flag.status is FlagStatus.MISSING and node_citations[node]:
                # "Missing" means the materials cover this node and the student
                # left it out. The node's own citation already proves the first
                # part, so use it rather than wrongly saying "not covered".
                issues.append(
                    Issue("citation_borrowed", node, f"missing: {problem}; used node citation")
                )
                flag = flag.model_copy(update={"citation": node_citations[node][0]})
            elif problem:
                issues.append(
                    Issue("flag_downgraded", node, f"{flag.status.value}: {problem}")
                )
                flag = flag.model_copy(
                    update={"status": FlagStatus.NOT_COVERED, "citation": None}
                )

        if flag.status is FlagStatus.INCORRECT:
            quote = normalize(flag.student_quote or "")
            if len(quote) < MIN_QUOTE_CHARS or quote not in explanation_norm:
                # A red flag must point at something the student actually wrote.
                issues.append(
                    Issue("flag_dropped", node, "red flag does not quote the student")
                )
                continue

        flagged.add(node)
        flags.append(flag)

    return CompareValidation(CompareResult(flags=flags), issues)


@dataclass
class QuizValidation:
    quiz: Quiz
    issues: list[Issue] = field(default_factory=list)


def validate_quiz(
    quiz: Quiz,
    passages: Mapping[str, str],
    node_ids: set[str],
    *,
    max_questions: int,
) -> QuizValidation:
    """Keep only questions we can grade and back with the student's materials.

    A question is dropped when it is about a node outside `node_ids`, its
    answer index does not point at a choice, two choices are the same (so
    the answer is ambiguous), it repeats an earlier question, or its citation
    does not quote one of `passages`. At most `max_questions` are kept.
    """
    issues: list[Issue] = []
    kept: list[QuizQuestion] = []
    seen: set[str] = set()

    for number, question in enumerate(quiz.questions, start=1):
        item = f"q{number}"
        text = normalize(question.question)
        if question.node_id not in node_ids:
            problem = f"about unknown node {question.node_id!r}"
        elif question.answer_index >= len(question.choices):
            problem = "answer index does not point at a choice"
        elif len({normalize(c) for c in question.choices}) < len(question.choices):
            problem = "two choices are the same"
        elif not text or text in seen:
            problem = "empty or repeated question"
        else:
            problem = citation_problem(question.citation, passages)
        if problem:
            issues.append(Issue("question_dropped", item, problem))
            continue
        if len(kept) == max_questions:
            issues.append(Issue("question_dropped", item, "more questions than asked for"))
            continue
        seen.add(text)
        kept.append(question)

    return QuizValidation(Quiz(questions=kept), issues)


@dataclass
class ContradictionValidation:
    report: ContradictionReport
    issues: list[Issue] = field(default_factory=list)


def validate_contradictions(
    report: ContradictionReport,
    notes: Mapping[str, str],
    materials: Mapping[str, str],
    *,
    max_items: int,
    min_confidence: float = DEFAULT_MIN_CONFIDENCE,
) -> ContradictionValidation:
    """Keep only disagreements that both sources really state.

    `notes` holds the student's notes passages and `materials` the slides
    and syllabus passages, both scoped to the signed-in student. The notes
    citation is checked against `notes` only and the materials citation
    against `materials` only, so a "contradiction" between two slides, or
    one that cites a passage the student does not own, is dropped. So are
    ones under `min_confidence` (likely paraphrases, not disagreements), ones
    whose two quotes are the same text, and repeats of an earlier pair.
    """
    issues: list[Issue] = []
    kept: list[Contradiction] = []
    seen: set[tuple[str, str]] = set()

    for number, item in enumerate(report.contradictions, start=1):
        name = f"c{number}"
        notes_quote = normalize(item.notes_citation.quote)
        materials_quote = normalize(item.materials_citation.quote)
        problem: str | None = None
        if item.confidence < min_confidence:
            problem = f"confidence {item.confidence:.2f} below {min_confidence}"
        elif problem := citation_problem(item.notes_citation, notes):
            problem = f"notes side: {problem}"
        elif problem := citation_problem(item.materials_citation, materials):
            problem = f"materials side: {problem}"
        elif notes_quote == materials_quote:
            problem = "both sides quote the same text"
        elif (notes_quote, materials_quote) in seen:
            problem = "repeats an earlier contradiction"
        if problem:
            issues.append(Issue("contradiction_dropped", name, problem))
            continue
        if len(kept) == max_items:
            issues.append(Issue("contradiction_dropped", name, "more than the limit"))
            continue
        seen.add((notes_quote, materials_quote))
        kept.append(item)

    return ContradictionValidation(ContradictionReport(contradictions=kept), issues)
