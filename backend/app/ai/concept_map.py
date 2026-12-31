"""Map building: turn a student's passages into a cited concept map.

    from app.ai import get_model_client
    from app.ai.concept_map import build_concept_map

    result = build_concept_map(get_model_client(), passages)
    result.concept_map   # validated nodes and edges, every one cited
    result.check_this    # node ids to fade in the UI
    result.issues        # what the validator removed, for logs and eval

`passages` is {passage_id: text} for ONE student's uploads in one course.
The caller (the API layer) must scope it to the signed-in user: the
validator rejects any citation outside this mapping, which is what stops a
map from citing another student's materials.
"""

from __future__ import annotations

from collections.abc import Mapping

from .client import ModelClient
from .prompts import UNTRUSTED_DATA_RULES, render_passages
from .schemas import ConceptMap
from .validator import MapValidation, validate_concept_map

# Map building reads a whole lecture, so it gets longer than the 30 s default.
MAP_TIMEOUT_SECONDS = 90.0
# About 50 slides of text. Larger inputs should be split by the caller
# (per file or per section) rather than sent in one call.
MAX_INPUT_CHARS = 120_000

SYSTEM_PROMPT = f"""\
You build a concept map of a student's course materials, so the student can
check their understanding against it.

Rules for nodes:
- One node per key concept the materials teach: a term, mechanism, or idea a
  student should be able to explain. Skip course logistics, names of people,
  and examples that are only illustrations.
- label: the concept name as the materials write it, at most 6 words.
- summary: one or two plain sentences that say what the materials say about
  it. Use only the materials, never outside knowledge.
- id: "n1", "n2", ... in the order the concepts first appear.

Rules for edges:
- Connect two nodes only when the materials state the relationship.
- When the materials present a concept as a stage, step, part or type of a
  broader concept (for example, a slide titled with the broader concept
  that lists its stages), connect it to that broader concept with "part of"
  or "is a". A student should see how the pieces fit into the whole, so do
  not leave a concept disconnected when the materials place it under
  another one. Never invent a link to connect topics the materials keep
  separate.
- relation: a short verb phrase of 1 to 4 words, read as
  "<source> <relation> <target>", for example "is a", "part of", "causes",
  "differs from", "requires", "is measured by".

Rules for citations (the most important rules):
- Every node and every edge cites at least one passage by its id.
- quote: copy 5 to 30 words EXACTLY from that passage, character for
  character, that support the node or edge. Do not paraphrase, shorten, fix
  typos, or join text from two passages. Citations that do not match are
  deleted, and so is any node or edge left with none.

Rules for confidence (0 to 1):
- 0.9 or more only when a passage states the concept or relationship
  directly. Use 0.5 to 0.8 when it is implied or spread over several
  passages, and below 0.5 when you are unsure it is a real concept of the
  course. Low confidence is useful: those nodes are shown as "check this".

{UNTRUSTED_DATA_RULES}"""

USER_PROMPT = "Build the concept map for these course materials."


def build_concept_map(
    client: ModelClient,
    passages: Mapping[str, str],
    *,
    timeout_seconds: float = MAP_TIMEOUT_SECONDS,
) -> MapValidation:
    """Ask the model for a concept map of `passages` and validate it.

    Raises ValueError for empty or oversized input, and the client's
    ModelError subclasses when the model is unavailable or its output is
    unusable. A map can come back with zero nodes if no citation survived
    validation; the caller should treat that as a failed build.
    """
    if not passages:
        raise ValueError("No passages to build a map from.")
    size = sum(len(text) for text in passages.values())
    if size > MAX_INPUT_CHARS:
        raise ValueError(
            f"Materials too large for one map call ({size} chars > {MAX_INPUT_CHARS}). "
            "Split them by file or section."
        )

    raw = client.generate_json(
        schema=ConceptMap,
        system_instruction=SYSTEM_PROMPT,
        contents=[USER_PROMPT, render_passages(passages)],
        timeout_seconds=timeout_seconds,
    )
    return validate_concept_map(raw, passages)
