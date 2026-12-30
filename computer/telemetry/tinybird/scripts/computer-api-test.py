"""Check for the work 084 computer API endpoints and dashboard (Q1 to Q10 and the
"do we need to optimize?" checks). Builds a fixture from the real runner facts
(fixtures/runner-facts.ndjson, the Slack turns as v3) plus the same turns again
as a v4 runner with every interval stretched 1.5x, plus one or a few of each
084 event with hand-picked values, then runs every endpoint and asserts values
computed here by hand. Then it runs the SQL of every panel and alert rule in
the rendered Grafana JSON (computer-api, speed, alerting/rules) against the
same data, so a panel that does not parse fails here, not in Grafana. Needs
chdb and tornado.

  python -I computer-api-test.py
"""
import datetime
import json
import pathlib
import re
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from turns_local import ROOT, endpoint, load, nodes  # noqa: E402

HERE = pathlib.Path(__file__).resolve().parent
TELEMETRY = ROOT.parent
failed = 0


def check(name, ok, got=None):
    global failed
    failed += not ok
    print("PASS" if ok else "FAIL", name, "" if ok else got)


def q(values, p):
    """ClickHouse `quantile` on a handful of values: linear between the closest ranks."""
    v = sorted(values)
    h = (len(v) - 1) * p
    lo = int(h)
    return v[lo] + (h - lo) * (v[min(lo + 1, len(v) - 1)] - v[lo])


FMT = "%Y-%m-%d %H:%M:%S.%f"


def parse(ts):
    return datetime.datetime.strptime(ts if "." in ts else ts + ".000", FMT)


def show(t):
    return t.strftime(FMT)[:-3]


# --- The fixture -------------------------------------------------------------

base = [json.loads(line) for line in (HERE / "fixtures" / "runner-facts.ndjson").read_text().splitlines()]
s0 = min(parse(t) for f in base for t in (f["occurred_at"], f.get("sent_at")) if t)


def stretch(ts):
    return show(s0 + (parse(ts) - s0) * 1.5)


def clone_id(v):
    return "c4" + v[2:] if v else v


# The same three Slack turns from a v4 runner, every interval 1.5x as long: K2 is
# exactly 1.5x. The third turn had an API client attached.
starts = sorted(f["occurred_at"] for f in base if f["event_name"] == "turn.started")
v4 = []
for f in base:
    g = {**f, "event_id": clone_id(f["event_id"]), "session_key": "k4", "occurred_at": stretch(f["occurred_at"])}
    for k in ("turn_id", "trace_id"):
        if f.get(k):
            g[k] = clone_id(f[k])
    if f.get("sent_at"):
        g["sent_at"] = stretch(f["sent_at"])
    if f["event_name"] == "turn.started":
        data = json.loads(f["data"])
        data.update(host_protocol=4, api=True, api_clients=1 if f["occurred_at"] == starts[-1] else 0)
        g["data"] = json.dumps(data)
    v4.append(g)
v4_turns = [clone_id(f["turn_id"]) for f in sorted(base, key=lambda f: f["occurred_at"]) if f["event_name"] == "turn.started"]

T0 = datetime.datetime(2026, 10, 14, 3, 0, 0)
seq = 0
events = []


def ev(name, at, data=None, **env):
    """One 084 event `at` seconds after T0, org o1, host h1."""
    global seq
    seq += 1
    events.append({
        "schema_version": 1, "event_id": f"e084-{seq:04d}", "event_name": name, "occurred_at": show(T0 + datetime.timedelta(seconds=at)),
        "service_name": env.pop("service", "host"), "service_version": "test", "region": "local", "synthetic": False,
        "org_id": "o1", "host_id": "h1", "session_key": "cs_1", **env, "data": json.dumps(data or {}),
    })


# Check 1: minute 03:00 has journal batches (two appends), 03:05 and 03:06 are quiet.
ev("sessionlog.append", 10, dict(epoch=1, events=10, turns=1, append_ms=150, do_ack_ms=80, do_chain_wait_ms=20, rows=10, bytes=1000, dupes=0,
                                 mismatches=0, spills_sync=1, spill_sync_bytes=500, spill_sync_ms=40, refolded=True, refold_ms=9,
                                 storage_bytes=4000, commit_lag_ms_max=300), service="gateway", surface="api", duration_ms=150)
ev("sessionlog.append", 20, dict(epoch=1, events=20, turns=1, append_ms=250, do_ack_ms=120, do_chain_wait_ms=0, rows=20, bytes=3000, dupes=1,
                                 mismatches=1, refused="", storage_bytes=5000, commit_lag_ms_max=500), service="gateway", surface="api", duration_ms=250)
ev("computer.write", 30, dict(method="steer", held=True, held_ms=700, replayed=False, timed_out=False, do_ms=30), service="gateway", surface="cli", duration_ms=900)
ev("dispatch.sent", 40, dict(attempt=1, wait_ms=150), service="gateway", duration_ms=150)
ev("ack.done", 41, dict(call_ms=100), service="gateway", duration_ms=300)
ev("computer.write", 300, dict(method="steer", held=False, replayed=True, timed_out=False, do_ms=50), service="gateway", surface="api", duration_ms=60)
ev("dispatch.sent", 310, dict(attempt=1, wait_ms=20), service="gateway", duration_ms=20)
ev("ack.done", 311, dict(call_ms=100), service="gateway", duration_ms=200)
ev("computer.write", 360, dict(method="interrupt", held=False, replayed=False, timed_out=True, do_ms=10), service="gateway", surface="api", duration_ms=30000, outcome="failed")
ev("sessionlog.spill", 400, dict(spills=2, spill_bytes=7000, spill_ms_max=55, failed=1), service="gateway")

# The journal of the v4 turns: per turn a flushed batch and an urgent one (turn end).
urgent_newest = [10, 40, 25]
for i, turn in enumerate(v4_turns):
    ev("mirror.batch", 600 + i * 10, dict(events=5, first_seq=1, last_seq=5, oldest_age_ms=120, newest_age_ms=30, resent=False, urgent=False), turn_id=turn, surface="slack")
    ev("mirror.batch", 601 + i * 10, dict(events=3, first_seq=6, last_seq=8, oldest_age_ms=60, newest_age_ms=urgent_newest[i], resent=False, urgent=True), turn_id=turn, surface="slack")
ev("mirror.batch", 700, dict(events=4, first_seq=9, last_seq=12, oldest_age_ms=500, newest_age_ms=400, resent=True, urgent=False), surface="api")
ev("mirror.ack", 602, dict(seq=8, batches=2, events=8, commit_ms=90, age_ms=150), surface="slack")
ev("mirror.ack", 612, dict(seq=8, batches=2, events=8, commit_ms=210, age_ms=250), surface="slack")

# Q3 and Q4: API reads and the edge.
ev("edge.request", 800, dict(route="sessions", method="GET", status=200, upstream="blue", auth="ok", via="api"), service="edge", surface="api", duration_ms=50)
ev("edge.request", 801, dict(route="messages", method="POST", status=503, upstream="blue", auth="ok", via="api"), service="edge", surface="api", duration_ms=30)
ev("edge.request", 802, dict(route="sessions", method="GET", status=429, upstream="edge", auth="ok", via="api", rate_limited=True, key_id="key_1"), service="edge", surface="api", duration_ms=2)
ev("httpapi.request", 803, dict(route="events", op="poll", method="GET", status=200, wait_ms=25000, events=0, empty=True), service="gateway", surface="api", duration_ms=25000)
ev("httpapi.request", 804, dict(route="events", op="poll", method="GET", status=200, wait_ms=3000, events=2, empty=False, oldest_age_ms=80, newest_age_ms=20),
   service="gateway", surface="api", duration_ms=3000)
ev("httpapi.request", 805, dict(route="messages", op="send", method="POST", status=200, do_ms=12, log_ms=5, replayed=True), service="gateway", surface="cli", duration_ms=40)
ev("computer.unavailable", 806, dict(wait_ms=4000), service="gateway")
ev("computer.unavailable", 807, dict(wait_ms=6000), service="gateway")

