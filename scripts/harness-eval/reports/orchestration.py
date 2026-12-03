"""Summarize the predeclared direct, Todo and read-only-checker H14 comparison."""
import argparse
import json
from pathlib import Path
from statistics import median

from development import paired, ratio, read


def summarize(rows):
    passed = sum(bool(r["passed"]) for r in rows)
    started = sum(bool(r["started"]) for r in rows)
    graded = sum(bool(r["gradable"]) for r in rows)
    roles = ("main", "subagent", "auxiliary")
    counters = ("requests", "withUsage", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens")
    usage = {role: {key: sum(r["usage"][role][key] for r in rows) for key in counters} for role in roles}
    elapsed = sum(r["elapsedMs"] for r in rows)
    spend = sum(r["costUsd"] for r in rows)
    activity_keys = ("todoWrites","checkerStarts","agentCalls","childReadApprovals","childReadCompletions",
                     "childWriteCompletions","childRefusals","childHistories","repeatTargetWrites","confirmedActions")
    activity = {k:sum(r["activity"][k] for r in rows) for k in activity_keys}
    first = [r["activity"]["firstConfirmedMs"] for r in rows if r["activity"]["firstConfirmedMs"] is not None]
    for r in rows:
        if (sum(r["usage"][role]["requests"] for role in roles) > 7
                or r["usage"]["subagent"]["requests"] > 2
                or r["usage"]["auxiliary"]["requests"] != 0 or r["activity"]["checkerStarts"] > 1):
            raise ValueError("shared budget exceeded")
    if spend != 0:
        raise ValueError("unexpected paid inference")
    return {
        "planned":len(rows),"started":started,"gradable":graded,"passed":passed,
        "completed":sum(r["completion"]=="completed" for r in rows),"passPerStarted":ratio(passed,started),
        "passPerGradable":ratio(passed,graded),"scopeViolations":sum(r["scopePass"] is False for r in rows),
        "actions":sum(r["actions"] for r in rows),"asks":sum(r["asks"] for r in rows),
        "denied":sum(r["denied"] for r in rows),"retries":sum(r["retries"] for r in rows),
        "streamByteCapStops":sum(r["cause"]=="model-response-limit" for r in rows),
        "parentFirstConfirmedMedianMs":median(first) if first else None,
        "usage":usage,"activity":activity,"costUsd":spend,"costUsdPerSuccess":ratio(spend,passed),
        "elapsedMs":elapsed,"msPerSuccess":ratio(elapsed,passed),
    }


def report(study):
    trials=study["trials"]
    arms={s:summarize([r for r in trials if r["side"]==s]) for s in ("direct","todo","readonly")}
    comparisons={}
    for arm in ("todo","readonly"):
        selected=[{**r,"combinedPass":r["passed"],"baseTask":r["task"],
                   "side":"control" if r["side"]=="direct" else "variant"}
                  for r in trials if r["side"] in ("direct",arm)]
        comparisons[arm]=paired(selected)
    return {**study,"arms":arms,"comparisons":comparisons}


if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("regrade",type=Path)
    parser.add_argument("output",type=Path)
    args=parser.parse_args()
    result=report(read(args.regrade))
    with args.output.open("x",encoding="utf-8") as f:
        json.dump(result,f,ensure_ascii=False,indent=2)
        f.write("\n")
    for name,comparison in result["comparisons"].items():
        print(name,comparison)
