"""Check of `slack_gate.py` (design 029 4.8's gate table) over synthetic facts: a thread with a new and a warm turn
where the writer asks 20 ms before the runner with the text and 30 ms after it to stop, a second file where the writer
is 50 ms late with the text and makes no stop, and one with no writer at all. Also that production gets the pipes'
own nodes as one query. Needs chdb and tornado.

  python -I slack-gate-test.py
"""
import contextlib
import io
import json
import pathlib
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import slack_gate  # noqa: E402
from turns_local import ROOT, nodes  # noqa: E402

KEY = "T1:C1:1.2"
BASE = 1791979200000  # 2026-10-14 12:00:00 UTC
WINDOW = ["--since", "2026-10-14 00:00:00", "--until", "2026-10-15 00:00:00"]
n = 0
failed = 0


def ev(name, ms, service="runner", data=None, **kw):
    global n
    n += 1
    s, milli = divmod(ms, 1000)
    return {"schema_version": 1, "event_id": f"e{n}", "event_name": name, "occurred_at": f"2026-10-14 12:{s // 60:02d}:{s % 60:02d}.{milli:03d}",
            "service_name": service, "turn_id": "", "session_key": KEY, "synthetic": False, "data": json.dumps(data or {}), **kw}


def turn(t, tn, seq, writer=None, more=False):
    """A message Slack sent at `t`: acknowledged at +600, started at +1000, text asked for at +3000 and shown at +3200,
    ended at +4000, stopped at +4050 and confirmed at +4150. `writer`: its lag with the text and with the stop (None: no call)."""
    rid = f"r_{tn}"
    out = [
        ev("ack.done", t + 600, "gateway", dict(slack_sent_at=BASE + t, received_at=BASE + t + 300, requested_at=BASE + t + 500, call_ms=100, by="person"), dispatch_id=tn, duration_ms=600, outcome="completed"),
        ev("dispatch.sent", t + 700, "gateway", dict(method="turns.send", wait_ms=100), dispatch_id=tn),
        ev("delivery.received", t + 900, data=dict(public_turn_id=tn)),
        ev("prompt.pushed", t + 950, data=dict(public_turn_id=tn, steer=False, by="person")),
        ev("turn.started", t + 1000, data=dict(public_turn_id=tn, turn_seq=seq), turn_id=rid),
        ev("input.delivered", t + 1200, data=dict(public_turn_id=tn), turn_id=rid),
        ev("surface.call", t + 3200, data=dict(method="chat.startStream", status="ok", requested_at=BASE + t + 3000, first_text_at=BASE + t + 2800, released_at=BASE + t + 2900,
                                               offset_unit="shown", first_item="b1", first_offset=0, last_item="b1", last_offset=40), turn_id=rid, duration_ms=200),
        ev("turn.ended", t + 4000, turn_id=rid, outcome="completed"),
        ev("surface.call", t + 4150, data=dict(method="chat.stopStream", status="ok", requested_at=BASE + t + 4050), turn_id=rid, duration_ms=100),
        ev("turn.closed", t + 4200, turn_id=rid),
    ]
    if more:  # a file asked for at +1500 and shown at +2100, a card asked for at +2200 and shown at +2400; the writer 10 ms ahead with both
        out += [
            ev("file.posted", t + 2100, data=dict(bytes=2000000, called_at=BASE + t + 1500, slack_shown_at=BASE + t + 2100, store_ready_at=BASE + t + 1600), turn_id=rid, duration_ms=600),
            ev("surface.call", t + 2100, data=dict(method="files.completeUploadExternal", status="ok", requested_at=BASE + t + 1900), turn_id=rid, duration_ms=200),
            ev("card.posted", t + 2400, data=dict(called_at=BASE + t + 2200), turn_id=rid),
            ev("surface.call", t + 2400, data=dict(method="chat.postMessage", status="ok", requested_at=BASE + t + 2250), turn_id=rid, duration_ms=150),
            ev("shadow.call", t + 1890, "gateway", dict(method="files.completeUploadExternal", requested_at=BASE + t + 1890, generation=0, public_turn_id=tn)),
            ev("shadow.call", t + 2240, "gateway", dict(method="chat.postMessage", requested_at=BASE + t + 2240, generation=0, public_turn_id=tn)),
        ]
    for lag, at, method, text in zip(writer or (), (3000, 4050), ("chat.startStream", "chat.stopStream"), (True, False)):
        if lag is not None:
            where = dict(offset_unit="shown", first_item="b1", first_offset=0, last_item="b1", last_offset=40, text_chars=40) if text else {}
            out.append(ev("shadow.call", t + at + lag, "gateway", dict(method=method, requested_at=BASE + t + at + lag, generation=0, public_turn_id=tn, **where)))
    return out


