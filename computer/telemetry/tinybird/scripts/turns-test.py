"""CI check for the `turns` pipe (work 054): derive turns from the facts the
real Agent SDK produced in src/dev/telemetry-check.ts (fixtures/runner-facts.ndjson,
regenerate with `--out`) and assert the derived row. Needs chdb and tornado
(`pip install chdb tornado`).

  python -I turns-test.py
"""
import datetime
import json
import pathlib
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import turns_local  # noqa: E402
from turns_local import load  # noqa: E402

HERE = pathlib.Path(__file__).resolve().parent
s = load(str(HERE / "fixtures" / "runner-facts.ndjson"))
rows = [json.loads(line) for line in s.query("SELECT * FROM turns ORDER BY sent_at", "JSONEachRow").bytes().decode().splitlines()]

failed = 0


def check(name, ok, got):
    global failed
    failed += not ok
    print("PASS" if ok else "FAIL", name, "" if ok else got)


# Expected values straight from the facts, independent of the SQL (work 068).
facts = [json.loads(line) for line in (HERE / "fixtures" / "runner-facts.ndjson").read_text().splitlines()]


def ms(ts):
    return int(datetime.datetime.fromisoformat(ts).timestamp() * 1000)


def first_call_ctx(turn_id):
    calls = sorted((e["occurred_at"], json.loads(e["data"])) for e in facts if e.get("turn_id") == turn_id and e["event_name"] == "model.response_started")
    d = calls[0][1]
    return d["input_tokens"] + d["cache_read_tokens"] + d["cache_creation_tokens"]


def inter_call_gaps(turn_id):
    steps = sorted((ms(e["occurred_at"]), e["event_name"] == "model.response_started") for e in facts if e.get("turn_id") == turn_id and e["event_name"] in ("tool.completed", "model.response_started"))
    return [b[0] - a[0] for a, b in zip(steps, steps[1:]) if b[1] and not a[1]]


check("no placeholder: first content = first visible", all(r["first_content_ms"] == r["first_visible_ms"] for r in rows), rows)
cold, warm, prewarmed = rows if len(rows) == 3 else (None, None, None)
check("three turns", len(rows) == 3, len(rows))
if cold:
    check("cold: two model calls, one tool", (cold["model_calls"], cold["tool_calls"]) == (2, 1), cold)
    check("cold: ordered milestones", cold["model_requested_ms"] <= cold["first_token_ms"] <= cold["renderable_ms"] <= cold["first_visible_ms"] <= cold["ended_ms"] <= cold["closed_ms"], cold)
    # Nothing else shows yet, so the card comes 300 ms into the thinking (runner/thinking.ts), reported as `thinking.shown`.
    check("cold: renderable at the Thinking… card", 250 <= cold["renderable_ms"] - cold["first_token_ms"] < 1400, cold)
    check("cold: thinking is not overhead", cold["overhead_ms"] < 2500, cold)
    check("cold: the tool's input and run are split", cold["tool_input_ms"] < 100 and cold["tool_run_ms"] >= 900, cold)
    check("cold: thinking time", cold["thinking_ms"] >= 2400, cold)
    check("cold: longest silence was thinking", cold["silence_cause"] == "thinking" and cold["max_silence_ms"] > 1000, cold)
    check("cold: usage and cost", cold["input_tokens"] > 0 and cold["cost_usd"] > 0, cold)
    check("cold: context at its first request", cold["ctx_tokens"] == first_call_ctx(cold["turn_id"]) > 0, cold["ctx_tokens"])
    gaps = inter_call_gaps(cold["turn_id"])
    check("cold: one step after a tool result, its first-token wait summed and maxed", len(gaps) == 1 and (cold["inter_call_ttft_ms"], cold["inter_call_ttft_max_ms"]) == (sum(gaps), max(gaps)), (gaps, cold["inter_call_ttft_ms"], cold["inter_call_ttft_max_ms"]))
