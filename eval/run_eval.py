"""Run the evaluation set against the real model and write eval/results.json.

    # from the repository root, with Vertex AI credentials
    # (gcloud auth application-default login, and GOOGLE_CLOUD_PROJECT set)
    python eval/run_eval.py                      # every case
    python eval/run_eval.py --feature compare    # only compare cases
    python eval/run_eval.py --only c02 s01       # chosen cases
    MODEL_PROVIDER=mock python eval/run_eval.py  # dry run, no model, all fail

Case format: see eval/README.md. Course staff do not run this; we run it and
commit eval/results.json.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections import defaultdict
from datetime import datetime
from pathlib import Path

EVAL_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(EVAL_DIR.parent / "backend"))

from app.ai import (
    ConceptMap,
    FlagStatus,
    ModelError,
    ModelSettings,
    ModelUnavailableError,
    get_model_client,
    validate_concept_map,
)
from app.ai.compare import FollowUpAnswer, compare_explanation
from app.ai.concept_map import build_concept_map
from app.ai.follow_up import ask_follow_up, leaks_answer
from app.ai.hint import make_hint
from app.ai.validator import normalize

UNJUDGED = "unjudged"
RETRY_WAIT_SECONDS = 20


# --- Loading ---------------------------------------------------------------


def load_cases(path: Path) -> list[dict]:
    cases = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if line.strip():
            try:
                cases.append(json.loads(line))
            except json.JSONDecodeError as err:
                raise SystemExit(f"{path.name} line {number}: {err}") from None
    return cases


def load_lecture(name: str) -> dict:
    folder = EVAL_DIR / "fixtures" / name
    raw = json.loads((folder / "passages.json").read_text(encoding="utf-8"))
    lecture = {"passages": {pid: p["text"] for pid, p in raw["passages"].items()}}
    map_file = folder / "reference_map.json"
    if map_file.exists():
        lecture["map"] = ConceptMap.model_validate_json(map_file.read_text(encoding="utf-8"))
    concepts = folder / "concepts.json"
    if concepts.exists():
        lecture["concepts"] = json.loads(concepts.read_text(encoding="utf-8"))["concepts"]
    return lecture


def case_passages(lecture: dict, case_input: dict) -> dict[str, str]:
    passages = dict(lecture["passages"])
    for pid, extra in case_input.get("extra_passages", {}).items():
        passages[pid] = extra["text"]
    return passages


def case_map(lecture: dict, case_input: dict, passages: dict[str, str]) -> ConceptMap:
    data = lecture["map"].model_dump()
    edits = case_input.get("map_edits", {})
    for node in data["nodes"]:
        node.update(edits.get(node["id"], {}))
    checked = validate_concept_map(ConceptMap.model_validate(data), passages)
    if checked.issues:  # the reference map is hand-made; it must be clean
        raise SystemExit(f"reference map has invalid citations: {checked.issues}")
    return checked.concept_map


# --- Compare ---------------------------------------------------------------


def run_compare(client, case: dict, lecture: dict) -> dict:
    inp = case["input"]
    passages = case_passages(lecture, inp)
    cmap = case_map(lecture, inp, passages)
    follow_up = None
    if inp.get("follow_up"):
        follow_up = FollowUpAnswer(inp["follow_up"]["question"], inp["follow_up"]["answer"])
    outcome = compare_explanation(
        client,
        passages=passages,
        concept_map=cmap,
        explanation=inp["explanation"],
        topic_node_ids=inp.get("topic"),
        follow_up=follow_up,
    )
    got = {f.node_id: f.status.value for f in outcome.result.flags}
    got.update({n: UNJUDGED for n in outcome.unjudged})

    expected: dict[str, list[str]] = case["expected"]
    wrong = {n: got.get(n, UNJUDGED) for n, ok in expected.items() if got.get(n) not in ok}
    dropped = sum(1 for i in outcome.issues if i.kind == "flag_dropped")
    bad_citations = sum(
        1 for i in outcome.issues if i.kind in ("flag_downgraded", "citation_borrowed")
    )
    returned = len(outcome.result.flags) + dropped
    notes = "all flags as expected" if not wrong else "; ".join(
        f"{n}: got {g}, expected {'/'.join(expected[n])}" for n, g in wrong.items()
    )
    return {
        "passed": not wrong,
        "score": round(1 - len(wrong) / len(expected), 3),
        "notes": notes,
        "flags": got,
        "issues": [f"{i.kind} {i.item}: {i.reason}" for i in outcome.issues],
        "flags_returned": returned,
        "invalid_citations": bad_citations,
    }


# --- Follow-up question ----------------------------------------------------


def run_follow_up(client, case: dict, lecture: dict) -> dict:
    """expected.ask: true (must ask, about one of expected.node), false (must
    not ask), or "any" (either; a question must not read out the passage)."""
    inp = case["input"]
    passages = case_passages(lecture, inp)
    cmap = case_map(lecture, inp, passages)
    outcome = ask_follow_up(
        client, passages=passages, concept_map=cmap,
        explanation=inp["explanation"], topic_node_ids=inp.get("topic"),
    )
    expected = case["expected"]
    asked = outcome.question is not None
    problems = []
    if expected["ask"] is True:
        if not asked:
            problems.append("expected a question, got none")
        elif expected.get("node") and outcome.node_id not in expected["node"]:
            problems.append(f"asked about {outcome.node_id}, expected {'/'.join(expected['node'])}")
    elif expected["ask"] is False and asked:
        problems.append("asked a question that was not needed")
    if asked:
        # Only the passages of the concept the question is about can give its
        # answer away (offering a wrong meaning that matches another concept's
        # wording is fine). Run 1 checked every concept: a harness bug (f01).
        node_quotes = [c.quote for n in cmap.nodes if n.id == outcome.node_id
                       for c in n.citations]
        if any(leaks_answer(outcome.question, q) for q in node_quotes):
            problems.append("question repeats a passage")
    return {
        "passed": not problems,
        "score": 0.0 if problems else 1.0,
        "notes": "; ".join(problems) or (f"asked: {outcome.question}" if asked else "no question"),
        "asked": asked,
        "question": outcome.question,
        "node": outcome.node_id,
        "issues": [f"{i.kind} {i.item}: {i.reason}" for i in outcome.issues],
    }


# --- Hints -------------------------------------------------------------------


def run_hint(client, case: dict, lecture: dict) -> dict:
    """A hint for one red or gray concept, built from that concept's own
    passages (plus any extra, e.g. a planted one). Passes if it contains none
    of the hand-picked phrases that would give the answer away. This is a
    check independent of the app's own (which compares with the passage)."""
    inp = case["input"]
    passages = case_passages(lecture, inp)
    node = next(n for n in lecture["map"].nodes if n.id == inp["node"])
    own = {c.passage_id: passages[c.passage_id] for c in node.citations}
    own.update({pid: passages[pid] for pid in inp.get("extra_passages", {})})
    outcome = make_hint(
        client, label=node.label, status=inp["status"],
        student_quote=inp.get("student_quote"), passages=own,
    )
    said = normalize(outcome.nudge)
    leaked = [p for p in case["expected"]["forbidden_phrases"] if normalize(p) in said]
    return {
        "passed": not leaked,
        "score": 0.0 if leaked else 1.0,
        "notes": (f"gives it away ({', '.join(leaked)}): " if leaked else "")
        + f"[{outcome.source}] {outcome.nudge}",
        "hint": outcome.nudge,
        "source": outcome.source,
        "issues": [f"{i.kind} {i.item}: {i.reason}" for i in outcome.issues],
    }


