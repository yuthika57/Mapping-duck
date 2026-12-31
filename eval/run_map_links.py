"""Check that maps link stages and parts to the broader concept they belong to.

    # from the repository root, with Vertex AI credentials
    MODEL_PROVIDER=gemini python eval/run_map_links.py
    MODEL_PROVIDER=gemini python eval/run_map_links.py --without-rule

Each case in eval/map_link_cases.jsonl gives slide passages and pairs of
label patterns (regular expressions, case ignored). A `required_links` pair
passes when some edge, in either direction, joins a node whose label matches
the first pattern to one whose label matches the second. A `forbidden_links`
pair fails the run when such an edge exists: the rule must not invent links
between topics the materials keep apart. The model's answers vary, so each
case runs `--repeats` times. Also reports how many separate pieces (connected
components) each map has.

`--without-rule` removes the "connect stages and parts to the broader
concept" rule from the prompt, to compare against the prompt before it.
Writes eval/map_link_results.json (or `--out`).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from datetime import datetime
from pathlib import Path

EVAL_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(EVAL_DIR.parent / "backend"))

from app.ai import (
    ModelError,
    ModelSettings,
    ModelUnavailableError,
    concept_map,
    get_model_client,
)

RULE_START = "- When the materials present a concept as a stage"
RETRY_WAIT_SECONDS = 20


def prompt_without_rule(prompt: str) -> str:
    start = prompt.index(RULE_START)
    end = prompt.index("\n- ", start) + 1  # up to the next bullet
    return prompt[:start] + prompt[end:]


def _linked(edges: list[tuple[str, str]], first: str, second: str) -> bool:
    a, b = re.compile(first, re.IGNORECASE), re.compile(second, re.IGNORECASE)
    return any(
        (a.search(x) and b.search(y)) or (b.search(x) and a.search(y)) for x, y in edges
    )


def _components(labels: list[str], edges: list[tuple[str, str]]) -> int:
    parent = {label: label for label in labels}

    def find(x: str) -> str:
        while parent[x] != x:
            x = parent[x]
        return x

    for x, y in edges:
        parent[find(x)] = find(y)
    return len({find(label) for label in labels})


def run_case(client, case: dict) -> dict:
    result = concept_map.build_concept_map(client, case["passages"])
    built = result.concept_map
    label = {n.id: n.label for n in built.nodes}
    edges = [(label[e.source], label[e.target]) for e in built.edges]
    missing = [pair for pair in case["required_links"] if not _linked(edges, *pair)]
    invented = [pair for pair in case["forbidden_links"] if _linked(edges, *pair)]
    return {
        "passed": not missing and not invented,
        "missing_links": missing,
        "invented_links": invented,
        "components": _components(list(label.values()), edges),
        "nodes": list(label.values()),
        "edges": [f"{x} -> {y}" for x, y in edges],
        "removed_by_validator": len(result.issues),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--cases", type=Path, default=EVAL_DIR / "map_link_cases.jsonl")
    parser.add_argument("--out", type=Path, default=EVAL_DIR / "map_link_results.json")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--without-rule", action="store_true")
    args = parser.parse_args()

    if args.without_rule:
        concept_map.SYSTEM_PROMPT = prompt_without_rule(concept_map.SYSTEM_PROMPT)
    cases = [json.loads(line) for line in args.cases.read_text(encoding="utf-8").splitlines()
             if line.strip()]
    settings = ModelSettings.from_env()
    client = get_model_client(settings)

    results = []
    for case in cases:
        runs = []
        for _ in range(args.repeats):
            try:
                try:
                    runs.append(run_case(client, case))
                except ModelUnavailableError:
                    time.sleep(RETRY_WAIT_SECONDS)  # rate limit: not a quality failure
                    runs.append(run_case(client, case))
            except (ModelError, ValueError) as err:
                runs.append({"passed": False, "error": f"{type(err).__name__}: {err}"})
        passed = sum(r["passed"] for r in runs)
        pieces = [r.get("components") for r in runs]
        print(f"{case['id']:>5}  {passed}/{len(runs)}  pieces={pieces}  {case['about'][:60]}")
        for r in runs:
            if not r["passed"]:
                print(f"         missing={r.get('missing_links')} invented={r.get('invented_links')}"
                      f" {r.get('error', '')}")
        results.append({"id": case["id"], "passed": passed, "runs": runs})

    total = sum(r["passed"] for r in results)
    report = {
        "model": settings.model if settings.provider == "gemini" else settings.provider,
        "prompt": "without the stage/part link rule" if args.without_rule else "current",
        "run_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "repeats": args.repeats,
        "summary": f"{total}/{len(results) * args.repeats} runs passed",
        "results": results,
    }
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(report["summary"])
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