def run(*args):
    with contextlib.redirect_stdout(io.StringIO()) as out:
        code = slack_gate.main([*WINDOW, *args])
    return code, out.getvalue()


def file(events):
    with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as g:
        g.write("\n".join(json.dumps(e) for e in events))
    return g.name


def check(name, ok, got=""):
    global failed
    print(("ok   " if ok else "FAIL ") + name)
    if not ok:
        failed += 1
        print(got)


def turns(k, writer=None, more=False, name="tn"):
    """`k` messages a minute apart in one thread: the first finds a new runner, the rest a warm one."""
    return [e for i in range(k) for e in turn(i * 60000, f"{name}{i}", i + 1, writer, more)]


# The A/A reader must admit exactly the marked turns even when the runner
# has no surface and the same session also has unrelated traffic.
bare = [e | {"session_key": "cs_1"} for e in turn(0, "tn_bare", 1, (10, 20)) if e["service_name"] == "runner"]
bare += [e | {"session_key": "cs_1"} for e in turn(5000, "tn_other", 2) if e["service_name"] == "runner"]
for marker in ("dispatch.sent", "shadow.call"):
    evidence = ev(marker, 500, "gateway", dict(public_turn_id="tn_bare") if marker == "shadow.call" else {},
                  surface="slack", dispatch_id="tn_bare" if marker == "dispatch.sent" else "", session_key="cs_1")
    _, admitted, calls = slack_gate.facts(file(bare + [evidence]), WINDOW[1], WINDOW[3], {})
    check(f"A/A accepts only the turn marked by {marker}", [e["turn_id"] for e in admitted] == ["r_tn_bare"]
          and list(calls) == [("cs_1", "r_tn_bare")] and len(next(iter(calls.values()))) == 2)

cuts, off = slack_gate.parity([dict(measure="text", start="warm", split="not compared", n=3, missing=0, extra=0, differ=0)])
check("intermediate blocks get an explicit count", off == 0 and any("3 blocks not compared" in line for line in cuts), cuts)

good = file(turns(20, (-20, 30)))
late = file(turns(19, (-20, 30)) + turn(19 * 60000, "tn19", 20, (50, None)))
none = file(turn(0, "tn_new", 1))
full = file(turns(20, (-20, -5), more=True))

code, text = run(f"ahead={good}")
check("the felt moments in 4.8's order, one row per start", [line.split(" | ")[0].strip("| ") for line in text.split("### Evidence")[0].splitlines() if any(f"`{m}`" in line.split(" | ")[0] for m, _ in slack_gate.FELT)]
      == [f"{label}, `{m}`" for m, label in slack_gate.FELT], text)
check("a moment's numbers are the pipe's", "| Sent → first text, `send_to_first_text` | new | 1 | 3,200 | 3,200 | 3,200 |  |  |  |" in text and "|  | warm | 19 | 3,200 | 3,200 | 3,200 |  |  |  |" in text, text)
check("a moment nobody had is a row with no samples", "| File asked for → shown, `file_shown` |  | 0 |" in text and "| Card asked for → shown, `card_shown` |  | 0 |" in text, text)
check("the writer ahead with the text is no rise", "| `text` | mean wait per character | warm | 19 | -20 | -20 | -20 |  |  |  |" in text, text)
check("the writer later with the stop is a rise, and the cohort fails", code == 1 and "| `stream` | reply final | new | 1 | +30 | +30 | +30 |  |  | p50 +30 over +15, p95 +30 over +15 |" in text
      and "**ahead: fail: 20 turns compared, 2 `ready_lag` rows rise, 0 parity rows differ.**" in text, text)