if warm:
    check("warm: its own turn, path and seq", warm["turn_id"] != cold["turn_id"] and warm["path"] == "warm" and warm["turn_seq"] == 2, warm)
    check("warm: no harness start", warm["harness_init_ms"] is None, warm)
    check("warm: no tool, no step between requests", warm["inter_call_ttft_ms"] is None and warm["ctx_tokens"] == first_call_ctx(warm["turn_id"]), warm)
    check("warm: cost is this turn's share", 0 < warm["cost_usd"] < cold["cost_usd"], warm)
if prewarmed:
    check("prewarmed: harness up before the turn, no harness start in it", prewarmed["harness_init_ms"] is None and prewarmed["harness_ready_ms"] is None, prewarmed)
    check("prewarmed: the request goes out at turn start", prewarmed["model_requested_ms"] <= prewarmed["first_token_ms"], prewarmed)

# Work 068: the runner opens an addressed turn's message at push on a `Started`
# card, a write tagged `placeholder`. Replay the facts with one such write right
# after each turn starts: K2 (first visible) moves to it; first content and K3 don't.
added = []
for line in (HERE / "fixtures" / "runner-facts.ndjson").read_text().splitlines():
    f = json.loads(line)
    if f["event_name"] == "turn.started":
        added.append({**f, "event_id": f["event_id"][:-4] + "beef", "event_name": "surface.call", "duration_ms": 0, "outcome": "completed",
                      "data": json.dumps({"method": "chat.startStream", "status": "ok", "rate_limited": False, "placeholder": True})})
with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as out:
    out.write("\n".join(json.dumps(f) for f in added))
# chdb keeps one session per process: add the writes to the loaded table; the pipe nodes are views.
s.query(f"INSERT INTO calvin_events SELECT * FROM file('{out.name}', 'JSONEachRow') SETTINGS input_format_skip_unknown_fields = 1")
rows2 = [json.loads(line) for line in s.query("SELECT * FROM turns ORDER BY sent_at", "JSONEachRow").bytes().decode().splitlines()]
pathlib.Path(out.name).unlink()
for before, after in zip(rows, rows2):
    tag = f"placeholder ({before['path']}, seq {before['turn_seq']})"
    check(f"{tag}: first content is the old first visible", after["first_content_ms"] == before["first_visible_ms"], (before, after))
    check(f"{tag}: first visible is the opening card, earlier", after["first_visible_ms"] < before["first_visible_ms"], (before, after))
    check(f"{tag}: K3 unchanged", after["overhead_ms"] == before["overhead_ms"], (before, after))
check("no lag facts: client and loop lag are null", all(r["client_lag_max_ms"] is None and r["loop_lag_max_ms"] is None for r in rows), rows)

# Work 082: content writes carry how long they waited (`queued_ms`), and the
# runner reports its event-loop delay per window. Replay two stamped writes,
# one of them the opening card, and two loop windows per turn.
added = []
for line in (HERE / "fixtures" / "runner-facts.ndjson").read_text().splitlines():
    f = json.loads(line)
    if f["event_name"] == "turn.started":
        write = {**f, "event_name": "surface.call", "outcome": "completed"}
        added.append({**write, "event_id": f["event_id"][:-4] + "c0de", "duration_ms": 50,
                      "data": json.dumps({"method": "chat.appendStream", "status": "ok", "rate_limited": False, "queued_ms": 300})})
        added.append({**write, "event_id": f["event_id"][:-4] + "c0df", "duration_ms": 50,
                      "data": json.dumps({"method": "chat.startStream", "status": "ok", "rate_limited": False, "placeholder": True, "queued_ms": 900})})
        for suffix, worst in (("1a90", 12), ("1a91", 40)):
            added.append({**f, "event_id": f["event_id"][:-4] + suffix, "event_name": "loop.lag",
                          "data": json.dumps({"max_ms": worst, "mean_ms": 1, "window_ms": 5000})})
with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as out:
    out.write("\n".join(json.dumps(f) for f in added))
