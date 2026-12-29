"""Check of the `slack_shadow` endpoint (design 029 S4) over synthetic facts of
one thread. Turns: `tn_same` (both sides make the same calls, the writer 40 ms
later, 10 ms earlier with the text); `tn_diff` (the writer makes one
appendStream fewer and one chat.update more, stops the stream before its last
text, and ends a block 5 characters short); `tn_runner` (the writer made no
call); `tn_writer` (no runner names it); `tn_before` (started before the
window); a command's answer outside any turn; a refused runner call; `tn_other`, in a
thread no writer folds, which is missing from the writer's first fact on and
left out before it. Needs chdb and tornado.

  python -I slack-shadow-test.py
"""
import json
import pathlib
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from turns_local import endpoint, load  # noqa: E402

KEY = "T1:C1:1.2"
BASE = 1791979200000  # 2026-10-14 12:00:00 UTC
n = 0


def at(ms):
    s, ms = divmod(ms, 1000)
    return f"2026-10-14 12:{s // 60:02d}:{s % 60:02d}.{ms:03d}"


def ev(name, ms, service="runner", key=KEY, turn="", data=None, **kw):
    global n
    n += 1
    return {"schema_version": 1, "event_id": f"e{n}", "event_name": name, "occurred_at": at(ms), "service_name": service,
            "turn_id": turn, "session_key": key, "synthetic": False, "data": json.dumps(data or {}), **kw}


def started(turn, ms, seq=2, key=KEY):
    return ev("turn.started", ms, turn=f"r_{turn}", key=key, data={"public_turn_id": turn, "turn_seq": seq})


def runner(turn, ms, method, item=None, offset=0, status="ok", key=KEY, first=0):
    text = {"offset_unit": "shown", "last_item": item, "last_offset": offset, "first_item": item, "first_offset": first} if item else {}
    return ev("surface.call", ms + 80, turn=f"r_{turn}" if turn else "", key=key, data={"method": method, "status": status, "requested_at": BASE + ms, **text})


def shadow(turn, ms, method, item=None, offset=0, first=0, chars=None):
    text = {"offset_unit": "shown", "last_item": item, "last_offset": offset, "first_item": item, "first_offset": first, "text_chars": offset - first if chars is None else chars} if item else {}
    return ev("shadow.call", ms, service="gateway", data={"method": method, "requested_at": BASE + ms, "generation": 0, **({"public_turn_id": turn} if turn else {}), **text})


events = [
    # tn_same, cold: the same calls; the text 10 ms earlier at the writer, the rest 40 ms later.
    ev("dispatch.parked", 900, service="gateway", dispatch_id="tn_same", data={"method": "turns.send"}),
    started("tn_same", 1000, seq=1),
    runner("tn_same", 1100, "agents.sessions.setStatus"), shadow("tn_same", 1140, "agents.sessions.setStatus"),
    runner("tn_same", 1200, "chat.startStream", "b1", 10), shadow("tn_same", 1190, "chat.startStream", "b1", 12),
    runner("tn_same", 1500, "chat.appendStream", "b1", 30, first=10), shadow("tn_same", 1490, "chat.appendStream", "b1", 30, first=12),
    runner("tn_same", 1900, "chat.stopStream"), shadow("tn_same", 1940, "chat.stopStream"),
    runner("tn_same", 1300, "chat.appendStream", status="error"),  # refused: the retry above is the call
    # tn_diff, warm.
    started("tn_diff", 10000),
    runner("tn_diff", 10100, "chat.startStream", "b2", 10), shadow("tn_diff", 10100, "chat.startStream", "b2", 10),
    runner("tn_diff", 10300, "chat.appendStream", "b2", 20), shadow("tn_diff", 10400, "chat.appendStream", "b2", 35, first=10),
    runner("tn_diff", 10500, "chat.appendStream", "b2", 40),
    runner("tn_diff", 10700, "chat.stopStream"), shadow("tn_diff", 10350, "chat.stopStream"),
    shadow("tn_diff", 10800, "chat.update"),
    # tn_runner: the writer was never told. tn_writer: no runner turn of that name.
    started("tn_runner", 20000),
    runner("tn_runner", 20100, "chat.postMessage", "b3", 5),
    shadow("tn_writer", 30000, "chat.postMessage", "b4", 5),
    # Left out: a turn from before the window, a command's answer (the runner's; the writer's call that names no turn
    # is extra, and one made outside the window is not). A thread no writer folds is not left out: its turn is missing.
    ev("turn.started", 0, turn="r_tn_before", data={"public_turn_id": "tn_before", "turn_seq": 2}) | {"occurred_at": "2026-10-14 11:59:00.000"},
    runner("tn_before", 100, "chat.postMessage"), shadow("tn_before", 100, "chat.postMessage"),
    runner("", 40000, "chat.postMessage"), shadow("", 40000, "chat.postMessage"),
    shadow("", 40000, "chat.update") | {"occurred_at": "2026-10-14 11:59:30.000"},
    started("tn_other", 1000, key="T1:C2:3.4"), runner("tn_other", 1100, "chat.postMessage", key="T1:C2:3.4"),
]
with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as f:
    f.write("\n".join(json.dumps(e) for e in events))
