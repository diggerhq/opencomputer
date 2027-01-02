//! `opc transcript`: a session as Markdown, read over HTTP. Never resumes a
//! suspended session.

use super::{Ctx, println_out};
use crate::api::types::{Event, Session};
use crate::cli::TranscriptArgs;
use crate::error::{Error, Result};
use crate::http::session_path;
use crate::render::tool_title;
use serde_json::Value;
use std::fmt::Write as _;

const PAGE: &str = "500";

pub async fn run(ctx: &mut Ctx, args: TranscriptArgs) -> Result<i32> {
    let target = super::resolve::operand(args.id.as_deref(), args.session.session.as_deref())?
        .ok_or_else(|| Error::usage("which session? opc transcript <id>"))?;
    ctx.require_key()?;
    let sid = super::resolve::resolve(ctx, &target).await?.id;
    let session = load_session(ctx, &sid).await?;
    let events = load_events(ctx, &sid).await?;
    let markdown = render(&session, &events, args.details);
    println_out(markdown.trim_end());
    Ok(0)
}

async fn load_session(ctx: &Ctx, sid: &str) -> Result<Session> {
    let got = ctx.http.get(&session_path(sid, ""), &[]).await?;
    serde_json::from_value(got.get("session").cloned().unwrap_or(got))
        .map_err(|e| Error::new("internal", format!("the API returned a session opc cannot read: {e}")))
}

async fn load_events(ctx: &Ctx, sid: &str) -> Result<Vec<Event>> {
    let mut after: Option<String> = None;
    let mut all: Vec<Event> = Vec::new();
    let mut resets = 0;
    loop {
        let mut q: Vec<(String, String)> = vec![("limit".into(), PAGE.into())];
        if let Some(c) = &after {
            q.push(("after".into(), c.clone()));
        }
        let page = match ctx.http.get(&session_path(sid, "/events"), &q).await {
            Ok(page) => page,
            Err(e) if e.code == "reset" && after.is_some() && resets < 3 => {
                resets += 1;
                let seq = e.extra.get("seq").and_then(Value::as_u64);
                all.retain(|ev| seq.is_some_and(|s| ev.seq() <= s));
                after = e.extra.get("cursor").and_then(Value::as_str).map(str::to_string);
                continue;
            }
            Err(e) => return Err(e),
        };
        let events = page.get("events").and_then(Value::as_array).cloned().unwrap_or_default();
        let more = page.get("hasMore").and_then(Value::as_bool).unwrap_or(false);
        let Some(cursor) = page.get("cursor").and_then(Value::as_str) else {
            return Err(Error::new("internal", "the server sent events without a cursor").hint("this opc needs a newer server"));
        };
        after = Some(cursor.to_string());
        all.extend(events.into_iter().map(Event));
        if !more {
            break;
        }
    }
    Ok(all)
}

/// Markdown for a session's recorded turns.
pub fn render(session: &Session, events: &[Event], details: bool) -> String {
    let mut out = String::new();
    let title = heading_title(&session.title);
    let _ = writeln!(out, "# {title}\n");
    write_meta(&mut out, session, details);
    out.push('\n');

    let mut open: Vec<Value> = Vec::new();
    let mut in_computer = false;

    for e in events {
        let nested = e.data().get("parentCallId").is_some_and(|v| !v.is_null())
            || e.data().get("subagentId").is_some_and(|v| !v.is_null());
        match e.kind() {
            "message.received" => {
                let Some(input) = e.str("input").filter(|s| !s.is_empty()) else { continue };
                flush_tools(&mut out, &mut open, details, &mut in_computer);
                in_computer = false;
                let _ = writeln!(out, "## User\n\n{}\n", input.trim_end());
            }
            "tool.started" if details && !nested => {
                ensure_computer(&mut out, &mut in_computer);
                open.push(e.data().clone());
            }
            "tool.completed" | "tool.failed" if details && !nested => {
                ensure_computer(&mut out, &mut in_computer);
                let call = e.data().get("callId").cloned();
                let started = call.as_ref().and_then(|id| {
                    open.iter().position(|t| t.get("callId") == Some(id)).map(|i| open.remove(i))
                });
                write_tool(&mut out, started.as_ref().unwrap_or(e.data()), e);
            }
            "message.completed" if !nested => {
                let Some(text) = e.str("text").filter(|s| !s.is_empty()) else { continue };
                flush_tools(&mut out, &mut open, details, &mut in_computer);
                ensure_computer(&mut out, &mut in_computer);
                let _ = writeln!(out, "{}\n", text.trim_end());
            }
            "turn.failed" => {
                flush_tools(&mut out, &mut open, details, &mut in_computer);
                ensure_computer(&mut out, &mut in_computer);
                let msg = e
                    .data()
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .or_else(|| e.data().pointer("/error/code").and_then(Value::as_str))
                    .unwrap_or("the turn failed");
                let _ = writeln!(out, "*{msg}*\n");
            }
            "turn.cancelled" => {
                flush_tools(&mut out, &mut open, details, &mut in_computer);
                ensure_computer(&mut out, &mut in_computer);
                let reason = e.str("reason").unwrap_or("cancelled");
                let _ = writeln!(out, "*The turn was cancelled ({reason}).*\n");
            }
            _ => {}
        }
    }
    flush_tools(&mut out, &mut open, details, &mut in_computer);
    out
}