s.query(f"INSERT INTO calvin_events SELECT * FROM file('{out.name}', 'JSONEachRow') SETTINGS input_format_skip_unknown_fields = 1")
rows3 = [json.loads(line) for line in s.query("SELECT * FROM turns ORDER BY sent_at", "JSONEachRow").bytes().decode().splitlines()]
pathlib.Path(out.name).unlink()
for r in rows3:
    tag = f"lag ({r['path']}, seq {r['turn_seq']})"
    check(f"{tag}: client lag is the content write's wait plus its call, not the opening card's", r["client_lag_max_ms"] == 350, r["client_lag_max_ms"])
    check(f"{tag}: loop lag is the worst window", r["loop_lag_max_ms"] == 40, r["loop_lag_max_ms"])

# Work 216 gap 2: the front half joins by the public turn id. Give the first
# turn a `tn_` id and the gateway's `dispatch.sent` for it, 2 s before the turn
# started, 500 ms after the gateway accepted the message.
facts4 = [json.loads(line) for line in (HERE / "fixtures" / "runner-facts.ndjson").read_text().splitlines()]
first = min((f for f in facts4 if f["event_name"] == "turn.started"), key=lambda f: f["occurred_at"])
d = json.loads(first["data"] or "{}")
first["data"] = json.dumps({**d, "public_turn_id": "tn_gap2test0001"})
start = datetime.datetime.fromisoformat(first["occurred_at"])
facts4.append({**first, "event_id": first["event_id"][:-4] + "d15e", "event_name": "dispatch.sent", "service_name": "gateway",
               "service_version": "gw-test", "turn_id": "", "trace_id": "", "dispatch_id": "tn_gap2test0001",
               "occurred_at": (start - datetime.timedelta(seconds=2)).isoformat(sep=" ", timespec="milliseconds"),
               "data": json.dumps({"wait_ms": 500, "method": "turns.send"})})
with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as out:
    out.write("\n".join(json.dumps(f) for f in facts4))
s4 = load(out.name)
pathlib.Path(out.name).unlink()
rows4 = {r["turn_id"]: r for r in (json.loads(line) for line in s4.query("SELECT * FROM turns", "JSONEachRow").bytes().decode().splitlines())}
before = {r["turn_id"]: r for r in rows}
mine = rows4[first["turn_id"]]
check("front half: received is the send minus its wait", mine["received_at"] is not None and ms(mine["received_at"]) == ms(first["occurred_at"]) - 2500, mine["received_at"])
check("front half: dispatched at the send", mine["dispatched_at"] is not None and ms(mine["dispatched_at"]) == ms(first["occurred_at"]) - 2000, mine["dispatched_at"])
check("front half: queue is receipt to start", mine["queue_ms"] == 2500, mine["queue_ms"])
check("front half: gateway version from the send", mine["gateway_version"] == "gw-test", mine["gateway_version"])
check("front half: sent_at and its offsets unchanged",
      all(mine[k] == before[first["turn_id"]][k] for k in ("sent_at", "first_visible_ms", "overhead_ms", "max_silence_ms", "dispatched_ms")), mine)
check("front half: turns without a tn_ id have none", all(r["queue_ms"] is None and r["received_at"] is None for t, r in rows4.items() if t != first["turn_id"]), rows4)

check("front half: nothing waited behind an earlier turn", mine["queue_busy_ms"] == 0, mine["queue_busy_ms"])
check("gateway clocks: received to dispatched, dispatched to the runner's start",
      (mine["gateway_ms"], mine["dispatch_start_ms"]) == (500, 2000), (mine["gateway_ms"], mine["dispatch_start_ms"]))
check("gateway clocks: blank without the gateway's send", all(r["gateway_ms"] is None and r["dispatch_start_ms"] is None for t, r in rows4.items() if t != first["turn_id"]), rows4)
check("gateway clocks: net shown is shown minus the wait behind an earlier turn", mine["shown_ms"] is not None and mine["shown_net_ms"] == mine["shown_ms"] - mine["queue_busy_ms"], (mine["shown_ms"], mine["shown_net_ms"]))

