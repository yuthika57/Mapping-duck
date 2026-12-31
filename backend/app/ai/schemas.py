"""Structured-output schemas the model must fill.

DRAFT: the final schemas are agreed by Nov 25 (proposal schedule). Change the
fields here and in the validator together, and keep the tests passing.

These Pydantic models do two jobs:
1. They are passed to Gemini as `response_schema`, so the model is asked to
   return JSON in exactly this shape.
2. They parse the reply. Anything that does not fit is rejected before the
   validator (citation checks) ever sees it.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated

from pydantic import BaseModel, Field

Confidence = Annotated[float, Field(ge=0.0, le=1.0, description="0 = guess, 1 = certain.")]


class Citation(BaseModel):
    """Points at one passage from the student's own uploads."""

    passage_id: str = Field(description="ID of a passage given in the prompt.")
    quote: str = Field(
        max_length=500,
        description="Exact text copied from that passage that supports the claim.",
    )


# --- Concept map (map building) -------------------------------------------


class Node(BaseModel):
    id: str = Field(description="Short unique ID, for example 'n1'.")
    label: str = Field(max_length=120, description="Concept name.")
    summary: str = Field(max_length=500, description="One or two sentences.")
    citations: list[Citation] = Field(default_factory=list)
    confidence: Confidence


class Edge(BaseModel):
    source: str = Field(description="ID of the source node.")
    target: str = Field(description="ID of the target node.")
    relation: str = Field(
        max_length=60,
        description="Short verb phrase, for example 'is a', 'part of', 'differs from'.",
    )
    citations: list[Citation] = Field(default_factory=list)
    confidence: Confidence


class ConceptMap(BaseModel):
    nodes: list[Node] = Field(default_factory=list)
    edges: list[Edge] = Field(default_factory=list)


# --- Explain-and-compare --------------------------------------------------


class FlagStatus(StrEnum):
    CORRECT = "correct"  # green: explanation matches the materials
    INCORRECT = "incorrect"  # red: explanation contradicts the materials
    MISSING = "missing"  # gray: materials cover it, explanation leaves it out
    NOT_COVERED = "not_covered"  # the student's materials do not cover it


class Flag(BaseModel):
    # Field order is the order Gemini writes them: the evidence (what the
    # student said, what the passage says) comes before the verdict, so the
    # status is decided after looking at both. Found by the eval (case ce09).
    node_id: str = Field(description="ID of the map node this flag is about.")
    student_quote: str | None = Field(
        default=None,
        max_length=500,
        description="Exact words from the student's explanation this flag is about.",
    )
    citation: Citation | None = Field(
        default=None, description="Supporting passage. Required unless not_covered."
    )
    status: FlagStatus
    reason: str = Field(max_length=400, description="One sentence for the student.")
    confidence: Confidence


class CompareResult(BaseModel):
    flags: list[Flag] = Field(default_factory=list)


# --- Fix quiz ---------------------------------------------------------------


class QuizQuestion(BaseModel):
    node_id: str = Field(description="ID of the map node this question tests.")
    question: str = Field(max_length=300, description="One clear question.")
    choices: list[Annotated[str, Field(max_length=200)]] = Field(
        min_length=2, max_length=4, description="2 to 4 answer choices, exactly one correct."
    )
    answer_index: int = Field(ge=0, description="0-based index of the correct choice.")
    explanation: str = Field(
        max_length=400, description="One or two sentences on why that choice is right."
    )
    citation: Citation = Field(description="The passage that shows the right answer.")


class Quiz(BaseModel):
    questions: list[QuizQuestion] = Field(default_factory=list)


# --- Contradiction check ------------------------------------------------------
#
# Deliberately no field for "which side is right": the duck points out the
# disagreement and the student decides (proposal: contradiction check).


class Contradiction(BaseModel):
    topic: str = Field(max_length=120, description="The concept the two sources disagree on.")
    notes_claim: str = Field(
        max_length=300, description="What the student's notes say, in one plain sentence."
    )
    notes_citation: Citation = Field(description="The notes passage that says it.")
    materials_claim: str = Field(
        max_length=300,
        description="What the slides or syllabus say instead, in one plain sentence.",
    )
    materials_citation: Citation = Field(
        description="The slides or syllabus passage that says it."
    )
    confidence: Confidence


class ContradictionReport(BaseModel):
    contradictions: list[Contradiction] = Field(default_factory=list)
