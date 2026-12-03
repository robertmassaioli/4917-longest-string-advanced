#!/usr/bin/env python3
import argparse, json, shlex, statistics, subprocess, time
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('--baseline',required=True); p.add_argument('--candidate',required=True)
p.add_argument('--baseline-args',default=''); p.add_argument('--candidate-args',default='')
p.add_argument('--length',type=int,default=7); p.add_argument('--pairs',type=int,default=5); p.add_argument('--output',required=True)
a=p.parse_args()
base_args=shlex.split(a.baseline_args); cand_args=shlex.split(a.candidate_args)
keys=('schema','length','candidate_count','search_space_count','skipped_candidate_count','statically_pruned','halted','cycled','errors','exhaustive','best_output_characters','winner_count','first_winner')
def run(binary,extra):
    command=[binary,'search','--length',str(a.length),'--json',*extra]
    start=time.perf_counter_ns(); out=subprocess.run(command,check=True,capture_output=True,text=True).stdout
    return time.perf_counter_ns()-start,json.loads(out)
def compare(fields,label):
    for key in keys:
        if fields.get(key)!=reference.get(key): raise SystemExit(f'{label} parity mismatch on {key}: {fields.get(key)!r} != {reference.get(key)!r}')
_,reference=run(a.baseline,['--no-generalize'])
_,baseline_initial=run(a.baseline,base_args); compare(baseline_initial,'baseline')
_,candidate_initial=run(a.candidate,cand_args); compare(candidate_initial,'candidate')
rows=[]
for i in range(a.pairs):
    specs=[('baseline',a.baseline,base_args),('candidate',a.candidate,cand_args)]
    if i%2: specs.reverse()
    row={'pair':i+1}
    for label,binary,extra in specs:
        elapsed,fields=run(binary,extra); compare(fields,label)
        row[label+'_elapsed_ns']=elapsed
    rows.append(row)
bm=statistics.median(r['baseline_elapsed_ns'] for r in rows); cm=statistics.median(r['candidate_elapsed_ns'] for r in rows)
result={'length':a.length,'pairs':rows,'baseline_median_ns':bm,'candidate_median_ns':cm,'candidate_over_baseline':cm/bm,'speedup':bm/cm,'baseline_args':base_args,'candidate_args':cand_args,'result_parity':'passed'}
Path(a.output).write_text(json.dumps(result,indent=2)+'\n')
print(json.dumps(result,indent=2))
