// The clinic itself: runs queries on a SQLite database in memory and measures every claim it makes.
// No DOM and no network here, so the same file runs in the page's worker and in the Node tests.

import { CASES, SHOP_SQL } from "./sample-shop.js";
import { aliases, blank, columnUse, readIndex, readQuery } from "./sql-reader.js";
import { buildTables } from "./own-tables.js";
import { nameFor } from "./dialects.js";

const TRIAL = "clinic_trial";
const SLOW_MS = 1500;
const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const refuse = (reason, field) => ({ ok: false, reason, ...(field ? { field } : {}) });
const round = (value) => (value >= 100 ? Math.round(value) : Number(value.toPrecision(3)));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const count = (value) => value.toLocaleString("en-US");

export class ClinicEngine {
  /** @param SQL the loaded sql.js module; now: a clock in milliseconds. */
  constructor(SQL, now = () => performance.now()) {
    this.SQL = SQL;
    this.now = now;
    this.db = null;
    this.source = "shop";
    this.treatments = [];
  }

  // ---- patients -------------------------------------------------------------

  openShop() {
    const db = new this.SQL.Database();
    db.exec(`BEGIN; ${SHOP_SQL} COMMIT; ANALYZE;`);
    this.#use(db, "shop");
    return { ok: true, tables: this.tables };
  }

  /** Build the visitor's own tables and fill them with made-up rows. The old database stays if this fails. */
  openOwnTables(sql, rowsPerTable = 50000) {
    const db = new this.SQL.Database();
    const built = buildTables(db, sql, rowsPerTable);
    if (!built.ok) {
      db.close();
      return built;
    }
    this.#use(db, "own");
    return { ok: true, tables: this.tables, examples: built.examples };
  }