WINDOW = {"since": "2026-10-14 12:00:00", "until": "2026-10-14 13:00:00"}
db = load(f.name)
rows = endpoint(db, "slack_shadow", WINDOW)
by = {(r["measure"], r["start"], r["split"]): r for r in rows}
failed = 0


def measures(events, **params):
    """`turns` rows by start, as (n, missing, extra), over `events` alone."""
    with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as g:
        g.write("\n".join(json.dumps(e) for e in events))
    return endpoint(load(g.name), "slack_shadow", WINDOW | params)


def turns(events, **params):
    return {r["start"]: (r["n"], r["missing"], r["extra"]) for r in measures(events, **params) if r["measure"] == "turns"}


def same(name, got, want):
    global failed
    failed += got != want
    print("PASS" if got == want else "FAIL", name, "" if got == want else f"{got}, not {want}")


def check(name, key, **want):
    global failed
    got = by.get(key)
    ok = got is None if want == {"n": None} else got is not None and all(got[k] == v for k, v in want.items())
    failed += not ok
    print("PASS" if ok else "FAIL", name, "" if ok else f"{key}: {got}")


check("a turn both made is neither missing nor extra", ("turns", "cold", ""), n=1, missing=0, extra=0)
check("a turn the writer never made is missing, in a thread it folds and in one it never did", ("turns", "warm", ""), n=3, missing=2, extra=0)
check("a turn no runner names is extra, start unknown", ("turns", "unknown", ""), n=1, missing=0, extra=1)
check("a refused runner call is not a call", ("calls", "cold", "chat.appendStream with text"), n=1, missing=0, extra=0)
check("one appendStream fewer is a cut, not a miss", ("calls", "warm", "chat.appendStream with text"), n=1, missing=0, extra=0)
check("the runner append count is visible", ("appends", "warm", "runner"), n=2, missing=0, extra=0)
check("the writer append count is visible too", ("appends", "warm", "writer"), n=1, missing=0, extra=0)
check("one chat.update more", ("calls", "warm", "chat.update"), n=0, missing=0, extra=1)
check("a writer call that names no turn is extra, not dropped", ("calls", "unknown", "chat.postMessage"), n=0, missing=0, extra=1)
check("but not one made outside the window", ("calls", "unknown", "chat.update"), n=None)
check("the same order", ("order", "cold", ""), n=4, differ=0)
check("the stream stopped before text the runner sent first", ("order", "warm", ""), n=3, differ=1)
check("text to the same place (the first offsets of a block may differ)", ("text", "cold", ""), n=1, missing=0, extra=0, differ=0)
check("a block that ends short differs", ("text", "warm", ""), n=1, differ=1)
check("mean text wait over the shared characters", ("ready_lag", "cold", "text"), n=1, missing=0, p50=-30, p95=-30, max=-30)
check("the shared prefix excludes unseen characters", ("ready_lag", "warm", "text"), n=1, missing=0, p50=-500 / 35, max=-500 / 35)
check("a call without text against the k-th of its method", ("ready_lag", "cold", "stream"), n=1, p50=40)
check("status lag", ("ready_lag", "cold", "status"), n=1, p50=40)
check("a stop that came early is a negative lag", ("ready_lag", "warm", "stream"), n=1, p50=-350)
# A turn one side never made is counted once, in `turns`; a call outside a turn and a turn from before the window are
# in no row: every chat.postMessage here is one of those or a one-sided turn's, but the writer's that names no turn.
quiet = [r["start"] for r in rows if r["split"] == "chat.postMessage"] == ["unknown"] and not [k for k in by if k[1] not in ("cold", "warm", "unknown")]
failed += not quiet
print("PASS" if quiet else "FAIL", "nothing else is counted", "" if quiet else rows)
# Where the writer began. Here its first fact is from before the window, so every turn counts. Given a later start,
# a turn it made no call in counts from then on (`tn_runner`, not `tn_other`), and one it did make calls in always.
later = {r["start"]: (r["n"], r["missing"], r["extra"]) for r in endpoint(db, "slack_shadow", WINDOW | {"writer_since": "2026-10-14 12:00:05"}) if r["measure"] == "turns"}
same("a turn from before the writer's start is not missing", later, {"cold": (1, 0, 0), "warm": (2, 1, 0), "unknown": (1, 0, 1)})
# A writer that never says a call: its claim alone is the start, and every turn after it is missing.
silent = [started("tn_a", 1000), runner("tn_a", 1100, "chat.postMessage"), started("tn_b", 20000, seq=1), runner("tn_b", 20100, "chat.postMessage"),
          ev("thread.writer_claimed", 10000, service="gateway", data={"kept": "claimed"})]