# Where the person sees the answer, by what proves where the turn came from
# (work 216), never by what is missing:
#   - the gateway's `via` on `dispatch.sent`: a message from Slack → Slack's
#     writes, also into a session started elsewhere and bound to its thread;
#   - else its `session_kind` (where the session is rendered): thread → Slack's
#     writes, api → the first shown block;
#   - else the runner's own `surface` = slack (#1744) → Slack's writes;
#   - else a Slack key (`team:channel:thread`, runners before host protocol 9);
#   - else blank, counted. Since protocol 9 every runner key is `cs_…`, which
#     proves nothing: a Slack turn that never answered must not read as fast.
def turn_case(key, gateway_key, by, steer_by=None, busy_ms=0, session_kind=None, surface=None, silent=False, via=None, late=False, dispatch_at=-1000):
    out = [json.loads(line) for line in (HERE / "fixtures" / "runner-facts.ndjson").read_text().splitlines()]
    out = [{**f, "session_key": key, "surface": ""} for f in out]  # the runner says nothing of its origin unless `surface`
    if silent:  # nothing ever written to Slack
        out = [f for f in out if f["event_name"] != "surface.call"]
    starts = sorted((f for f in out if f["event_name"] == "turn.started"), key=lambda f: f["occurred_at"])
    t1, t2 = starts[0], starts[1]
    t2["data"] = json.dumps({**json.loads(t2["data"] or "{}"), "public_turn_id": "tn_case0000002"})
    if surface:
        t2["surface"] = surface
    begin = datetime.datetime.fromisoformat(t2["occurred_at"])
    at = lambda dt: (begin + datetime.timedelta(milliseconds=dt)).isoformat(sep=" ", timespec="milliseconds")
    # Received 3 s before the turn started; the turn before it ended `busy_ms` after receipt.
    ended1 = next(f for f in out if f["event_name"] == "turn.ended" and f["turn_id"] == t1["turn_id"])
    ended1["occurred_at"] = at(-3000 + busy_ms)
    if late:  # every Slack write lands after the turn ended, as host protocol 4 streams a finished answer
        ended2 = next(f for f in out if f["event_name"] == "turn.ended" and f.get("turn_id") == t2["turn_id"])
        writes = sorted((f for f in out if f["event_name"] == "surface.call" and f.get("turn_id") == t2["turn_id"]), key=lambda f: f["occurred_at"])
        end = datetime.datetime.fromisoformat(ended2["occurred_at"])
        for i, f in enumerate(writes):
            f["occurred_at"] = (end + datetime.timedelta(milliseconds=100 + i)).isoformat(sep=" ", timespec="milliseconds")
    out.append({**t2, "event_id": t2["event_id"][:-4] + "d15f", "event_name": "dispatch.sent", "service_name": "gateway",
                "session_key": gateway_key, "turn_id": "", "trace_id": "", "dispatch_id": "tn_case0000002",
                "occurred_at": at(dispatch_at), "data": json.dumps({"wait_ms": 3000 + dispatch_at, "method": "turns.send", **({"session_kind": session_kind} if session_kind else {}), **({"via": via} if via else {})})})
    for f in out:
        if f["event_name"] == "prompt.pushed" and f["occurred_at"] == t2["occurred_at"]:
            f["data"] = json.dumps({"steer": False, "by": by, "public_turn_id": "tn_case0000002"})
    if steer_by:
        out.append({**t2, "event_id": t2["event_id"][:-4] + "57ee", "event_name": "prompt.pushed", "occurred_at": at(5),
                    "data": json.dumps({"steer": True, "by": steer_by, "public_turn_id": "tn_case0000003"})})
    with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as o:
        o.write("\n".join(json.dumps(f) for f in out))
    sc = load(o.name)
    pathlib.Path(o.name).unlink()
    got = {r["turn_id"]: r for r in (json.loads(line) for line in sc.query("SELECT * FROM turns", "JSONEachRow").bytes().decode().splitlines())}
    shown = min(ms(f["occurred_at"]) for f in out if f["event_name"] == "model.block_started" and f["turn_id"] == t2["turn_id"]
                and not json.loads(f["data"]).get("hidden"))
    return got[t2["turn_id"]], shown - (ms(t2["occurred_at"]) - 3000)


