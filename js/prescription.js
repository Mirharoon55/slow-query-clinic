// Turns a tested index into the statement each database expects, with how to check it and how to undo it.

import { blank } from "./sql-reader.js";

/** SQL Server has no LIMIT: write the last one as OFFSET ... FETCH, or as TOP when nothing is sorted. */
function withoutLimit(query) {
  let words = blank(query);
  for (let before = ""; before !== words;) {
    before = words;
    words = words.replace(/\([^()]*\)/g, (text) => " ".repeat(text.length));
  }
  const last = words.match(/\blimit\s+(\d+)(?:\s*(,|offset\b)\s*(\d+))?\s*$/i);
  let written = query;
  if (last) {
    const [rows, skipped] = last[2] === "," ? [last[3], last[1]] : [last[1], last[3] ?? "0"];
    const start = query.slice(0, last.index);
    const first = words.match(/\bselect\b(?:\s+distinct\b)?/i);
    if (/\border\s+by\b/i.test(words)) {
      written = `${start}OFFSET ${skipped} ROWS FETCH NEXT ${rows} ROWS ONLY`;
    } else if (first && skipped === "0" && !/\b(union|intersect|except)\b/i.test(words)) {
      const at = first.index + first[0].length;
      written = `${start.slice(0, at)} TOP (${rows})${start.slice(at).trimEnd()}`;
    }
  }
  return /\blimit\s+\d/i.test(blank(written)) ? `-- SQL Server has no LIMIT: write it as TOP or as OFFSET ... FETCH.\n${written}` : written;
}

const ENGINES = {
  sqlserver: {
    label: "SQL Server",
    dialect: withoutLimit,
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
  const plain = query.trim().replace(/;$/, "");
  const finished = `${writer.dialect ? writer.dialect(plain) : plain};`;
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