# Q5: the wire.
ev("wireworker.request", 900, dict(kind="upgrade", via="ticket", result="ok"), service="gateway", duration_ms=20)
ev("ticket.minted", 901, dict(result="minted", sessions=1, key_written=True), service="gateway", duration_ms=15)
ev("wire.connect", 902, {}, surface="cli")
ev("wire.refused", 903, dict(status=4029))
ev("wire.attach", 904, dict(connection_id="wc_1", attach_ms=12, via="url", resume=False, replay=True, deltas=True), surface="cli", outcome="completed")
ev("wire.flush", 905, dict(connection_id="wc_1", frames=10, bytes=2000, events=8, deltas=2, oldest_age_ms=70, wait_ms_max=900, queued_bytes=100, paused=True, duplicates=2),
   surface="cli")
ev("wire.detached", 906, dict(connection_id="wc_1", reason="epoch_changed"), surface="cli")
ev("wire.terminal", 907, dict(connection_id="wc_1", bytes_in=10, bytes_out=20, exited=True), surface="cli", duration_ms=5000)
ev("wire.files", 908, dict(op="put", bytes=1000), surface="cli", duration_ms=30, outcome="completed")
ev("wire.close", 909, dict(connection_id="wc_1", code=1000, attaches=1, frames_in=3, bytes_in=300, frames_out=50, bytes_out=9000), surface="cli", duration_ms=60000)
ev("wire.sample", 910, dict(connections=2, members=1, attached=1, terminals=1, queued_bytes_max=100))

# Q6: recovery.
ev("sessionlog.recovery", 1000, dict(kind="recover_alarm", reason="host_gone", sessions=1, events=5), service="gateway", duration_ms=30, outcome="completed")
ev("api.held", 1001, dict(asked=True), duration_ms=400)
ev("api.stale_epoch", 1002, dict(epoch=1, known=2))
ev("api.epoch_adopted", 1003, dict(epoch=2, start_seq=9, tail_events=4, torn=True, held_frames=3, retired_runner=False, attempt=1), duration_ms=250, outcome="completed")

# Q7: opc (the relay forwards with surface cli, the client facts in data).
opc = dict(client_version="0.1.0-rc.4", os="linux", arch="x86_64")
ev("cli.turn", 1100, dict(first_event_ms=640, first_output_received_ms=700, first_output_ms=812, **opc), surface="cli", turn_id="t-cli-1")
ev("cli.turn", 1101, dict(interrupted=True, **opc), surface="cli", turn_id="t-cli-2")
ev("cli.attach", 1102, dict(attach_ms=200, connect_ms=150, reconnect=True, gap_ms=1500, replayed_events=4, **opc), surface="cli")
ev("cli.control", 1103, dict(kind="steer", round_trip_ms=90, applied_ms=300, ok=True, **opc), surface="cli")
ev("cli.control", 1104, dict(kind="interrupt", round_trip_ms=5000, ok=False, **opc), surface="cli")
ev("cli.error", 1105, dict(close_code=1006, **{"class": "ws_closed"}, **opc), surface="cli")
ev("cli.render", 1106, dict(lag_ms=150, draw_ms=3, **opc), surface="cli")
ev("cli.connection", 1107, dict(up_ms=60000, frames=40, bytes=8000, close_code=1006, reconnect=False, **opc), surface="cli")
ev("cli.overflow", 1108, dict(dropped=7, **opc), surface="cli")

# Q8: API writes at the runner.
ev("api.write", 1200, dict(method="steered", delivery="live"), service="runner", surface="cli", duration_ms=120, outcome="completed")
ev("api.write", 1201, dict(method="interrupt", delivery="live"), service="runner", surface="api", duration_ms=2000, outcome="failed")

# Q9: a key synced, revoked, then refused at the edge and at the wire Worker.
ev("keys.synced", 1300, dict(key_id="key_1", trigger="sync", ok=True, kv_writes=2), service="gateway", duration_ms=40)
ev("keys.synced", 1301, dict(key_id="key_2", trigger="observe", ok=False, kv_writes=0), service="gateway", duration_ms=10)
ev("keys.revoked", 1302, dict(key_id="key_1", known=True, host_told=True), service="gateway", duration_ms=25)
ev("edge.request", 1303, dict(route="sessions", method="GET", status=401, upstream="edge", auth="invalid", via="api", key_id="key_1"), service="edge", surface="api", duration_ms=3)
ev("wireworker.request", 1305, dict(kind="upgrade", via="key", result="refused", reason="revoked", key_id="key_1"), service="gateway", duration_ms=4)

# Q10: gauges.
ev("api.sample", 1400, dict(host_protocol=4, open_journals=3, runner_writers=2, host_writers=1, journal_bytes=9000, held_frames=0))
ev("api.sample", 1460, dict(host_protocol=4, open_journals=5, runner_writers=4, host_writers=1, journal_bytes=12000, held_frames=2))
ev("host.sample", 1410, dict(busy_runners=2, load1=0.5))

# Work 150 piece 1: the hot path, in an org of its own, the day after the window the other checks read. Two app turns from the browser, two Slack turns from the runner.
hp = dict(org_id="o150")
ev("app.turn", 79200, dict(first_sign_ms=200, first_text_ms=400, deltas=3, lag_n=3, lag_le_100=2, lag_le_300=1, stalls=0, stall_max_ms=0, hop_runner_ms=20, hop_paint_ms=16, clock_rtt_ms=40),
   service="gateway", surface="app", turn_id="tn_a1", **hp)
ev("app.turn", 79201, dict(first_sign_ms=300, deltas=2, lag_n=2, lag_le_150=1, lag_le_1500=1, stalls=1, stall_max_ms=1200, hop_runner_ms=30, hop_host_ms=-5, lag_neg=1, deltas_hidden=4), service="gateway", surface="app", turn_id="tn_a2", **hp)
# A hidden tab's report of tn_a2, before the shown tab's: it timed nothing, so the shown tab's wins (022 8.2, the most measured).
ev("app.turn", 79199, dict(deltas=0, lag_n=0, deltas_hidden=2), service="gateway", surface="app", turn_id="tn_a2", **hp)
# The same turn reported again (a retry, another tab): never counted twice. And a turn painted without a clock: no lag, no stalls.
ev("app.turn", 79203, dict(first_sign_ms=9000, deltas=3, lag_n=3, lag_le_10000=3, stalls=5, stall_max_ms=9000, hop_host_ms=-9), service="gateway", surface="app", turn_id="tn_a1", **hp)
ev("app.turn", 79204, dict(deltas=4, lag_n=0, hop_paint_ms=8, hop_host_ms=10), service="gateway", surface="app", turn_id="tn_a3", **hp)
ev("ack.done", 79202, dict(call_ms=100), service="gateway", surface="slack", duration_ms=800, **hp)
# Which of a turn's reports wins (#1334's third read), in an org of its own: the sender's (it has the first sign) over a
# watcher tab that timed more, and a sound clock over one whose every lag came out negative.
hw = dict(org_id="o150w")
ev("app.turn", 79200, dict(deltas=5, lag_n=5, lag_le_100=5), service="gateway", surface="app", turn_id="tn_w1", **hw)
ev("app.turn", 79201, dict(first_sign_ms=250, first_text_ms=450, deltas=2, lag_n=2, lag_le_50=2), service="gateway", surface="app", turn_id="tn_w1", **hw)
ev("app.turn", 79202, dict(first_sign_ms=260, deltas=6, lag_n=6, lag_neg=6), service="gateway", surface="app", turn_id="tn_w2", **hw)
ev("app.turn", 79203, dict(first_sign_ms=270, deltas=3, lag_n=3, lag_le_25=3), service="gateway", surface="app", turn_id="tn_w2", **hw)
ev("surface.call", 79300, dict(method="chat.appendStream", status="ok", rate_limited=False, queued_ms=60, text_queued_ms=100), service="runner", turn_id="tn_s1", duration_ms=50, **hp)
ev("surface.call", 79301, dict(method="chat.appendStream", status="ok", rate_limited=False, text_queued_ms=1100), service="runner", turn_id="tn_s1", duration_ms=100, **hp)
ev("surface.call", 79302, dict(method="chat.appendStream", status="error", rate_limited=True, text_queued_ms=10), service="runner", turn_id="tn_s1", duration_ms=5, **hp)
ev("surface.call", 79310, dict(method="chat.appendStream", status="ok", rate_limited=False, text_queued_ms=20), service="runner", turn_id="tn_s2", duration_ms=30, **hp)
ev("surface.call", 79311, dict(method="chat.appendStream", status="ok", rate_limited=False, queued_ms=500), service="runner", turn_id="tn_s2", duration_ms=100, **hp)
ev("file.posted", 79312, dict(kind="image", bytes=1000, source="path"), service="runner", turn_id="tn_s1", duration_ms=900, **hp)

