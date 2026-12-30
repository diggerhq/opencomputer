# Where a writer's lag sits, per cohort, on the turn's first sessionlog.append: host sent, Computer object received
# (occurred_at - do_ack_ms), chain wait, pre, writer requested_at; then the same beside the gateway's Slack ack.
# usage: python3 -I split.py ROWS_DIR COHORT...
import json,collections,datetime,sys
D=sys.argv[1].rstrip('/')+'/'  # the rows directory: <cohort>-1.ndjson, runs.ndjson, slack.ndjson
def pct(xs,p):
    xs=sorted(xs); k=(len(xs)-1)*p; f=int(k); c=min(f+1,len(xs)-1); return round(xs[f]+(xs[c]-xs[f])*(k-f))
T=lambda s:int(datetime.datetime.strptime(s+'+0000','%Y-%m-%d %H:%M:%S.%f%z').timestamp()*1000)
W=lambda s:int(datetime.datetime.strptime(s+'+0000','%Y-%m-%d %H:%M:%S%z').timestamp()*1000)
runs={json.loads(l)['cohort']:json.loads(l) for l in open(D+'runs.ndjson') if json.loads(l)['label']=='1'}
for c in sys.argv[2:]:
    lo,hi=W(runs[c]['since']),W(runs[c]['until'])
    rows=[json.loads(l) for l in open(D+c+'-1.ndjson')]
    for r in rows: r['t']=T(r['occurred_at']); r['d']=json.loads(r.get('data') or '{}')
    rows.sort(key=lambda r:r['t'])
    out=collections.defaultdict(list); detail=[]
    for s in rows:
        if not(s['event_name']=='turn.started' and s['service_name']=='runner' and lo<=s['t']<hi): continue
        key=s['session_key']; t0=s['t']; pub=s['d'].get('public_turn_id')
        nxt=lambda name,svc,after,k=key: next((r for r in rows if r['event_name']==name and r['service_name']==svc and r['session_key']==k and r['t']>=after),None)
        B=nxt('mirror.batch','host',t0-2); 
        A=next((r for r in rows if r['event_name']=='sessionlog.append' and r['session_key']==key and r['t']-r['d'].get('do_ack_ms',0)>=B['t']-3),None)
        S=next((r for r in rows if r['event_name']=='surface.call' and r.get('turn_id')==s.get('turn_id') and r['d'].get('method')=='agents.sessions.setStatus'),None)
        Wc=next((r for r in rows if r['event_name']=='shadow.call' and r['d'].get('public_turn_id')==pub and r['d'].get('method')=='agents.sessions.setStatus'),None)
        if not(B and A and S and Wc): out['skipped'].append(1); continue
        recv=A['t']-A['d']['do_ack_ms']; w=Wc['d']['requested_at']
        v={'batch sent - turn.started':B['t']-t0,'batch events':B['d']['events'],'batch oldest_age_ms':B['d']['oldest_age_ms'],
           'DO received - batch sent':recv-B['t'],'do_chain_wait_ms':A['d']['do_chain_wait_ms'],'do_pre_ms':A['d']['do_pre_ms'],'do_post_ms':A['d']['do_post_ms'],'append_ms':A['d']['append_ms'],'do_ack_ms':A['d']['do_ack_ms'],
           'writer requested - DO received':w-recv,'residual (writer - recv - chain - pre)':w-recv-A['d']['do_chain_wait_ms']-A['d']['do_pre_ms'],
           'append stamped - turn.started':A['t']-t0,'writer - runner setStatus':w-S['d']['requested_at'],'runner setStatus - turn.started':S['d']['requested_at']-t0}
        # anything of the gateway for this thread between batch and writer
        for k,x in v.items(): out[k].append(x)
    print(f'== {c}: {len(out["do_ack_ms"])} turns, skipped {len(out["skipped"])}')
    for k,x in out.items():
        if k!='skipped': print(f'  {k:42} p50 {pct(x,.5):+5}  p95 {pct(x,.95):+5}  min {min(x):+5} max {max(x):+5}')

# beside the Slack ack: does the object's receipt of the batch follow the ack's end?
for c in sys.argv[2:]:
    lo,hi=W(runs[c]['since']),W(runs[c]['until'])
    rows=[json.loads(l) for l in open(D+c+'-1.ndjson')]
    for r in rows: r['t']=T(r['occurred_at']); r['d']=json.loads(r.get('data') or '{}')
    rows.sort(key=lambda r:r['t'])
    o=collections.defaultdict(list)
    for s in rows:
        if not(s['event_name']=='turn.started' and s['service_name']=='runner' and lo<=s['t']<hi and s['d'].get('public_turn_id')): continue
        pub=s['d']['public_turn_id']; key=s['session_key']; t0=s['t']
        ack=next((r for r in rows if r['event_name']=='ack.done' and r.get('dispatch_id')==pub),None)
        ds=next((r for r in rows if r['event_name']=='dispatch.sent' and r.get('dispatch_id')==pub),None)
        dr=next((r for r in rows if r['event_name']=='dispatch.replied' and r.get('dispatch_id')==pub),None)
        B=next((r for r in rows if r['event_name']=='mirror.batch' and r['session_key']==key and r['t']>=t0-2),None)
        A=next((r for r in rows if B and r['event_name']=='sessionlog.append' and r['session_key']==key and r['t']-r['d'].get('do_ack_ms',0)>=B['t']-3),None)
        if not(ack and ds and dr and A): o['skipped'].append(1); continue
        recv=A['t']-A['d']['do_ack_ms']
        o['ack.done - turn.started'].append(ack['t']-t0); o['ack call_ms'].append(ack['d'].get('call_ms',0)); o['ack duration_ms'].append(ack.get('duration_ms',0))
        o['DO received - ack.done'].append(recv-ack['t']); o['dispatch.sent - turn.started'].append(ds['t']-t0); o['dispatch.replied - turn.started'].append(dr['t']-t0)
        o['dispatch.replied - DO received'].append(dr['t']-recv); o['slack sent - turn.started'].append(ack['d']['slack_sent_at']-t0)
    print(f'== {c} beside the ack: {len(o["ack call_ms"])} turns, skipped {len(o["skipped"])}')
    for k,x in o.items():
        if k!='skipped': print(f'  {k:42} p50 {pct(x,.5):+6}  p95 {pct(x,.95):+6}  min {min(x):+6} max {max(x):+6}')
