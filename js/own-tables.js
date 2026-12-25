// Builds the visitor's own tables from CREATE TABLE text and fills them with made-up rows,
// so a real schema can be tested without any real data leaving the visitor's hands.

import { bare, blank, statements } from "./sql-reader.js";

const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const MIX = [7919, 104729, 48271, 611953, 15485863];
const TOTAL_ROWS = 300000;

/** Remove "WORD (...)" with balanced brackets, for CHECK constraints that made-up rows would break. */
function dropCalls(sql, word) {
  let text = sql;
  for (;;) {
    const match = blank(text).match(new RegExp(String.raw`(?:\bconstraint\s+\S+\s+)?\b${word}\s*\(`, "i"));
    if (!match) {
      return text;
    }
    let end = match.index + match[0].length;
    for (let depth = 1; depth > 0 && end < text.length; end += 1) {
      const at = blank(text)[end];
      depth += at === "(" ? 1 : at === ")" ? -1 : 0;
    }
    text = text.slice(0, match.index) + text.slice(end);
  }
}

/** Turn SQL Server, PostgreSQL and MySQL spellings into what SQLite reads. */
function translate(statement) {
  return dropCalls(statement, "check")
    .replace(/(["[`]?)\b(?:dbo|public)\b(["\]`]?)\s*\./gi, "")
    .replace(/\bidentity\s*(\(\s*\d+\s*,\s*\d+\s*\))?/gi, "")
    .replace(/\bgenerated\s+(always|by\s+default)\s+as\s*(\([^)]*\))?/gi, "")
    .replace(/\b(auto_increment|nonclustered|clustered|unsigned)\b/gi, "")
    .replace(/\(\s*max\s*\)/gi, "")
    .replace(/\bcollate\s+\S+?(?=[\s,)])/gi, "")
    .replace(/\bdefault\s+(\w+\s*\([^()]*\)|\((?:[^()]|\([^()]*\))*\)|current_\w+|'(?:[^']|'')*'(?:::\w+)?|[\w.+-]+)/gi, "")
    .replace(/\s+with(out)?\s+time\s+zone\b/gi, "")
    .replace(/\b(int|bigint|serial|bigserial|smallint)\b(?=[^,]*\bprimary\s+key\b)/gi, "INTEGER")
    .replace(/\)\s*(engine\b|with\b|on\s+\[?primary|default\s+charset|comment\b)[\s\S]*$/i, ")");
}

export function buildTables(db, sql, rowsPerTable) {
  const refuse = (reason) => ({ ok: false, reason, field: "tables_sql" });
  const script = String(sql ?? "").replace(/^\s*(go|use\s+\S+|set\s+\S+\s+(on|off))\s*;?\s*$/gim, ";");
  const parts = statements(script);
  const isTable = (part) => /^\s*create\s+table\b/i.test(blank(part));
  if (!parts.some(isTable)) {
    return refuse("Paste at least one CREATE TABLE statement.");
  }
  if (parts.length > 40) {
    return refuse("The clinic takes up to 40 statements at a time.");
  }
  const choices = {};
  for (const part of parts) {
    if (!isTable(part) && !/^\s*create\s+(unique\s+)?(clustered\s+|nonclustered\s+)?index\b/i.test(blank(part))) {
      return refuse(`Only CREATE TABLE and CREATE INDEX are accepted here, not: ${part.slice(0, 60)}`);
    }
    // CHECK (status IN ('open', 'closed')) tells us which values are realistic.
    for (const [, column, list] of part.matchAll(/\bcheck\s*\(\s*["[`]?(\w+)["\]`]?\s+in\s*\(([^)]*)\)/gi)) {
      choices[column.toLowerCase()] = [...list.matchAll(/'((?:[^']|'')*)'/g)].map((match) => match[1]);
    }
  }
  try {
    for (const part of [...parts.filter(isTable), ...parts.filter((one) => !isTable(one))]) {
      db.exec(translate(part));
    }
    const names = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid")[0].values.map(([name]) => name);
    const examples = fill(db, names, rowsPerTable, choices);
    db.exec("ANALYZE");
    return { ok: true, examples };
  } catch (error) {
    return refuse(`SQLite could not read these tables: ${error.message}`);
  }
}