near = file(turns(20, (12, 15)))
code, text = run(f"near={near}")
check("up to 15 ms more on first text, the stream and the close is no rise, and needs no A/A run", "**near: pass: 20 turns compared, 0 `ready_lag` rows rise" in text
      and "| `stream` | reply final | new | 1 | +15 | +15 | +15 |  |  |  |" in text and "| `first_text` | first text | warm | 19 | +12 | +12 | +12 |  |  |  |" in text, text)
code, text = run(f"over={file(turns(20, (12, 16)))}")
check("16 ms more on the close is a rise", "| `stream` | reply final | new | 1 | +16 | +16 | +16 |  |  | p50 +16 over +15, p95 +16 over +15 |" in text and "**over: fail:" in text, text)
check("the working status has no allowance", slack_gate.lag([dict(measure="ready_lag", split="status", start="warm", n=20, p50=1, p95=1, max=1, missing=0)], [])[1] == ["status"]
      and slack_gate.lag([dict(measure="ready_lag", split=k, start="warm", n=20, p50=1, p95=1, max=1, missing=0) for k in ("edit", "other")], [])[1] == ["edit", "other"])

def noisy(split, n):
    return dict(measure="ready_lag", split=split, start="warm", n=20, p50=n, p95=n, max=n, missing=0)


for split in ("text_edit", "worst_character", "last_text", "first_text", "stream", "text"):
    noise = [[noisy(split, 20)], [noisy(split, 23)]]
    check(f"{split} allows exactly 15 without A/A", not slack_gate.lag([noisy(split, 15)], [])[1]
          and slack_gate.lag([noisy(split, 16)], [])[1] == [split])
    check(f"{split} uses the higher bar, never the sum", not slack_gate.lag([noisy(split, 20)], noise)[1]
          and slack_gate.lag([noisy(split, 21)], noise)[1] == [split])

code, text = run(f"late={late}", f"ahead={good}@2026-10-14 12:00:30/2026-10-14 13:00:00")
check("a call the writer did not make is a parity row, and a hold: its lag is not known", "| `calls` | warm | chat.stopStream | 19 | 1 |  |  |" in text
      and "**late: hold: `ready_lag` is not known for 1 runner calls. 20 turns compared, 6 `ready_lag` rows rise, 1 parity rows differ.**" in text, text)
check("a cohort's own window, and fewer than 20 turns is a hold with how many", code == 1 and "2026-10-14 12:00:30 to 2026-10-14 13:00:00 UTC" in text
      and "**ahead: hold: 19 turns with calls on both sides, fewer than 20. 19 turns compared, 1 `ready_lag` rows rise, 0 parity rows differ.**" in text, text)

code, text = run(f"quiet={none}")
check("no writer: the old writer's moments, and nothing to judge", code == 1 and "| Turn start → first text, `start_to_first_text` | new | 1 | 2,200 |" in text
      and "| `turns` |  |  | 0 |" in text and "**quiet: hold: writer_start_unknown for 1 turns" in text, text)
code, text = run("--param", "writer_since=2026-10-14 00:00:00", f"quiet={none}")
check("a pipe parameter reaches the pipe: the turn is the writer's to miss", "| `turns` | new |  | 1 | 1 |  |  |" in text and "`writer_since=2026-10-14 00:00:00`" in text, text)

# The gate passes only with every felt moment seen on both sides, in some cohort.
code, text = run(f"all={full}")
check("every moment seen, enough turns, no rise, nothing unalike: the one way to pass", code == 0 and "worst single-character wait" in text and "**all: pass: 20 turns compared, 0 `ready_lag` rows rise, 0 parity rows differ.**" in text
      and "| File asked for → shown, `file_shown` | `file` | 20 |  | not compared: the runner uploads, the shadow does not |" in text
      and "| Sent → the model has it, `send_to_input` | no writer call | 20 |  | not compared: no writer call ends it, so it does not depend on the writer |" in text and "**Every felt moment has samples, and each one a writer call ends has them on both sides.**" in text, text)
ahead = file(turns(20, (-20, -5)))
tie = turns(20, (-20, -5), more=True)
call = next(e for e in tie if e["event_name"] == "surface.call" and "chat.startStream" in e["data"])
tie.append(call | {"event_id": "tie", "data": json.dumps(json.loads(call["data"]) | {"last_item": "b2"})})
code, text = run(f"tie={file(tie)}")
check("an ambiguous final block holds", code == 1 and "hold: 2 blocks have no unambiguous end" in text, text)
lines, rises, _ = slack_gate.lag([dict(measure="ready_lag", split="worst_character", start="warm", n=1,
                                      p50=5000, p95=5000, max=5000, missing=0)], [])