same("a claim with no call after it: the turns after it are missing", turns(silent), {"new": (1, 1, 0)})
# Keep the traffic visible even when there is no start to judge it against.
unknown = measures(silent[:4])
same("unknown start is traffic but no verdict", sorted((r["measure"], r["n"], r["missing"], r["extra"]) for r in unknown),
     [("writer_start_unknown", 1, 0, 0)] * 2)
begin = {"writer_since": WINDOW["since"]}
same("a colon does not make an API session a Slack thread", turns([e | {"session_key": "api:foo"} for e in silent[:2]], **begin), {})
same("explicit surface wins over a thread-shaped key", turns([e | {"surface": "api"} for e in silent[:2]], **begin), {})
same("explicit Slack rows need no legacy key", turns([e | {"surface": "slack", "session_key": "cs_1"} for e in silent[:2]], **begin),
     {"warm": (1, 1, 0)})
same("another session's matching runner id supplies no call", turns([silent[0], silent[1] | {"session_key": "T1:C2:3.4"}], **begin), {})
same("a call from another surface in the same thread is not a Slack call", turns([silent[0], silent[1] | {"surface": "api"}], **begin), {})
late = [started("boundary", 59000), runner("boundary", 59100, "chat.startStream"), shadow("boundary", 61000, "chat.startStream")]
same("writer in the next window joins the original turn", turns(late, until="2026-10-14 12:01:00"), {"warm": (1, 0, 0)})
same("no duplicate in the next window", turns(late, since="2026-10-14 12:01:00"), {})
same("no writer fact, the start given: every turn is missing", turns(silent[:4], writer_since="2026-10-14 12:00:00"), {"warm": (1, 1, 0), "new": (1, 1, 0)})
# What main writes: the runner's rows under the session's key, the writer's under the Slack thread's. They meet on the turn's public id.
apart = [e | {"surface": "slack", "session_key": "cs_1"} for e in (started("tn_apart", 1000), runner("tn_apart", 1100, "chat.startStream", "b1", 10))] + [shadow("tn_apart", 1130, "chat.startStream", "b1", 10) | {"surface": "slack"}]
same("runner rows by session, writer rows by thread: one turn, both sides", turns(apart), {"warm": (1, 0, 0)})
same("and its call is compared", sorted((r["measure"], r["split"], r["n"], r["p50"]) for r in measures(apart) if r["measure"] == "ready_lag"),
     [("ready_lag", split, 1, 30) for split in ("first_text", "last_text", "text", "worst_character")])
