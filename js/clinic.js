// The clinic's record of one query: what was measured, what was tried, and what is in place now.
// The page's buttons and the assistant's tools both call these operations, so they follow one set of rules.
// No DOM here. Each operation returns plain data, and { ok: false, reason, field } when it refuses.

import { CASES } from "./sample-shop.js";
import { ENGINE_NAMES, writePrescription } from "./prescription.js";
import { readBesides } from "./sql-reader.js";

export const MAX_ROWS = 200000;
const copy = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const times = (before, after) => {
  const factor = before / after;
  return factor >= 100 ? Math.round(factor) : Number(factor.toPrecision(2));
};
const tidy = (sql) => String(sql ?? "").trim();

export class Clinic {
  #queue = Promise.resolve();
  #listeners = [];
  #own = null;

  constructor(client) {
    this.client = client;
    this.version = 0;
    this.busy = "";
    this.open = false;
    this.source = "shop";
    this.tables = [];
    this.examples = [];
    this.inPlace = [];
    this.#clearRecord();
  }

  onChange(listener) {
    this.#listeners.push(listener);
  }

  /** Everything an agent or a test may read. */
  getState() {
    return copy({
      version: this.version,
      database: this.source === "shop" ? "sample shop" : "the visitor's own tables, filled with made-up rows",
      tables: this.tables,
      sampleCases: CASES.map(({ id, title, complaint }) => ({ id, title, complaint })),
      exampleQueries: this.examples,
      caseId: this.caseId,
      originalQuery: this.first?.sql ?? null,
      firstMs: this.first?.ms ?? null,
      currentQuery: this.exam?.sql ?? null,
      now: this.exam && { ms: this.exam.ms, rows: this.exam.rows, columns: this.exam.columns, firstRows: this.exam.firstRows.slice(0, 3), plan: this.exam.plan, findings: this.exam.findings },
      timesFaster: this.exam ? times(this.first.ms, this.exam.ms) : null,
      tests: this.tests,
      indexesInPlace: this.inPlace.map(({ name, table, columns, kilobytes }) => ({ name, table, columns, kilobytes })),
      prescription: this.prescription,
    });
  }

  // ---- operations -------------------------------------------------------------