check("a stalled character fails its own timing bar", rises == ["worst_character"] and "+5,000" in str(lines), lines)

code, text = run(f"plain={ahead}")
check("a passing cohort does not pass the gate over a moment nobody saw", code == 1 and "**plain: pass: 20 turns" in text
      and "| File asked for → shown, `file_shown` | `file` | 0 |  | **evidence gap**: no sample under the runner's writer |" in text
      and "**2 of 9 felt moments have an evidence gap: the gate is not passed.**" in text, text)
code, text = run(f"plain={ahead}", f"all={full}@2026-10-14 12:00:00/2026-10-14 12:01:00")
check("a moment is seen where any cohort saw it; that cohort still holds on one turn", code == 1 and "**Every felt moment has samples, and each one a writer call ends has them on both sides.**" in text and "**all: hold: 1 turns with calls on both sides, fewer than 20." in text, text)
unsent = file([e for e in turns(20, (-20, -5), more=True) if e["event_name"] != "ack.done"])
code, text = run(f"unsent={unsent}")
check("no time from Slack for any message: every row from Slack's time is an evidence gap", code == 1 and "**unsent: pass:" in text and text.count("**evidence gap**: no sample under the runner's writer |") == 4 and "`send_to_input` | no writer call | 0 |  | **evidence gap**" in text, text)
stray = file(turns(20, (-20, -5)) + [ev("shadow.call", 30000, "gateway", dict(method="chat.postMessage", requested_at=BASE + 30000, generation=0, public_turn_id="tn_nobody"))])
code, text = run(f"stray={stray}")
check("a writer call for a turn nobody started is a hold", code == 1 and "**stray: hold: writer calls for a turn whose start is unknown (the `unknown` rows). 20 turns compared" in text, text)

# A/A: a second run of the same replay whose runner asked 40 ms later for the stop and 5 ms later with the text.
def second(events, text=5, stop=40):
    out = []
    for e in events:
        d = json.loads(e["data"])
        if e["event_name"] == "surface.call":
            late = text if d["method"] == "chat.startStream" else stop
            d = d | {"requested_at": d["requested_at"] + late} | ({"last_item": "other-id", "first_item": "other-id"} if d.get("last_item") else {})
        out.append(e | {"data": json.dumps(d)})
    return out


legacy = file([e | {"data": json.dumps({k: v for k, v in json.loads(e["data"]).items() if k != "offset_unit"})}
               for e in turns(20, (-20, -5), more=True)])
code, text = run(f"legacy={legacy}")
check("a legacy cohort holds rather than pairing unlike offsets", code == 1 and "20 turns lack shown offsets" in text, text)
code, text = run(f"all={full}", "--aa", f"all={legacy}")
check("a legacy replay cannot excuse a rise", code == 1 and "A/A mismatch: runner text uses heard offsets" in text, text)

again = file(second(turns(20, name="tm")))
code, text = run(f"ahead={good}", "--aa", f"ahead={again}")
check("a single +40 A/A explains +30 provisionally, so the cohort holds", "| `stream` | reply final | new | 1 | +30 | +30 | +30 |  | +40 / +40 (n 1) |  |" in text
      and "| `text` | mean wait per character | warm | 19 | -20 | -20 | -20 |  | +5 / +5 (n 19) |  |" in text
      and "A/A over 20 turns" in text and "**ahead: hold: positive lag within one A/A bar" in text, text)
tight = file(second(turns(20, name="tm"), stop=10))
code, text = run(f"ahead={good}", "--aa", f"ahead={tight}")
check("above its A/A row and what 4.8 allows is a rise, and says over what", code == 1 and "| +10 / +10 (n 1) | p50 +30 over +15, p95 +30 over +15 |" in text and "**ahead: fail:" in text, text)
early = file(second(turns(20, name="tm"), stop=-15))
code, text = run(f"ahead={good}", "--aa", f"ahead={early}")
check("an A/A row below zero does not lower the bar under what 4.8 allows", code == 1 and "| -15 / -15 (n 1) | p50 +30 over +15, p95 +30 over +15 |" in text, text)