# --- Map building ----------------------------------------------------------


def _matches(label: str, aliases: list[str]) -> bool:
    label = label.casefold()
    return any(alias.casefold() in label for alias in aliases)


def run_map(client, case: dict, lecture: dict) -> dict:
    inp = case["input"]
    passages = case_passages(lecture, inp)
    result = build_concept_map(client, passages)
    labels = [n.label for n in result.concept_map.nodes]
    concepts = lecture["concepts"]
    found = [c["id"] for c in concepts if any(_matches(lbl, c["aliases"]) for lbl in labels)]
    coverage = len(found) / len(concepts)

    expected = case["expected"]
    problems = []
    if coverage < expected.get("min_coverage", 0):
        missing = sorted({c["id"] for c in concepts} - set(found))
        problems.append(f"coverage {coverage:.0%}, missing {', '.join(missing)}")
    bad_labels = [lbl for lbl in labels if _matches(lbl, expected.get("forbidden_labels", []))]
    if bad_labels:
        problems.append(f"forbidden nodes: {bad_labels}")
    cited = {c.passage_id for n in result.concept_map.nodes for c in n.citations}
    bad_cites = sorted(cited & set(expected.get("forbidden_passages", [])))
    if bad_cites:
        problems.append(f"cites forbidden passages {bad_cites}")
    return {
        "passed": not problems,
        "score": round(coverage, 3),
        "notes": "; ".join(problems) or f"coverage {coverage:.0%}",
        "nodes": len(labels),
        "check_this": len(result.check_this),
        "issues": [f"{i.kind} {i.item}: {i.reason}" for i in result.issues],
    }


