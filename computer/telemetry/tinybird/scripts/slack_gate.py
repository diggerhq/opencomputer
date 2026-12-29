"""The gate table of design 029 4.8, per cohort: what a person in Slack waits for under the runner's writer
(`slack_chain`), and the platform's thread writer beside it (`slack_shadow`). Both are the repository's pipes, read
from `endpoints/` at run time and run as they are; this file holds no query of its own, only the table's layout.

A cohort is a name and where its facts are: an events file (NDJSON rows of `calvin_events`, as a replay's telemetry
sink writes them; needs chdb and tornado) or `production` (Tinybird's SQL API, read only, with TINYBIRD_READ_TOKEN;
the pipes' nodes go as one query, so a pipe need not be deployed). Replayed and production turns land in the same rows.

  python -I slack_gate.py --since '2026-12-28 00:00:00' --until '2026-12-29 00:00:00' \\
      warm=warm.ndjson files=files.ndjson production=production
  python -I slack_gate.py … --param writer_since='2026-12-27 23:00:00' production=production
  python -I slack_gate.py … 'cold=run.ndjson@2026-12-28 10:00:00/2026-12-28 10:30:00'     # its own window

The bar (029 4.8, S7): no p50 or p95 rise for any felt moment. The writer sends nothing in shadow, so its side of a
moment is `ready_lag`: when it would have asked Slack, minus when the runner did, by the kind of call that ends the
moment. For text, each turn contributes its mean added wait across shared UTF-16 positions, plus separate first
and last text times. The worst individual delay has its own A/A bar. Unmarked text holds the cohort.
From two machines the lag carries their clocks' error (a replay on one machine has one clock). What shadow
cannot show is in the pipes' descriptions and stays a gap here: a row with no samples is printed, never left out.

What counts as a rise is the measurement's own noise, not a typed tolerance: the runner's writer against itself.
`--aa NAME=SOURCE[@SINCE/UNTIL]` names a second run of the same replay for a cohort. Its runner calls are put beside
the first run's as if a writer had made them (turn by turn in order, each call at its own distance from its turn's
start), and `slack_shadow` reads that like any shadow: the `ready_lag` it gives is the A/A row. A cohort's `ready_lag`
rises above the larger of zero and its A/A percentile. A positive delay inside the bar holds until another
independent run confirms it. Supply --aa twice for the same name. The lower allowance applies. A mismatch
in turn counts, turn sequence, block counts or call shape holds the cohort.

Two things are not a rise or a mismatch by 4.8's own rule (2026-12-29). Up to 15 ms more at p50 and p95 on first
text, the stream and the close (`first_text`; `text`, `worst_character`; `last_text`, `stream`) needs no A/A run to
allow it, and where the A/A percentile is larger that is the bar, not the two added. The working status, a card and
an edit have no such allowance. And one write fewer in a turn is the same shape where the text it would have carried
is in the write beside it or in the stop: the comparison is of where each block of text ends and in what order the
blocks and the other calls come, not of how many appends cut it. Text that no call carries is still a hold. Beside
the writer the same holds: a `calls` row of `chat.appendStream with text` with a write missing or extra is no parity
difference where every `text` row is clean and neither `stream` nor `last_text` rises; an append with no text is.

  python -I slack_gate.py … warm=run1.ndjson --aa warm=run2.ndjson --aa warm=run3.ndjson

A cohort passes, fails or holds, and only all passing with no evidence gap exits zero. `hold` is said with its reason
where there is too little to judge by: fewer than 20 turns with calls on both sides, a writer call for a turn whose
start is unknown, or a runner call the writer's lag is not known for. After the cohorts comes the evidence over all of
them: a felt moment that the runner's writer has no sample of anywhere, or whose ending call the thread writer has no
paired sample of anywhere, is an evidence gap, and the gate is not passed with one. The two moments that end before
either writer has a part (the acknowledgement, the model having the message) are labelled as not compared.

A file is not compared either: outbound files stay on the runner's path, and in shadow the writer uploads nothing, so
its `file` call is not the moment the runner's is (the runner has posted the bytes by then). The `file` rows are
printed and said to be not compared; they neither rise nor hold, and a cohort with files is judged on its other moments.

`--turns NAME=N` says how many turns a replay sent in cohort NAME: any other count of turns with calls on both sides
is a hold, so a turn nobody answered shows. `--lower-bound WHY` heads the table with why it can only fail the writer
(a replay with no network between host and platform): nothing passes under it, and it never exits zero.
"""
import argparse
import datetime
import json
import os
import pathlib
import re
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from turns_local import ROOT, nodes, render  # noqa: E402

