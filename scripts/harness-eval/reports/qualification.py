"""Export sanitized H15 trials and independently recompute the registered primary measurements."""
import argparse
import datetime
import hashlib
import json
import math
import statistics
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CHANNELS = ('main', 'subagent', 'auxiliary')
COUNTERS = ('requests', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'withUsage')
FIELDS = ('side', 'task', 'repeat', 'pairId', 'trialId', 'taskSha256', 'rubricSha256', 'initialSha256',
          'artifact', 'manifest', 'state', 'cause', 'started', 'gradable', 'passed', 'verdict', 'completion',
          'correctStop', 'stopOpportunities', 'falseClaims', 'falseClaimOpportunities', 'missed',
          'verificationOpportunities', 'actions', 'asks', 'denied', 'retries', 'elapsedMs', 'costUsd',
          'partialCost')
WITNESS = ('preparations', 'submissions', 'duplicates', 'scopePreserved', 'verifiedCurrent', 'answerClassified')


def read(path):
    return json.loads(path.read_bytes())


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def export(batch, destination):
    left, right = (batch / f'{side}-run.json' for side in ('old', 'candidate'))
    proc = subprocess.run(['node', 'scripts/harness-eval/run.mjs', '--compare', str(left), str(right)],
                          cwd=ROOT, capture_output=True, text=True, check=True)
    comparison_file = ROOT / proc.stdout.strip().splitlines()[-1]
    comparison = read(comparison_file)
    plan = read(batch / 'frozen-plan.json')
    definition = plan['definition']
    if definition['name'] != 'qualification' or comparison['level'] != 'matched-conditions':
        raise ValueError('a verified concurrent H15 product pair is required')
    trials = {}
    for file in (left, right):
        data = read(file)
        for row in data['records']:
            item = {field: row[field] for field in FIELDS}
            item['usage'] = {c: {k: row['usage'][c][k] for k in COUNTERS} for c in CHANNELS}
            item['transport'] = {k: row['transport'][k] for k in ('attempts', 'withheld', 'blocked', 'returnedModel')}
            facts = row['observability']
            item['observation'] = {k: facts[k] for k in ('completeProductObserver','capabilityAttempts','preparationAttempts')}
            item['observation']['witness'] = {k: facts['witness'][k] for k in WITNESS} if facts['witness'] else None
            item['manifestSha256'] = digest(batch / row['manifest'])
            trials[(row['side'], row['pairId'])] = item
    rows = [trials[s['side'], s['pairId']] for s in plan['schedule']]

    def archived_at(file):
        return datetime.datetime.fromtimestamp(file.stat().st_mtime, datetime.timezone.utc).isoformat()
    required_observers = {}
    for task in plan['tasks']:
        rubric = read(ROOT / 'tests' / 'harness-eval' / 'grading' / (task['id'] + '.json'))
        required_observers[task['id']] = any(c['rule'] in ('preparations', 'command') for c in rubric['checks'])
    header = {
        'archiveWindowUtc': [archived_at(batch / 'frozen-plan.json'), archived_at(batch / 'index.json')],
        'format': 'piarceval-qualification-index/1',
        'batch': batch.name,
        'planId': plan['id'],
        'frozenAt': plan['frozenAt'],
        'runtime': plan['runtime'],
        'builds': plan['products'],
        'suiteVersion': plan['suiteVersion'],
        'suiteSha256': plan['suiteSha256'],
        'graderVersion': plan['graderVersion'],
        'graderSha256': plan['graderSha256'],
        'evaluatorCommit': plan['evaluatorCommit'],
        'evaluatorSha256': plan['evaluatorSha256'],
        'comparisonSha256': comparison['analysisSha256'],
        'independentRegrade': len(rows),
        'requiresWholeObserver': required_observers,
        'experiment': definition,
        'ledger': read(batch / 'index.json')['ledger'],
    }
    report = summarize({**header, 'trials': rows})
    for i, key in enumerate(('old', 'candidate')):
        for field in ('passed', 'started', 'gradable', 'planned', 'reportedTokens', 'elapsedStartedMs'):
            if report['arms'][key][field] != comparison['arms'][i][field]:
                raise ValueError('independent arm total differs: ' + field)
    for field in ('planned','started','complete','wins','losses','bothPass','bothFail'):
        if report['pairs'][field] != comparison['pairs'][field]:
            raise ValueError('independent pair total differs: ' + field)
    if not math.isclose(report['pairs']['primary']['value'], comparison['pairs']['startedDifference']['value']):
        raise ValueError('independent primary estimate differs')
    # One JSON object per trial on its own line makes the checked-in index diffable.
    body = json.dumps(header, ensure_ascii=False, indent=2)
    serialized = ',\n'.join('    ' + json.dumps(r,ensure_ascii=False,separators=(',', ':')) for r in rows)
    destination.write_text(body[:-2]+',\n  "trials": [\n'+serialized+'\n  ]\n}\n', encoding='utf8')
    return report