fn heading_title(title: &str) -> String {
    let t: String = title.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.is_empty() { "Untitled".into() } else { t }
}

fn write_meta(out: &mut String, session: &Session, details: bool) {
    let _ = writeln!(out, "Session: `{}`  ", session.id);
    let _ = writeln!(out, "Status: {}", session.status);
    if !details {
        return;
    }
    if let Some(m) = session.settings.model.as_deref().filter(|s| !s.is_empty()) {
        let _ = writeln!(out, "Model: {m}");
    }
    if let Some(m) = session.settings.mode.as_deref().filter(|s| !s.is_empty()) {
        let _ = writeln!(out, "Mode: {m}");
    }
    if let Some(t) = session.created_at.as_deref() {
        let _ = writeln!(out, "Created: {t}");
    }
    if let Some(url) = session.urls.dashboard.as_deref() {
        let _ = writeln!(out, "URL: {url}");
    }
}

fn ensure_computer(out: &mut String, in_computer: &mut bool) {
    if *in_computer {
        return;
    }
    *in_computer = true;
    let _ = writeln!(out, "## Computer\n");
}

fn flush_tools(out: &mut String, open: &mut Vec<Value>, details: bool, in_computer: &mut bool) {
    if !details || open.is_empty() {
        open.clear();
        return;
    }
    ensure_computer(out, in_computer);
    for started in open.drain(..) {
        write_tool(out, &started, &Event(Value::Null));
    }
}

fn write_tool(out: &mut String, started: &Value, ended: &Event) {
    let summary = tool_title(started);
    let name = started.get("toolName").and_then(Value::as_str).unwrap_or("tool");
    let input = started.get("input").unwrap_or(&Value::Null);
    let body = match input.get("command").and_then(Value::as_str) {
        Some(c) => fence("", c),
        None if !input.is_null() => fence("json", &serde_json::to_string_pretty(input).unwrap_or_default()),
        _ => String::new(),
    };
    let output = match ended.kind() {
        "tool.completed" => match ended.data().get("output") {
            Some(Value::String(t)) => Some(fence("", t)),
            Some(v) if !v.is_null() => Some(fence("json", &serde_json::to_string_pretty(v).unwrap_or_default())),
            _ => None,
        },
        "tool.failed" => ended.str("message").map(|m| m.to_string()),
        _ => None,
    };
    let _ = writeln!(out, "<details>");
    let _ = writeln!(out, "<summary>{}</summary>\n", escape_summary(&summary));
    let _ = writeln!(out, "{name}\n");
    if !body.is_empty() {
        let _ = writeln!(out, "{body}\n");
    }
    if let Some(o) = output {
        if ended.kind() == "tool.failed" {
            let _ = writeln!(out, "{o}\n");
        } else {
            let _ = writeln!(out, "Output:\n\n{o}\n");
        }
    }
    let _ = writeln!(out, "</details>\n");
}

/// A fenced code block whose marker is longer than any run of backticks in `body`.
pub fn fence(lang: &str, body: &str) -> String {
    let body = body.trim_end_matches('\n');
    let mut n = 3usize;
    let ticks = |n: usize| "`".repeat(n);
    while body.contains(&ticks(n)) {
        n += 1;
    }
    format!("{}{lang}\n{body}\n{}", ticks(n), ticks(n))
}

fn escape_summary(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::types::Session;
    use serde_json::json;

    fn ev(ty: &str, data: Value) -> Event {
        Event(json!({"seq": 1, "type": ty, "sessionId": "cs_1", "turnId": "tn_1", "data": data}))
    }

    fn session(title: &str) -> Session {
        Session { id: "cs_7f3a9k2m4q8r1t6v".into(), title: title.into(), status: "idle".into(), ..Session::default() }
    }

    #[test]
    fn fence_grows_when_the_body_contains_backticks() {
        assert_eq!(fence("md", "hello"), "```md\nhello\n```");
        let inner = "```\ncode\n```";
        let out = fence("", inner);
        assert!(out.starts_with("````\n"));
        assert!(out.ends_with("\n````"));
        assert!(out.contains(inner));
    }

    #[test]
    fn markdown_has_title_user_and_computer() {
        let md = render(
            &session("handoff"),
            &[ev("message.received", json!({"input": "reply hello"})), ev("message.completed", json!({"text": "hello"}))],
            false,
        );
        assert!(md.starts_with("# handoff\n"));
        assert!(md.contains("Session: `cs_7f3a9k2m4q8r1t6v`"));
        assert!(md.contains("## User\n\nreply hello\n"));
        assert!(md.contains("## Computer\n\nhello\n"));
        assert!(!md.contains("<details>"));
    }

    #[test]
    fn details_wraps_tool_calls() {
        let md = render(
            &session("t"),
            &[
                ev("message.received", json!({"input": "tool"})),
                ev("tool.started", json!({"toolName": "Bash", "callId": "c1", "title": "echo hi", "input": {"command": "echo hi"}})),
                ev("tool.completed", json!({"toolName": "Bash", "callId": "c1", "output": "hi\n"})),
                ev("message.completed", json!({"text": "tool done"})),
            ],
            true,
        );
        assert!(md.contains("<details>"));
        assert!(md.contains("<summary>echo hi</summary>"));
        assert!(md.contains("echo hi"));
        assert!(md.contains("tool done"));
    }
}