# Conflicting session evidence must survive as two one-sided turns. A replay or
# redelivery can reuse the message's public id without a new hash collision.
identified = apart[-1] | {"gateway_session_id": "cs_1"}
other = identified | {"gateway_session_id": "cs_2"}
split = {"warm": (1, 1, 0), "unknown": (1, 0, 1)}
same("writer names another session", turns(apart[:2] + [other], **begin), split)
same("session-keyed writer also rejects another session", turns(apart[:2] + [apart[-1] | {"session_key": "cs_2"}], **begin), split)
same("session-keyed writer matches its runner", turns(apart[:2] + [identified | {"session_key": "cs_1"}]), {"warm": (1, 0, 0)})
second = [e | {"session_key": "cs_2", "event_id": "other_" + e["event_id"]} for e in apart[:2]]
same("one writer for two sessions cannot cover both", turns(apart[:2] + second + [identified], **begin), {"warm": (2, 1, 0)})
same("no session on a writer leaves ambiguous calls unmatched", turns(apart + second, **begin), {"warm": (2, 2, 0), "unknown": (1, 0, 1)})
legacy = [e | {"session_key": KEY} for e in apart[:2]]
same("legacy thread key with an identified writer", turns(legacy + [identified]), {"warm": (1, 0, 0)})
same("different legacy thread cannot pair", turns(legacy + [identified | {"session_key": "T1:C2:3.4"}], **begin), split)
same("telemetry redelivery contributes only once", turns(apart + apart), {"warm": (1, 0, 0)})
# Protocol 9: neither runner event needs a surface. The gateway or writer
# names the public turn. Calls then belong by (runner session, local turn).
bare = [e | {"surface": ""} for e in apart[:2]]
sent = ev("dispatch.sent", 900, service="gateway", surface="slack", key="cs_1", dispatch_id="tn_apart")
same("writer marks a surface-free runner turn", turns(bare + [identified]), {"warm": (1, 0, 0)})
same("gateway marks a surface-free runner whose writer is silent", turns(bare + [sent], **begin), {"warm": (1, 1, 0)})
same("legacy Slack ack alone identifies the runner", turns(bare + [sent | {"event_name": "ack.done", "session_key": KEY, "surface": ""}], **begin), {"warm": (1, 1, 0)})
same("marked runner still needs a known writer start", [r["measure"] for r in measures(bare + [sent])], ["writer_start_unknown"])
same("another turn in this session is not enough", turns(bare + [sent | {"dispatch_id": "tn_else"}], **begin), {})
same("explicit non-Slack runner calls stay out", turns([bare[0], bare[1] | {"surface": "api"}, sent], **begin), {})
same("another session cannot supply a bare call", turns([bare[0], bare[1] | {"session_key": "cs_other"}, sent], **begin), {})
same("synthetic gateway evidence is scoped", turns(bare + [sent | {"synthetic": True}], **begin), {})
# A private session's short turn and the two setup writes are not Slack turns.
setup = [runner("", 1050, m, key="cs_1") for m in ("chat.postMessage", "agents.sessions.rename")]
personal = [started("tn_person", 7000, key="cs_person"), runner("tn_person", 7020, "chat.postMessage", key="cs_person")]
same("ignore setup writes and a private turn", measures(bare + [identified] + setup + personal, **begin),
     measures(bare + [identified], **begin))
# A stop can finish the preceding block without reporting its final offset.
def spanning(last=8, leading=True):
    stop = runner("span", 1400, "chat.stopStream", "b2", 8)
    stop["data"] = json.dumps(json.loads(stop["data"]) | {"first_item": "b1", "first_offset": 547})
    calls = [runner("span", 1200, "chat.appendStream", "b1", 547), shadow("span", 1210, "chat.appendStream", "b1", 545)]
    return [started("span", 1000), *(calls if leading else []), stop, shadow("span", 1410, "chat.stopStream", "b2", last)]


def parity(events):
    return {r["split"]: (r["n"], r["missing"], r["extra"], r["differ"]) for r in measures(events) if r["measure"] == "text"}


cut = {"unknown end": (1, 0, 0, 0), "": (1, 0, 0, 0)}
warm = spanning(last=2)
for row in warm[-2:]:
    row["data"] = json.dumps(json.loads(row["data"]) | {"first_item": "b1", "first_offset": 545, "last_offset": 2, "text_chars": 58})