# 4.8's rows, in its order: the moment, what the table calls it, and whether its rows differ by the turn's start.
FELT = [
    ("send_to_status", "Sent → working status or reaction"),
    ("send_to_input", "Sent → the model has it"),
    ("send_to_first_text", "Sent → first text"),
    ("send_to_final", "Sent → reply final"),
    ("start_to_first_text", "Turn start → first text"),
    ("text_lag", "Oldest text in a write heard → confirmed"),
    ("end_to_final", "Turn end → last write confirmed"),
    ("file_shown", "File asked for → shown"),
    ("card_shown", "Card asked for → shown"),
]
# The kinds of writer call that end a felt moment. Until a message is acknowledged and the model has it, neither writer has a part.
WRITER = {
    "send_to_first_text": ("first_text",),
    "send_to_final": ("stream", "edit", "text_edit", "last_text"),
    "start_to_first_text": ("first_text",),
    "text_lag": ("text",),
    "end_to_final": ("stream", "edit", "text_edit", "last_text"),
    "file_shown": ("file",),
    "card_shown": ("edit",),
}
# Fewer turns with calls on both sides than this in a cohort is a hold: a p95 of fewer is its largest value.
ENOUGH = 20
# The kind of writer call that ends a felt moment (`ready_lag`'s split), for the reader of a rise.
ENDS = {
    "text": "mean wait per character",
    "first_text": "first text",
    "last_text": "last text",
    "worst_character": "worst single-character wait",
    "stream": "reply final",
    "edit": "card",
    "text_edit": "reply text edit",
    "file": "file shown",
    "status": "working status",
    "other": "",
}
PARITY = ("turns", "calls", "appends", "order", "text")
# Not compared: the writer uploads nothing in shadow and outbound files stay on the runner's path (029 4.8).
APART = {"file": "not compared: the runner uploads, the shadow does not"}
# What the writer may add to first text, the stream and the close without it being a rise (029 4.8, 2026-12-29), in ms.
# The working status has none, nor a card-only edit: nothing was allowed there.
# The pipe's row for appends that carry text, and the kinds of writer call that close a reply.
CUT = "chat.appendStream with text"
CLOSE = ("stream", "text_edit", "last_text")
ALLOWED = dict.fromkeys(("first_text", "text", "worst_character", "last_text", "stream", "text_edit"), 15)


def cte(name: str, params: dict) -> str:
    """A pipe as one query: each node a CTE, the last one selected."""
    ns = [(n, render(sql, params)) for n, sql in nodes(ROOT / "endpoints" / f"{name}.pipe")]
    return "WITH " + ", ".join(f"{n} AS ({sql})" for n, sql in ns[:-1]) + " " + ns[-1][1]


def production(name: str, params: dict) -> list[dict]:
    host = os.environ.get("TINYBIRD_HOST", "https://api.us-east.tinybird.co").rstrip("/")
    token = os.environ.get("TINYBIRD_READ_TOKEN")
    if not token:
        sys.exit("production needs TINYBIRD_READ_TOKEN (the calvin_read token)")
    body = urllib.parse.urlencode({"q": cte(name, params) + " FORMAT JSON"}).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(f"{host}/v0/sql", data=body, headers={"Authorization": f"Bearer {token}"})) as r:
            return json.load(r)["data"]
    except urllib.error.HTTPError as e:
        sys.exit(f"{name} in production: {e.code} {e.read()[:600].decode(errors='replace')}")


def reader(source: str):
    """`(pipe, params) -> rows` over a cohort's facts."""
    if source == "production":
        return production
    if not pathlib.Path(source).is_file():
        sys.exit(f"{source}: no such events file (or `production`)")
    from turns_local import endpoint, load  # chdb, only where a file is read

    s = load(source)
    return lambda name, params: endpoint(s, name, params)


def ms(v) -> str:
    return "" if v is None else f"{round(float(v)):,}"