# Work 184: starting and opening threads, in an org of its own on the same day. tn_n1 woke the computer, tn_n2 found it up, tn_n3 was not prepared, tn_n4 is a reply.
tw = dict(org_id="o184")
app = dict(service="gateway", surface="app", **tw)
ev("app.turn", 79400, dict(new_thread=1, prepare_woke=1, prepare_lead_ms=9000, prepare_ms=90, typing_ms=9100, answer_ms=30000, done_ms=40000), turn_id="tn_n1", **app)
ev("app.turn", 79401, dict(new_thread=1, prepare_woke=0, prepare_lead_ms=5000, typing_ms=5000, answer_ms=4000, done_ms=8000), turn_id="tn_n2", **app)
ev("app.turn", 79402, dict(new_thread=1, answer_ms=6000), turn_id="tn_n3", **app)
ev("app.turn", 79403, dict(new_thread=0, typing_ms=100, answer_ms=700, done_ms=900), turn_id="tn_n4", **app)
# Another tab's report of tn_n1 and a retry of it.
ev("app.turn", 79399, dict(deltas=0, deltas_hidden=2), turn_id="tn_n1", **app)
ev("app.turn", 79405, dict(new_thread=1, prepare_woke=1, answer_ms=99000), turn_id="tn_n1", **app)
for i, (ms, data) in enumerate([(800, dict(stale=0)), (900, dict(stale=0, refresh_wait_ms=300)), (5800, dict(stale=0, refresh_wait_ms=5000, refresh_late=True)), (2200, dict(stale=2, refresh_wait_ms=0)), (7000, dict(repos=1))]):
    ev("fork.done", 79410 + i, data, service="host", duration_ms=ms, outcome="completed", **tw)
for i, result in enumerate(("asked", "asked", "waking")):
    ev("prepare.asked", 79420 + i, dict(result=result), **app)
for i, data in enumerate((dict(shown_ms=20, held=1, page_load=0, left=0), dict(shown_ms=300, held=0, page_load=0, left=0), dict(shown_ms=900, held=1, page_load=1, left=0), dict(shown_ms=4000, held=0, page_load=0, left=1))):
    ev("app.open", 79430 + i, data, **app)

# 178: page loads, as marks in the page's clock (an hour off here). A first visit; a warm reload whose list and thread
# were painted before their answers; one left behind the list's bars; one that slept, its paint past the 30 s.
def page(n, at, marks):
    for i, (mark, on, ms, *cached) in enumerate(marks):
        ev("app.mark", at + i / 100, {"load_id": f"l{n}", "mark": mark, **({"on": on} if on else {}), "at": 1792058400000 + ms, **({"cached": cached[0]} if cached else {})}, org_id="o178", surface="app", **({"conversation_id": "cs_1"} if n < 3 else {}))
page(1, 79500, [("navigated", "open", 0), ("started", None, 300), ("waiting", "me", 310), ("waited", "me", 500), ("waiting", "chunk", 500), ("waited", "chunk", 600), ("waiting", "chunk", 610), ("waited", "chunk", 650), ("painted", "shell", 700), ("painted", "list", 900), ("painted", "list", 1500), ("painted", "thread", 1000), ("hidden", None, 5000), ("sent", "script", 20), ("answered", "script", 220, 0), ("sent", "me", 310), ("answered", "me", 490, 0), ("sent", "feed", 700), ("answered", "feed", 880, 0), ("sent", "events", 700), ("answered", "events", 980, 0)])
page(2, 79510, [("navigated", "reload", 0), ("opened", "device", 1), ("started", None, 50), ("painted", "shell", 100), ("painted", "list", 110), ("painted", "thread", 160), ("sent", "script", 5), ("answered", "script", 8, 1), ("sent", "me", 60), ("answered", "me", 260, 0), ("sent", "feed", 100), ("answered", "feed", 400, 0)])
page(3, 79520, [("navigated", "open", 0), ("painted", "shell", 400), ("waiting", "list", 400), ("hidden", None, 2000)])
page(4, 79530, [("navigated", "open", 0), ("painted", "shell", 600), ("painted", "list", 1000000)])

# Design 029, 0c: a cold message, a warm one, a steer into it, one whose status failed and that got no further, and an agent's.
D29 = datetime.datetime(2026, 10, 15, 3, 0, 0)
ms29 = lambda t: int(D29.replace(tzinfo=datetime.timezone.utc).timestamp() * 1000) + t  # noqa: E731


def slack(name, t, data=None, **env):
    """One event `t` ms after D29 of an org o029 Slack thread; `*_at` in `data` are ms after D29 too. The gateway's have the thread's key in the first minute, as before 0b, and its session id and surface after."""
    env = {"service": "gateway", **env}
    if t >= 60000 and env["service"] == "gateway":
        env = {"surface": "slack", "session_key": "cs_29", **env}
    ev(name, (D29 - T0).total_seconds() + t / 1000, {k: ms29(v) if k.endswith("_at") else v for k, v in (data or {}).items()}, **{"org_id": "o029", "session_key": "C1:1.1", **env})


def by_id(name, t, data=None, **env):
    """The same of org o029w, where the send and runner rows have the session id, as since the runner's key is it (design 029 W1): the gateway's say `slack`, the runner's say nothing of Slack."""
    # The first ack can precede session creation. Only the send identifies this session.
    session = env.pop("session", "" if name == "ack.done" else "cs_29w")
    slack(name, t, data, **{"org_id": "o029w", "session_key": session, **({} if env.get("service") == "runner" else {"surface": "slack"}), **env})


def before_0b(name, t, data=None, **env):
    """The same of org o029m, whose gateway says `slack` on the acknowledgement alone: its send, like one from before 0b, has the session id and no surface."""
    slack(name, t, data, **{"org_id": "o029m", "session_key": "cs_29m", **({"surface": "slack"} if name == "ack.done" else {}), **env})


def message(t, tn, turn=None, status=600, ingress=300, wait=100, runner=500, steer=False, cold=False, slack=slack):
    """Slack's time `t`; then each hop."""
    slack("ack.done", t + status, dict(slack_sent_at=t, received_at=t + ingress, requested_at=t + status - 100, call_ms=100), dispatch_id=tn, duration_ms=status, outcome="completed")
    if cold:
        slack("dispatch.parked", t + ingress + 100, dict(method="turns.send"), dispatch_id=tn)
    sent = t + ingress + 100 + wait
    slack("dispatch.sent", sent, dict(method="turns.send", wait_ms=wait), dispatch_id=tn)
    slack("delivery.received", sent + runner, dict(public_turn_id=tn), service="runner")
    slack("prompt.pushed", sent + runner + 60, dict(public_turn_id=tn, steer=steer, by="person"), service="runner", **(dict(turn_id=turn) if steer else {}))
    return sent + runner + 60