same("a stop spanning 54 units, two newlines and a final two-unit block pairs", parity(warm), cut)
same("different intermediate cuts are not final offsets", parity(spanning()), cut)
same("a block named only by first_item stays visible", parity(spanning(leading=False)), cut)
same("the last block can still differ", parity(spanning(last=7)), cut | {"": (1, 0, 0, 1)})
same("arrival order does not choose the last block", parity(spanning()[::-1]), cut)
# Before the runner measured filtered text, even an identical number was not comparable.
old = apart[1] | {"data": json.dumps({k: v for k, v in json.loads(apart[1]["data"]).items() if k != "offset_unit"})}
mixed = measures([apart[0], old, identified])
same("legacy heard offsets cannot produce shown lag or parity",
     sorted((r["measure"], r["split"], r["n"]) for r in mixed if r["measure"] in ("unmarked_text", "ready_lag", "text")),
     [("text", "not compared", 1), ("unmarked_text", "text", 1)])
old_writer = identified | {"data": json.dumps({k: v for k, v in json.loads(identified["data"]).items() if k != "offset_unit"})}
same("an unmarked writer also excludes the entire turn", [r["n"] for r in measures(apart[:2] + [old_writer]) if r["measure"] == "unmarked_text"], [1])


def timing(cut, other, delay, tail):
    rows = measures([started("timing", 1000),
                     runner("timing", 1100, "chat.appendStream", "b1", cut),
                     shadow("timing", 1100 + delay, "chat.appendStream", "b1", other),
                     runner("timing", 1700, "chat.stopStream", "b1", 600, first=cut),
                     shadow("timing", 1700 + tail, "chat.stopStream", "b1", 600, first=other)])
    return {r["split"] if r["measure"] == "ready_lag" else "worst": round(r["max"], 6)
            for r in rows if r["measure"] in ("ready_lag", "worst_character")}


same("A/A cut jitter delays four characters by a tick", timing(179, 175, 0, 0),
     dict(stream=0, first_text=0, text=4, last_text=0, worst_character=600))
same("a uniform 100 ms delay survives averaging", timing(179, 179, 100, 100),
     dict(stream=100, first_text=100, text=100, last_text=100, worst_character=100))
same("one late final character has its own moment", timing(599, 599, 0, 200),
     dict(stream=200, first_text=0, text=0.333333, last_text=200, worst_character=200))
lost = [started("lost", 1000), runner("lost", 1100, "chat.appendStream", "b1", 100),
        runner("lost", 1200, "chat.stopStream", "b2", 50), shadow("lost", 1100, "chat.appendStream", "b1", 60),
        shadow("lost", 1200, "chat.stopStream", "b1", 100, first=60)]
same("equal earlier block does not hide a lost final block", parity(lost), {"": (2, 0, 0, 1)})
held = [started("held", 1000), runner("held", 1100, "chat.appendStream", "b1", 3),
        shadow("held", 1100, "chat.appendStream", "b1", 3, first=0, chars=2)]
same("a held unit is still owed at the last write", parity(held), {"": (1, 0, 0, 1)})
held.append(runner("held", 1200, "chat.stopStream", "b1", 5, first=3))
same("the next call carries the suffix", parity(held + [shadow("held", 1200, "chat.stopStream", "b1", 5, first=3, chars=3)]),
     {"": (1, 0, 0, 0)})
same("six units across two calls exceed the five given to the fold",
     parity(held + [shadow("held", 1200, "chat.stopStream", "b1", 5, first=3, chars=4)]), {"": (1, 0, 0, 1)})
stall = [started("stall", 1000)]
for i in range(30):
    t = 1100 + 600 * i
    stall.extend([runner("stall", t, "chat.appendStream", "block", i + 1),
                  shadow("stall", t + (5000 if i == 10 else 0), "chat.appendStream", "block", i + 1, first=i)])
same("one of 30 writes stalls for five seconds even when later writes arrive sooner",
     [r["p95"] for r in measures(stall) if r["split"] == "worst_character"], [5000])
# The runner renames a thread when it likes; the writer never does. A turn with runner renames is counted once and owes
# the writer nothing; a rename the writer makes is extra, beside a runner's or alone, and no other method is excused.
titled = [started("tt", 1000), runner("tt", 1100, "chat.startStream", "b1", 10), shadow("tt", 1110, "chat.startStream", "b1", 10),
          runner("tt", 1900, "chat.stopStream"), shadow("tt", 1910, "chat.stopStream")]
RENAME = "agents.sessions.rename"