function fill(db, names, rowsPerTable, choices) {
  const tables = names.map((name) => ({
    name,
    columns: (db.exec(`PRAGMA table_info(${quote(name)})`)[0]?.values ?? []).map(([, column, type, , , key]) => ({ name: column, type: type.toLowerCase(), key })),
    links: Object.fromEntries((db.exec(`PRAGMA foreign_key_list(${quote(name)})`)[0]?.values ?? []).map(([, , parent, column]) => [column, bare(parent)])),
  }));
  const find = (name) => tables.find((table) => table.name.toLowerCase() === name.toLowerCase());
  for (const table of tables) {
    for (const column of table.columns) {
      // customer_id or CustomerId points at customers even when no foreign key says so.
      const stem = column.name.match(/^(.+?)_?id$/i)?.[1];
      const parent = stem && [stem, `${stem}s`, `${stem}es`, stem.replace(/y$/i, "ies")].map(find).find(Boolean);
      if (!table.links[column.name] && parent && parent !== table) {
        table.links[column.name] = parent.name;
      }
    }
  }
  const isParent = (table) => tables.some((other) => other !== table && Object.values(other.links).some((name) => find(name) === table));
  const share = Math.min(rowsPerTable, Math.floor(TOTAL_ROWS / tables.length));
  for (const table of tables) {
    table.target = isParent(table) && Object.keys(table.links).length === 0 ? Math.max(100, Math.floor(share / 10)) : share;
  }
  const examples = {};
  db.exec("PRAGMA foreign_keys = OFF; BEGIN;");
  for (const table of tables) {
    const values = table.columns.map((column, at) => valueFor(column, at, table, find, choices));
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${table.target})
      INSERT OR IGNORE INTO ${quote(table.name)} (${table.columns.map((column) => quote(column.name)).join(", ")}) SELECT ${values.join(", ")} FROM n`);
    const row = db.exec(`SELECT * FROM ${quote(table.name)} WHERE rowid = 7`)[0]?.values[0] ?? [];
    examples[table.name] = Object.fromEntries(table.columns.map((column, at) => [column.name, row[at] ?? null]));
  }
  db.exec("COMMIT;");
  return examples;
}

/** An SQL expression over the row number i that looks like the column's name and type. */
function valueFor(column, at, table, find, choices) {
  const name = column.name.toLowerCase();
  const mix = MIX[at % MIX.length];
  const parent = table.links[column.name] ? find(table.links[column.name]) : null;
  const integer = /int|serial/.test(column.type);
  const uuid = (number) => `printf('%08x-0000-4000-8000-%012x', (${number}) * 2654435761 % 4294967296, ${number})`;
  if (parent) {
    const number = `(i * ${mix}) % ${parent.target} + 1`;
    return /uuid|uniqueidentifier/.test(column.type) ? uuid(number) : integer ? number : `'${name}-' || (${number})`;
  }
  if (/uuid|uniqueidentifier/.test(column.type)) return uuid("i");
  if (column.key && integer) return "i";
  if (/blob|binary|bytea|image/.test(column.type)) return "x'00'";
  const known = choices[name] ?? (/status|state$|type$|kind|category|priority/.test(name) && !integer ? ["active", "pending", "closed", "cancelled", "archived"] : null);
  if (known?.length) {
    return `CASE (i * ${mix}) % ${known.length} ${known.map((value, index) => `WHEN ${index} THEN '${value}'`).join(" ")} END`;
  }
  if (/^bit|bool/.test(column.type) || /^(is|has)_/.test(name)) return "(i % 10 = 0)";
  if (/date|time/.test(column.type) || /(_at|_on|date|time)$/.test(name)) {
    return column.type === "date" ? `date('2024-01-01', '+' || (i * ${mix} % 1000) || ' days')` : `datetime('2024-01-01', '+' || (i * ${mix} % 1440000) || ' minutes')`;
  }
  if (/real|float|double|decimal|numeric|money/.test(column.type)) return `round((i * ${mix} % 50000) / 100.0, 2)`;
  if (integer) return `(i * ${mix}) % 1000`;
  if (/email/.test(name)) return "'user' || i || '@example.com'";
  return `'${name.replaceAll("'", "")} ' || i`;
}
