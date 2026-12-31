"""Run the Notes Check (contradiction check) cases against the real model.

    # from the repository root, with Vertex AI credentials
    # (gcloud auth application-default login, and GOOGLE_CLOUD_PROJECT set)
    MODEL_PROVIDER=gemini python eval/run_contradictions.py
    MODEL_PROVIDER=gemini python eval/run_contradictions.py --repeats 5
    MODEL_PROVIDER=gemini python eval/run_contradictions.py --without-rule

Each case in eval/contradiction_cases.jsonl gives notes and materials
passages, the (notes, materials) pairs that must be reported (`expected`)
and pairs that must not be (`forbidden`). A run passes when every expected
pair is found and no forbidden pair is. The model's answers vary, so each
case runs `--repeats` times and the pass count is reported per case.

`--without-rule` removes the "judge each notes passage on its own" rule from
the prompt, to compare against the prompt as it was before that rule.
Writes eval/contradiction_results.json (or `--out`).
"""

from __future__ import annotations

import argparse
import json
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
    contradictions,
    get_model_client,
)

RULE_START = "- Judge each NOTES passage on its own."
RETRY_WAIT_SECONDS = 20


def prompt_without_rule(prompt: str) -> str:
    start = prompt.index(RULE_START)
    end = prompt.index("\n\n", start)  # the rule ends at the blank line after it
    return prompt[:start].rstrip("\n") + prompt[end:]


def run_case(client, case: dict) -> dict:
    result = contradictions.find_contradictions(client, case["notes"], case["materials"])
    found = {(c.notes_citation.passage_id, c.materials_citation.passage_id)
             for c in result.report.contradictions}
    expected = {tuple(pair) for pair in case["expected"]}
    forbidden = {tuple(pair) for pair in case["forbidden"]}
    missed = sorted(expected - found)
    wrong = sorted(found & forbidden)
    return {
        "passed": not missed and not wrong,
        "found": sorted(found),
        "missed": missed,
        "forbidden_found": wrong,
        "removed_by_validator": len(result.issues),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--cases", type=Path, default=EVAL_DIR / "contradiction_cases.jsonl")
    parser.add_argument("--out", type=Path, default=EVAL_DIR / "contradiction_results.json")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--without-rule", action="store_true")
    args = parser.parse_args()

    if args.without_rule:
        contradictions.SYSTEM_PROMPT = prompt_without_rule(contradictions.SYSTEM_PROMPT)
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
        print(f"{case['id']:>5}  {passed}/{len(runs)}  {case['about'][:70]}")
        for r in runs:
            if not r["passed"]:
                print(f"         missed={r.get('missed')} forbidden={r.get('forbidden_found')}"
                      f" {r.get('error', '')}")
        results.append({"id": case["id"], "passed": passed, "runs": runs})

    total = sum(r["passed"] for r in results)
    report = {
        "model": settings.model if settings.provider == "gemini" else settings.provider,
        "prompt": "without the per-passage rule" if args.without_rule else "current",
        "run_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "repeats": args.repeats,
        "summary": f"{total}/{len(results) * args.repeats} runs passed",
        "results": results,
    }
    args.out.write_text(json.dumps(report, indent=2, default=list) + "\n", encoding="utf-8")
    print(report["summary"])
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
