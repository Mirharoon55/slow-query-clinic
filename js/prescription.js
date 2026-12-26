// Turns a tested index into the statement each database expects, with how to check it and how to undo it.

import { handWork, indexParts, nameFor, requote } from "./dialects.js";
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
    create: ({ unique, name, table, columns, where, expression }) => (expression
      ? `-- SQL Server cannot index an expression. Compare the bare column in the query instead,\n-- or add the expression as a computed column and index that:\n-- ${columns.replace(/\s*\n\s*/g, " ")}`
      : `CREATE ${unique}INDEX ${name}\nON dbo.${table} (${columns})${where && `\n${where}`};\n-- Enterprise and Azure SQL: add WITH (ONLINE = ON) at the end to keep writes going while it builds.`),
    check: (query) => `SET STATISTICS IO, TIME ON;\n${query}`,
    undo: ({ name, table, expression }) => (expression ? "-- Drop the index first, then the computed column." : `DROP INDEX ${name} ON dbo.${table};`),
  },
  postgresql: {
    label: "PostgreSQL",
    create: ({ unique, name, table, columns, where }) => `-- Run outside a transaction. CONCURRENTLY keeps writes going.\nCREATE ${unique}INDEX CONCURRENTLY ${name}\nON ${table} (${columns})${where && `\n${where}`};`,
    check: (query) => `EXPLAIN (ANALYZE, BUFFERS)\n${query}`,
    undo: ({ name }) => `DROP INDEX CONCURRENTLY ${name};`,
  },
  mysql: {
    label: "MySQL",
    // Without its WHERE, a unique index would refuse rows that the partial one allows.
    create: ({ unique, name, table, columns, where, expression }) => `${expression ? "-- MySQL blocks writes to the table while it builds an index on an expression.\n" : ""}ALTER TABLE ${table}\nADD ${where ? "" : unique}INDEX ${name} (${columns}),\nALGORITHM = INPLACE, LOCK = ${expression ? "SHARED" : "NONE"};${where && `\n-- MySQL has no partial indexes, so "${where.replace(/\s+/g, " ")}"${unique && " and UNIQUE"} is left out.`}`,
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

/**
 * SQLite uses an index that lacks a column the query reads. The others may scan the table instead, because
 * they expect the visits to the table to cost more than the scan. Say which columns would settle it.
 */
function besidesNote(engine, { besides, where }) {
  if (engine === "sqlite" || !besides) {
    return "";
  }
  const { label } = ENGINES[engine];
  if (besides.star) {
    return `\n-- SELECT * reads columns this index does not hold. If ${label} still scans the table, name only the columns you need.`;
  }
  // SQL Server and MySQL keep the primary key in every index. MySQL loses the WHERE, the others know it is true.
  const fixed = (name) => engine !== "mysql" && new RegExp(`(?<!\\w)${name}\\W?\\s*=`, "i").test(where ?? "");
  const names = besides.columns.filter((one) => !(one.key && engine !== "postgresql") && !fixed(one.name)).map((one) => nameFor(engine, one.name)).join(", ");
  const add = engine === "mysql" ? `add ${names} at the end of the column list` : `add INCLUDE (${names}) after the column list`;
  return names && `\n-- The query also reads ${names}, which this index does not hold.\n-- If ${label} still scans the table, ${add}.`;
}

/** PostgreSQL only indexes an expression whose result never depends on a setting such as the time zone. */
function dateNote(engine, words) {
  return engine === "postgresql" && /(?<![\w.])(?:date|time|datetime|strftime|julianday|unixepoch)\s*\(/i.test(blank(words))
    ? "-- If PostgreSQL says \"must be marked IMMUTABLE\": it refuses to_char() in an index, and date() of a text or timestamptz column.\n-- Index the bare column then, and compare it with a range in the query.\n"
    : "";
}

/** One tested index in this engine's words, and the comment about what is left to do by hand. */
function forEngine(engine, one) {
  const parts = indexParts(one.columns);
  const expression = parts.some((part) => part.expression);
  const columns = engine === "sqlite" ? one.columns : parts.map((part) => `${part.expression && engine !== "sqlserver" ? `(${part.text})` : part.text}${part.order}`).join(", ");
  const where = one.where || "";
  const collated = engine !== "sqlite" && parts.some((part) => part.collated);
  return {
    unique: one.unique ? "UNIQUE " : "",
    name: nameFor(engine, one.name),
    table: nameFor(engine, one.table),
    columns: requote(engine, columns),
    where: requote(engine, where),
    expression,
    last: expression ? "" : besidesNote(engine, one),
    first: `${collated ? "-- COLLATE is left out: the column's own collation decides here.\n" : ""}${handWork(engine, `${columns} ${where}`)}${dateNote(engine, `${columns} ${where}`)}`,
  };
}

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
  const finished = `${handWork(engine, plain)}${requote(engine, writer.dialect ? writer.dialect(plain) : plain)};`;
  const indexes = treatments.map((one) => forEngine(engine, one));
  return {
    ok: true,
    engine: writer.label,
    change: [...indexes.map((one) => one.first + writer.create(one) + one.last), ...(rewritten ? [`-- Use this query in the application:\n${finished}`] : [])].join("\n\n"),
    check: writer.check(finished),
    undo: indexes.map(writer.undo).join("\n") || "-- Nothing to undo in the database: put the old query back.",
    note: "Measured on SQLite in a browser. Your database has its own planner, so run the check on a copy before production.",
  };
}
