"""Check that a Fix quiz opened from a red finding tests that exact mistake.

    # from the repository root, with Vertex AI credentials
    MODEL_PROVIDER=gemini python eval/run_quiz_misconception.py
    MODEL_PROVIDER=gemini python eval/run_quiz_misconception.py --without-misconception

Each case in eval/quiz_misconception_cases.jsonl gives a map branch, its
passages, the focus node and the student's wrong sentence. A run passes when
question 1 is about the focus concept, its text or choices match
`topic_pattern` (it is on the mistake's subject), and a WRONG choice matches
`wrong_choice_pattern` (it restates the student's claim). Patterns are
regular expressions, case ignored. The model's answers vary, so each case
runs `--repeats` times.

`--without-misconception` writes the quiz as before this change (no student
sentence), to compare. Writes eval/quiz_misconception_results.json (or --out).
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
    ConceptMap,
    ModelError,
    ModelSettings,
    ModelUnavailableError,
    get_model_client,
)
from app.ai.quiz import generate_quiz

RETRY_WAIT_SECONDS = 20


def run_case(client, case: dict, with_misconception: bool) -> dict:
    result = generate_quiz(
        client, ConceptMap.model_validate(case["branch"]), case["passages"],
        focus=case["focus"],
        misconception=case["misconception"] if with_misconception else None,
    )
    questions = result.quiz.questions
    if not questions:
        return {"passed": False, "error": "no questions survived validation"}
    first = questions[0]
    wrong = [c for i, c in enumerate(first.choices) if i != first.answer_index]
    on_focus = first.node_id == case["focus"]
    on_topic = bool(re.search(case["topic_pattern"], " ".join([first.question, *first.choices]),
                              re.IGNORECASE))
    restates = any(re.search(case["wrong_choice_pattern"], c, re.IGNORECASE) for c in wrong)
    return {
        "passed": on_focus and on_topic and restates,
        "on_focus": on_focus,
        "on_topic": on_topic,
        "wrong_choice_restates_claim": restates,
        "question_1": first.question,
        "choices": first.choices,
        "answer_index": first.answer_index,
        "removed_by_validator": len(result.issues),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--cases", type=Path, default=EVAL_DIR / "quiz_misconception_cases.jsonl")
    parser.add_argument("--out", type=Path, default=EVAL_DIR / "quiz_misconception_results.json")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--without-misconception", action="store_true")
    args = parser.parse_args()

    cases = [json.loads(line) for line in args.cases.read_text(encoding="utf-8").splitlines()
             if line.strip()]
    settings = ModelSettings.from_env()
    client = get_model_client(settings)
    with_misconception = not args.without_misconception

    results = []
    for case in cases:
        runs = []
        for _ in range(args.repeats):
            try:
                try:
                    runs.append(run_case(client, case, with_misconception))
                except ModelUnavailableError:
                    time.sleep(RETRY_WAIT_SECONDS)  # rate limit: not a quality failure
                    runs.append(run_case(client, case, with_misconception))
            except (ModelError, ValueError) as err:
                runs.append({"passed": False, "error": f"{type(err).__name__}: {err}"})
        passed = sum(r["passed"] for r in runs)
        print(f"{case['id']:>5}  {passed}/{len(runs)}  {case['about'][:70]}")
        for r in runs:
            if not r["passed"]:
                print(f"         focus={r.get('on_focus')} topic={r.get('on_topic')}"
                      f" restates={r.get('wrong_choice_restates_claim')}"
                      f" q1={r.get('question_1', '')[:80]!r} {r.get('error', '')}")
        results.append({"id": case["id"], "passed": passed, "runs": runs})

    total = sum(r["passed"] for r in results)
    report = {
        "model": settings.model if settings.provider == "gemini" else settings.provider,
        "prompt": "with the student's misconception" if with_misconception
                  else "without the misconception (as before)",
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
