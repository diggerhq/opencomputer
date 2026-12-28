// Readers and writers of the Slack actor's small tables: settings, thread to session, Slack user to member.

import { type Sql } from "../../durable/sql.js";

export const settings = {
  get(sql: Sql, key: string): string | undefined {
    return sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)[0]?.value;
  },
  put(sql: Sql, key: string, value: string): void {
    sql.exec("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  },
  drop(sql: Sql, key: string): void {
    sql.exec("DELETE FROM settings WHERE key = ?", key);
  },
};

export const threads = {
  sessionOf(sql: Sql, key: string): string | undefined {
    return sql.exec<{ session_id: string }>("SELECT session_id FROM thread WHERE key = ?", key)[0]?.session_id;
  },
  keyOf(sql: Sql, sessionId: string): string | undefined {
    return sql.exec<{ key: string }>("SELECT key FROM thread WHERE session_id = ?", sessionId)[0]?.key;
  },
  put(sql: Sql, key: string, sessionId: string): void {
    sql.exec("INSERT INTO thread (key, session_id) VALUES (?, ?) ON CONFLICT(key) DO NOTHING", key, sessionId);
  },
};

export const channels = {
  labelOf(sql: Sql, id: string): { label: string; at: number } | undefined {
    return sql.exec<{ label: string; at: number }>("SELECT label, at FROM channel WHERE id = ?", id)[0];
  },
  put(sql: Sql, id: string, label: string): void {
    sql.exec("INSERT INTO channel (id, label, at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label, at = excluded.at", id, label, Date.now());
  },
};

export const links = {
  memberOf(sql: Sql, slackUser: string): string | undefined {
    return sql.exec<{ member: string }>("SELECT member FROM link WHERE slack_user = ?", slackUser)[0]?.member;
  },
  slackOf(sql: Sql, member: string): string | undefined {
    return sql.exec<{ slackUser: string }>("SELECT slack_user AS slackUser FROM link WHERE member = ? ORDER BY slack_user LIMIT 1", member)[0]?.slackUser;
  },
  put(sql: Sql, slackUser: string, member: string): void {
    sql.exec("INSERT INTO link (slack_user, member) VALUES (?, ?) ON CONFLICT(slack_user) DO UPDATE SET member = excluded.member", slackUser, member);
  },
};
