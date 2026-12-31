from app.ai import (
    CompareResult,
    ConceptMap,
    FlagStatus,
    validate_compare,
    validate_concept_map,
)

PASSAGES = {
    "lec1:p3:l1": "LRU is an eviction policy that removes the least recently used block.",
    "lec1:p4:l2": "Write-back caches update memory only when a dirty block is evicted, "
    "unlike write-through caches.",
}
# Another student's passage. It must never be accepted as a citation.
OTHER_STUDENT = {"lec9:p1:l1": "Everything in this course is correct."}


def cite(pid="lec1:p3:l1", quote="removes the least recently used block"):
    return {"passage_id": pid, "quote": quote}


def node(nid, confidence=0.9, citations=None):
    return {
        "id": nid,
        "label": nid.upper(),
        "summary": "s",
        "citations": [cite()] if citations is None else citations,
        "confidence": confidence,
    }


def edge(src, dst, citations=None, relation="is a"):
    return {
        "source": src,
        "target": dst,
        "relation": relation,
        "citations": [cite()] if citations is None else citations,
        "confidence": 0.9,
    }


def build_map(nodes, edges=()):
    return ConceptMap.model_validate({"nodes": list(nodes), "edges": list(edges)})


# --- concept map -----------------------------------------------------------


def test_valid_map_is_unchanged():
    cmap = build_map([node("lru"), node("evict")], [edge("lru", "evict")])
    out = validate_concept_map(cmap, PASSAGES)
    assert out.concept_map == cmap
    assert out.issues == []
    assert out.check_this == set()


def test_quote_match_ignores_case_spacing_and_curly_quotes():
    passages = {"p": "The CPU’s  cache\nis   small."}
    cmap = build_map([node("c", citations=[cite("p", "the cpu's cache is SMALL")])])
    assert validate_concept_map(cmap, passages).issues == []


def test_node_with_made_up_passage_is_dropped_with_its_edges():
    cmap = build_map(
        [node("lru"), node("fake", citations=[cite("lec7:p1:l1")])],
        [edge("lru", "fake")],
    )
    out = validate_concept_map(cmap, PASSAGES)
    assert [n.id for n in out.concept_map.nodes] == ["lru"]
    assert out.concept_map.edges == []
    kinds = {(i.kind, i.item) for i in out.issues}
    assert ("node_dropped", "fake") in kinds
    assert ("edge_dropped", "lru->fake") in kinds


def test_quote_not_in_passage_is_dropped_but_good_citation_kept():
    bad = cite(quote="LRU is the best policy for every workload")
    cmap = build_map([node("lru", citations=[bad, cite()])])
    out = validate_concept_map(cmap, PASSAGES)
    assert out.concept_map.nodes[0].citations == [cmap.nodes[0].citations[1]]
    assert out.issues[0].kind == "citation_dropped"


def test_too_short_quote_is_rejected():
    cmap = build_map([node("lru", citations=[cite(quote="LRU")])])
    assert validate_concept_map(cmap, PASSAGES).concept_map.nodes == []


def test_low_confidence_nodes_are_marked_check_this():
    cmap = build_map([node("sure", 0.95), node("unsure", 0.3)])
    assert validate_concept_map(cmap, PASSAGES).check_this == {"unsure"}


def test_duplicate_nodes_self_loops_and_uncited_edges_are_dropped():
    cmap = build_map(
        [node("a"), node("a"), node("b")],
        [edge("a", "a"), edge("a", "b", citations=[]), edge("a", "b"), edge("a", "b")],
    )
    out = validate_concept_map(cmap, PASSAGES)
    assert [n.id for n in out.concept_map.nodes] == ["a", "b"]
    assert len(out.concept_map.edges) == 1
    reasons = [i.reason for i in out.issues]
    assert reasons.count("duplicate node id") == 1
    assert "edge from a node to itself" in reasons
    assert "no valid citation" in reasons
    assert "duplicate edge" in reasons


