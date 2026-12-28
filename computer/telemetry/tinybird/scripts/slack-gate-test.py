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


def turn(t, tn, seq, writer=None):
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
                                               first_item="b1", first_offset=0, last_item="b1", last_offset=40), turn_id=rid, duration_ms=200),
        ev("turn.ended", t + 4000, turn_id=rid, outcome="completed"),
        ev("surface.call", t + 4150, data=dict(method="chat.stopStream", status="ok", requested_at=BASE + t + 4050), turn_id=rid, duration_ms=100),
        ev("turn.closed", t + 4200, turn_id=rid),
    ]
    for lag, at, method, text in zip(writer or (), (3000, 4050), ("chat.startStream", "chat.stopStream"), (True, False)):
        if lag is not None:
            where = dict(first_item="b1", first_offset=0, last_item="b1", last_offset=40, text_chars=40) if text else {}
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


good = file(turn(0, "tn_new", 1, (-20, 30)) + turn(60000, "tn_warm", 2, (-20, 30)))
late = file(turn(0, "tn_new", 1, (-20, 30)) + turn(60000, "tn_warm", 2, (50, None)))
none = file(turn(0, "tn_new", 1))

code, text = run(f"ahead={good}")
check("the felt moments in 4.8's order, one row per start", [line.split(" | ")[0].strip("| ") for line in text.splitlines() if "`, `" in line or line.startswith("| Sent") or line.startswith("| Turn") or line.startswith("| Oldest") or line.startswith("| File") or line.startswith("| Card")]
      == [f"{label}, `{m}`" for m, label in slack_gate.FELT], text)
check("a moment's numbers are the pipe's", "| Sent → first text, `send_to_first_text` | new | 1 | 3,200 | 3,200 | 3,200 |  |  |  |" in text and "|  | warm | 1 | 3,200 | 3,200 | 3,200 |  |  |  |" in text, text)
check("a moment nobody had is a row with no samples", "| File asked for → shown, `file_shown` |  | 0 |" in text and "| Card asked for → shown, `card_shown` |  | 0 |" in text, text)
check("the writer ahead with the text is no rise", "| `text` | first text, text lag | warm | 1 | -20 | -20 | -20 |  |  |" in text, text)
check("the writer later with the stop is a rise, and the cohort fails", code == 1 and "| `stream` | first text, reply final | new | 1 | +30 | +30 | +30 |  | p50 +30, p95 +30 |" in text
      and "**ahead: 2 turns compared, 2 `ready_lag` rows rise, 0 parity rows differ.**" in text, text)

code, text = run(f"late={late}", f"ahead={good}@2026-10-14 12:00:30/2026-10-14 13:00:00")
check("a call the writer did not make is a parity row", "| `calls` | warm | chat.stopStream | 1 | 1 |  |  |" in text and "**late: 2 turns compared, 2 `ready_lag` rows rise, 1 parity rows differ.**" in text, text)
check("a cohort's own window", "**ahead: 1 turns compared, 1 `ready_lag` rows rise, 0 parity rows differ.**" in text and "2026-10-14 12:00:30 to 2026-10-14 13:00:00 UTC" in text, text)

code, text = run(f"quiet={none}")
check("no writer: the old writer's moments, and nothing to judge", code == 1 and "| Turn start → first text, `start_to_first_text` | new | 1 | 2,200 |" in text
      and "| `turns` |  |  | 0 |" in text and "**quiet: no turn with calls on both sides: nothing to judge.**" in text, text)
code, text = run("--param", "writer_since=2026-10-14 00:00:00", f"quiet={none}")
check("a pipe parameter reaches the pipe: the turn is the writer's to miss", "| `turns` | new |  | 1 | 1 |  |  |" in text and "`writer_since=2026-10-14 00:00:00`" in text, text)

for pipe in ("slack_chain", "slack_shadow"):
    q = slack_gate.cte(pipe, {"since": "2026-10-14 00:00:00", "until": "2026-10-15 00:00:00"})
    names = [name for name, _ in nodes(ROOT / "endpoints" / f"{pipe}.pipe")]
    check(f"production gets {pipe}'s own nodes, in order, as one query", q.startswith(f"WITH {names[0]} AS (") and all(f"{name} AS (" in q for name in names[:-1]) and "{{" not in q and "{%" not in q, q[:300])

sys.exit(1 if failed else 0)