r, shown = turn_case("cs_case00000001", "cs_case00000001", "person", session_kind="api")
check("shown: a session the gateway sent as api shows at its first shown block", (r["shown_source"], r["shown_ms"]) == ("session", shown), (r["shown_source"], r["shown_ms"], shown))
check("shown: a person's prompt makes a person's turn", r["started_by"] == "person", r["started_by"])
check("gateway clocks: 2 s in the gateway, 1 s to the runner's start", (r["gateway_ms"], r["dispatch_start_ms"]) == (2000, 1000), (r["gateway_ms"], r["dispatch_start_ms"]))
check("gateway clocks: nothing to wait behind, net shown is shown", r["shown_net_ms"] == shown, (r["shown_net_ms"], shown))
r, shown = turn_case("cs_case00000001", "cs_case00000001", "person", session_kind="api", busy_ms=1200)
check("gateway clocks: net shown takes out the wait behind the previous turn", (r["shown_ms"], r["shown_net_ms"]) == (shown, shown - 1200), (r["shown_ms"], r["shown_net_ms"], shown))
r, _ = turn_case("cs_case00000001", "cs_case00000001", "person", session_kind="api", dispatch_at=100)
check("gateway clocks: a send stamped after the runner started is blank, never negative", (r["gateway_ms"], r["dispatch_start_ms"]) == (3100, None), (r["gateway_ms"], r["dispatch_start_ms"]))
r, _ = turn_case("T1:C1:1.1", "T1:C1:1.1", "agent")
check("shown: a Slack key (before protocol 9) shows at Slack's first write", (r["shown_source"], r["shown_ms"]) == ("slack", r["first_visible_ms"] + ms(r["sent_at"]) - ms(r["received_at"])), (r["shown_source"], r["shown_ms"], r["first_visible_ms"]))
check("shown: an agent's prompt makes an agent's turn", r["started_by"] == "agent", r["started_by"])
r, _ = turn_case("T1:C1:1.1", "T1:C1:1.1", "agent", late=True)
check("shown: a Slack answer written only after the turn ended still shows, at its first write",
      r["ended_ms"] + 100 <= r["first_visible_ms"] < r["ended_ms"] + 200 and r["shown_ms"] == r["first_visible_ms"] + ms(r["sent_at"]) - ms(r["received_at"]),
      (r["first_visible_ms"], r["ended_ms"], r["shown_ms"]))
check("shown: a write after the end is not K3's first content", (r["first_content_ms"], r["overhead_ms"]) == (None, None), (r["first_content_ms"], r["overhead_ms"]))
check("shown: writes after the end are not silence", (r["stream_flushes"], r["max_silence_ms"]) == (0, 0), (r["stream_flushes"], r["max_silence_ms"]))
r, _ = turn_case("T1:C1:1.1", "cs_case00000001", "agent", steer_by="person")
check("shown: #1696's shape (gateway cs_, runner Slack key) stays Slack", r["shown_source"] == "slack", r["shown_source"])
check("shown: a person's steer on an agent's turn leaves it the agent's", r["started_by"] == "agent", r["started_by"])
r, _ = turn_case("cs_case00000001", "cs_case00000001", "person", silent=True)
check("shown: a cs_ key alone proves nothing (protocol 9): blank", (r["shown_source"], r["shown_ms"]) == ("", None), (r["shown_source"], r["shown_ms"]))
r, _ = turn_case("cs_case00000001", "cs_case00000001", "person", session_kind="thread", silent=True)
check("shown: a Slack turn under a cs_ key that never answered has no shown time", (r["shown_source"], r["shown_ms"]) == ("slack", None), (r["shown_source"], r["shown_ms"]))
r, _ = turn_case("cs_case00000001", "cs_case00000001", "person", session_kind="api", via="slack", silent=True)
check("shown: a Slack reply to an api session bound to its thread waits in Slack, unanswered", (r["shown_source"], r["shown_ms"]) == ("slack", None), (r["shown_source"], r["shown_ms"]))
r, shown = turn_case("cs_case00000001", "cs_case00000001", "person", session_kind="api", via="app")
check("shown: an app message to an api session shows at its first shown block", (r["shown_source"], r["shown_ms"]) == ("session", shown), (r["shown_source"], r["shown_ms"], shown))
r, _ = turn_case("cs_case00000001", "cs_case00000001", "person", surface="slack", silent=True)
check("shown: the runner's surface proves Slack without the gateway's kind", (r["shown_source"], r["shown_ms"]) == ("slack", None), (r["shown_source"], r["shown_ms"]))
r, _ = turn_case("k", "k", "", busy_ms=1200)
check("shown: unknown origin is blank, not guessed", (r["shown_source"], r["shown_ms"]) == ("", None), (r["shown_source"], r["shown_ms"]))
check("shown: unknown sender is blank", r["started_by"] == "", r["started_by"])
check("queue: the wait behind the previous turn is split out", (r["queue_ms"], r["queue_busy_ms"]) == (3000, 1200), (r["queue_ms"], r["queue_busy_ms"]))