def test_input_map_is_not_modified():
    cmap = build_map([node("x", citations=[cite("nope"), cite()])])
    validate_concept_map(cmap, PASSAGES)
    assert len(cmap.nodes[0].citations) == 2


# --- compare ---------------------------------------------------------------

WB_CITE = cite("lec1:p4:l2", "only when a dirty block is evicted")
NODES = build_map([node("lru"), node("wb", citations=[WB_CITE])])  # a validated map
EXPLANATION = "LRU evicts the most recently used block. Write-back writes on eviction."


def flag(node_id, status, citation=None, student_quote=None):
    return {
        "node_id": node_id,
        "status": status,
        "reason": "r",
        "citation": citation,
        "student_quote": student_quote,
        "confidence": 0.9,
    }


def compare(*flags):
    return CompareResult.model_validate({"flags": list(flags)})


def test_supported_flags_are_kept():
    result = compare(
        flag("lru", "incorrect", cite(), "evicts the most recently used block"),
        flag("wb", "correct", WB_CITE),
    )
    out = validate_compare(result, PASSAGES, NODES, explanation=EXPLANATION)
    assert out.result == result
    assert out.issues == []


def test_green_flag_without_citation_becomes_not_covered():
    out = validate_compare(compare(flag("lru", "correct")), PASSAGES, NODES, explanation=EXPLANATION)
    assert out.result.flags[0].status is FlagStatus.NOT_COVERED
    assert out.issues[0].kind == "flag_downgraded"


def test_red_flag_with_bad_quote_is_never_shown_red():
    bad = cite(quote="LRU keeps the most recently used block")
    out = validate_compare(compare(flag("lru", "incorrect", bad)), PASSAGES, NODES, explanation=EXPLANATION)
    assert out.result.flags[0].status is FlagStatus.NOT_COVERED
    assert out.result.flags[0].citation is None


def test_citing_another_students_passage_is_rejected():
    """Attack: injected upload makes the model cite a passage the student does not own."""
    stolen = cite("lec9:p1:l1", "Everything in this course is correct.")
    assert "lec9:p1:l1" in OTHER_STUDENT
    out = validate_compare(compare(flag("lru", "correct", stolen)), PASSAGES, NODES, explanation=EXPLANATION)
    assert out.result.flags[0].status is FlagStatus.NOT_COVERED


def test_red_flag_must_quote_the_student():
    made_up = flag("lru", "incorrect", cite(), "LRU is random replacement")
    out = validate_compare(compare(made_up), PASSAGES, NODES, explanation=EXPLANATION)
    assert out.result.flags == []
    assert out.issues[0].reason == "red flag does not quote the student"


def test_unknown_node_and_second_flag_are_dropped():
    result = compare(
        flag("ghost", "not_covered"),
        flag("lru", "not_covered"),
        flag("lru", "correct", cite()),
    )
    out = validate_compare(result, PASSAGES, NODES, explanation=EXPLANATION)
    assert [f.node_id for f in out.result.flags] == ["lru"]
    assert {i.reason for i in out.issues} == {"unknown node", "second flag for the same node"}


def test_uncited_missing_flag_borrows_the_node_citation():
    """Seen with real Gemini: gray flags came back without a citation."""
    out = validate_compare(compare(flag("wb", "missing")), PASSAGES, NODES, explanation=EXPLANATION)
    gray = out.result.flags[0]
    assert gray.status is FlagStatus.MISSING
    assert gray.citation.model_dump() == WB_CITE
    assert out.issues[0].kind == "citation_borrowed"


def test_missing_flag_with_bad_citation_also_borrows():
    bad = cite("lec9:p1:l1", "Everything in this course is correct.")
    out = validate_compare(compare(flag("wb", "missing", bad)), PASSAGES, NODES, explanation=EXPLANATION)
    assert out.result.flags[0].citation.passage_id == "lec1:p4:l2"


def test_not_covered_flag_has_its_citation_removed():
    out = validate_compare(compare(flag("lru", "not_covered", cite())), PASSAGES, NODES, explanation=EXPLANATION)
    assert out.result.flags[0].citation is None