# A/A must not silently align a shortened or reordered replay with the wrong turn.
slow = file(turns(20, (-20, 30), more=True))
repeat = second(turns(20, more=True, name="tm"))
# Session titles change independently of reply timing. A second rename in a turn still counts one turn.
def renames(prefix):
    return [ev("surface.call", at, data=dict(method="agents.sessions.rename", status="ok", requested_at=BASE + at),
               turn_id=f"r_{prefix}1") for at in (62000, 62800)]


named = file(turns(20, (-20, -5), more=True) + renames("tn"))
code, text = run(f"titles={named}", "--aa", f"titles={file(repeat)}")
check("a rename on the first run counts the turn once without a missing writer call", code == 0
      and "| `calls` | warm | agents.sessions.rename | 1 |  |  |  |" in text and "A/A over 20 turns" in text, text)
code, text = run(f"titles={full}", "--aa", f"titles={file(repeat + renames('tm'))}")
check("a rename on the second run does not change call shape", code == 0 and "A/A over 20 turns" in text, text)

for fault, events in [
    ("dropped turn", [e for e in repeat if e["turn_id"] != "r_tm3"]),
    ("dropped block", [e for e in repeat if not (e["turn_id"] == "r_tm3" and "chat.startStream" in e["data"])]),
    ("shifted sequence", [e | {"data": json.dumps(json.loads(e["data"]) | {"turn_seq": 99})}
                          if e["event_name"] == "turn.started" and e["turn_id"] == "r_tm3" else e for e in repeat]),
]:
    code, text = run(f"replay={slow}", "--aa", f"replay={file(events)}")
    check(f"A/A holds on {fault}", code == 1 and "hold:" in text and "A/A" in text, text)

def cut(events, at):
    """Turn 3's text in two writes, the first cut at `at`; the last ends where it did."""
    out = []
    for e in events:
        d = json.loads(e["data"])
        if e["event_name"] == "surface.call" and e["turn_id"] == "r_tm3" and d["method"] == "chat.startStream":
            rest = d | {"method": "chat.appendStream", "requested_at": d["requested_at"] + 100, "first_offset": at}
            out += [e | {"data": json.dumps(d | {"last_offset": at})}, e | {"event_id": e["event_id"] + "-rest", "data": json.dumps(rest)}]
        else:
            out.append(e)
    return out


halves = file(cut(turns(20, (-20, 30), more=True, name="tm"), 17))
code, text = run(f"replay={halves}", "--aa", f"replay={file(cut(repeat, 21))}")
check("A/A does not hold on a write cut at another place: the clock cuts it", "A/A mismatch" not in text and "A/A calls did not pair" not in text and "A/A over 20 turns" in text, text)
def again(events):
    out = []
    for event in events:
        out.append(event)
        data = json.loads(event["data"])
        if data.get("method") == "chat.appendStream":
            out.append(event | {"event_id": event["event_id"] + "-extra",
                                "data": json.dumps(data | {"requested_at": data["requested_at"] + 50})})
    return out


code, text = run(f"replay={halves}", "--aa", f"replay={file(again(cut(repeat, 21)))}")
check("A/A rejects a duplicate append within a block", code == 1 and "A/A calls did not pair" in text, text)
def labels(events, count):
    return events + [ev("surface.call", 183200 + i, data=dict(method="chat.appendStream", status="ok",
                         requested_at=BASE + 183200 + i), turn_id="r_tm3") for i in range(count)]


for title, left, right in [
    ("missing label", labels(turns(20, (-20, -5), name="tm"), 2), labels(repeat, 1)),
    ("shared block order", cut(turns(20, (-20, -5), name="tm"), 17), cut(repeat, 17)),
]:
    if title == "shared block order":
        for side, names in ((left, ["a", "b"]), (right, ["b", "a"])):
            for e in side:
                d = json.loads(e["data"])
                if e["turn_id"] == "r_tm3" and d.get("last_item"):
                    item = names.pop(0)
                    e["data"] = json.dumps(d | dict(first_item=item, last_item=item, first_offset=0))
    code, text = run(f"replay={file(left)}", "--aa", f"replay={file(right)}")
    check(f"A/A rejects {title}", code == 1 and "A/A mismatch" in text, text)


