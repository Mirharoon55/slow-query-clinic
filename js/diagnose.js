// One question, one answer, on a database of its own: "here are my tables and a slow query, what helps?"
// The page's assistant and other websites' assistants both call this. It never touches the open clinic, and needs no DOM.

import { ClinicClient } from "./clinic-client.js";

const ROWS = 20000;

export const DIAGNOSE_INPUT = {
  type: "object",
  additionalProperties: false,
  required: ["schema_sql", "query"],
  properties: {
    schema_sql: { type: "string", minLength: 20, maxLength: 20000, description: "CREATE TABLE and CREATE INDEX statements for the tables in the query." },
    query: { type: "string", minLength: 10, maxLength: 8000, description: "One SELECT statement." },
  },
};

export class Diagnosis {
  /** Replaced by the tests, which run without a worker. */
  static newClient = () => new ClinicClient();

  /**
   * Fill the tables with made-up rows, measure the query, then measure it again with the best index found.
   *
   * @returns {ok, before, bestIndex, timesFaster, tried, note}, or {ok: false, reason, field} when it refuses.
   */
  static async run({ schema_sql: schemaSql, query }) {
    const client = Diagnosis.newClient();
    try {
      const opened = await client.call("openOwnTables", schemaSql, ROWS);
      if (!opened.ok) {
        return { ok: false, reason: opened.reason, field: "schema_sql" };
      }
      const before = await client.call("examine", query);
      if (!before.ok) {
        return { ok: false, reason: before.reason, field: "query" };
      }
      const found = await client.call("findBestIndex", query);
      if (!found.ok) {
        return { ok: false, reason: found.reason, field: "query" };
      }
      return {
        ok: true,
        rowsPerTable: ROWS,
        before: { ms: before.ms, rows: before.rows, plan: before.plan, findings: before.findings },
        bestIndex: found.best && { sql: found.best.sql, ms: found.best.ms, kilobytes: found.best.kilobytes },
        timesFaster: found.best && Number((found.before.ms / found.best.ms).toPrecision(2)),
        tried: found.tried.map(({ sql, ms, used }) => ({ sql, ms, used })),
        note: "Measured in SQLite on made-up rows. It shows which index the query can use, not what production takes.",
      };
    } finally {
      client.stop();
    }
  }
}