def turn(t, tn, turn, seq, think, slack=slack):
    slack("turn.started", t + 40, dict(turn_seq=seq, public_turn_id=tn), turn_id=turn, service="runner")
    slack("input.delivered", t + 240, dict(public_turn_id=tn), turn_id=turn, service="runner")
    heard = t + 240 + think
    slack("surface.call", heard + 800, dict(method="chat.appendStream", status="ok", text_queued_ms=600, requested_at=heard + 600, first_text_at=heard, released_at=heard + 100), turn_id=turn, duration_ms=200, service="runner")
    return heard + 800


end = turn(message(0, "tn_cold", wait=8000, cold=True), "tn_cold", "t29-1", 1, 1000)
slack("turn.ended", end + 900, turn_id="t29-1", outcome="completed", service="runner")
slack("surface.call", end + 1100, dict(method="chat.stopStream", status="ok", requested_at=end + 950), turn_id="t29-1", duration_ms=150, service="runner")
slack("turn.closed", end + 1300, turn_id="t29-1", service="runner")
end = turn(message(60000, "tn_warm", status=500), "tn_warm", "t29-2", 2, 800)
slack("surface.call", end + 100, dict(method="chat.appendStream", status="error", rate_limited=True, requested_at=end + 50, first_text_at=end), turn_id="t29-2", duration_ms=50, outcome="failed", service="runner")
slack("surface.call", end + 600, dict(method="chat.appendStream", status="ok", text_queued_ms=300, requested_at=end + 500, first_text_at=end + 200, released_at=end + 210), turn_id="t29-2", duration_ms=100, service="runner")
slack("turn.ended", end + 700, turn_id="t29-2", outcome="completed", service="runner")
slack("surface.call", end + 800, dict(method="chat.stopStream", status="ok", requested_at=end + 710), turn_id="t29-2", duration_ms=90, service="runner")
slack("turn.closed", end + 850, turn_id="t29-2", service="runner")
message(62000, "tn_steer", "t29-2", status=500, runner=-20, steer=True)
slack("input.delivered", 62700, dict(public_turn_id="tn_steer"), turn_id="t29-2", service="runner")
slack("ack.done", 120900, dict(slack_sent_at=120000, received_at=120300, requested_at=120400, call_ms=500), dispatch_id="tn_lost", duration_ms=900, outcome="failed")
slack("dispatch.sent", 130000, dict(method="turns.send", wait_ms=5), dispatch_id="tn_agent")
slack("prompt.pushed", 130400, dict(public_turn_id="tn_agent", steer=False, by="agent"), service="runner")
slack("dispatch.sent", 131000, dict(method="turns.send", wait_ms=5), dispatch_id="tn_app", surface="api")
slack("ack.done", 130500, dict(slack_sent_at=130000, received_at=130000, requested_at=130400, call_ms=100, by="agent"), dispatch_id="tn_agent", duration_ms=500, outcome="completed")
# Held for its sender to be allowed, five minutes: acknowledged at once and again when it ran.
slack("ack.done", 200600, dict(slack_sent_at=200000, received_at=200300, requested_at=200500, call_ms=100, by="person"), dispatch_id="tn_held", duration_ms=600, outcome="completed")
slack("ack.done", 500600, dict(slack_sent_at=200000, received_at=200300, requested_at=500500, call_ms=100, by="person"), dispatch_id="tn_held", duration_ms=300600, outcome="completed")
slack("dispatch.sent", 500700, dict(method="turns.send", wait_ms=100), dispatch_id="tn_held")
slack("prompt.pushed", 501200, dict(public_turn_id="tn_held", steer=False, by="person"), service="runner")
slack("input.delivered", 501500, dict(public_turn_id="tn_held"), service="runner")
slack("file.posted", 140900, dict(kind="pdf", bytes=2000000, source="tool", called_at=140000, copied_at=140100, slack_shown_at=140900, store_ready_at=141200), turn_id="t29-2", duration_ms=900, service="runner")
slack("card.posted", 150300, dict(called_at=150000), turn_id="t29-2", service="runner")
# A Slack thread whose runner is keyed by the session id: a message and its turn, and a write outside any turn. Beside it a session that is no Slack thread, whose runner calls Slack all the same.
end = turn(message(0, "tn_w", status=400, slack=by_id), "tn_w", "t29w-1", 2, 500, slack=by_id)
by_id("turn.ended", end + 300, turn_id="t29w-1", outcome="completed", service="runner")
by_id("surface.call", end + 500, dict(method="chat.stopStream", status="ok", requested_at=end + 350), turn_id="t29w-1", duration_ms=150, service="runner")
by_id("turn.closed", end + 600, turn_id="t29w-1", service="runner")
by_id("surface.call", 30000, dict(method="chat.postMessage", status="ok", requested_at=29800), duration_ms=200, service="runner")
by_id("dispatch.sent", 40000, dict(method="turns.send", wait_ms=5), dispatch_id="tn_wapi", surface="api", session="cs_29api")
by_id("turn.started", 40100, dict(turn_seq=1, public_turn_id="tn_wapi"), turn_id="t29w-api", service="runner", session="cs_29api")
by_id("surface.call", 40500, dict(method="chat.postMessage", status="error", requested_at=40400), turn_id="t29w-api", duration_ms=100, service="runner", session="cs_29api")
# The empty key on the ack must not admit an unrelated call.
by_id("surface.call", 41000, dict(method="chat.postMessage", status="ok", requested_at=40800), duration_ms=200, service="runner", session="")
# A send without a surface in a session marked by its acknowledgement.
end = turn(message(0, "tn_m", status=400, slack=before_0b), "tn_m", "t29m-1", 2, 500, slack=before_0b)
before_0b("turn.ended", end + 300, turn_id="t29m-1", outcome="completed", service="runner")
before_0b("turn.closed", end + 600, turn_id="t29m-1", service="runner")

# calvin-slack-lost: a Slack message to us lost or refused without a word, one organization per branch. The rule's
# window is 23:42 to 23:57 (now 00:00 less 3 minutes' lag); handled rows count from 22:42.
LOST_AT = 75000  # 23:50
lost_seq = 0


def delivery(org, at=LOST_AT, ev_id=None, kind="message", result="accepted", route="events"):
    global lost_seq
    lost_seq += 1
    ev_id = ev_id or f"EvLost{lost_seq}"
    ev("slack.delivery", at, dict(route=route, result=result, kind=kind, surface_event_id=ev_id), service="gateway", surface="slack", org_id=org, session_key="")
    return ev_id


def handled(org, ev_id, result, reason=None, addressed="none", at=LOST_AT + 1):
    ev("message.handled", at, dict(result=result, addressed=addressed, surface_event_id=ev_id, **({"reason": reason} if reason else {})),
       service="gateway", surface="slack", org_id=org, session_key="")


delivery("lost_accepted")  # 1: never handled
delivery("lost_failed", result="failed")  # 1: the edge failed to hand it over
handled("lost_settled", delivery("lost_settled"), "ignored", "not_addressed")  # 0
handled("lost_redelivered", delivery("lost_redelivered", ev_id="EvOld"), "turn", addressed="dm", at=LOST_AT - 2400)  # 0: handled 40 min before
delivery("lost_stop", kind="stop")  # 0: never handled by design
delivery("lost_interaction", route="interactions")  # 0
delivery("lost_late", at=75500)  # 0: inside the lag, not yet judged
delivery("lost_early", at=74000)  # 0: before the window
twin = delivery("lost_twin", kind="mention")
handled("lost_twin", twin, "turn", addressed="mention")
handled("lost_twin", delivery("lost_twin"), "ignored", "duplicate", addressed="mention")  # 0
handled("lost_gave_up", delivery("lost_gave_up"), "failed", "gave_up", addressed="thread")  # 0: calvin-k7-lost reports it (queue.failed)
handled("lost_failed_other", delivery("lost_failed_other"), "failed", "other", addressed="thread")  # 1
handled("lost_session", delivery("lost_session"), "refused", "session_limit", addressed="mention")  # 1
for r in ("not_member", "forbidden", "inbox_full"):
    handled("lost_told", delivery("lost_told"), "refused", r, addressed="dm")  # 0: the person is told