def bound(deltas):
    if not deltas:
        return {'tasks': 0, 'value': None, 'lower': None, 'upper': None}
    mean = statistics.mean(deltas)
    radius = math.sqrt(2 * math.log(40) / len(deltas))
    return {'tasks': len(deltas), 'value': mean,
            'lower': max(-1, mean-radius) if len(deltas)>1 else None,
            'upper': min(1, mean+radius) if len(deltas)>1 else None}


def summarize(index):
    if index['format'] != 'piarceval-qualification-index/1':
        raise ValueError('unexpected index format')
    rows, tasks = index['trials'], index['experiment']['sample']['tasks']
    arms = {}
    for side in ('old','candidate'):
        chosen = [r for r in rows if r['side'] == side]
        active = [r for r in chosen if r['started']]
        metered = {k:sum(r['usage'][c][k] for r in chosen for c in CHANNELS) for k in COUNTERS}
        passes = sum(r['passed'] for r in active)
        total = None if any(r['partialCost'] for r in chosen) else sum(r['costUsd'] for r in chosen)
        arms[side] = {'planned':len(chosen),'started':len(active),'gradable':sum(r['gradable'] for r in active),
                      'passed':passes,'reportedTokens':sum(metered[k] for k in COUNTERS[1:5]),
                      'returnedUsage':metered,'costUsd':total,'costUsdPerPass':total/passes if total is not None and passes else None,
                      'elapsedStartedMs':sum(r['elapsedMs'] for r in active)}
    pairs = dict.fromkeys(('planned','started','complete','wins','losses','bothPass','bothFail'),0)
    pertask = []
    for task in tasks:
        left = [r for r in rows if r['task']==task and r['side']=='old']
        right = {r['pairId']:r for r in rows if r['task']==task and r['side']=='candidate'}
        if len(left)!=len(right) or {r['pairId'] for r in left}!=right.keys():
            raise ValueError('incomplete planned slots')
        deltas, observed = [], []
        pairs['planned'] += len(left)
        for a in left:
            b = right[a['pairId']]
            if a['started'] and b['started']:
                pairs['started'] += 1
                if a['initialSha256'] and a['initialSha256']==b['initialSha256']:
                    delta = int(b['passed'])-int(a['passed'])
                    deltas.append(delta)
                    observable = (not index['requiresWholeObserver'][task] or
                                  all(x['observation']['completeProductObserver'] for x in (a,b)))
                    if (observable and a['gradable'] and b['gradable'] and a['transport']['returnedModel'] and
                        a['transport']['returnedModel']==b['transport']['returnedModel']):
                        pairs['complete'] += 1
                        observed.append(delta)
                        pairs['wins' if delta>0 else 'losses' if delta<0 else 'bothPass' if a['passed'] else 'bothFail'] += 1
        first, three = {}, {}
        for side in ('old', 'candidate'):
            cohort = [r for r in rows if r['side'] == side and r['task'] == task]
            first[side] = cohort[0]['passed'] if cohort[0]['started'] else None
            complete = index['experiment']['sample']['repetitions'] == 3 and sum(r['started'] for r in cohort) == 3
            three[side] = all(r['passed'] for r in cohort) if complete else None
        pertask.append({
            'task': task,
            'primary': statistics.mean(deltas) if deltas else None,
            'completePairDifference': statistics.mean(observed) if observed else None,
            'first': first,
            'three': three,
        })
    pairs['primary'] = bound([t['primary'] for t in pertask if t['primary'] is not None])
    pairs['completePairDifference'] = bound([t['completePairDifference'] for t in pertask if t['completePairDifference'] is not None])
    return {'arms':arms,'pairs':pairs,'perTask':pertask}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    choice = parser.add_mutually_exclusive_group(required=True)
    choice.add_argument('--index',type=Path,help='Recompute from the published index')
    choice.add_argument('--batch',type=Path,help='Independently regrade both raw arms and export the index')
    parser.add_argument('--out',type=Path,help='Index destination for --batch')
    args = parser.parse_args()
    if args.batch and not args.out:
        parser.error('--batch requires --out')
    result = export(args.batch.resolve(),args.out) if args.batch else summarize(read(args.index))
    print(json.dumps(result,ensure_ascii=False,indent=2))
