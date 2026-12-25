// Turns a tested index into the statement each database expects, with how to check it and how to undo it.

const ENGINES = {
  sqlserver: {
    label: "SQL Server",
    create: ({ unique, name, table, columns, where }) => `CREATE ${unique}INDEX ${name}\nON dbo.${table} (${columns})${where && `\n${where}`}\nWITH (ONLINE = ON); -- Enterprise and Azure SQL; leave this line out on other editions`,
    check: (query) => `SET STATISTICS IO, TIME ON;\n${query}`,
    undo: ({ name, table }) => `DROP INDEX ${name} ON dbo.${table};`,
  },
  postgresql: {
    label: "PostgreSQL",
    create: ({ unique, name, table, columns, where }) => `-- Run outside a transaction. CONCURRENTLY keeps writes going.\nCREATE ${unique}INDEX CONCURRENTLY ${name}\nON ${table} (${columns})${where && `\n${where}`};`,
    check: (query) => `EXPLAIN (ANALYZE, BUFFERS)\n${query}`,
    undo: ({ name }) => `DROP INDEX CONCURRENTLY ${name};`,
  },
  mysql: {
    label: "MySQL",
    create: ({ unique, name, table, columns, where }) => `ALTER TABLE ${table}\nADD ${unique}INDEX ${name} (${columns}),\nALGORITHM = INPLACE, LOCK = NONE;${where && `\n-- MySQL has no partial indexes, so "${where}" is left out.`}`,
    check: (query) => `EXPLAIN ANALYZE\n${query}`,
    undo: ({ name, table }) => `ALTER TABLE ${table} DROP INDEX ${name};`,
  },
  sqlite: {
    label: "SQLite",
    create: ({ unique, name, table, columns, where }) => `CREATE ${unique}INDEX ${name}\nON ${table} (${columns})${where && `\n${where}`};\nANALYZE ${name};`,
    check: (query) => `EXPLAIN QUERY PLAN\n${query}`,
    undo: ({ name }) => `DROP INDEX ${name};`,
  },
};

export const ENGINE_NAMES = Object.keys(ENGINES);
export const engineLabel = (engine) => ENGINES[engine]?.label ?? engine;

/** @param treatments the indexes in place; query the SELECT to run (the rewrite, if one was kept). */
export function writePrescription(engine, treatments, query, rewritten) {
  const writer = ENGINES[engine];
  if (!writer) {
    return { ok: false, reason: `Choose one of: ${ENGINE_NAMES.join(", ")}.`, field: "engine" };
  }
  if (treatments.length === 0 && !rewritten) {
    return { ok: false, reason: "No fix is in place yet. Put an index that the query uses in place, or keep a rewrite with the same rows." };
  }
  const finished = `${query.trim().replace(/;$/, "")};`;
  const indexes = treatments.map((one) => ({ ...one, unique: one.unique ? "UNIQUE " : "", where: one.where || "" }));
  return {
    ok: true,
    engine: writer.label,
    change: [...indexes.map(writer.create), ...(rewritten ? [`-- Use this query in the application:\n${finished}`] : [])].join("\n\n"),
    check: writer.check(finished),
    undo: indexes.map(writer.undo).join("\n") || "-- Nothing to undo in the database: put the old query back.",
    note: "Measured on SQLite in a browser. Your database has its own planner, so run the check on a copy before production.",
  };
}