  #use(db, source) {
    this.db?.close();
    this.db = db;
    this.source = source;
    this.treatments = [];
    this.tables = this.#rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid")
      .map(([name]) => ({
        name,
        rows: this.#rows(`SELECT COUNT(*) FROM ${quote(name)}`)[0][0],
        columns: this.#rows(`PRAGMA table_info(${quote(name)})`)
          .map(([, column, type, , , key]) => ({ name: column, type, key: key > 0, rowid: key > 0 && type.toUpperCase() === "INTEGER" })),
      }));
  }

  // ---- examination ----------------------------------------------------------

  /** Run one SELECT and report its rows, its plan, its time and what looks wrong. */
  examine(sql) {
    const query = readQuery(sql);
    if (!query.ok) {
      return query;
    }
    try {
      const plan = this.#plan(query.sql);
      const result = this.#readRows(query.sql);
      return { ok: true, sql: query.sql, ...result, plan, ...this.#time(query.sql), findings: this.#findings(query.sql, plan) };
    } catch (error) {
      return refuse(`SQLite says: ${error.message}`, "sql");
    }
  }

  #plan(sql) {
    const depth = new Map([[0, -1]]);
    return this.#rows(`EXPLAIN QUERY PLAN ${sql}`).map(([id, parent, , detail]) => {
      depth.set(id, (depth.get(parent) ?? -1) + 1);
      return { depth: depth.get(id), detail };
    });
  }

  #readRows(sql) {
    const statement = this.db.prepare(sql);
    try {
      const columns = statement.getColumnNames();
      const firstRows = [];
      let rows = 0;
      let sum = 0;
      let chain = 7;
      while (statement.step()) {
        const row = statement.get();
        if (rows < 8) {
          firstRows.push(row.map((value) => (value instanceof Uint8Array ? `(${value.length} bytes)` : value)));
        }
        const hash = hashRow(row);
        sum = (sum + hash) % 2 ** 48;
        chain = (chain * 31 + hash) % 2 ** 47;
        rows += 1;
      }
      return { rows, columns, firstRows, contents: `${rows}:${sum}`, order: chain };
    } finally {
      statement.free();
    }
  }

  /** Median of five samples. Quick queries are repeated inside a sample, because browser clocks are coarse. */
  #time(sql) {
    const statement = this.db.prepare(sql);
    const sample = (times) => {
      const start = this.now();
      for (let run = 0; run < times; run += 1) {
        while (statement.step());
        statement.reset();
      }
      return (this.now() - start) / times;
    };
    try {
      let times = 1;
      let taken = sample(1);
      if (taken > SLOW_MS) {
        return { ms: round(taken), runs: 1 };
      }
      while (taken * times < 5 && times < 4096) {
        times *= 4;
        taken = sample(times);
      }
      return { ms: round(median([1, 2, 3, 4, 5].map(() => sample(times)))), runs: times * 5 };
    } finally {
      statement.free();
    }
  }

  #findings(sql, plan) {
    const found = [];
    const add = (kind, title, detail) => found.push({ kind, title, detail });
    const names = aliases(sql, this.tables);
    for (const { detail } of plan) {
      const scan = detail.match(/^SCAN (\S+)(?: USING (COVERING )?INDEX (\S+))?/);
      const table = scan && this.tables.find((one) => one.name === names[scan[1].toLowerCase()]);
      if (table && table.rows >= 1000) {
        add("full_scan", scan[3] ? `Walks all of index ${scan[3]}` : `Walks through all of ${table.name}`,
          `${count(table.rows)} rows are there to read. A LIMIT may stop it early.`);
      } else if (/USE TEMP B-TREE/.test(detail)) {
        add("sort", "Sorts in a temporary table", `${detail.replace("USE TEMP B-TREE FOR ", "")}: no index supplies the rows in this order.`);
      } else if (/AUTOMATIC/.test(detail)) {
        add("automatic_index", "Builds a throwaway index on every run", `${detail}. A permanent index would save that work.`);
      } else if (/^CORRELATED/.test(detail)) {
        add("correlated", "Runs an inner query once per outer row", "Cheap with an index on the inner filter, very slow without one.");
      }
    }
    const words = blank(sql);
    const filters = [...words.matchAll(/\b(?:where|on)\b([\s\S]*?)(?=\b(?:group|order|limit|where|union)\b|$)/gi)].map((match) => match[1]).join(" ");
    const columns = new Set(this.tables.flatMap((table) => table.columns.map((column) => column.name.toLowerCase())));
    for (const [, name, column] of filters.matchAll(/\b([a-z_]\w*)\s*\(\s*(?:\w+\s*\.\s*)?([a-z_]\w*)\s*[,)]/gi)) {
      if (columns.has(column.toLowerCase()) && !/^(in|exists|sum|count|min|max|avg|total|select|and|or|not)$/i.test(name)) {
        add("function_on_column", `${name}() hides ${column} from an index`, "Compare the bare column with a range or a value instead.");
      }
    }
    for (const match of words.matchAll(/\blike\s/gi)) {
      if (/^\s*'%/.test(sql.slice(match.index + 4))) {
        add("leading_wildcard", "The pattern starts with a wildcard", "An ordinary index is sorted by first letter, so it cannot help here.");
      }
    }
    const skipped = Number(words.match(/\boffset\s+(\d+)/i)?.[1] ?? words.match(/\blimit\s+(\d+)\s*,/i)?.[1] ?? 0);
    if (skipped >= 1000) {
      add("big_offset", `Reads ${count(skipped)} rows only to skip them`, "Remember the last row shown and continue from it.");
    }
    return found;
  }

  // ---- treatments -----------------------------------------------------------

  /** Create the index, measure the query before and after, and leave the index in place. */
  tryIndex(indexSql, sql) {
    const index = readIndex(indexSql);
    if (!index.ok) {
      return index;
    }
    if (this.treatments.some((one) => one.name.toLowerCase() === index.name.toLowerCase())) {
      return refuse(`${index.name} is already in place. Remove it first, or use another name.`, "index_sql");
    }
    const table = this.tables.find((one) => one.name.toLowerCase() === index.table.toLowerCase());
    if (!table) {
      return refuse(`There is no table called ${index.table}.`, "index_sql");
    }
    const before = this.examine(sql);
    if (!before.ok) {
      return before;
    }
    const createSql = `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${quote(index.name)} ON ${quote(table.name)} (${index.columns})${index.where ? ` ${index.where}` : ""}`;
    const size = this.#size();
    try {
      this.db.exec(createSql);
      this.db.exec(`ANALYZE ${quote(index.name)}`);
    } catch (error) {
      return refuse(`SQLite says: ${error.message}`, "index_sql");
    }
    const treatment = { name: index.name, table: table.name, columns: index.columns, where: index.where, unique: index.unique, createSql, kilobytes: this.#size() - size };
    this.treatments.push(treatment);
    const after = this.examine(sql);
    return { ok: true, treatment, used: uses(after.plan, index.name), before, after, ...compare(before, after) };
  }

  removeIndex(name) {
    const at = this.treatments.findIndex((one) => one.name.toLowerCase() === String(name ?? "").toLowerCase());
    if (at < 0) {
      return refuse(`No index called ${name} was added here.`, "name");
    }
    const [removed] = this.treatments.splice(at, 1);
    this.db.exec(`DROP INDEX ${quote(removed.name)}`);
    return { ok: true, removed: removed.name };
  }

  /** Measure a rewritten query next to the first one, and check that both return the same rows. */
  tryRewrite(sql, rewrite) {
    const before = this.examine(sql);
    if (!before.ok) {
      return before;
    }
    const after = this.examine(rewrite);
    return after.ok ? { ok: true, before, after, ...compare(before, after) } : { ...after, field: "rewrite" };
  }

  /**
   * Build every sensible index for this query, time the ones SQLite chooses to use, and drop them all again.
   * @param knownMs the time already shown for this query, when there is one
   */
  findBestIndex(sql, knownMs = Infinity) {
    const before = this.examine(sql);
    if (!before.ok) {
      return before;
    }
    const tried = [];
    for (const { table, columns } of this.#candidates(before.sql)) {
      const list = columns.map(quote).join(", ");
      const size = this.#size();
      this.db.exec(`CREATE INDEX ${TRIAL} ON ${quote(table)} (${list}); ANALYZE ${TRIAL};`);
      try {
        const used = uses(this.#plan(before.sql), TRIAL);
        tried.push({
          sql: `CREATE INDEX ix_${[table, ...columns].join("_").replace(/\W+/g, "_")} ON ${nameFor("sqlite", table)} (${columns.map((column) => nameFor("sqlite", column)).join(", ")})`,
          columns: columns.length,
          used,
          ms: used ? this.#time(before.sql).ms : null,
          kilobytes: this.#size() - size,
        });
      } finally {
        this.db.exec(`DROP INDEX ${TRIAL}`);
      }
    }
    // One slow measurement must not make an index look good: compare with the lowest time without it.
    before.ms = Math.min(before.ms, this.#time(before.sql).ms, knownMs);
    // An index is worth having only if it clearly wins; among near equals the smaller one is better.
    const helpful = tried.filter((one) => one.used && one.ms < before.ms * 0.8).sort((a, b) => a.ms - b.ms);
    const best = helpful.filter((one) => one.ms <= helpful[0].ms * 1.2 + 0.02).sort((a, b) => a.kilobytes - b.kilobytes)[0] ?? null;
    tried.sort((a, b) => (a.ms ?? Infinity) - (b.ms ?? Infinity));
    return { ok: true, before, tried, best, faster: best ? round(before.ms / best.ms) : null };
  }

  #candidates(sql) {
    const found = [];
    for (const [name, use] of Object.entries(columnUse(sql, this.tables))) {
      const table = this.tables.find((one) => one.name === name);
      if (table.rows < 500) {
        continue;
      }
      const plain = (list) => list.filter((column) => !table.columns.find((one) => one.name === column).rowid);
      const variety = new Map();
      const distinct = (column) => {
        if (!variety.has(column)) {
          variety.set(column, this.#rows(`SELECT COUNT(DISTINCT ${quote(column)}) FROM ${quote(name)}`)[0][0]);
        }
        return variety.get(column);
      };
      const equal = plain(use.equal).sort((a, b) => distinct(b) - distinct(a));
      const range = plain(use.range);
      const order = plain(use.order);
      const rest = (columns) => [...columns, ...plain(use.any).filter((column) => !columns.includes(column))];
      const lists = [
        equal,
        [...equal, ...range.slice(0, 1)],
        [...equal, ...order],
        rest([...equal, ...range.slice(0, 1)]),
        rest([...equal, ...order]),
        range.slice(0, 1),
        order,
      ];
      for (const list of lists) {
        const columns = [...new Set(list)];
        if (columns.length > 0 && columns.length <= 5 && !found.some((one) => one.table === name && one.columns.join() === columns.join())) {
          found.push({ table: name, columns });
        }
      }
    }
    return found.slice(0, 10);
  }

  /** What an index costs: its size, and the time to insert 2,000 rows with it and without it. */
  sideEffects(name) {
    const treatment = this.treatments.find((one) => one.name.toLowerCase() === String(name ?? "").toLowerCase());
    if (!treatment) {
      return refuse(`No index called ${name} was added here. Try the index first.`, "name");
    }
    const table = this.tables.find((one) => one.name === treatment.table);
    const columns = table.columns.filter((column) => !column.rowid).map((column) => quote(column.name)).join(", ");
    const insert = `INSERT INTO ${quote(table.name)} (${columns}) SELECT ${columns} FROM ${quote(table.name)} LIMIT 2000`;
    const run = (withIndex) => {
      this.db.exec("SAVEPOINT clinic");
      try {
        if (!withIndex) {
          this.db.exec(`DROP INDEX ${quote(treatment.name)}`);
        }
        const start = this.now();
        this.db.exec(insert);
        return this.now() - start;
      } finally {
        this.db.exec("ROLLBACK TO clinic; RELEASE clinic;");
      }
    };
    const result = { ok: true, name: treatment.name, table: table.name, kilobytes: treatment.kilobytes, rowsInserted: Math.min(2000, table.rows) };
    try {
      const pairs = [1, 2, 3, 4, 5, 6, 7].map(() => [run(false), run(true)]);
      return { ...result, insertMsWithout: round(median(pairs.map(([without]) => without))), insertMsWith: round(median(pairs.map(([, withIt]) => withIt))) };
    } catch (error) {
      return { ...result, insertMsWithout: null, insertMsWith: null, note: `Insert time not measured: ${error.message}` };
    }
  }

  // ---- upkeep ---------------------------------------------------------------

  /** Remove everything the visitor or an agent added. */
  reset() {
    const removed = this.treatments.map((one) => one.name);
    for (const name of removed) {
      this.removeIndex(name);
    }
    return { ok: true, removed };
  }

  /** Put indexes back after the page had to start a new worker. */
  restore(treatments) {
    for (const treatment of treatments) {
      this.db.exec(`${treatment.createSql}; ANALYZE ${quote(treatment.name)};`);
      this.treatments.push(treatment);
    }
    return { ok: true };
  }

  #rows(sql) {
    return this.db.exec(sql)[0]?.values ?? [];
  }

  #size() {
    const read = (name) => this.#rows(`PRAGMA ${name}`)[0][0];
    return Math.round(((read("page_count") - read("freelist_count")) * read("page_size")) / 1024);
  }
}

const uses = (plan, name) => plan.some(({ detail }) => new RegExp(`INDEX ${name.replace(/\W/g, "\\$&")}(?![\\w])`, "i").test(detail));

function compare(before, after) {
  const sameRows = before.contents === after.contents;
  return { sameRows, sameOrder: sameRows && before.order === after.order, faster: round(before.ms / after.ms) };
}

/** Hash one row. Fractions are rounded to 10 digits, because adding in another order changes the last ones. */
function hashRow(row) {
  let low = 2166136261;
  let high = 5381;
  const text = row.map((value) => (typeof value === "number" && !Number.isInteger(value) ? value.toPrecision(10) : `${typeof value}${value}`)).join("\u0001");
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    low = Math.imul(low ^ code, 16777619);
    high = (Math.imul(high, 33) + code) | 0;
  }
  return (low >>> 0) + ((high >>> 0) % 32768) * 2 ** 32;
}

export { CASES };