def named(events):
    rows = measures(events)
    return ({r["split"]: (r["n"], r["missing"], r["extra"]) for r in rows if r["measure"] == "calls" and r["split"] not in ("chat.startStream", "chat.stopStream")},
            [(r["n"], r["differ"]) for r in rows if r["measure"] == "order"],
            [r["split"] for r in rows if r["measure"] == "ready_lag" and r["split"] == "other"])


label = [runner("tt", 1200, "chat.appendStream"), shadow("tt", 1210, "chat.appendStream")]
same("a second label append is owed even across a runner rename",
     named(titled + label + [runner("tt", 1300, RENAME), runner("tt", 1400, "chat.appendStream")])[0],
     {"chat.appendStream": (2, 1, 0), RENAME: (1, 0, 0)})
same("a second append separated by a post is still owed",
     named(titled + label + [runner("tt", 1300, "chat.postMessage"), shadow("tt", 1310, "chat.postMessage"),
                             runner("tt", 1400, "chat.appendStream")])[0]["chat.appendStream"], (2, 1, 0))
same("append order across blocks is strict",
     named(titled + [runner("tt", 1200, "chat.appendStream", "a", 5), runner("tt", 1400, "chat.appendStream", "b", 5),
                     shadow("tt", 1200, "chat.appendStream", "b", 5), shadow("tt", 1400, "chat.appendStream", "a", 5)])[0],
     {"chat.appendStream with text": (2, 2, 2)})

same("two runner renames in a turn count it once, with nothing missing, ordered or timed",
     named(titled + [runner("tt", 1050, RENAME), runner("tt", 1500, RENAME)]), ({RENAME: (1, 0, 0)}, [(2, 0)], []))
same("a rename the writer makes is extra", named(titled + [shadow("tt", 1500, RENAME)]), ({RENAME: (0, 0, 1)}, [(2, 0)], []))
same("a writer's rename is not paired with the runner's", named(titled + [shadow("tt", 1500, RENAME), shadow("tt", 1700, RENAME), runner("tt", 1550, RENAME)]),
     ({RENAME: (1, 0, 2)}, [(2, 0)], []))
same("a turn of the runner's with a rename alone is no turn to cover", turns(titled + [started("tr", 5000), runner("tr", 5100, RENAME)]), {"warm": (1, 0, 0)})
same("another method the writer does not make is still missing",
     named(titled + [runner("tt", 1500, "agents.sessions.setTitle")])[0], {"agents.sessions.setTitle": (1, 1, 0)})

def broken(events):
    return any(r["differ"] for r in measures(events) if r["measure"] in ("text", "order"))


append = "chat.appendStream"
same("a shorter earlier block fails despite a matching final block", broken(titled + [
    runner("tt", 1200, append, "second", 10), shadow("tt", 1210, append, "second", 9),
    runner("tt", 1300, append, "last", 10), shadow("tt", 1310, append, "last", 10)]), True)
same("reordered blocks cannot cancel as two forgiven cuts", broken(titled + [
    runner("tt", 1200, append, "a", 5), runner("tt", 1400, append, "b", 5),
    shadow("tt", 1200, append, "b", 5), shadow("tt", 1400, append, "a", 5)]), True)
same("a duplicate endpoint cannot conceal an extra write", broken(titled + [shadow("tt", 1200, append, "b1", 10)]), True)
same("a gap cannot hide behind an equal endpoint", broken(titled + [
    runner("tt", 1200, append, "b1", 20, first=10), shadow("tt", 1210, append, "b1", 20, first=12)]), True)
same("two extra cuts in one turn exceed the exception", broken(titled + [
    runner("tt", 1200, append, "b1", 40, first=10),
    *[shadow("tt", 1200 + n, append, "b1", n, first=n-10) for n in (20, 30, 40)]]), True)
edits = measures([started("ed", 1000), runner("ed", 1100, "chat.update"), shadow("ed", 1101, "chat.update"),
                  runner("ed", 1200, "chat.update", "b", 10), shadow("ed", 1215, "chat.update", "b", 10)])
same("card and reply edits are timed separately", {r["split"]: r["p95"] for r in edits if r["split"] in ("edit", "text_edit")},
     {"edit": 1, "text_edit": 15})
print(f"{failed} FAILED" if failed else "all passed")
sys.exit(1 if failed else 0)