handled("lost_dm_ignored", delivery("lost_dm_ignored"), "ignored", "other_team", addressed="dm")  # 1
handled("lost_ok_ignored", delivery("lost_ok_ignored"), "ignored", "empty", addressed="dm")  # 0
handled("lost_ok_ignored", delivery("lost_ok_ignored"), "ignored", "other_team", addressed="none")  # 0
delivery("lost_two")
handled("lost_two", delivery("lost_two"), "refused", "other", addressed="thread")  # 2
LOST_WANT = {"lost_accepted": 1, "lost_failed": 1, "lost_failed_other": 1, "lost_session": 1, "lost_dm_ignored": 1, "lost_two": 2}

with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as out:
    out.write("\n".join(json.dumps(f) for f in base + v4 + events))
s = load(out.name)
pathlib.Path(out.name).unlink()
P = {"since": "2026-10-13 00:00:00", "until": "2026-10-15 00:00:00"}


def rows(name, **params):
    return endpoint(s, name, {**P, **params})


def one(rs, **match):
    hit = [r for r in rs if all(r.get(k) == v for k, v in match.items())]
    return hit[0] if len(hit) == 1 else {"rows matching": len(hit), "match": match}


# --- Q1 ------------------------------------------------------------------------

sbp = rows("slack_by_protocol")
v3w, v4w, v4c = one(sbp, protocol="v3", path="warm"), one(sbp, protocol="v4", path="warm"), one(sbp, protocol="v4+client", path="warm")
check("Q1: v3, v4 and v4+client warm and new rows", {(r["protocol"], r["path"]) for r in sbp} == {("v3", "new"), ("v3", "warm"), ("v4", "new"), ("v4", "warm"), ("v4+client", "warm")}, sbp)
turns = {t["turn_id"]: t for t in (json.loads(x) for x in s.query("SELECT turn_id, first_visible_ms, overhead_ms, path, self_opened, surface FROM turns", "JSONEachRow").bytes().decode().splitlines())}
# K2 leaves out the turns the pipe marks self_opened (first token within 50 ms of the request: a harness answering
# itself). The flag is read from `turns`, so this list follows the pipe's rule instead of restating it.
k2_all = {v4: sorted(t["first_visible_ms"] for i, t in turns.items() if i.startswith("c4") == v4 and t["path"] == "warm") for v4 in (False, True)}
k2_v3, k2_v4 = (sorted(t["first_visible_ms"] for i, t in turns.items() if i.startswith("c4") == v4 and t["surface"] == "slack" and t["path"] == "warm" and not t["self_opened"]) for v4 in (False, True))
check("Q1: the v4 copies' K2 is 1.5x the v3 turns'", all(abs(b - 1.5 * a) <= 2 for a, b in zip(k2_all[False], k2_all[True])), k2_all)
check("Q1: v3 warm K2 p95", v3w.get("k2_p95") == round(q(k2_v3, 0.95)), (v3w, k2_v3))
check("Q1: v4 journal per turn (2 batches, 8 events, urgent send age)", (v4w.get("journal_turns"), v4w.get("batches_per_turn_p95"), v4w.get("events_per_turn_p95"), v4w.get("urgent_send_age_p95")) == (1, 2, 8, 40), v4w)
check("Q1: v4+client journal urgent age", v4c.get("urgent_send_age_p95") == 25, v4c)
check("Q1: v3 has no journal, null rather than 0", v3w.get("journal_turns") == 0 and v3w.get("batches_per_turn_p95") is None, v3w)

# --- Decision checks ---------------------------------------------------------------

doc = json.loads((TELEMETRY / "thresholds.json").read_text())
decisions = {t["id"]: t for t in doc["computer_api"] if t["kind"] == "decision"}
pipe = (ROOT / "endpoints" / "optimize_checks.pipe").read_text()
defaults = {}
for m in re.finditer(r"\('(\w+)', \{\{ Float64\(t_(\w+), ([\d.]+)\) \}\}, \{\{ Int32\(n_(\w+), (\d+)\) \}\}\)", pipe):
    check(f"optimize_checks: {m[1]} params named after it", m[1] == m[2] == m[4], m.group(0))
    defaults[m[1]] = (float(m[3]), int(m[5]))
check("optimize_checks: defaults are thresholds.json's decision rows", defaults == {i: (float(t["threshold"]), t["min_n"]) for i, t in decisions.items()},
      (defaults, decisions))

oc = rows("optimize_checks")
check("optimize_checks: one row per decision", sorted(r["id"] for r in oc) == sorted(decisions), oc)
check("optimize_checks: below min_n nothing is called", all(r["verdict"] == "not enough data" for r in oc), oc)
low = {f"n_{i}": 1 for i in decisions}
oc = {r["id"]: r for r in rows("optimize_checks", **low)}
expect = {
    "do_batch_p95": (2, q([80, 120], 0.95), "optimize"),
    "do_write_p95": (3, q([30, 50, 10], 0.95), "ok"),
    # busy ms per org-minute: 03:00 = (80 - 20) + 120 + 30, 03:05 = 50, 03:06 = 10.
    "do_busy_ms_per_min_p95": (3, q([210, 50, 10], 0.95), "ok"),
    "dispatch_wait_busy_delta_p95": (1, 150 - 20, "optimize"),
    "k1_busy_delta_p95": (1, 300 - 200, "ok"),
    "sessionlog_append_p95": (2, q([150, 250], 0.95), "optimize"),
    "commit_p95": (2, q([90, 210], 0.95), "optimize"),
    "slack_k2_v4_ratio": (min(len(k2_v3), len(k2_v4)), q(k2_v4, 0.95) / q(k2_v3, 0.95), "optimize"),
    "journal_hop_p95": (3, q(urgent_newest, 0.95), "ok"),
}
for i, (n, value, verdict) in expect.items():
    r = oc.get(i, {})
    check(f"optimize_checks: {i} = {round(value, 2)} -> {verdict}", r.get("n") == n and abs((r.get("value") or -1) - value) < 0.02 and r.get("verdict") == verdict, r)
check("optimize_checks: the K2 ratio is about 1.5", abs(oc["slack_k2_v4_ratio"]["value"] - 1.5) < 0.02, oc["slack_k2_v4_ratio"])
check("optimize_checks: a threshold can be overridden", one(rows("optimize_checks", t_do_write_p95=40, **low), id="do_write_p95").get("verdict") == "optimize")

# --- Q2 to Q10 ---------------------------------------------------------------------

slc = one(rows("session_log_cost"), dimension="o1")
check("Q2: journal batches and events of org o1", (slc.get("journal_batches"), slc.get("journal_events")) == (7, 28), slc)
check("Q2: append latency, rows, bytes, dupes", (slc.get("appends"), slc.get("append_p50"), slc.get("append_max"), slc.get("rows"), slc.get("bytes"), slc.get("dupes")) == (2, 200, 250, 30, 4000, 1), slc)
check("Q2: spills in the append and after it", (slc.get("spills"), slc.get("spill_bytes"), slc.get("spill_ms_max"), slc.get("spills_failed")) == (3, 7500, 55, 1), slc)
check("Q2: refolds and storage", (slc.get("refolds"), slc.get("refold_ms_max"), slc.get("storage_bytes_max")) == (1, 9, 5000), slc)
check("Q2: by session", one(rows("session_log_cost", by="session_key"), dimension="cs_1").get("appends") == 2)
try:
    rows("session_log_cost", by="person_id")
    check("Q2: `by` is a closed list", False)
except (ValueError, SystemExit):
    check("Q2: `by` is a closed list", True)

