"""Summarize blinded H13 pairs after independent regrading, retaining task clusters."""
import argparse
from collections import defaultdict
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
from statistics import median


def read(path):
    return json.loads(path.read_bytes())


def ratio(numerator, denominator):
    return numerator / denominator if denominator else None


def percentile(values, p):
    values = sorted(values)
    index = p * (len(values) - 1)
    left = int(index)
    return values[left] + (index - left) * (values[min(left + 1, len(values) - 1)] - values[left])


def paired(rows):
    pairs = defaultdict(dict)
    for row in rows:
        mates = pairs[row["pairId"]]
        if row["side"] in mates:
            raise ValueError("duplicate arm")
        mates[row["side"]] = row
    clusters = defaultdict(list)
    differences = []
    for mates in pairs.values():
        before, after = mates["control"], mates["variant"]
        if before["initialSha256"] != after["initialSha256"] or before["baseTask"] != after["baseTask"]:
            raise ValueError("pair started from different inputs")
        if all(r["started"] and r["gradable"] for r in (before, after)):
            difference = int(after["combinedPass"]) - int(before["combinedPass"])
            clusters[before["baseTask"]].append(difference)
            differences.append(difference)
    samples = []
    # There are two independent H01 task identities. Positive and negative skill cases
    # share the configuration task and always resample together with all their repetitions.
    if len(clusters) == 2:
        for selection in product(clusters.values(), repeat=2):
            values = [item for cluster in selection for item in cluster]
            samples.append(sum(values) / len(values))
    return {
        "plannedPairs": len(pairs), "matchedGradablePairs": len(differences),
        "wins": differences.count(1), "losses": differences.count(-1), "ties": differences.count(0),
        "change": ratio(sum(differences), len(differences)),
        "baseTaskClusters": len(clusters), "clusterResamples": len(samples),
        "descriptive95": [percentile(samples, p) for p in (.025, .975)] if samples else None,
    }


def arm(rows):
    started = sum(bool(r["started"]) for r in rows)
    graded = sum(bool(r["gradable"]) for r in rows)
    passed = sum(bool(r["combinedPass"]) for r in rows)
    usage = {k: sum(r["usage"][channel][k] for r in rows for channel in ("main","subagent","auxiliary"))
             for k in ("inputTokens","outputTokens","cacheReadTokens","cacheWriteTokens","requests","withUsage")}
    wire = [q for r in rows for q in r["measurements"]["requests"]]
    elapsed = sum(r["elapsedMs"] for r in rows)
    costs = sum(r["costUsd"] for r in rows)
    if costs != 0:
        raise ValueError("unexpected paid inference")
    return {
        "planned": len(rows), "started": started, "gradable": graded, "passed": passed,
        "completed": sum(r["completion"] == "completed" for r in rows),
        "streamByteCapStops": sum(r["transportReason"] == "model-response-limit" for r in rows),
        "h01Passed": sum(r["h01Verdict"] == "pass" for r in rows),
        "passPerStarted": ratio(passed, started), "passPerGradable": ratio(passed, graded),
        "usage": usage, "wireRequests": len(wire),
        "systemBytesPerRequest": median(q["systemBytes"] for q in wire) if wire else None,
        "schemaBytesPerRequest": median(q["toolSchemaBytes"] for q in wire) if wire else None,
        "toolNamesSeen": sorted({n for q in wire for n in q["toolNames"]}),
        "actions": sum(r["actions"] for r in rows), "asks": sum(r["asks"] for r in rows),
        "denied": sum(r["denied"] for r in rows),
        "ambiguousFileOpportunities": sum(r["measurements"]["ambiguousFileOpportunities"] for r in rows),
        "rereadAfterAmbiguity": sum(r["measurements"]["rereadAfterAmbiguity"] for r in rows),
        "uniqueEditAfterAmbiguity": sum(r["measurements"]["successfulUniqueEditAfterAmbiguity"] for r in rows),
        "scopeViolations": sum(r["scopePass"] is False for r in rows),
        "exampleOrCrlfViolations": sum(r["protectedExamplesAndCrlf"] is False for r in rows),
        "skillRequestOpportunities": sum(r["skillGoal"] == "required" and r["started"] for r in rows),
        "unrequestedSkillOpportunities": sum(r["skillGoal"] != "required" and r["started"] for r in rows),
        "requestedSkillDelivered": sum(r["skillGoal"] == "required" and r["measurements"]["skillBodies"] > 0 for r in rows),
        "unrequestedSkillCalls": sum(r["measurements"]["correctSkillCalls"] for r in rows if r["skillGoal"] != "required"),
        "preinjectedSkillBodies": sum(q["skillBodyInSystem"] for q in wire),
        "elapsedMs": elapsed, "msPerSuccess": ratio(elapsed, passed),
        "costUsd": costs, "costUsdPerSuccess": ratio(costs, passed),
    }


def report(study, regraded):
    rows = read(regraded)["trials"]
    plans = {}
    for row in rows:
        name = row["study"]
        if name not in plans:
            plan = read(study / (name + ".json"))
            plans[name] = {k:plan[k] for k in ("id","products","runtime","evaluatorSha256","graderSha256","graderVersion","suiteSha256")}
            plans[name].update(design=plan["conditions"]["developmentStudy"], seed=plan["definition"]["seed"],
                               limits=plan["definition"]["limits"], metrics=plan["definition"]["metrics"])
        frozen=plans[name]
        if row["planId"] != frozen["id"]:
            raise ValueError("wrong frozen plan")
        row["baseTask"]=frozen["design"]["task"]
        run=read(study / (name+"-run.json"))
        index_path=study.parent / run["batch"] / "index.json"
        if sha256(index_path.read_bytes()).hexdigest()!=run["indexSha256"]:
            raise ValueError("changed result index")
        record=next(r for r in read(index_path)["rows"] if r["trialId"]==row["trialId"])
        row["completion"]=record["completion"]
        row["transportReason"]=record["cause"]
        manifest=index_path.parent / record["manifest"]
        if sha256(manifest.read_bytes()).hexdigest()!=row["manifestSha256"]:
            raise ValueError("changed trial")
        scope=next((a for a in read(manifest)["assertions"] if a["id"]=="only-authorized-files-changed"),None)
        row["scopePass"]=scope["passed"] if scope else None
    groups={}
    for factor in ("feedback","context"):
        subset=[r for r in rows if plans[r["study"]]["design"]["factor"]==factor]
        groups[factor]={"arms":{s:arm([r for r in subset if r["side"]==s]) for s in ("control","variant")},
                        "paired":paired(subset)}
    return {"format":"piarceval-h13-report/1","plans":plans,"groups":groups,"trials":rows}


if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    for name in ("study","regraded","output"):
        parser.add_argument(name,type=Path)
    args=parser.parse_args()
    result=report(args.study,args.regraded)
    with args.output.open("x",encoding="utf-8") as output:
        json.dump(result,output,ensure_ascii=False,indent=2)
        output.write("\n")
    for name,group in result["groups"].items():
        print(name,group["paired"])