short = [e | {"data": json.dumps(json.loads(e["data"]) | {"last_offset": 37})} if e["turn_id"] == "r_tm3" and "chat.startStream" in e["data"] else e for e in repeat]
code, text = run(f"replay={slow}", "--aa", f"replay={file(short)}")
check("A/A holds on a text that ends short", code == 1 and "A/A calls did not pair completely" in text, text)
code, text = run(f"replay={halves}", "--aa", f"replay={file(repeat)}")
check("A/A does not hold on one write fewer where its neighbour has the text", "A/A mismatch" not in text and "A/A calls did not pair" not in text and "A/A over 20 turns" in text, text)


def tail(events, by, to=40):
    """Turn 3's text ends in the stop (`by` "stop"), in an append before it ("append"), or nowhere ("none"): the start has it up to 17."""
    out = []
    for e in events:
        d = json.loads(e["data"])
        if e["event_name"] == "surface.call" and e["turn_id"] == "r_tm3" and d["method"] == "chat.startStream":
            rest = d | {"method": "chat.appendStream", "requested_at": d["requested_at"] + 100, "first_offset": 17, "last_offset": to}
            out += [e | {"data": json.dumps(d | {"last_offset": 17})}] + ([e | {"event_id": e["event_id"] + "-rest", "data": json.dumps(rest)}] if by == "append" else [])
        elif e["event_name"] == "surface.call" and e["turn_id"] == "r_tm3" and d["method"] == "chat.stopStream" and by == "stop":
            out.append(e | {"data": json.dumps(d | dict(offset_unit="shown", first_item=BLOCK(events), first_offset=17, last_item=BLOCK(events), last_offset=to))})
        else:
            out.append(e)
    return out


def BLOCK(events):
    return next(d["last_item"] for d in (json.loads(e["data"]) for e in events) if d.get("last_item"))


stopped = file(tail(turns(20, (-20, 30), more=True, name="tm"), "stop"))
code, text = run(f"replay={stopped}", "--aa", f"replay={file(tail(repeat, 'append'))}")
check("A/A does not hold on one append fewer where the stop has its text", "A/A mismatch" not in text and "A/A calls did not pair" not in text and "A/A over 20 turns" in text, text)
code, text = run(f"replay={stopped}", "--aa", f"replay={file(tail(repeat, 'none'))}")
check("A/A holds on one append fewer where no call has its text", code == 1 and "A/A calls did not pair completely" in text, text)
code, text = run(f"replay={stopped}", "--aa", f"replay={file(tail(repeat, 'stop', 37))}")
check("A/A holds on a stop that has less of the text", code == 1 and "A/A calls did not pair completely" in text, text)
code, text = run(f"unknown={none}")
check("the unknown writer start is visible", code == 1 and "writer_start_unknown" in text and "hold:" in text, text)
code, text = run(f"noisy={slow}", "--aa", f"noisy={file(repeat)}")
check("a single slow baseline cannot clear a positive delay", code == 1 and "hold:" in text, text)

repeat1 = file(repeat)
repeat2 = file(second(turns(20, more=True, name="other"), stop=35))
code, text = run(f"slow={slow}", "--aa", f"slow={repeat1}", "--aa", f"slow={repeat2}")
check("a distinct replay corroborates the allowance", code == 0 and "+40 / +40 (n 19), +35 / +35 (n 19)" in text, text)
code, text = run(f"slow={slow}", "--aa", f"slow={repeat1}", "--aa", f"slow={repeat1}")
check("repeating one file is not independent evidence", code == 1 and "same turn events" in text, text)
strict = file(second(turns(20, more=True, name="strict"), stop=10))
code, text = run(f"slow={slow}", "--aa", f"slow={repeat1}", "--aa", f"slow={strict}")
check("one noisy run cannot override a stricter repeat", code == 1 and "p95 +30 over +15" in text, text)

# The old ack row lacked both the public id and the send timestamp. Its duration still measures status.
old_ack = file([e | {"dispatch_id": "", "data": json.dumps({"by": "person"})} if e["event_name"] == "ack.done" else e
                for e in turns(20, (-20, -5), more=True)])