fr = rows("freshness")
check("Q3: host sent (slack): 3 turns x 2 batches, oldest 120", (one(fr, hop="1 host sent", surface="slack").get("n"), one(fr, hop="1 host sent", surface="slack").get("max")) == (6, 120), fr)
check("Q3: DO committed", (one(fr, hop="2 DO committed").get("n"), one(fr, hop="2 DO committed").get("max")) == (2, 250), fr)
check("Q3: blue commit lag", one(fr, hop="2b blue commit lag").get("max") == 500, fr)
check("Q3: API reader only when the read returned events", (one(fr, hop="3 API reader").get("n"), one(fr, hop="3 API reader").get("max")) == (1, 80), fr)
check("Q3: wire socket", one(fr, hop="4 wire socket").get("max") == 70, fr)
check("Q3: opc drew it 112 ms after receiving it", one(fr, hop="5 opc drawn").get("max") == 112, fr)
check("Q3: per turn", one(rows("freshness", per_turn=1), hop="1 host sent", turn_id=v4_turns[1]).get("max") == 120)

ha = rows("http_api")
check("Q4: long polls, empty ones and hold", (lambda r: (r.get("long_polls"), r.get("long_polls_empty"), r.get("long_poll_hold_p95")))(one(ha, layer="blue", route="events")) == (2, 1, round(q([3000, 25000], 0.95))), ha)
check("Q4: replays and DO time", (lambda r: (r.get("replayed"), r.get("do_p95")))(one(ha, layer="blue", route="messages")) == (1, 12), ha)
check("Q4: 503 at the edge", one(ha, layer="edge", route="messages", status_class="5xx").get("unavailable_503") == 1, ha)
check("Q4: rate limited", one(ha, layer="edge", route="sessions", status_class="4xx", auth="ok").get("rate_limited") == 1, ha)
check("Q4: outages and time until the host came", (lambda r: (r.get("n"), r.get("p50")))(one(ha, layer="outage")) == (2, 5000), ha)
check("Q4: auth failures by class", one(ha, layer="edge", auth="invalid").get("n") == 1, ha)
check("Q4: by key", one(rows("http_api", by_key=1), layer="edge", key_id="key_1", status_class="4xx", auth="ok").get("rate_limited") == 1)

wi = rows("wire")
check("Q5: refusals by status", one(wi, event="wire.refused", dim="4029").get("n") == 1, wi)
check("Q5: close code, lifetime and the connection's bytes", (lambda r: (r.get("max"), r.get("bytes_in"), r.get("bytes_out")))(one(wi, event="wire.close", dim="1000")) == (60000, 300, 9000), wi)
check("Q5: backpressure: flush wait and queued bytes", (lambda r: (r.get("max"), r.get("bytes_out"), r.get("queued_bytes_max")))(one(wi, event="wire.flush", dim="paused")) == (900, 2000, 100), wi)
check("Q5: relay attach time", one(wi, event="wire.attach", dim="url completed").get("max") == 12, wi)
check("Q5: opc attach time and reconnect gap", (one(wi, event="cli.attach", dim="reconnect").get("max"), one(wi, event="cli.reconnect gap").get("max")) == (200, 1500), wi)
check("Q5: ticket mint latency", one(wi, event="ticket.minted", dim="minted").get("max") == 15, wi)
check("Q5: pushes count as bytes in", one(wi, event="wire.files", dim="put completed").get("bytes_in") == 1000, wi)
check("Q5: gauges", one(wi, event="wire.sample", dim="connections").get("max") == 2, wi)
check("Q5: worker refusals by reason", one(wi, event="wireworker.request", dim="refused revoked").get("n") == 1, wi)

rc = rows("recovery")
check("Q6: recover alarms and why", (lambda r: (r.get("n"), r.get("extra")))(one(rc, kind="blue recover_alarm", detail="host_gone")) == (1, 6), rc)
check("Q6: held writes and their wait", one(rc, kind="blue held write").get("max") == 700, rc)
check("Q6: write answered from the idempotency record", one(rc, kind="blue write replayed").get("n") == 1, rc)
check("Q6: held-write timeouts", one(rc, kind="blue write timed out", detail="timed out").get("n") == 1, rc)
check("Q6: duplicates detected", one(rc, kind="blue append dupes/mismatches").get("extra") == 2, rc)
check("Q6: torn journal adoption", (lambda r: (r.get("max"), r.get("extra")))(one(rc, kind="host epoch adopted", detail="completed torn")) == (250, 3), rc)
check("Q6: frames held", one(rc, kind="host held frame", detail="asked for epoch").get("max") == 400, rc)
check("Q6: stale epoch, resend, relay duplicates and detach", all(one(rc, kind=k).get("n") == 1 for k in ("host stale epoch drop", "host batch resent", "relay duplicates dropped", "relay detached on epoch change")), rc)

cx = rows("cli_experience")
check("Q7: Enter to first drawn output", one(cx, metric="first_output_ms", detail="").get("p50") == 812, cx)
check("Q7: interrupted before output counted, no value", (lambda r: (r.get("n"), r.get("max")))(one(cx, metric="first_output_ms", detail="interrupted")) == (1, None), cx)
check("Q7: steer applied", one(cx, metric="control_applied_ms", detail="steer").get("max") == 300, cx)
check("Q7: failed interrupt", one(cx, metric="control_round_trip_ms", detail="interrupt").get("failed") == 1, cx)
check("Q7: errors by class", one(cx, metric="error", detail="ws_closed").get("n") == 1, cx)
check("Q7: render lag, overflow, connection", (one(cx, metric="render_lag_ms").get("max"), one(cx, metric="overflow_dropped").get("max"), one(cx, metric="connection_up_ms", detail="1006").get("max")) == (150, 7, 60000), cx)
check("Q7: by version and OS", all(r["client_version"] == "0.1.0-rc.4" and r["os"] == "linux" for r in cx), cx)
check("Q7: filter by version", rows("cli_experience", client_version="0.0.9") == [])

il = rows("interactive_latency")
check("Q8: steer through opc at the runner", one(il, layer="runner", surface="cli", method="steered").get("p50") == 120, il)
check("Q8: failed interrupt at the runner", one(il, layer="runner", surface="api", method="interrupt").get("failed") == 1, il)
check("Q8: opc's own view", one(il, layer="opc", method="steer").get("max") == 300, il)
check("Q8: blue's held write latency", one(il, layer="blue", surface="cli", method="steer").get("max") == 900, il)

ky = rows("keys")
check("Q9: syncs and their failures", (one(ky, what="synced sync").get("n"), one(ky, what="synced observe").get("failed")) == (1, 1), ky)
check("Q9: revoke reached the host", one(ky, what="revoked").get("host_told") == 1, ky)
check("Q9: refused after revoke, and how long after", (lambda r: (r.get("n"), r.get("failed"), r.get("max")))(one(ky, what="refused after revoke (edge)")) == (1, 1, 1000), ky)
check("Q9: the wire refused it too", one(ky, what="refused after revoke (wire)").get("max") == 3000, ky)

cl = [dict(r, time=parse(r["time"])) for r in rows("computer_load")]
check("Q10: peak gauges per host and bucket", (lambda r: (r.get("open_journals"), r.get("journal_bytes"), r.get("held_frames"), r.get("busy_runners")))(one(cl, host_id="h1", time=parse("2026-10-14 03:20:00"))) == (5, 12000, 2, 2), cl)