# A read for one turn (the `trace` endpoint's `trace_id` or `turn`) must give the turn's row exactly as a full read does
# (work 216, #1821). Two sessions; each turn its own trace, as in production; the first session's later turns have a
# public turn id and a gateway send without a trace. `queue_busy_ms` (by `prev_ended_at`) and `cost_usd` look at the turn
# before in the session, so a filter that keeps only the turn itself changes them, and this must fail.
def filtered_case():
    base = [json.loads(line) for line in (HERE / "fixtures" / "runner-facts.ndjson").read_text().splitlines()]
    out = []
    for n, key in enumerate(("k", "cs_case00000002")):
        for f in base:
            f = {**f, "session_key": key, "event_id": f["event_id"][:-1] + str(n), "turn_id": f.get("turn_id") and f["turn_id"][:-1] + str(n)}
            if f.get("turn_id"):
                f["trace_id"] = "019a3b4c-0000-7000-8000-" + f["turn_id"][-12:]
            out.append(f)
    starts = sorted((f for f in out if f["event_name"] == "turn.started" and f["session_key"] == "k"), key=lambda f: f["occurred_at"])
    for i, t in enumerate(starts[1:], 2):
        tn = f"tn_filter000{i}"
        t["data"] = json.dumps({**json.loads(t["data"] or "{}"), "public_turn_id": tn})
        received = datetime.datetime.fromisoformat(t["occurred_at"]) - datetime.timedelta(seconds=4)
        out.append({**t, "event_id": t["event_id"][:-4] + f"d15{i}", "event_name": "dispatch.sent", "service_name": "gateway",
                    "turn_id": "", "trace_id": "", "dispatch_id": tn, "occurred_at": received.isoformat(sep=" ", timespec="milliseconds"),
                    "data": json.dumps({"wait_ms": 1000, "method": "turns.send", "session_kind": "api"})})
    with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as o:
        o.write("\n".join(json.dumps(f) for f in out))
    rows = lambda sc: {r["turn_id"]: r for r in (json.loads(line) for line in sc.query("SELECT * FROM turns", "JSONEachRow").bytes().decode().splitlines())}
    full = rows(load(o.name))
    reads = [(t["turn_id"], {"trace_id": t["trace_id"]}) for t in out if t["event_name"] == "turn.started"]
    reads += [(t["turn_id"], {"turn": json.loads(t["data"])["public_turn_id"]}) for t in starts[1:]]
    diffs = []
    for turn_id, params in reads:
        got = rows(load(o.name, params=params)).get(turn_id)
        if got != full[turn_id]:
            diffs.append((params, sorted(k for k in full[turn_id] if got is None or got[k] != full[turn_id][k])))
    pathlib.Path(o.name).unlink()
    return full, reads, diffs


full, reads, diffs = filtered_case()
check("filter: the setup has two sessions, a running cost and a wait behind the turn before",
      len({r["session_key"] for r in full.values()}) == 2 and sum(1 for r in full.values() if r["queue_busy_ms"]) >= 1 and len(reads) == 8,
      (len(full), len(reads), [(r["queue_busy_ms"], r["cost_usd"]) for r in full.values()]))