def signed(v) -> str:
    if v is None:
        return ""
    return f"{v:+.3g}" if abs(v) < 1 and v else f"{round(float(v)):+,}"


def table(head: list[str], rows: list[list[str]], right: int) -> list[str]:
    """A Markdown table; the columns from `right` on are numbers."""
    out = ["| " + " | ".join(head) + " |", "|" + "|".join("---" if i < right else "---:" for i in range(len(head))) + "|"]
    return out + ["| " + " | ".join(r) + " |" for r in rows]


def felt(chain: list[dict]) -> list[str]:
    rows = []
    for moment, label in FELT:
        got = sorted((r for r in chain if r["moment"] == moment), key=lambda r: (r["start"], r["split"]))
        for i, r in enumerate(got or [None]):
            name = f"{label}, `{moment}`" if i == 0 else ""
            if r is None:
                rows.append([name, "", "0", "", "", "", "", "", ""])
                continue
            start = " ".join(x for x in ("" if r["start"] == "all" else r["start"], r["split"]) if x)
            rows.append([name, start, str(r["n"]), ms(r["p50"]), ms(r["p95"]), ms(r["p99"]), *(str(r[k]) if r[k] else "" for k in ("missing", "negative", "failed"))])
    return table(["Moment (`slack_chain`)", "Start", "Samples", "p50", "p95", "p99", "Missing", "Negative", "Failed"], rows, 2)


def facts(source: str, since: str, until: str, params: dict):
    """An events file's Slack-thread turns that started in the window, in order, and its runner's calls by turn."""
    def when(text):
        return round(datetime.datetime.fromisoformat(text.replace("Z", "")[:23].replace("T", " ")).replace(tzinfo=datetime.timezone.utc).timestamp() * 1000)

    rows = [json.loads(line) for line in pathlib.Path(source).read_text().splitlines() if line.strip()]
    rows = list({r["event_id"]: r for r in rows
                 if ("include_synthetic" in params or not r.get("synthetic"))
                 and ("org_id" not in params or r.get("org_id") == params["org_id"])
                 and r.get("surface", "") in ("", "slack")}.values())
    lo, hi = when(since), when(until)
    for r in rows:
        r["_at"], r["_data"] = when(r["occurred_at"]), json.loads(r.get("data") or "{}")

    def marked(r):
        return (r.get("surface") == "slack" or r["event_name"] == "shadow.call"
                or re.fullmatch(r"T[A-Z0-9]+:[CDG][A-Z0-9]+:[0-9]+[.][0-9]+", r.get("session_key", "")))

    # Match slack_shadow's admission for A/A, before replacing the writer calls.
    pad = 6 * 3600 * 1000
    rows = [r for r in rows if lo - pad <= r["_at"] < hi + pad]
    slack = {r["_data"].get("public_turn_id") if r["event_name"] == "shadow.call" else r.get("dispatch_id")
             for r in rows if r.get("service_name") == "gateway" and marked(r)
             and r["event_name"] in ("ack.done", "dispatch.sent", "dispatch.parked", "shadow.call")}
    turns = sorted((r for r in rows if r["event_name"] == "turn.started" and r.get("turn_id") and lo <= r["_at"] < hi
                    and r["_data"].get("public_turn_id") and (marked(r) or (
                        r.get("session_key", "").startswith("cs_") and r["_data"]["public_turn_id"] in slack))), key=lambda r: r["_at"])
    # A title update may land during either replay. Remove it from both the
    # original rows and synthetic calls here. The real cohort still reports it.
    rows = [r for r in rows if not (r["event_name"] == "surface.call" and r["_data"].get("method") == "agents.sessions.rename")]
    admitted = {(r["session_key"], r["turn_id"]) for r in turns}
    rows = [r for r in rows if marked(r) or (r.get("session_key"), r.get("turn_id")) in admitted]
    calls = {}
    for r in rows:
        if r["event_name"] == "surface.call" and r["_data"].get("status") == "ok" and r.get("turn_id"):
            if ((r["session_key"], r["turn_id"]) in admitted and r["_data"].get("last_item")
                    and r["_data"].get("offset_unit") != "shown"):
                raise ValueError("runner text uses heard offsets")
            calls.setdefault((r["session_key"], r["turn_id"]), []).append(r)
    for of in calls.values():
        of.sort(key=lambda r: r["_data"].get("requested_at", r["_at"]))
    return rows, turns, calls