hpr = rows("hot_path", org_id="o150", since="2026-10-15 00:00:00", until="2026-10-16 00:00:00")
hpv = lambda surface, metric, *keys: tuple(one(hpr, surface=surface, metric=metric).get(k) for k in keys)  # noqa: E731
check("150: first sign, app's paint and Slack's 👀", (hpv("app", "first_sign_ms", "n", "max"), hpv("slack", "first_sign_ms", "n", "max")) == ((2, 300), (1, 800)), hpr)
check("150: first text, the app's sent turn and each Slack turn's first text write", (hpv("app", "first_text_ms", "n", "max"), hpv("slack", "first_text_ms", "n", "max")) == ((1, 400), (2, 150)), hpr)
check("150: Slack's text lag exact, failed writes and task cards left out", hpv("slack", "text_lag_ms", "n", "p50", "max") == (3, 150, 1200), hpr)
check("150: text lag from the same buckets on both", (hpv("app", "text_lag_bucketed_ms", "n", "p50", "p95", "max"), hpv("slack", "text_lag_bucketed_ms", "n", "p50", "max")) == ((5, 150, 1500, 1500), (3, 150, 1500)), hpr)
check("150: stalls per turn with text, and each stall's wait", (hpv("app", "stalls_per_turn", "n", "mean"), hpv("slack", "stalls_per_turn", "n", "mean"), hpv("app", "stall_ms", "max"), hpv("slack", "stall_ms", "n", "max")) == ((2, 0.5), (2, 0.5), (1200,), (1, 1200)), hpr)
check("150: item shown, Slack only", (hpv("slack", "item_shown_ms", "max"), hpv("app", "item_shown_ms", "n")) == ((900,), (None,)), hpr)
check("150: Slack's write lag, every appendStream", hpv("slack", "write_lag_ms", "n", "max") == (2, 600), hpr)
check("150: the app's hops", (hpv("app", "hop_runner_ms", "n", "max"), hpv("app", "hop_paint_ms", "max"), hpv("app", "clock_rtt_ms", "max")) == ((2, 30), (16,), (40,)), hpr)
check("150: how far to trust the app's clocks", (hpv("app", "hop_host_negative", "n", "mean"), hpv("app", "lag_neg", "n", "max"), hpv("app", "deltas_hidden", "n", "mean")) == ((2, 0.5), (2, 1), (3, 1.333)), hpr)

hpw = rows("hot_path", org_id="o150w", since="2026-10-15 00:00:00", until="2026-10-16 00:00:00")
hwv = lambda metric, *keys: tuple(one(hpw, surface="app", metric=metric).get(k) for k in keys)  # noqa: E731
check("150: the sender's report wins over a watcher's, a sound clock over a broken one", (hwv("first_sign_ms", "n", "max"), hwv("first_text_ms", "n", "max"), hwv("lag_neg", "n", "max")) == ((2, 270), (1, 450), (2, 0)), hpw)

twr = rows("thread_waits", org_id="o184", since="2026-10-15 00:00:00", until="2026-10-16 00:00:00")
twv = lambda metric, split, *keys: tuple(one(twr, metric=metric, split=split).get(k) for k in keys)  # noqa: E731
check("184: a started thread's answer by what its typing did, each turn once, replies left out", [twv("answer_ms", k, "n", "p50") for k in ("woken", "prepared", "unprepared")] == [(1, 30000), (1, 4000), (1, 6000)], twr)
check("184: typing and preparing, of started threads", (twv("typing_ms", "", "n", "max"), twv("prepare_lead_ms", "", "n", "max"), twv("prepare_ms", "", "n", "max")) == ((2, 9100), (2, 9000), (1, 90)), twr)
check("184: worktrees by where the refs came from, a fork outside a container left out", [twv("fork_ms", k, "n", "p50") for k in ("fresh", "waited", "late", "fetched")] == [(1, 800), (1, 900), (1, 5800), (1, 2200)], twr)
check("184: what became of each request", (twv("asked", "asked", "n", "p50"), twv("asked", "waking", "n")) == ((2, None), (1,)), twr)
check("184: opening a thread, and the share left", ([twv("open_ms", k, "n", "max") for k in ("held", "read", "page_load")], twv("open_left", "", "n", "mean")) == ([(1, 20), (1, 300), (1, 900)], (4, 0.25)), twr)
hp184 = rows("hot_path", org_id="o184", since="2026-10-15 00:00:00", until="2026-10-16 00:00:00")
check("184: hot_path has the reply's answer alone", (lambda r: (r.get("n"), r.get("max")))(one(hp184, surface="app", metric="answer_ms")) == (1, 700), hp184)

scr = rows("slack_chain", org_id="o029", since="2026-10-15 00:00:00", until="2026-10-16 00:00:00")
scv = lambda moment, start, split, *keys: tuple(one(scr, moment=moment, start=start, split=split).get(k) for k in keys)  # noqa: E731
check("029: what a person felt, a cold message and a warm one apart", [(scv(m, "cold", s, "n", "p50"), scv(m, "warm", s, "n", "p50")) for m, s in (("send_to_status", ""), ("send_to_input", "turn"), ("send_to_first_text", ""), ("send_to_final", ""))]
      == [((1, 600), (2, 500)), ((1, 9200), (1, 1300)), ((1, 11000), (1, 2900)), ((1, 12100), (1, 3700))], scr)
check("029: the hops of the cold one", [scv(h, "cold", s, "p50")[0] for h, s in (("hop_received", ""), ("hop_accepted", ""), ("hop_sent", ""), ("hop_runner", ""), ("hop_pushed", ""), ("hop_started", ""), ("hop_input", "turn"), ("hop_first_heard", ""), ("hop_filters", ""), ("hop_flush", ""), ("hop_slack", ""))]
      == [300, 100, 8000, 500, 60, 40, 200, 1000, 100, 500, 200], scr)
check("029: a steer reaches the model and owes no reply", (scv("send_to_input", "warm", "steer", "n", "p50"), scv("send_to_first_text", "warm", "", "missing")) == ((1, 700), (0,)), scr)
check("029: a held message's wait for its permission is in no other row, an agent's post in none", (scv("send_to_status", "held", "", "n", "p50"), scv("send_to_input", "held", "turn", "n", "p50"), sum(r["n"] + r["missing"] for r in scr if r["moment"] == "send_to_input"))
      == ((1, 600), (1, 301500), 5), scr)
check("029: a message that got nowhere is missing, never a zero", (scv("send_to_status", "unknown", "", "n", "failed"), scv("send_to_first_text", "unknown", "", "n", "p50", "missing")) == ((0, 1), (0, None, 1)), scr)
check("029: an agent's message is no Slack message", sum(r["n"] + r["missing"] + r["failed"] for r in scr if r["moment"] == "send_to_status") == 5, scr)
check("029: text lag, a refusal counted apart", scv("text_lag", "warm", "stream", "n", "p50", "failed", "rate_limited") == (2, 800, 1, 1), scr)
check("029: a runner's clock ahead of the gateway's is counted, not measured", scv("hop_runner", "warm", "", "n", "negative") == (1, 1), scr)
check("029: files by size, cards", (scv("file_shown", "all", "1 to 10 MB", "n", "p50"), scv("file_stored", "all", "", "p50"), scv("card_shown", "all", "", "p50")) == ((1, 900), (1200,), (300,)), scr)
scw = rows("slack_chain", org_id="o029w", since="2026-10-15 00:00:00", until="2026-10-16 00:00:00")
scwv = lambda moment, start, split, *keys: tuple(one(scw, moment=moment, start=start, split=split).get(k) for k in keys)  # noqa: E731
check("029: a runner keyed by the session id joins its message: every sent-to row, and no row unknown", ([scwv(m, "warm", s, "n", "p50") for m, s in (("send_to_status", ""), ("send_to_input", "turn"), ("send_to_first_text", ""), ("send_to_final", ""))], [r for r in scw if r["start"] == "unknown"])
      == ([(1, 400), (1, 1300), (1, 2600), (1, 3100)], []), scw)
check("029: its write outside a turn is counted, a write of a session that is no Slack thread is not", (scwv("call_edit", "all", "chat.postMessage", "n", "p50", "failed"), sum(r["n"] + r["missing"] for r in scw if r["moment"] == "start_to_first_text")) == ((1, 200, 0), 1), scw)
scm = rows("slack_chain", org_id="o029m", since="2026-10-15 00:00:00", until="2026-10-16 00:00:00")
check("029: a send with no surface belongs by its session", [(r.get("n"), r.get("p50")) for r in scm if r["moment"] in ("hop_accepted", "hop_sent") and r["start"] == "warm"] == [(1, 100), (1, 100)], scm)