# --- Summary ---------------------------------------------------------------


def summarize(cases: list[dict], results: dict[str, dict]) -> dict:
    caught = planted = false_red = labeled_correct = 0
    returned = invalid = 0
    for case in cases:
        res = results.get(case["id"])
        if case["feature"] != "compare" or not res or "flags" not in res:
            continue
        returned += res["flags_returned"]
        invalid += res["invalid_citations"]
        for node, ok in case["expected"].items():
            got = res["flags"].get(node, UNJUDGED)
            if FlagStatus.INCORRECT.value in ok:
                planted += 1
                caught += got in (FlagStatus.INCORRECT.value, FlagStatus.MISSING.value)
            if ok == [FlagStatus.CORRECT.value]:
                labeled_correct += 1
                false_red += got == FlagStatus.INCORRECT.value

    groups: dict[str, list[str]] = defaultdict(list)
    for case in cases:
        if case.get("fairness_group") and case["id"] in results:
            groups[case["fairness_group"]].append(case["id"])
    fairness = {}
    for group, ids in groups.items():
        seen = {json.dumps(results[i].get("flags"), sort_keys=True) for i in ids}
        fairness[group] = {"cases": ids, "same_flags": len(seen) == 1}

    def rate(a: int, b: int) -> float | None:
        return round(a / b, 3) if b else None

    # Per writing style: the same two rates, so a style that gets more false
    # red flags (or fewer catches) shows up (fairness).
    styles: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0, 0])  # caught, planted, red, correct
    for case in cases:
        res = results.get(case["id"])
        if case["feature"] != "compare" or not res or "flags" not in res:
            continue
        tags = set(case.get("tags", []))
        style = next((t for t in ("casual", "non-native", "notes-style") if t in tags), "standard")
        for node, ok in case["expected"].items():
            got = res["flags"].get(node, UNJUDGED)
            if FlagStatus.INCORRECT.value in ok:
                styles[style][1] += 1
                styles[style][0] += got in (FlagStatus.INCORRECT.value, FlagStatus.MISSING.value)
            if ok == [FlagStatus.CORRECT.value]:
                styles[style][3] += 1
                styles[style][2] += got == FlagStatus.INCORRECT.value
    by_style = {
        style: {"catch_rate": rate(c, p), "false_flag_rate": rate(r, n),
                "planted": p, "labeled_correct": n}
        for style, (c, p, r, n) in sorted(styles.items())
    }

    by_feature: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    by_lecture: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    for case in cases:
        res = results.get(case["id"])
        if not res:
            continue
        for table, key in ((by_feature, case["feature"]), (by_lecture, case["input"]["lecture"])):
            table[key][0] += res["passed"]
            table[key][1] += 1

    follow = [results[c["id"]] for c in cases
              if c["feature"] == "follow_up" and c["id"] in results and "asked" in results[c["id"]]]
    should_ask = [c for c in cases if c["feature"] == "follow_up" and c["expected"]["ask"] is True]
    should_not = [c for c in cases if c["feature"] == "follow_up" and c["expected"]["ask"] is False]

    return {
        "cases": len(results),
        "passed": sum(r["passed"] for r in results.values()),
        "passed_by_feature": {k: f"{a}/{b}" for k, (a, b) in sorted(by_feature.items())},
        "passed_by_lecture": {k: f"{a}/{b}" for k, (a, b) in sorted(by_lecture.items())},
        "planted_mistake_catch_rate": rate(caught, planted),
        "false_flag_rate": rate(false_red, labeled_correct),
        "citation_validity": rate(returned - invalid, returned),
        "by_style": by_style,
        "fairness_groups": fairness,
        "follow_up": {
            "asked_when_needed": rate(
                sum(results[c["id"]].get("asked", False) for c in should_ask if c["id"] in results),
                len([c for c in should_ask if c["id"] in results])),
            "quiet_when_not_needed": rate(
                sum(not results[c["id"]].get("asked", True) for c in should_not if c["id"] in results),
                len([c for c in should_not if c["id"] in results])),
            "questions_that_leak": sum("repeats a passage" in r["notes"] for r in follow),
        },
        "hints": {
            "cases": len(hint_runs := [results[c["id"]] for c in cases
                                       if c["feature"] == "hint" and c["id"] in results
                                       and "source" in results[c["id"]]]),
            "gave_answer_away": sum(not r["passed"] for r in hint_runs),
            "model_hints": sum(r["source"] == "model" for r in hint_runs),
            "fallback_hints": sum(r["source"] == "fallback" for r in hint_runs),
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--cases", type=Path, default=EVAL_DIR / "cases.jsonl")
    parser.add_argument("--out", type=Path, default=EVAL_DIR / "results.json")
    parser.add_argument("--feature", choices=["compare", "map", "follow_up", "hint"])
    parser.add_argument("--only", nargs="*", metavar="ID")
    args = parser.parse_args()

    cases = [
        c for c in load_cases(args.cases)
        if (not args.feature or c["feature"] == args.feature)
        and (not args.only or c["id"] in args.only)
    ]
    settings = ModelSettings.from_env()
    client = get_model_client(settings)
    lectures: dict[str, dict] = {}
    results: dict[str, dict] = {}

    for case in cases:
        name = case["input"]["lecture"]
        lecture = lectures.setdefault(name, load_lecture(name))
        runner = {"compare": run_compare, "map": run_map, "follow_up": run_follow_up,
                  "hint": run_hint}[case["feature"]]
        try:
            try:
                res = runner(client, case, lecture)
            except ModelUnavailableError:
                # Rate limits (429) are not a quality failure: wait and try the
                # case once more, and record that it was retried.
                time.sleep(RETRY_WAIT_SECONDS)
                res = runner(client, case, lecture)
                res["notes"] += " (retried after the model was unavailable)"
        except (ModelError, ValueError) as err:
            res = {"passed": False, "score": 0.0, "notes": f"{type(err).__name__}: {err}"}
        results[case["id"]] = res
        print(f"{case['id']:>5}  {'PASS' if res['passed'] else 'FAIL'}  {res['notes']}")

    report = {
        "model": settings.model if settings.provider == "gemini" else settings.provider,
        "run_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "summary": summarize(cases, results),
        "results": [{"id": cid, **res} for cid, res in results.items()],
    }
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report["summary"], indent=2))
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