  start() {
    return this.#run("Building the sample shop", async () => {
      const opened = await this.client.call("openShop");
      this.#opened("shop", opened);
      return { ok: true, tables: this.tables };
    });
  }

  /** Load a sample case and examine it, starting from a database without added indexes. */
  openCase(id) {
    return this.#run("Examining the query", async () => {
      const found = CASES.find((one) => one.id === id);
      if (!found) {
        return { ok: false, reason: `Choose one of: ${CASES.map((one) => one.id).join(", ")}.`, field: "case_id" };
      }
      if (this.source !== "shop") {
        this.#opened("shop", await this.client.call("openShop"));
      } else {
        await this.client.call("reset");
        this.inPlace = [];
      }
      const result = await this.#examineNew(found.sql);
      this.caseId = result.ok ? id : null;
      return result.ok ? { ...result, complaint: found.complaint } : result;
    });
  }

  examine(sql) {
    return this.#run("Examining the query", () => this.#examineNew(tidy(sql)));
  }

  /** Test every sensible index on the current query. None of them stays in place. */
  findBestIndex(by = "you") {
    return this.#run("Testing indexes one by one", async () => {
      if (!this.exam) {
        return this.#needsQuery();
      }
      const found = await this.#ask("findBestIndex", this.exam.sql, this.exam.ms);
      if (!found.ok) {
        return found;
      }
      for (const one of found.tried) {
        this.#record({ kind: "index", by, sql: one.sql, ms: one.ms, used: one.used, sameRows: one.used ? true : null, kilobytes: one.kilobytes, best: one.sql === found.best?.sql });
      }
      return {
        ok: true,
        beforeMs: found.before.ms,
        best: found.best && { sql: found.best.sql, ms: found.best.ms, kilobytes: found.best.kilobytes, timesFaster: times(found.before.ms, found.best.ms) },
        tried: found.tried,
        note: found.best ? "The best one is the smallest index that is about as fast as the fastest. Nothing was kept: put it in place to go on with it." : "No ordinary index makes this query clearly faster. Look at the findings: it probably needs a rewrite.",
      };
    });
  }

  /** Create one index, measure the current query with it, and leave it in place. */
  tryIndex(indexSql, by = "you") {
    return this.#run("Building the index and measuring", async () => {
      if (!this.exam) {
        return this.#needsQuery();
      }
      const tried = await this.#ask("tryIndex", tidy(indexSql), this.exam.sql);
      if (!tried.ok) {
        return tried;
      }
      const { name, kilobytes, createSql } = tried.treatment;
      this.inPlace.push(tried.treatment);
      if (tried.used) {
        this.exam = tried.after; // Otherwise the plan is the same, and a new time would only be noise.
      }
      this.prescription = null;
      this.#record({ kind: "index", by, name, sql: createSql.replaceAll('"', ""), ms: tried.used ? tried.after.ms : null, used: tried.used, sameRows: tried.used ? tried.sameRows : null, kilobytes, inPlace: true });
      if (!tried.used) {
        return { ok: true, name, usedBySqlite: false, kilobytes, plan: tried.after.plan, note: "SQLite does not use this index for the query, so nothing got faster. It only costs space. Remove it." };
      }
      return {
        ok: true, name, usedBySqlite: true, beforeMs: tried.before.ms, afterMs: tried.after.ms,
        timesFasterThanBefore: times(tried.before.ms, tried.after.ms), timesFasterThanFirst: times(this.first.ms, tried.after.ms),
        sameRows: tried.sameRows, kilobytes, plan: tried.after.plan, findings: tried.after.findings,
      };
    });
  }

  /** Measure another way to write the query. It becomes the current query only if it returns the same rows. */
  tryRewrite(sql, by = "you") {
    return this.#run("Comparing the two queries", async () => {
      if (!this.exam) {
        return this.#needsQuery();
      }
      const tried = await this.#ask("tryRewrite", this.first.sql, tidy(sql));
      if (!tried.ok) {
        return tried;
      }
      if (tried.sameRows) {
        this.exam = tried.after;
        this.prescription = null;
        this.tests.forEach((one) => { one.current = false; });
      }
      this.#record({ kind: "rewrite", by, sql: tried.after.sql, ms: tried.after.ms, used: true, sameRows: tried.sameRows, kilobytes: 0, current: tried.sameRows });
      return {
        ok: true, sameRows: tried.sameRows, sameOrder: tried.sameOrder, originalMs: tried.before.ms, rewriteMs: tried.after.ms,
        timesFaster: times(tried.before.ms, tried.after.ms), originalRows: tried.before.rows, rewriteRows: tried.after.rows,
        plan: tried.after.plan, findings: tried.after.findings,
        note: tried.sameRows ? "Same rows, so this is now the current query. The next index is tested on it." : "It returns different rows, so it is not a fix. The current query did not change.",
      };
    });
  }

  /** Go back from a rewrite to the query as it came in. */
  useOriginal() {
    return this.#run("Measuring the original query", async () => {
      if (!this.exam) {
        return this.#needsQuery();
      }
      this.tests.forEach((one) => { one.current = false; });
      return this.#again(this.first.sql);
    });
  }

  removeIndex(name) {
    return this.#run("Removing the index", async () => {
      const removed = await this.#ask("removeIndex", tidy(name));
      if (!removed.ok) {
        return removed;
      }
      this.inPlace = this.inPlace.filter((one) => one.name !== removed.removed);
      this.tests.filter((one) => one.name === removed.removed).forEach((one) => { one.inPlace = false; });
      return this.exam ? { ...(await this.#again(this.exam.sql)), removed: removed.removed } : removed;
    });
  }

  /** Space, and the time to insert 2,000 rows with and without the index. */
  sideEffects(name) {
    return this.#run("Measuring what the index costs", async () => {
      const cost = await this.#ask("sideEffects", tidy(name));
      if (cost.ok) {
        const test = this.tests.findLast((one) => one.name === cost.name && one.inPlace);
        if (test) {
          test.cost = { rows: cost.rowsInserted, without: cost.insertMsWithout, with: cost.insertMsWith };
        }
      }
      return cost;
    });
  }

  /** Write what was tested as statements for the visitor's own database engine. */
  prescribe(engine) {
    return this.#run("Writing the prescription", async () => {
      if (!this.exam) {
        return this.#needsQuery();
      }
      const rewritten = this.exam.sql !== this.first.sql;
      const steps = this.exam.plan.map((step) => step.detail).join("\n").split(/[^\w$]+/);
      const working = this.inPlace.filter((one) => steps.includes(one.name));
      const written = writePrescription(engine, working.map((one) => ({ ...one, besides: readBesides(this.exam.sql, this.tables, one) })), this.exam.sql, rewritten);
      if (written.ok) {
        const leftOut = this.inPlace.filter((one) => !working.includes(one)).map((one) => one.name);
        if (leftOut.length) {
          written.note += ` Left out, because the query does not use it: ${leftOut.join(", ")}.`;
        }
        this.prescription = { ...written, engineId: engine, measured: { firstMs: this.first.ms, nowMs: this.exam.ms, timesFaster: times(this.first.ms, this.exam.ms) } };
        return this.prescription;
      }
      return written;
    });
  }

  /** Remove every added index and go back to the original query. */
  reset() {
    return this.#run("Clearing the treatments", async () => {
      await this.#ask("reset");
      this.inPlace = [];
      if (!this.first) {
        return { ok: true };
      }
      return this.#examineNew(this.first.sql, this.caseId);
    });
  }

  /** The rules for opening own tables, checked before the visitor is asked. Changes nothing. */
  checkOwnTables({ schemaSql, rowsPerTable = 50000, expectedVersion }) {
    if (expectedVersion !== undefined && expectedVersion !== this.version) {
      return { ok: false, reason: `The page changed since you read it (version ${this.version} now). Read the state again.`, field: "expected_version" };
    }
    const names = [...tidy(schemaSql).matchAll(/\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?([\w."`[\]]+)/gi)].map((match) => match[1].replace(/["`[\]]/g, "").split(".").pop());
    if (names.length === 0) {
      return { ok: false, reason: "Paste at least one CREATE TABLE statement.", field: "schema_sql" };
    }
    if (!Number.isInteger(rowsPerTable) || rowsPerTable < 1000 || rowsPerTable > MAX_ROWS) {
      return { ok: false, reason: `Rows per table must be a whole number from 1,000 to ${MAX_ROWS.toLocaleString("en-US")}.`, field: "rows_per_table" };
    }
    return { ok: true, names, rowsPerTable, lost: { tests: this.tests.length, indexes: this.inPlace.length } };
  }

  /** Replace the database with the visitor's tables. The measurements made so far are lost. */
  openOwnTables(request) {
    return this.#run("Building your tables and filling them", async () => {
      const check = this.checkOwnTables({ ...request, expectedVersion: undefined });
      if (!check.ok) {
        return check;
      }
      const opened = await this.#ask("openOwnTables", request.schemaSql, check.rowsPerTable);
      if (!opened.ok) {
        return opened;
      }
      this.#own = [request.schemaSql, check.rowsPerTable];
      this.#opened("own", opened);
      return { ok: true, tables: this.tables, exampleQueries: this.examples, note: "The rows are made up. Times show how the plan behaves, not what production takes." };
    });
  }

  // ---- inside -----------------------------------------------------------------

  /** One operation at a time: the visitor and the assistant can both press at once. */
  #run(label, work) {
    const result = this.#queue.then(async () => {
      this.busy = label;
      this.#tell();
      try {
        const done = await work();
        if (done.ok) {
          this.version += 1;
        }
        return copy({ ...done, version: this.version });
      } finally {
        this.busy = "";
        this.#tell();
      }
    });
    this.#queue = result.catch(() => {});
    return result;
  }

  #tell() {
    this.#listeners.forEach((listener) => listener(this));
  }

  /** Call the engine. After a stopped call, build the same database again with the same indexes. */
  async #ask(method, ...args) {
    const answer = await this.client.call(method, ...args);
    if (answer.timedOut) {
      const reopened = this.source === "own" ? await this.client.call("openOwnTables", ...this.#own) : await this.client.call("openShop");
      if (reopened.ok) {
        await this.client.call("restore", this.inPlace);
      }
      return { ok: false, reason: `${answer.reason} The database is ready again.` };
    }
    return answer;
  }

  async #examineNew(sql, caseId = null) {
    const exam = await this.#ask("examine", sql);
    if (!exam.ok) {
      return exam;
    }
    this.#clearRecord();
    this.caseId = caseId;
    this.first = exam;
    this.exam = exam;
    return this.#report();
  }

  async #again(sql) {
    const exam = await this.#ask("examine", sql);
    if (exam.ok) {
      this.exam = exam;
      this.prescription = null;
    }
    return exam.ok ? this.#report() : exam;
  }

  #report() {
    const { sql, ms, rows, plan, findings, firstRows, columns } = this.exam;
    return { ok: true, sql, ms, rows, columns, firstRows: firstRows.slice(0, 3), plan, findings, firstMs: this.first.ms };
  }

  #record(test) {
    this.tests.push({
      number: this.tests.length + 1, name: null, inPlace: false, current: false, best: false, cost: null, ...test,
      timesFaster: test.ms === null ? null : times(this.first.ms, test.ms),
    });
  }

  #opened(source, opened) {
    if (!opened.ok) {
      throw new Error(opened.reason);
    }
    this.source = source;
    this.open = true;
    this.tables = opened.tables;
    this.examples = opened.examples ?? [];
    this.inPlace = [];
    this.#clearRecord();
  }

  #clearRecord() {
    this.caseId = null;
    this.first = null;
    this.exam = null;
    this.tests = [];
    this.prescription = null;
  }

  #needsQuery() {
    return { ok: false, reason: "Examine a query first." };
  }
}

export { CASES, ENGINE_NAMES };
