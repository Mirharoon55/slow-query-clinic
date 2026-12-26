// What SQLite accepts and another database does not: names that need quotes, functions, and expressions in an index.

import { blank } from "./sql-reader.js";

const QUOTES = { sqlserver: ["[", "]"], postgresql: ['"', '"'], mysql: ["`", "`"], sqlite: ['"', '"'] };
const RESERVED = new Set(("all and any as between by case check column constraint create cross current default delete desc distinct drop else end exists "
  + "foreign from full grant group having in index inner insert into is join key left like limit not null of offset on open or order outer percent plan "
  + "primary procedure public read references right rows select set table then to top transaction union unique update use user values view when where with").split(" "));

const MISSING = {
  sqlserver: {
    date: "CAST(... AS date)", datetime: "CAST(... AS datetime2) or DATEADD", strftime: "FORMAT or DATEPART", julianday: "DATEDIFF",
    unixepoch: "DATEDIFF_BIG", substr: "SUBSTRING", length: "LEN", ifnull: "ISNULL", instr: "CHARINDEX", group_concat: "STRING_AGG", printf: "FORMAT",
  },
  postgresql: {
    datetime: "a cast to timestamp", strftime: "to_char", julianday: "date subtraction", unixepoch: "extract(epoch from ...)",
    ifnull: "COALESCE", instr: "strpos", group_concat: "string_agg", printf: "format",
  },
  mysql: { datetime: "TIMESTAMP(...)", strftime: "DATE_FORMAT", julianday: "TO_DAYS", unixepoch: "UNIX_TIMESTAMP", printf: "FORMAT or LPAD" },
  sqlite: {},
};
const LABELS = { sqlserver: "SQL Server", postgresql: "PostgreSQL", mysql: "MySQL", sqlite: "SQLite" };

/** Quote a table or index name, but only when the engine needs it. */
export function nameFor(engine, name) {
  const [open, close] = QUOTES[engine];
  return /^[a-z_]\w*$/i.test(name) && !RESERVED.has(name.toLowerCase()) ? name : `${open}${name.replaceAll(close, close + close)}${close}`;
}

/** Keep quoted names quoted, in the way this engine writes them. Text in single quotes and comments stays as it is. */
export function requote(engine, sql) {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"([^"]+)"|\[([^\]]+)\]|`([^`]+)`/g, (text, a, b, c) => {
    const name = a ?? b ?? c;
    const [open, close] = QUOTES[engine];
    return name === undefined ? text : `${open}${name.replaceAll(close, close + close)}${close}`;
  });
}

/** A comment line that names what must be rewritten by hand before the statement runs, or an empty string. */
export function handWork(engine, sql) {
  const words = blank(sql);
  const found = Object.entries(MISSING[engine])
    .filter(([name]) => new RegExp(`(?<![\\w.])${name}\\s*\\(`, "i").test(words))
    .map(([name, instead]) => `${name}() is ${instead}`);
  if (words.includes("||") && (engine === "sqlserver" || engine === "mysql")) {
    found.push("|| is CONCAT(...)");
  }
  return found.length ? `-- Rewrite before you run it. In ${LABELS[engine]}, ${found.join("; ")}.\n` : "";
}

/** Split an index's column list, and say which parts are expressions and not plain columns. */
export function indexParts(columns) {
  const parts = [];
  let depth = 0;
  let start = 0;
  const mask = blank(columns);
  for (let at = 0; at <= mask.length; at += 1) {
    if (at === mask.length || (mask[at] === "," && depth === 0)) {
      const [, body, order = ""] = columns.slice(start, at).trim().match(/^([\s\S]*?)(\s+(?:asc|desc))?$/i);
      const plain = body.replace(/\s+collate\s+\w+$/i, "");
      parts.push({ text: plain, order, collated: plain !== body, expression: !/^(?:\w+|"[^"]+"|\[[^\]]+\]|`[^`]+`)$/.test(plain) });
      start = at + 1;
    } else if (mask[at] === "(") {
      depth += 1;
    } else if (mask[at] === ")") {
      depth -= 1;
    }
  }
  return parts;
}