# A WHERE-only check misses a computed alias and membership through another node.
# Keep the two scans explicit. Only sc_events projects the raw payload for later nodes.
def narrow_scans(slack, events):
    for sql, sources in ((slack, ["calvin_events"]), (events, ["calvin_events", "sc_slack"])):
        sql = re.sub(r"--[^\n]*", "", sql.lower())
        if re.findall(r"\b(?:from|join)\s+(\w+)", sql) != sources:
            return False
        if sources[-1] == "sc_slack":
            sql = re.sub(r",\s*data\s+(?=from\s+calvin_events\b)", " ", sql, count=1)
        if re.search(r"\bdata\b", sql):
            return False
    return True


sc_nodes = dict(nodes(ROOT / "endpoints" / "slack_chain.pipe"))
sessions, events_sql = sc_nodes["sc_slack"], sc_nodes["sc_events"]
check("029: slack_chain admission reads no payload", narrow_scans(sessions, events_sql))
check("029: reject a payload alias", not narrow_scans(sessions.replace("session_key AS session", "JSONExtractString(data, 'id') AS session"), events_sql))
check("029: reject a hidden membership scan", not narrow_scans(sessions, events_sql.replace("FROM sc_slack", "FROM sc_slack_turns")))

plr = rows("page_loads", org_id="o178", since="2026-10-15 00:00:00", until="2026-10-16 00:00:00")
plv = lambda metric, split, *keys: tuple(one(plr, metric=metric, split=split).get(k) for k in keys)  # noqa: E731
check("178: first paint of each, by whether its answer had come", [plv(m, k, "n", "max") for m in ("list_ms", "thread_ms") for k in ("answered", "ahead")] == [(1, 900), (1, 110), (1, 1000), (1, 160)], plr)
check("178: the shell, without an answer to compare too", (plv("shell_ms", "answered", "n", "max"), plv("shell_ms", "ahead", "n", "max")) == ((1, 700), (3, 600)), plr)
check("178: each placeholder's wait summed per load, one still up left out", (plv("wait_ms", "me", "n", "max"), plv("wait_ms", "chunk", "n", "max"), plv("wait_ms", "list", "n")) == ((1, 190), (1, 140), (None,)), plr)
check("178: requests, the cached script apart", (plv("request_ms", "script", "n", "max"), plv("request_ms", "script cached", "n", "max"), plv("request_ms", "feed", "n", "max"), plv("sent_ms", "events", "n", "max")) == ((1, 200), (1, 3), (2, 300), (1, 700)), plr)
check("178: the script's start, by where the HTML came from", (plv("started_ms", "network", "n", "max"), plv("started_ms", "device", "n", "max")) == ((1, 300), (1, 50)), plr)
check("178: loads that never painted what they opened, left or over", (plv("unpainted", "left", "n", "mean"), plv("unpainted", "over", "n", "mean")) == ((4, 0.25), (4, 0.25)), plr)

# --- Grafana: every panel and rule runs ------------------------------------------------

NOW = "toDateTime64('2026-10-15 00:00:00', 3)"


def grafana(sql):
    sql = re.sub(r"\$__timeFilter\(([\w.]+)\)", r"\1 >= toDateTime64('2026-10-13 00:00:00', 3) AND \1 < toDateTime64('2026-10-15 00:00:00', 3)", sql)
    sql = re.sub(r"\$__timeInterval\(([\w.]+)\)", r"toStartOfMinute(\1)", sql)
    sql = re.sub(r"\$__(fromTime|toTime)", lambda m: "toDateTime64('2026-10-13 00:00:00', 3)" if m[1] == "fromTime" else NOW, sql)
    sql = re.sub(r"\$\{?(\w+)(:\w+)?\}?", lambda m: "'All'", sql)
    return re.sub(r"\bnow(64)?\(\)", NOW, sql)


def panels(dash):
    for p in dash["panels"]:
        yield from (p.get("panels") or [])
        yield p


targets = []
for name in ("computer-api", "speed"):
    dash = json.loads((TELEMETRY / "grafana" / "dashboards" / f"{name}.json").read_text())
    for p in panels(dash):
        for t in p.get("targets", []):
            targets.append((f"{name}: {p['title']}", t.get("rawSql") or t.get("sql") or ""))
rules = json.loads((TELEMETRY / "grafana" / "alerting" / "rules.json").read_text())
for g in rules["groups"]:
    for r in g["rules"]:
        for d in r["data"]:
            sql = d.get("model", {}).get("rawSql")
            if sql:
                targets.append((f"rule {r['uid']}", sql))
broken = []
for title, sql in targets:
    try:
        s.query(grafana(sql))
    except Exception as e:
        broken.append((title, str(e).split(" In scope")[0][:300]))
check(f"Grafana: all {len(targets)} panel and rule queries run", not broken, "\n  " + "\n  ".join(f"{t}: {e}" for t, e in broken))
api = json.loads((TELEMETRY / "grafana" / "dashboards" / "computer-api.json").read_text())


def panel_rows(prefix):
    p = next(p for p in api["panels"] if p["title"].startswith(prefix))
    out = s.query(grafana(p["targets"][0]["rawSql"]), "JSONEachRow").bytes().decode()
    return [json.loads(line) for line in out.splitlines()]


one_rows = panel_rows("1 ·")
check("panel 1: DO time per batch p95 at 03:00", abs(one(one_rows, metric="DO time per journal batch p95").get("value", 0) - q([80, 120], 0.95)) < 0.01, one_rows)
check("panel 1: dispatch wait busy − quiet in the hour", one(one_rows, metric="Slack dispatch wait p95: busy − quiet (hourly)").get("value") == 130, one_rows)
check("panel 1: K1 busy − quiet in the hour", one(one_rows, metric="K1 p95: busy − quiet (hourly)").get("value") == 100, one_rows)
four = panel_rows("4 ·")
check("panel 4: urgent batches' newest age p95", abs(one(four, metric="urgent batches: newest event age at send p95").get("value", 0) - q(urgent_newest, 0.95)) < 0.01, four)
three = panel_rows("3 ·")
check("panel 3: no ratio below 30 turns a side", all(r["K2 v4 ÷ v3"] is None for r in three), three)
busy = panel_rows("DO busy ms")
check("DO busy ms per org-minute", sorted(r["max"] for r in busy) == [10, 50, 210], busy)
top = api["panels"][0]
check("computer-api: the top row is 'Do we need to optimize?'", top.get("type") == "row" and top.get("title") == "Do we need to optimize?", top.get("title"))
first = [p for p in api["panels"][1:] if p.get("type") != "row"][:4]
check("computer-api: four decision panels, each with a threshold and its reasoning",
      len(first) == 4 and all(p.get("description") and p["fieldConfig"]["defaults"].get("thresholds", {}).get("steps", [{}])[-1].get("value") is not None for p in first),
      [p.get("title") for p in first])
lost_rule = next(r for g in rules["groups"] for r in g["rules"] if r["uid"] == "calvin-slack-lost")
lost = s.query(grafana(lost_rule["data"][0]["model"]["rawSql"]), "JSONEachRow").bytes().decode()
lost = {r["org_id"]: int(r["value"]) for r in map(json.loads, lost.splitlines()) if r["org_id"].startswith("lost_")}
check("rule slack-lost: one count per organization, each branch", lost == LOST_WANT, lost)
check("rule slack-lost: to the bot only, muted, told once", lost_rule["labels"] == {"team": "calvin", "route": "shadow", "notify": "once"}, lost_rule["labels"])
ids = {r["uid"] for g in rules["groups"] for r in g["rules"]}
check("rules: every computer_api alert row has a rule", all(f"calvin-api-{t['id'].replace('_', '-')}" in ids for t in doc["computer_api"] if t["kind"] == "alert"),
      sorted(i for i in ids if i.startswith("calvin-api")))

print(f"{failed} FAILED" if failed else "all passed")
sys.exit(1 if failed else 0)
