// Small, careful reading of SQL text: enough to refuse what the clinic will not run and to
// guess which columns an index could use. SQLite itself stays the judge of what is valid.

/** Replace comments and quoted strings with spaces of the same length, so words inside them never match. */
export function blank(sql) {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'/g, (text) => " ".repeat(text.length));
}

/** Split a script at the semicolons that are not inside quotes or comments. */
export function statements(sql) {
  const mask = blank(sql);
  const found = [];
  let start = 0;
  for (let at = 0; at <= mask.length; at += 1) {
    if (at === mask.length || mask[at] === ";") {
      if (mask.slice(start, at).trim()) {
        found.push(sql.slice(start, at).trim());
      }
      start = at + 1;
    }
  }
  return found;
}

/** Accept one SELECT, or return the reason it is refused. */
export function readQuery(sql) {
  const parts = statements(String(sql ?? ""));
  if (parts.length === 0) {
    return { ok: false, reason: "Write a query first.", field: "sql" };
  }
  if (parts.length > 1) {
    return { ok: false, reason: "The clinic examines one statement at a time. Leave one SELECT.", field: "sql" };
  }
  const words = blank(parts[0]);
  if (!/^\s*(select|with)\b/i.test(words) || /\b(insert\s+into|replace\s+into|update\s+\w+\s+set|delete\s+from)\b/i.test(words)) {
    return { ok: false, reason: "The clinic examines SELECT queries only.", field: "sql" };
  }
  return { ok: true, sql: parts[0] };
}

const NAME = String.raw`(?:"[^"]+"|\[[^\]]+\]|` + "`[^`]+`" + String.raw`|\w+)`;
const INDEX = new RegExp(String.raw`^create\s+(unique\s+)?index\s+(?:if\s+not\s+exists\s+)?(${NAME})\s+on\s+(?:(?:dbo|public)\.)?(${NAME})\s*\(([\s\S]+)\)\s*(where\b[\s\S]+)?$`, "i");

export const bare = (name) => name.replace(/^["[`]|["\]`]$/g, "");

/** Accept one CREATE INDEX, or return the reason it is refused. */
export function readIndex(sql) {
  const parts = statements(String(sql ?? ""));
  const match = parts.length === 1 ? parts[0].match(INDEX) : null;
  if (!match) {
    return { ok: false, reason: "Write one statement such as: CREATE INDEX ix_orders_customer ON orders (customer_id)", field: "sql" };
  }
  return {
    ok: true,
    unique: Boolean(match[1]),
    name: bare(match[2]),
    table: bare(match[3]),
    columns: match[4].trim().replace(/\s+/g, " "),
    where: match[5] ? match[5].trim() : "",
  };
}

/** The columns the query reads from the index's table that the index does not hold, or star: true for SELECT *. */
export function readBesides(sql, tables, index) {
  const table = tables.find((one) => one.name.toLowerCase() === index.table.toLowerCase());
  const read = table ? columnUse(sql, tables)[table.name]?.any ?? [] : [];
  const holds = (column) => new RegExp(`(?<!\\w)${column.replace(/[^\w\s]/g, "\\$&")}(?!\\w)`, "i").test(index.columns);
  return {
    star: /(?:\bselect\s+(?:distinct\s+)?|,\s*)(?:\w+\s*\.\s*)?\*/i.test(blank(sql)),
    columns: read.filter((column) => !holds(column)).map((name) => ({ name, key: table.columns.find((one) => one.name === name).key })),
  };
}

/** Which table each alias stands for, such as {o: "orders", orders: "orders"}. */
export function aliases(sql, tables) {
  const known = new Map(tables.map((table) => [table.name.toLowerCase(), table.name]));
  const found = {};
  const pattern = new RegExp(String.raw`(?:\b(?:from|join)\b|,)\s*(${NAME})(?=(?:\s+(?:as\s+)?(\w+))?)`, "gi");
  for (const match of blank(sql).matchAll(pattern)) {
    const table = known.get(bare(match[1]).toLowerCase());
    if (!table) {
      continue;
    }
    found[table.toLowerCase()] = table;
    if (match[2] && !/^(where|on|join|left|right|inner|cross|full|order|group|limit|having|union|using|natural)$/i.test(match[2])) {
      found[match[2].toLowerCase()] = table;
    }
  }
  return found;
}

/**
 * Sort the columns a query uses by how it uses them, for each table:
 * equal (=, IN), range (<, >, BETWEEN, LIKE), order (ORDER BY, GROUP BY) and any (all of them).
 */
export function columnUse(sql, tables) {
  const names = aliases(sql, tables);
  const used = {};
  const inQuery = [...new Set(Object.values(names))];
  for (const name of inQuery) {
    used[name] = { equal: [], range: [], order: [], any: [] };
  }
  const words = blank(sql);
  const sortParts = [...words.matchAll(/\b(?:order|group)\s+by\b([\s\S]*?)(?=\b(?:limit|having|order\s+by|union|offset)\b|\)|$)/gi)]
    .map((match) => [match.index, match.index + match[0].length]);
  for (const match of words.matchAll(/(?:(\w+)\s*\.\s*)?\b([a-z_]\w*)\b/gi)) {
    const [, alias, column] = match;
    const owners = alias
      ? [names[alias.toLowerCase()]].filter(Boolean)
      : inQuery.filter((name) => tables.find((table) => table.name === name).columns.some((c) => c.name.toLowerCase() === column.toLowerCase()));
    if (owners.length !== 1) {
      continue;
    }
    const real = tables.find((table) => table.name === owners[0]).columns.find((c) => c.name.toLowerCase() === column.toLowerCase());
    if (!real) {
      continue;
    }
    const use = used[owners[0]];
    const add = (kind) => use[kind].includes(real.name) || use[kind].push(real.name);
    const before = words.slice(0, match.index);
    const after = words.slice(match.index + match[0].length);
    add("any");
    if (sortParts.some(([from, to]) => match.index >= from && match.index < to)) {
      add("order");
    } else if (/^\s*(=|in\s*\()/i.test(after) || /[^<>!]=\s*$/.test(before)) {
      add("equal");
    } else if (/^\s*(<|>|between\b|like\b)/i.test(after) || /[<>]=?\s*$/.test(before)) {
      add("range");
    }
  }
  return used;
}