check("filter: every turn read by its trace or public turn id equals its row in a full read", not diffs, diffs)
# The same with a filter that keeps only the turn found, not its session: the test above must catch it.
_nodes = turns_local.nodes
turns_local.nodes = lambda pipe: ((n, b.replace("WHERE session_key IN (\n        SELECT session_key", "WHERE turn_id IN (\n        SELECT turn_id"))
                                  for n, b in _nodes(pipe))
_, _, narrow = filtered_case()
turns_local.nodes = _nodes
check("filter: a filter that keeps only the turn, not its session, is caught", narrow and {"queue_busy_ms", "cost_usd"} <= {k for _, d in narrow for k in d}, narrow)

# Where the runner's own `path` is blank (API turns), it is derived from the host's start events in the session (work 216):
# a claimed spare is `prewarmed`; a launch is `resume` after an earlier turn on the same host, else `new`; no start is
# `warm` only with evidence the runner was up, else blank. Fixture turns: 1 (seq 1), 2 (seq 2), 3 (seq 1, a new runner).
def path_case(starts3, host3="h1", runner_path=False, host_events=True):
    base = [json.loads(line) for line in (HERE / "fixtures" / "runner-facts.ndjson").read_text().splitlines()]
    out = []
    for n, key in enumerate(("cs_path00000001", "cs_path00000002")):
        for f in base:
            f = {**f, "session_key": key, "event_id": f["event_id"][:-1] + str(n), "turn_id": f.get("turn_id") and f["turn_id"][:-1] + str(n)}
            if f.get("turn_id"):
                f["trace_id"] = "019a3b4c-0000-7000-8000-" + f["turn_id"][-12:]
            f["path"] = f.get("path", "") if runner_path else ""
            out.append(f)
    turns = sorted((f for f in out if f["event_name"] == "turn.started"), key=lambda f: (f["session_key"], f["occurred_at"]))
    host = {t["turn_id"]: ("h1" if i % 3 < 2 else host3) for i, t in enumerate(turns)}
    for f in out:
        f["host_id"] = host.get(f.get("turn_id"), "h1")
    if host_events:
        for i, t in enumerate(turns):
            begin = datetime.datetime.fromisoformat(t["occurred_at"])
            # turn 1: a fork, a launch and a ready span; turn 3 as asked; turn 2 nothing.
            evs = [("fork.done", -2500, 400, ""), ("runner.launched", -2000, None, ""), ("runner.ready", -200, 1500, "")] if i % 3 == 0 else starts3 if i % 3 == 2 else []
            for j, (name, dt, dur, outcome) in enumerate(evs):
                out.append({"session_key": t["session_key"], "service_name": "host", "host_id": host[t["turn_id"]], "event_name": name,
                            "event_id": f"0000host-{i}{j}", "trace_id": "", "turn_id": "", "outcome": outcome, "duration_ms": dur, "data": "",
                            "occurred_at": (begin + datetime.timedelta(milliseconds=dt)).isoformat(sep=" ", timespec="milliseconds")})
    with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as o:
        o.write("\n".join(json.dumps(f) for f in out))
    rows = lambda sc: {r["turn_id"]: r for r in (json.loads(line) for line in sc.query("SELECT * FROM turns", "JSONEachRow").bytes().decode().splitlines())}
    full = rows(load(o.name))
    diffs = []
    for t in turns:
        got = rows(load(o.name, params={"trace_id": t["trace_id"]})).get(t["turn_id"])
        if got != full[t["turn_id"]]:
            diffs.append((t["trace_id"], sorted(k for k in full[t["turn_id"]] if got is None or got[k] != full[t["turn_id"]][k])))
    pathlib.Path(o.name).unlink()
    return [full[t["turn_id"]] for t in turns[:3]], turns[0]["occurred_at"], diffs