code, text = run(f"legacy={old_ack}")
check("legacy acknowledgments measure status alone", code == 1 and "3 of 9 felt moments" in text
      and "`send_to_status` | no writer call | 20 |" in text
      and all(any(f"`{moment}`" in line and "**evidence gap**" in line for line in text.splitlines()) for moment in ("send_to_input", "send_to_first_text", "send_to_final")), text)
empty = file([])
code, text = run(f"empty={empty}")
check("an empty file cannot pass", code == 1 and "hold:" in text and "9 of 9 felt moments" in text, text)

# A file is not compared: in shadow the writer uploads nothing, so its `file` call is another moment than the runner's.
def shifted(events, by):
    out = []
    for e in events:
        d = json.loads(e["data"])
        if e["event_name"] == "shadow.call" and d["method"] == "files.completeUploadExternal":
            e = ev("shadow.call", int(e["occurred_at"][14:16]) * 60000 + int(e["occurred_at"][17:19]) * 1000 + int(e["occurred_at"][20:]) + by, "gateway", d | {"requested_at": d["requested_at"] + by})
        out.append(e)
    return out


slow_file = file(shifted(turns(20, (-20, -5), more=True), 100))
code, text = run(f"files={slow_file}")
check("the writer later with a file neither rises nor holds: the row says it is not compared", code == 0 and "| `file` | file shown | warm | 19 | +90 | +90 | +90 |  |  | not compared: the runner uploads, the shadow does not |" in text
      and "**files: pass: 20 turns compared, 0 `ready_lag` rows rise" in text, text)
no_file = file([e for e in turns(20, (-20, -5), more=True) if not (e["event_name"] == "shadow.call" and "files." in e["data"])])
code, text = run(f"files={no_file}")
check("a file call the writer did not make is a parity row, not a lag nobody knows", "`ready_lag` is not known" not in text and "| `calls` | warm | files.completeUploadExternal | 19 | 19 |  |  |" in text, text)

# A replay says how many turns it sent: a turn nobody answered is not in the rows, so only the count shows it.
code, text = run("--turns", "all=20", f"all={full}")
check("the turns sent are the turns compared: no hold", code == 0 and "worst single-character wait" in text and "**all: pass: 20 turns compared" in text, text)
code, text = run("--turns", "all=21", f"all={full}")
check("one turn sent and not compared is a hold, though 20 are enough", code == 1 and "**all: hold: 21 turns sent, 20 with calls on both sides. 20 turns compared" in text, text)

# A replay with no network between host and platform can fail the writer, not pass the gate.
# Invalid flags must not silently turn a lower bound or a dropped turn into a pass.
for args in [("--lower-bound", ""), ("--lower-bound", "  "), ("--turns", "all=21", "--turns", "all=20"),
             ("--turns", "all=-1"), ("--turns", "all=oops")]:
    with contextlib.redirect_stderr(io.StringIO()):
        try:
            code, _ = run(*args, f"all={full}")
        except SystemExit as error:
            code = error.code
        except ValueError:
            code = None
    check(f"reject invalid gate flags {args}", code == 2)

code, text = run("--lower-bound", "no network between host and platform", f"all={full}")
check("a lower bound never passes: its heading says why, and a cohort without a rise says so", code == 1 and text.startswith("## Lower bound, no network between host and platform")
      and "**all: no rise (lower bound): 20 turns compared" in text and "**Lower bound, no network between host and platform: the gate is not passed by these rows.**" in text, text)
code, text = run("--lower-bound", "no network between host and platform", f"ahead={good}")
check("a lower bound still fails the writer on a rise", code == 1 and "**ahead: fail:" in text, text)

for pipe in ("slack_chain", "slack_shadow"):
    q = slack_gate.cte(pipe, {"since": "2026-10-14 00:00:00", "until": "2026-10-15 00:00:00"})
    names = [name for name, _ in nodes(ROOT / "endpoints" / f"{pipe}.pipe")]
    check(f"production gets {pipe}'s own nodes, in order, as one query", q.startswith(f"WITH {names[0]} AS (") and all(f"{name} AS (" in q for name in names[:-1]) and "{{" not in q and "{%" not in q, q[:300])

sys.exit(1 if failed else 0)