def against_itself(first: tuple[str, str, str], second: tuple[str, str, str], params: dict) -> tuple[str, int, tuple]:
    """An events file: the first run, with the second run's runner calls as the shadow's, and how many turns were paired.
    No time is made up: a call keeps its distance from its own turn's start. A block of text is the same block where it
    is the same one in order (a block's id is not the same in two runs)."""
    rows, turns, calls = facts(*first, params)
    _, others, theirs = facts(*second, params)
    if len(turns) != len(others):
        raise ValueError(f"turn counts {len(turns)} vs {len(others)}")
    out = [r for r in rows if r["event_name"] not in ("shadow.call", "thread.writer_claimed")]

    def blocks(of):
        return list(dict.fromkeys(item for c in of for item in (c["_data"].get("first_item"), c["_data"].get("last_item")) if item))

    def shape(of, names):
        """The calls in order, with text apart from the call that carries it: which of a stream's calls takes a piece of
        text (the start, an append or the stop) is the clock's doing, so one write fewer is the same shape where its
        neighbour has the text. Text that no call has leaves the block's end short, which the pairing below holds on."""
        rank = {name: i for i, name in enumerate(names)}
        result = []
        for call in of:
            d = call["_data"]
            text = ("text", rank[d["last_item"]]) if d.get("last_item") else None
            mark = None if d["method"] == "chat.appendStream" and text else (d["method"], None)
            for part in (mark, text) if d["method"] == "chat.startStream" else (text, mark):
                if part and not (part[0] == "text" and result and result[-1] == part):
                    result.append(part)
        return result

    def public(t):
        return t["_data"]["public_turn_id"]

    common = set(map(public, turns)) & set(map(public, others))
    for index, (mine, other) in enumerate(zip(turns, others, strict=True), 1):
        if (mine["_data"].get("turn_seq") != other["_data"].get("turn_seq")
                or (public(mine) != public(other) and (public(mine) in common or public(other) in common))):
            raise ValueError(f"turn sequence differs at {index}")
        a = calls.get((mine["session_key"], mine["turn_id"]), [])
        b = theirs.get((other["session_key"], other["turn_id"]), [])
        left, right = blocks(a), blocks(b)
        if len(left) != len(right):
            raise ValueError(f"turn {index} block counts {len(left)} vs {len(right)}")
        shared = set(left) & set(right)
        if any(x != y and (x in shared or y in shared) for x, y in zip(left, right, strict=True)):
            raise ValueError(f"turn {index} shared blocks reordered")
        if shape(a, left) != shape(b, right):
            raise ValueError(f"turn {index} call or block order differs ({len(a)} vs {len(b)} calls)")
        same = dict(zip(right, left, strict=True))
        for i, c in enumerate(b):
            d = c["_data"]
            at = d.get("requested_at", c["_at"]) - other["_at"] + mine["_at"]
            text = {"offset_unit": "shown", "last_item": same.get(d["last_item"], d["last_item"]), "last_offset": d.get("last_offset", 0)} if d.get("last_item") else {}
            if text and d.get("first_item"):
                text.update(first_item=same[d["first_item"]], first_offset=d.get("first_offset", 0))
            out.append({"schema_version": 1, "event_id": f"aa-{mine['event_id']}-{i}", "event_name": "shadow.call", "service_name": "gateway", "turn_id": "", "synthetic": mine.get("synthetic", False), "org_id": mine.get("org_id", ""), "surface": "slack",
                        "occurred_at": datetime.datetime.fromtimestamp(at / 1000, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S.%f")[:23], "session_key": mine["session_key"],
                        "data": json.dumps({"method": d.get("method"), "requested_at": at, "public_turn_id": mine["_data"]["public_turn_id"], **text})})
    with tempfile.NamedTemporaryFile("w", suffix=".ndjson", delete=False) as g:
        g.write("\n".join(json.dumps({k: v for k, v in r.items() if not k.startswith("_")}) for r in out))
    return g.name, len(turns), tuple(t["event_id"] for t in others)


def lag(shadow: list[dict], baselines: list[list[dict]]) -> tuple[list[str], list[str], bool]:
    """The writer's `ready_lag` rows, each over its A/A row where there is one, and the split of each that rises."""
    def of(rows):
        return sorted((r for r in rows if r["measure"] == "ready_lag"), key=lambda r: (r["split"], r["start"]))

    floors = [{(r["split"], r["start"]): r for r in of(noise)} for noise in baselines]
    rows, rises, pending = [], [], False
    for r in of(shadow):
        aa = [f.get((r["split"], r["start"])) for f in floors]
        rise = []
        for k in ("p50", "p95"):
            if r["split"] in APART or r[k] is None or r[k] <= 0:
                continue
            # Every independent replay must justify the allowance. A missing row gives no allowance.
            # Where 4.8 allows a wait, the bar is the larger of that and the noise, never their sum.
            noise = min((max(0, a[k]) if a and a[k] is not None else 0 for a in aa), default=0)
            allowed = ALLOWED.get(r["split"], 0)
            bar = max(noise, allowed)
            if r[k] > bar:
                rise.append(f"{k} {signed(r[k])}" + (f" over {signed(bar)}" if aa or allowed else ""))
            elif r[k] > allowed and len(aa) < 2:
                pending = True
        rises += [r["split"]] * bool(rise)
        figures = ", ".join(f"{signed(a['p50'])} / {signed(a['p95'])} (n {a['n']})" if a else "missing" for a in aa)
        rows.append([f"`{r['split']}`", ENDS.get(r["split"], ""), r["start"], str(r["n"]), signed(r["p50"]), signed(r["p95"]), signed(r["max"]), str(r["missing"] or ""), figures, APART.get(r["split"]) or ", ".join(rise)])
    if not rows:
        rows = [["", "", "", "0", "", "", "", "", "", ""]]
    lines = table(["Writer call (`ready_lag`)", "Ends", "Start", "Samples", "p50", "p95", "max", "Missing", "A/A p50 / p95", "Rise"], rows, 3)
    return lines, rises, pending


def unalike(rows: list[dict], later: bool = False) -> list[dict]:
    """The rows in which the two sides differ. An append with text that one side did not make is a cut at another
    place, not a difference, where every block of text ends alike and the close is not later (4.8, 2026-12-29)."""
    text = [r for r in rows if r["measure"] == "text"]
    whole = bool(text) and not later and not any(r["missing"] or r["extra"] or r["differ"] or r["split"] != "" for r in text)
    return [r for r in rows if (r["missing"] or r["extra"] or r["differ"]) and not (whole and (r["measure"], r["split"]) == ("calls", CUT) and not r["differ"])]


def parity(shadow: list[dict], later: bool = False) -> tuple[list[str], int]:
    """What the two writers did not do alike, and in how many rows. `later`: the writer's close rises."""
    got = sorted((r for r in shadow if r["measure"] in PARITY), key=lambda r: (PARITY.index(r["measure"]), r["start"], r["split"]))
    rows = [[f"`{r['measure']}`", r["start"], r["split"], str(r["n"]), *(str(r[k] or "") for k in ("missing", "extra", "differ"))] for r in got]
    off = len(unalike(got, later))
    if not rows:
        rows = [["`turns`", "", "", "0", "", "", ""]]
    lines = table(["Measure (`slack_shadow`)", "Start", "Split", "n", "Missing", "Extra", "Differ"], rows, 3)
    skipped = sum(r["n"] for r in got if r["measure"] == "text" and r["split"] == "not compared")
    if skipped:
        noun = "block" if skipped == 1 else "blocks"
        lines.append(f"\nText parity: {skipped} {noun} not compared because the calls do not record both end offsets.")
    return lines, off


def cohort(name: str, source: str, params: dict, seconds: list[tuple[str, str, str]] | None = None, sent: int | None = None) -> tuple[str, bool, dict]:
    """A cohort's section, whether it passes (enough turns on both sides, no hold, no rise, nothing unalike), and what it saw of each felt moment."""
    read = reader(source)
    chain, shadow = read("slack_chain", params), read("slack_shadow", params)
    holds, baselines, runs = [], [], set()
    said = "no A/A run: only the fixed 15 ms allowance applies"
    for second in seconds or []:
        if source == "production" or second[0] == "production":
            sys.exit(f"{name}: A/A needs two events files")
        try:
            both, paired, identity = against_itself((source, params["since"], params["until"]), second, params)
        except ValueError as e:
            holds.append(f"A/A mismatch: {e}")
            continue
        if runs.intersection(identity):
            holds.append("A/A repeat uses the same turn events")
            continue
        runs.update(identity)
        noise = reader(both)("slack_shadow", {k: v for k, v in params.items() if k != "writer_since"})
        if unalike(noise) or any(r["measure"] == "writer_start_unknown" or r["split"] in ("unknown end", "not compared") for r in noise):
            holds.append("A/A calls did not pair completely")
        baselines.append(noise)
        said = f"A/A over {paired} turns, {len(baselines)} replay(s), in argument order"
    lags, risen, pending = lag(shadow, baselines)
    rises = len(risen)
    if pending:
        holds.append("positive lag within one A/A bar needs an independent repeat")
    par, off = parity(shadow, later=any(split in CLOSE for split in risen))
    compared = sum(r["n"] - r["missing"] - r["extra"] for r in shadow if r["measure"] == "turns" and r["start"] != "unknown")
    if ambiguous := sum(r["n"] for r in shadow if r["measure"] == "text" and r["split"] == "unknown end"):
        holds.append(f"{ambiguous} blocks have no unambiguous end")
    if legacy := sum(r["n"] for r in shadow if r["measure"] == "unmarked_text"):
        holds.append(f"{legacy} turns lack shown offsets and cannot be compared")
    if unknown := sum(r["n"] for r in shadow if r["measure"] == "writer_start_unknown"):
        holds.append(f"writer_start_unknown for {unknown} turns")
    if compared and not any(r["measure"] == "ready_lag" for r in shadow):
        holds.append("no ready_lag samples")
    if any(r["measure"] == "ready_lag" and not r["missing"] and (not r["n"] or r["p50"] is None or r["p95"] is None) for r in shadow):
        holds.append("incomplete ready_lag percentiles")
    if compared < ENOUGH:
        holds.append(f"{compared} turns with calls on both sides, fewer than {ENOUGH}")
    if sent is not None and compared != sent:
        holds.append(f"{sent} turns sent, {compared} with calls on both sides")
    if any(r["start"] == "unknown" for r in shadow):
        holds.append("writer calls for a turn whose start is unknown (the `unknown` rows)")
    if unpaired := sum(r["missing"] for r in shadow if r["measure"] == "ready_lag" and r["split"] not in APART):
        holds.append(f"`ready_lag` is not known for {unpaired} runner calls")
    counts = f"{compared} turns compared, {rises} `ready_lag` rows rise, {off} parity rows differ"
    if compared <= 0 and not unknown and not seconds:
        verdict = "hold: no turn with calls on both sides, nothing to judge"
    elif holds:
        verdict = f"hold: {'; '.join(holds)}. {counts}"
    else:
        verdict = f"{'pass' if rises == 0 and off == 0 else 'fail'}: {counts}"
    where = "production" if source == "production" else pathlib.Path(source).name
    given = "".join(f", `{k}={v}`" for k, v in sorted(params.items()) if k not in ("since", "until"))
    out = [f"### {name}", "", f"{where}, {params['since']} to {params['until']} UTC (exclusive){given}; ms, exact percentiles; {said}.", "",
           *felt(chain), "", *lags, "", *par, "", f"**{name}: {verdict}.**", ""]
    seen = {m: (sum(r["n"] for r in chain if r["moment"] == m),
                sum(r["n"] - r["missing"] for r in shadow if r["measure"] == "ready_lag" and r["split"] in WRITER[m]) if m in WRITER and not set(WRITER[m]) & set(APART) else None) for m, _ in FELT}
    return "\n".join(out), verdict.startswith("pass"), seen


def evidence(seen: list[dict]) -> tuple[list[str], int]:
    """Over every cohort: each felt moment's samples under the runner's writer and the thread writer's paired calls that
    end it, and how many moments have none on a side."""
    rows, gaps = [], 0
    for moment, label in FELT:
        old = sum(s[moment][0] for s in seen)
        apart = next((APART[k] for k in WRITER.get(moment, ()) if k in APART), None)
        new = sum(s[moment][1] for s in seen) if moment in WRITER and not apart else None
        gap = [side for side, n in (("no sample under the runner's writer", old), ("no paired call of the thread writer", new)) if n == 0]
        gaps += bool(gap)
        said = "**evidence gap**: " + ", ".join(gap) if gap else apart if apart else "" if moment in WRITER else "not compared: no writer call ends it, so it does not depend on the writer"
        rows.append([f"{label}, `{moment}`", ", ".join(f"`{k}`" for k in WRITER.get(moment, ())) or "no writer call", str(old), "" if new is None else str(new), said])
    return table(["Moment", "Ended by", "Samples", "Paired writer calls", "Evidence"], rows, 2), gaps


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description="Design 029 4.8's gate table per cohort, from slack_chain and slack_shadow.")
    p.add_argument("--since", help="window start, UTC, 'YYYY-MM-DD hh:mm:ss'")
    p.add_argument("--until", help="window end, exclusive")
    p.add_argument("--param", action="append", default=[], metavar="NAME=VALUE", help="a pipe parameter for both pipes: writer_since, org_id, include_synthetic")
    p.add_argument("cohorts", nargs="+", metavar="NAME=SOURCE[@SINCE/UNTIL]", help="SOURCE: an events file, or `production`")
    p.add_argument("--aa", action="append", default=[], metavar="NAME=SOURCE[@SINCE/UNTIL]", help="a repeat of cohort NAME against itself. Supply twice to confirm positive allowances")
    p.add_argument("--turns", action="append", default=[], metavar="NAME=N", help="how many turns the replay sent in cohort NAME: another count compared is a hold")
    p.add_argument("--lower-bound", metavar="WHY", help="why these rows can fail the writer but not pass the gate, e.g. 'no network between host and platform'")
    a = p.parse_args(argv)
    extra = dict(x.split("=", 1) for x in a.param)

    def spec(text):
        name, _, rest = text.partition("=")
        source, _, window = rest.partition("@")
        since, _, until = window.partition("/") if window else (a.since, "", a.until)
        if not (name and source and since and until):
            p.error(f"{text}: NAME=SOURCE, and a window from --since/--until or @SINCE/UNTIL")
        return name, source, since, until

    seconds = {}
    for name, source, since, until in map(spec, a.aa):
        seconds.setdefault(name, []).append((source, since, until))
    cohorts = [spec(x) for x in a.cohorts]
    if unknown := set(seconds) - {name for name, *_ in cohorts}:
        p.error(f"--aa names no cohort: {', '.join(sorted(unknown))}")
    if a.lower_bound is not None and not a.lower_bound.strip():
        p.error("--lower-bound needs a reason")
    sent = {}
    for value in a.turns:
        name, _, n = value.partition("=")
        if not name or not n.isdecimal():
            p.error("--turns needs NAME=N with a nonnegative count")
        if name in sent:
            p.error(f"--turns repeated for {name}")
        sent[name] = int(n)
    if unknown := set(sent) - {name for name, *_ in cohorts}:
        p.error(f"--turns names no cohort: {', '.join(sorted(unknown))}")
    ok, seen = True, []
    if a.lower_bound:
        print(f"## Lower bound, {a.lower_bound}\n\nA rise in these rows fails the writer; no rise does not pass the gate. `pass` below reads `no rise`.\n")
    for name, source, since, until in cohorts:
        text, passed, saw = cohort(name, source, extra | {"since": since, "until": until}, seconds.get(name), sent.get(name))
        if a.lower_bound:
            text = text.replace(f"**{name}: pass:", f"**{name}: no rise (lower bound):")
        print(text)
        ok = ok and passed
        seen.append(saw)
    rows, gaps = evidence(seen)
    print("\n".join(["### Evidence, over " + ", ".join(name for name, *_ in cohorts), "", *rows, "",
                     f"**{gaps} of {len(FELT)} felt moments have an evidence gap: the gate is not passed.**" if gaps else "**Every felt moment has samples, and each one a writer call ends has them on both sides.**", ""]))
    if a.lower_bound:
        print(f"**Lower bound, {a.lower_bound}: the gate is not passed by these rows.**\n")
    return 0 if ok and gaps == 0 and not a.lower_bound else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