cols = lambda r: (r["path"], r["path_source"])
r, t1, diffs = path_case([("runner.launched", -300, None, ""), ("runner.ready", -50, 200, "")])
check("path: a launch with no earlier turn is new, matched by session", cols(r[0]) == ("new", "session"), r[0])
check("path: the launch's times by session", (r[0]["start_source"], r[0]["fork_ms"], r[0]["launch_ms"], ms(r[0]["runner_ready_at"])) == ("session", 400, 1500, ms(t1) - 200),
      (r[0]["start_source"], r[0]["fork_ms"], r[0]["launch_ms"], r[0]["runner_ready_at"]))
check("path: no start after an earlier turn is warm", cols(r[1]) == ("warm", "session") and r[1]["start_source"] == "" and r[1]["launch_ms"] is None, r[1])
check("path: a launch after an earlier turn on the same host is resume", cols(r[2]) == ("resume", "session") and r[2]["launch_ms"] == 200, r[2])
check("path: a read for one turn equals the full read", not diffs, diffs)
r, _, diffs = path_case([("runner.launched", -300, None, ""), ("runner.ready", -50, 200, "")], host3="h2")
check("path: a launch on another host than the session's turns is new", cols(r[2]) == ("new", "session"), r[2])
check("path: a read for one turn equals the full read (two hosts)", not diffs, diffs)
r, _, diffs = path_case([("runner.claimed", 400, 500, "")])
check("path: a claim, emitted after the turn started, at its start: prewarmed", cols(r[2]) == ("prewarmed", "session"), r[2])
check("path: a read for one turn equals the full read (claim)", not diffs, diffs)
r, _, _ = path_case([("runner.ready", -50, 200, "timed_out"), ("runner.launched", -300, None, "")])
check("path: a timed-out ready gives no launch time", cols(r[2]) == ("resume", "session") and r[2]["launch_ms"] is None, r[2])
r, _, _ = path_case([], host_events=False)
check("path: no start event and no earlier turn is blank, not warm", cols(r[0]) == ("", "") and r[0]["start_source"] == "", r[0])
check("path: with no start, turn_seq 2+ (the runner served a turn before) is warm", cols(r[1]) == ("warm", "session"), r[1])
check("path: with no start, turn_seq 1 (a new runner whose start was lost) is blank, not warm", cols(r[2]) == ("", ""), r[2])
# Two starts in one window (a launch that failed its ready, then another): every value from the last one, the same on every read.
r, _, diffs = path_case([("runner.launched", -900, None, ""), ("runner.ready", -700, 100, "timed_out"), ("fork.done", -650, 30, ""),
                         ("runner.launched", -300, None, ""), ("fork.done", -280, 70, ""), ("runner.ready", -50, 200, "")])
check("path: two starts in a window: the times are the last start's", (r[2]["path"], r[2]["launch_ms"], r[2]["fork_ms"]) == ("resume", 200, 70), (r[2]["path"], r[2]["launch_ms"], r[2]["fork_ms"]))
check("path: a read for one turn equals the full read (two starts)", not diffs, diffs)
r, _, _ = path_case([("runner.launched", -900, None, ""), ("runner.ready", -50, 200, ""), ("runner.launched", -300, None, ""), ("runner.ready", -40, 100, "timed_out")])
check("path: a last start whose ready timed out has no launch time, not an earlier start's", (r[2]["launch_ms"], r[2]["runner_ready_at"]) == (None, None), (r[2]["launch_ms"], r[2]["runner_ready_at"]))
r, _, _ = path_case([("runner.claimed", -100, 50, "")], runner_path=True)
check("path: the runner's own path wins", [cols(x) for x in r] == [("new", "runner"), ("warm", "runner"), ("warm", "runner")], [cols(x) for x in r])

# The two pipes reuse node names. Emptying the copy must empty turns (it reads the copies) and leave turns_from_events alone.
s.query("CREATE OR REPLACE VIEW turn_runner_events AS SELECT * FROM calvin_events WHERE 0")
counts = [int(str(s.query(f"SELECT count() FROM {pipe}"))) for pipe in ("turns", "turns_from_events")]
check("turns reads the copies, turns_from_events the original", counts[0] == 0 and counts[1] > 0, counts)

print(f"{failed} FAILED" if failed else "all passed")
sys.exit(1 if failed else 0)
