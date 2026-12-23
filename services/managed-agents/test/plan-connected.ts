/**
 * A Claude or ChatGPT plan connected, as the trial gate reads it
 * (durable-object.ts): any row in `model_subscriptions`. The public build has
 * no such table, so this makes a one-column one; a build that ships the real
 * table gets a row with placeholders in its other required columns.
 */
export function connectAPlan(sql: SqlStorage, owner = "U1"): void {
  sql.exec("CREATE TABLE IF NOT EXISTS model_subscriptions (owner TEXT)");
  const columns = [
    ...sql.exec<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>("PRAGMA table_info(model_subscriptions)"),
  ]
    .filter(
      (column) =>
        column.name !== "owner" && column.notnull && column.dflt_value === null,
    )
    .map((column) => ({
      name: column.name,
      value: /INT|REAL/i.test(column.type) ? 0 : "",
    }));
  sql.exec(
    `INSERT INTO model_subscriptions (${["owner", ...columns.map((column) => column.name)].join(", ")}) VALUES (${["?", ...columns.map(() => "?")].join(", ")})`,
    owner,
    ...columns.map((column) => column.value),
  );
}
