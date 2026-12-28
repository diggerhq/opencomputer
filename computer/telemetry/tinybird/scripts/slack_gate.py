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
moment. A positive p50 or p95 there is marked a rise. From two machines the lag carries their clocks' error (a replay
on one machine has one clock). What shadow cannot show is in the pipes' descriptions and stays a gap here: a row with
no samples is printed, never left out.
"""
import argparse
import json
import os
import pathlib
import sys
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
# The kind of writer call that ends a felt moment (`ready_lag`'s split), for the reader of a rise.
ENDS = {
    "text": "first text, text lag",
    "stream": "first text, reply final",
    "edit": "reply final, card",
    "file": "file shown",
    "status": "working status",
    "other": "",
}
PARITY = ("turns", "calls", "order", "text")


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
    return "" if v is None else f"{round(float(v)):+,}"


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


def lag(shadow: list[dict]) -> tuple[list[str], int]:
    """The writer's `ready_lag` rows, and how many rise."""
    got = sorted((r for r in shadow if r["measure"] == "ready_lag"), key=lambda r: (r["split"], r["start"]))
    rows, rises = [], 0
    for r in got:
        rise = [f"{k} {signed(r[k])}" for k in ("p50", "p95") if r[k] is not None and r[k] > 0]
        rises += bool(rise)
        rows.append([f"`{r['split']}`", ENDS.get(r["split"], ""), r["start"], str(r["n"]), signed(r["p50"]), signed(r["p95"]), signed(r["max"]), str(r["missing"] or ""), ", ".join(rise)])
    if not rows:
        rows = [["", "", "", "0", "", "", "", "", ""]]
    return table(["Writer call (`ready_lag`)", "Ends", "Start", "Samples", "p50", "p95", "max", "Missing", "Rise"], rows, 3), rises


def parity(shadow: list[dict]) -> tuple[list[str], int]:
    """What the two writers did not do alike, and in how many rows."""
    got = sorted((r for r in shadow if r["measure"] in PARITY), key=lambda r: (PARITY.index(r["measure"]), r["start"], r["split"]))
    rows = [[f"`{r['measure']}`", r["start"], r["split"], str(r["n"]), *(str(r[k] or "") for k in ("missing", "extra", "differ"))] for r in got]
    off = sum(1 for r in got if r["missing"] or r["extra"] or r["differ"])
    if not rows:
        rows = [["`turns`", "", "", "0", "", "", ""]]
    return table(["Measure (`slack_shadow`)", "Start", "Split", "n", "Missing", "Extra", "Differ"], rows, 3), off


def cohort(name: str, source: str, params: dict) -> tuple[str, bool]:
    """A cohort's section, and whether it passes: turns on both sides, no rise, nothing unalike."""
    read = reader(source)
    chain, shadow = read("slack_chain", params), read("slack_shadow", params)
    lags, rises = lag(shadow)
    par, off = parity(shadow)
    compared = sum(r["n"] - r["missing"] - r["extra"] for r in shadow if r["measure"] == "turns" and r["start"] != "unknown")
    verdict = "no turn with calls on both sides: nothing to judge" if compared <= 0 else f"{compared} turns compared, {rises} `ready_lag` rows rise, {off} parity rows differ"
    where = "production" if source == "production" else pathlib.Path(source).name
    given = "".join(f", `{k}={v}`" for k, v in sorted(params.items()) if k not in ("since", "until"))
    out = [f"### {name}", "", f"{where}, {params['since']} to {params['until']} UTC (exclusive){given}; ms, exact percentiles.", "",
           *felt(chain), "", *lags, "", *par, "", f"**{name}: {verdict}.**", ""]
    return "\n".join(out), compared > 0 and rises == 0 and off == 0


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description="Design 029 4.8's gate table per cohort, from slack_chain and slack_shadow.")
    p.add_argument("--since", help="window start, UTC, 'YYYY-MM-DD hh:mm:ss'")
    p.add_argument("--until", help="window end, exclusive")
    p.add_argument("--param", action="append", default=[], metavar="NAME=VALUE", help="a pipe parameter for both pipes: writer_since, org_id, include_synthetic")
    p.add_argument("cohorts", nargs="+", metavar="NAME=SOURCE[@SINCE/UNTIL]", help="SOURCE: an events file, or `production`")
    a = p.parse_args(argv)
    extra = dict(x.split("=", 1) for x in a.param)
    ok = True
    for spec in a.cohorts:
        name, _, rest = spec.partition("=")
        source, _, window = rest.partition("@")
        since, _, until = window.partition("/") if window else (a.since, "", a.until)
        if not (name and source and since and until):
            p.error(f"{spec}: NAME=SOURCE, and a window from --since/--until or @SINCE/UNTIL")
        text, passed = cohort(name, source, extra | {"since": since, "until": until})
        print(text)
        ok = ok and passed
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
