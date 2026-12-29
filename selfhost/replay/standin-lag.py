# Second source for the writer's lag: the Slack stand-in's own arrival time of the runner's call, in place of the runner's requested_at.
# usage: python3 -I standin-lag.py ROWS_DIR COHORT...
import json,sys,bisect,collections,statistics
D=sys.argv[1].rstrip('/')+'/'  # the rows directory: <cohort>-1.ndjson, runs.ndjson, slack.ndjson
slack=collections.defaultdict(list)
for l in open(D+'slack.ndjson'):
    r=json.loads(l); slack[r['method']].append(r['at'])
for v in slack.values(): v.sort()
def pct(xs,p):
    xs=sorted(xs); 
    if not xs: return None
    k=(len(xs)-1)*p; f=int(k); c=min(f+1,len(xs)-1); return round(xs[f]+(xs[c]-xs[f])*(k-f))
runs={}
for l in open(D+'runs.ndjson'):
    r=json.loads(l)
    if r['label']=='1': runs[r['cohort']]=r
import datetime
ms=lambda s: int(datetime.datetime.strptime(s+'+0000','%Y-%m-%d %H:%M:%S%z').timestamp()*1000)
print('cohort kind n | writer-runner requested_at p50/p95 | runner requested_at->stand-in arrival p50/p95 | writer requested_at - stand-in arrival p50/p95')
for c in sys.argv[2:]:
    lo,hi=ms(runs[c]['since']),ms(runs[c]['until'])
    rows=[json.loads(l) for l in open(D+c+'-1.ndjson')]
    pub={}  # runner turn_id -> public id
    for r in rows:
        if r['event_name']=='turn.started' and r.get('service_name')=='runner':
            d=json.loads(r.get('data') or '{}'); pub[r.get('turn_id')]=d.get('public_turn_id')
    run=collections.defaultdict(list); wr=collections.defaultdict(list)
    for r in rows:
        d=json.loads(r.get('data') or '{}')
        if not (lo<=d.get('requested_at',0)<hi): continue
        if r['event_name']=='surface.call' and pub.get(r.get('turn_id')): run[(pub[r['turn_id']],d['method'])].append(d['requested_at'])
        if r['event_name']=='shadow.call': wr[(d.get('public_turn_id'),d['method'])].append(d['requested_at'])
    for kind,meth,idx in [('status','agents.sessions.setStatus',0),('stream start','chat.startStream',0),('first append','chat.appendStream',0),('stream stop','chat.stopStream',-1)]:
        a=[];b=[];cc=[]
        for (t,m),rs in run.items():
            if m!=meth or (t,m) not in wr: continue
            rq=sorted(rs)[idx]; wq=sorted(wr[(t,m)])[idx]
            arr=slack[meth]; i=bisect.bisect_left(arr,rq)
            if i>=len(arr) or arr[i]-rq>200: continue
            a.append(wq-rq); b.append(arr[i]-rq); cc.append(wq-arr[i])
        print(f'{c:6}{kind:13}{len(a):3} | {pct(a,.5):+5}/{pct(a,.95):+5} | {pct(b,.5):+4}/{pct(b,.95):+4} | {pct(cc,.5):+5}/{pct(cc,.95):+5}' if a else f'{c:6}{kind:13} 0')
