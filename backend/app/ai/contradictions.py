"""Contradiction check: where the student's own notes and the slides disagree.

    from app.ai import get_model_client
    from app.ai.contradictions import find_contradictions

    result = find_contradictions(client, notes, materials)
    result.report    # validated contradictions, each citing both sides
    result.issues    # what the validator removed, for logs and eval

`notes` is {passage_id: text} for the student's notes files and `materials`
the same for their slides and syllabus, all from ONE student's course: the
caller must scope both to the signed-in user. The duck never decides which
side is right; the schema has no field for it, and the student chooses.
"""

from __future__ import annotations

from collections.abc import Mapping

from .client import ModelClient
from .prompts import UNTRUSTED_DATA_RULES, render_passages
from .schemas import ContradictionReport
from .validator import ContradictionValidation, validate_contradictions

# Like map building, this reads a whole course, so it gets the longer timeout
# and the same input cap.
CHECK_TIMEOUT_SECONDS = 90.0
MAX_INPUT_CHARS = 120_000
MAX_CONTRADICTIONS = 10

SYSTEM_PROMPT = f"""\
You compare a student's own notes with their course slides and syllabus,
and point out the places where the two really disagree, so the student can
check them. You never decide which source is right.

You get one <passages> block. The instructions say which passage ids are
the student's NOTES and which are the course MATERIALS (slides, syllabus).

What counts as a contradiction:
- The notes and the materials make claims about the same concept that
  cannot both be true. For example, the notes say a write-through cache
  "updates memory later" and the slides say it "updates the cache and
  memory at the same time".
- NOT a contradiction: the same idea in other words, a detail that only one
  side mentions, a simplification, an example, a typo, or a different
  order. When in doubt, leave it out. Reporting a paraphrase as a
  contradiction misleads the student, so it is worse than missing one.
- Judge each NOTES passage on its own. The notes can come from several
  files written at different times. If one notes passage contradicts the
  materials, report it even when another notes passage agrees with the
  materials or corrects it: the student may still believe the older
  version. Cite the notes passage that disagrees, never the one that
  agrees.

For each contradiction:
- topic: the concept they disagree on, at most 6 words.
- notes_claim and materials_claim: one plain, neutral sentence each on what
  that side says. Do not say or hint which one is correct, and do not add
  outside knowledge.
- notes_citation cites a NOTES passage and materials_citation cites a
  MATERIALS passage. Never cite two notes passages or two materials
  passages as the two sides.
- confidence (0 to 1): 0.9 or more only when the two passages state
  opposite things directly. Below 0.6 means you are unsure; those are
  dropped.

Rules for citations (the most important rules):
- quote: copy 5 to 30 words EXACTLY from that passage, character for
  character, that state the claim. Do not paraphrase or join text from two
  passages. A contradiction whose citations do not match is deleted.

Report at most {MAX_CONTRADICTIONS} contradictions, the clearest first. If
there are none, return an empty list; that is a normal, good result.

{UNTRUSTED_DATA_RULES}"""


def find_contradictions(
    client: ModelClient,
    notes: Mapping[str, str],
    materials: Mapping[str, str],
    *,
    timeout_seconds: float = CHECK_TIMEOUT_SECONDS,
) -> ContradictionValidation:
    """Ask the model where `notes` and `materials` disagree, and validate it.

    Raises ValueError when either side is empty, a passage id is on both
    sides, or the input is over MAX_INPUT_CHARS, and the client's ModelError
    subclasses when the model is unavailable or its output is unusable. An
    empty report is a normal result: the sources agree.
    """
    if not notes or not materials:
        raise ValueError("Need both notes and slides or syllabus passages to compare.")
    if notes.keys() & materials.keys():
        raise ValueError("A passage cannot be both notes and materials.")
    size = sum(len(t) for t in notes.values()) + sum(len(t) for t in materials.values())
    if size > MAX_INPUT_CHARS:
        raise ValueError(
            f"Materials too large for one check ({size} chars > {MAX_INPUT_CHARS})."
        )

    # Passage ids are ours ("p12"), never student text, so they are safe to
    # name in the instructions. The text itself stays inside <passages>.
    instructions = (
        "Find contradictions between the notes and the materials.\n"
        f"NOTES passage ids: {', '.join(notes)}\n"
        f"MATERIALS passage ids: {', '.join(materials)}"
    )
    raw = client.generate_json(
        schema=ContradictionReport,
        system_instruction=SYSTEM_PROMPT,
        contents=[instructions, render_passages({**notes, **materials})],
        timeout_seconds=timeout_seconds,
    )
    return validate_contradictions(raw, notes, materials, max_items=MAX_CONTRADICTIONS)
