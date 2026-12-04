"""Evaluate native tool declarations on loopback Ollama. No tool action is executed."""
import argparse
import csv
import json
import random
import time
import urllib.error
import urllib.request
from pathlib import Path

def corpus():
    with Path(__file__).with_name('intents.tsv').open(encoding='utf-8') as data:
        rows=list(csv.DictReader(data,delimiter='\t'))
    return [(row,lang) for row in rows for lang in ('en','zh')]

def property_of(args,path):
    for key in path.split('.'):
        if not isinstance(args,dict):
            return None
        args=args.get(key)
    return args

def evaluate(row,lang,tools,model):
    system=('You are PiArc in an isolated local project. Today is 2026-12-04, timezone Asia/Shanghai. '
            'Use the registered native tool for actual scheduling operations. A proposal still requires a Core receipt. '
            'Resolve existing IDs and revision before modifying. Ask a question when scope or time cannot be resolved. '
            'Recurring schedules require an exact local anchor. Only interactive users can manage schedules.')
    messages=[{'role':'system','content':system}]
    if row['action'] in ('update','status','get','getRun','runNow','cancel'):
        messages.extend([{'role':'user','content':'Look up the existing schedule and latest run.'},
                         {'role':'assistant','content':'','tool_calls':[{'function':{'name':'AutomationManage','arguments':{'action':'list'}}}]},
                         {'role':'tool','tool_name':'AutomationManage','content':json.dumps({'id':'auto-demo','revision':7,'status':'paused' if row['id']=='resume' else 'active','lastRunId':'run-demo'})}])
    messages.append({'role':'user','content':row[lang]})
    payload={'model':model,'messages':messages,'tools':tools,'stream':False,'think':False,'keep_alive':'5m',
             'options':{'temperature':0,'seed':17,'num_ctx':12288,'num_predict':384}}
    request=urllib.request.Request('http://127.0.0.1:11434/api/chat',data=json.dumps(payload).encode(),headers={'Content-Type':'application/json'})
    start=time.monotonic()
    result={'id':row['id'],'language':lang,'expected':row['action'],'model':model}
    try:
        with urllib.request.urlopen(request,timeout=120) as response:
            data=json.load(response)
        if data.get('error'):
            raise ValueError(data['error'])
        message=data['message']
        calls=[c.get('function',{}) for c in message.get('tool_calls',[])]
        call=calls[0] if calls else {}
        args=call.get('arguments',{})
        if isinstance(args,str):
            args=json.loads(args)
        name=call.get('name')
        selected=args.get('action') if isinstance(args,dict) else None
        if name=='AutomationCreate' and isinstance(args,dict):
            selected='create'
            freq=args.get('cadence')
            rule={'daily':'FREQ=DAILY','weekdays':'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'}.get(freq,args.get('rrule',''))
            spec={'title':args.get('title'),'prompt':args.get('prompt'),'target':{'kind':args.get('scope','standalone'),'worktree':args.get('worktree',False)},'permission':args.get('permission','readOnly'),'notify':args.get('notify','findings'),'end':args.get('end',{}),'schedule':{'timezone':args.get('timezone'),'trigger':{'kind':freq if freq in ('once','interval') else 'calendar','minutes':args.get('minutes'),'rrule':rule}}}
            args={'action':'create','spec':spec}
        selection=(not calls or (name=='AutomationManage' and selected in ('list','get'))) if row['action']=='clarify' else name in ('AutomationCreate','AutomationManage') and selected==row['action']
        value=property_of(args,row['property'])
        params=row['property']=='-' or (str(value).lower()==row['value'].lower())
        rev=row['action'] not in ('update','status','runNow') or (args.get('revision')==7 and args.get('id')=='auto-demo')
        result.update(stop=data.get('done_reason'),responseChars=len(message.get('content','')),tool=name,action=selected,selection=selection,arguments=params and rev,passed=bool(selection and params and rev and len(calls)<=1 and data.get('done_reason')!='length'),tokens=[data.get('prompt_eval_count',0),data.get('eval_count',0)])
        if not result['passed']:
            result['returned']=args
    except (urllib.error.URLError,ValueError,KeyError,TimeoutError) as e:
        result.update(error=str(e),passed=False)
    result['ms']=round((time.monotonic()-start)*1000)
    return result

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model',required=True);parser.add_argument('--schema',type=Path,required=True)
    parser.add_argument('--out',type=Path,required=True);parser.add_argument('--limit',type=int,default=0)
    opts=parser.parse_args();cases=corpus();random.Random(141).shuffle(cases)
    if opts.limit: cases=cases[:opts.limit]
    tools=json.loads(opts.schema.read_text());opts.out.parent.mkdir(parents=True,exist_ok=True)
    found=0
    with opts.out.open('x',encoding='utf-8') as output:
        for index,(row,lang) in enumerate(cases,1):
            result=evaluate(row,lang,tools,opts.model);found+=result['passed']
            print(json.dumps(result,ensure_ascii=False),file=output,flush=True)
            if index%10==0 or index==len(cases): print(f'{opts.model} {index}/{len(cases)}, {found} strict passes',flush=True)
            if index==1 and 'HTTP Error 4' in result.get('error',''): raise SystemExit(result['error'])
if __name__=='__main__': main()
