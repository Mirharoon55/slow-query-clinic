import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { ClinicEngine } from "../js/clinic-engine.js";
import { Clinic } from "../js/clinic.js";
import { ENGINE_NAMES, writePrescription } from "../js/prescription.js";
import { readBesides } from "../js/sql-reader.js";
import { DropChart } from "../js/drop-chart.js";

const SQL = await createRequire(import.meta.url)("../vendor/sql-wasm.js")();

/** The engine without a worker. `stopNext` plays a query that ran too long. */
class DirectClient {
  engine = new ClinicEngine(SQL);
  stopNext = false;
  async call(method, ...args) {
    if (this.stopNext) {
      this.stopNext = false;
      this.engine = new ClinicEngine(SQL);
      return { ok: false, timedOut: true, reason: "Stopped: it took more than 20 seconds." };
    }
    return structuredClone(this.engine[method](...structuredClone(args)));
  }
}

const client = new DirectClient();
const clinic = new Clinic(client);
await clinic.start();

test("a visit from complaint to prescription", async () => {
  assert.equal((await clinic.tryIndex("CREATE INDEX a ON orders (id)")).ok, false, "needs a query first");
  const opened = await clinic.openCase("pending_queue");
  assert.equal(opened.ok, true);
  assert.ok(opened.findings.some((one) => one.kind === "full_scan"));
  const found = await clinic.findBestIndex("assistant");
  assert.match(found.best.sql, /\(status, ordered_at/);
  assert.equal(clinic.inPlace.length, 0);
  assert.equal(clinic.tests.filter((one) => one.best).length, 1);
  const tried = await clinic.tryIndex(found.best.sql);
  assert.ok(tried.timesFasterThanFirst > 10 && tried.sameRows && tried.usedBySqlite);
  const cost = await clinic.sideEffects(tried.name);
  assert.ok(cost.insertMsWith > cost.insertMsWithout);
  assert.equal(clinic.tests.at(-1).cost.rows, 2000);
  const written = await clinic.prescribe("sqlserver");
  assert.match(written.change, /CREATE INDEX .* ON dbo\.orders|CREATE INDEX [\s\S]*ON dbo\.orders/);
  assert.ok(JSON.stringify(clinic.getState()).length < 60000);
  await clinic.removeIndex(tried.name);
  assert.equal(clinic.inPlace.length, 0);
  assert.equal(clinic.prescription, null);
  assert.ok(clinic.exam.ms > tried.afterMs * 5, "slow again without the index");
});

test("a rewrite must return the same rows, and the next index is tested on it", async () => {
  await clinic.openCase("date_function");
  const wrong = await clinic.tryRewrite("SELECT COUNT(*) AS orders, ROUND(SUM(total), 2) AS revenue FROM orders WHERE ordered_at >= '2026-03-14'");
  assert.equal(wrong.sameRows, false);
  assert.match(clinic.exam.sql, /date\(/);
  const right = await clinic.tryRewrite("SELECT COUNT(*) AS orders, ROUND(SUM(total), 2) AS revenue FROM orders WHERE ordered_at >= '2026-03-14' AND ordered_at < '2026-03-15'");
  assert.equal(right.sameRows, true);
  const tried = await clinic.tryIndex("CREATE INDEX ix_day ON orders (ordered_at, total)");
  assert.ok(tried.timesFasterThanFirst > 20);
  assert.match((await clinic.prescribe("postgresql")).change, /CONCURRENTLY[\s\S]*Use this query/);
  const ignored = await clinic.tryIndex("CREATE INDEX ix_ignored ON customers (city)");
  assert.equal(ignored.usedBySqlite, false);
  assert.equal(clinic.tests.at(-1).ms, null, "an ignored index gets no time");
  const written = await clinic.prescribe("postgresql");
  assert.doesNotMatch(written.change, /ix_ignored/);
  assert.match(written.note, /ix_ignored/);
  await clinic.useOriginal();
  assert.match(clinic.exam.sql, /date\(/);
  await clinic.reset();
  assert.equal(clinic.tests.length, 0);
  assert.equal(clinic.caseId, "date_function");
});

test("a stopped query brings the same database back, indexes included", async () => {
  await clinic.openCase("customer_history");
  await clinic.tryIndex("CREATE INDEX ix_keep ON orders (customer_id, ordered_at)");
  client.stopNext = true;
  const stopped = await clinic.examine("SELECT COUNT(*) FROM orders a, orders b");
  assert.equal(stopped.ok, false);
  assert.match(stopped.reason, /ready again/);
  assert.equal(clinic.tests.length, 1, "the record is kept");
  assert.equal((await clinic.removeIndex("ix_keep")).removed, "ix_keep");
});

test("own tables: checked first, then replace everything", async () => {
  const schemaSql = "CREATE TABLE tickets (id INT IDENTITY PRIMARY KEY, status VARCHAR(20), opened_at DATETIME);";
  assert.equal(clinic.checkOwnTables({ schemaSql: "DROP TABLE orders" }).field, "schema_sql");
  assert.equal(clinic.checkOwnTables({ schemaSql, rowsPerTable: 5 }).field, "rows_per_table");
  assert.equal(clinic.checkOwnTables({ schemaSql, expectedVersion: 1 }).field, "expected_version");
  assert.deepEqual(clinic.checkOwnTables({ schemaSql, rowsPerTable: 2000, expectedVersion: clinic.version }).names, ["tickets"]);
  const opened = await clinic.openOwnTables({ schemaSql, rowsPerTable: 2000 });
  assert.equal(opened.tables[0].rows, 2000);
  assert.equal(clinic.exam, null);
  assert.equal((await clinic.openCase("deep_page")).ok, true, "a sample case brings the shop back");
  assert.equal(clinic.source, "shop");
});

test("chart labels never cover a mark, also on a phone", () => {
  const measured = (ms, sameRows = true) => ({ ms, sameRows, timesFaster: 7.5 / ms });
  const runs = [
    [measured(0.024)],
    [measured(7.4), measured(0.024), measured(0.5), { ms: null, sameRows: null }, measured(12)],
    [measured(9), measured(7.4), measured(0.021), measured(0.02), measured(6.9), measured(0.4, false), measured(11)],
  ];
  for (const width of [320, 358, 900]) {
    for (const run of runs) {
      const plan = DropChart.layout(7.5, run, width);
      assert.equal(plan.labels.length, 2);
      for (const label of plan.labels) {
        assert.ok(label.left >= plan.left && label.right <= plan.right + 1, `${label.text} fits at ${width}`);
        for (const mark of plan.marks.filter((one) => one.y !== null)) {
          const beside = label.right <= mark.x - 6 || label.left >= mark.x + 6;
          const apart = label.bottom <= Math.min(mark.y, plan.firstY) - 6 || label.top >= Math.max(mark.y, plan.firstY) + 6;
          assert.ok(beside || apart, `${label.text} is clear of a mark at ${width}, ${run.length} tests`);
        }
      }
    }
  }
});

test("SQL Server never gets a LIMIT it cannot run", () => {
  const index = { name: "ix_t_a", table: "t", columns: "a", unique: false, where: "" };
  const check = (engine, query, rewritten = false) => writePrescription(engine, [index], query, rewritten).check.replace("SET STATISTICS IO, TIME ON;\n", "");
  for (const [given, expected] of [
    ["SELECT a FROM t ORDER BY a DESC\nLIMIT 20", "SELECT a FROM t ORDER BY a DESC\nOFFSET 0 ROWS FETCH NEXT 20 ROWS ONLY;"],
    ["SELECT a FROM t ORDER BY a LIMIT 20 OFFSET 100;", "SELECT a FROM t ORDER BY a OFFSET 100 ROWS FETCH NEXT 20 ROWS ONLY;"],
    ["SELECT a FROM t ORDER BY a LIMIT 100, 20", "SELECT a FROM t ORDER BY a OFFSET 100 ROWS FETCH NEXT 20 ROWS ONLY;"],
    ["SELECT DISTINCT a FROM t\nLIMIT 5", "SELECT DISTINCT TOP (5) a FROM t;"],
    ["WITH x AS (SELECT a FROM t ORDER BY a) SELECT a FROM x LIMIT 5", "WITH x AS (SELECT a FROM t ORDER BY a) SELECT TOP (5) a FROM x;"],
    ["SELECT 'limit 5' AS a FROM t", "SELECT 'limit 5' AS a FROM t;"],
  ]) {
    assert.equal(check("sqlserver", given), expected);
  }
  for (const left of ["SELECT a FROM (SELECT a FROM t LIMIT 5) x", "SELECT a FROM t LIMIT 5 OFFSET 9", "SELECT a FROM t UNION SELECT b FROM t LIMIT 5"]) {
    assert.match(check("sqlserver", left), /^-- SQL Server has no LIMIT/);
  }
  assert.doesNotMatch(writePrescription("sqlserver", [index], "SELECT a FROM t ORDER BY a LIMIT 5", true).change, /LIMIT/);
  assert.match(check("postgresql", "SELECT a FROM t ORDER BY a LIMIT 5"), /LIMIT 5;$/);
});

test("a statement says which columns the index lacks, so the other database does not scan anyway", async () => {
  await clinic.openCase("pending_queue");
  assert.equal((await clinic.tryIndex("CREATE INDEX ix_pending ON orders (ordered_at) WHERE status = 'pending'")).usedBySqlite, true);
  const change = async (engine) => (await clinic.prescribe(engine)).change;
  assert.match(await change("sqlserver"), /also reads customer_id, which[\s\S]*If SQL Server still scans the table, add INCLUDE \(customer_id\) after/);
  assert.match(await change("postgresql"), /add INCLUDE \(id, customer_id\)/);
  assert.match(await change("mysql"), /add customer_id, status at the end/);
  assert.doesNotMatch(await change("sqlite"), /--/);
  await clinic.removeIndex("ix_pending");
  assert.equal((await clinic.tryIndex("CREATE INDEX ix_all ON orders (status, ordered_at, customer_id)")).usedBySqlite, true);
  assert.doesNotMatch(await change("sqlserver"), /also reads/);
  await clinic.removeIndex("ix_all");
  const besides = (sql) => readBesides(sql, clinic.tables, { table: "orders", columns: "status" });
  assert.equal(besides("SELECT o.* FROM orders o WHERE status = 'pending'").star, true);
  assert.equal(besides("SELECT COUNT(*), SUM(total * 2) FROM orders").star, false);
});

test("prescriptions for every engine say how to check and how to undo", () => {
  const index = { name: "ix_a", table: "orders", columns: "a, b", where: "", unique: false };
  for (const engine of ENGINE_NAMES) {
    const written = writePrescription(engine, [index], "SELECT 1", false);
    assert.ok(written.ok && written.change.includes("ix_a") && written.undo.includes("DROP INDEX"));
    assert.ok(!/undefined|null/.test(written.change + written.check + written.undo), engine);
  }
  assert.equal(writePrescription("oracle", [index], "SELECT 1").ok, false);
  assert.equal(writePrescription("mysql", [], "SELECT 1", false).ok, false);
});

test("a statement for another database never carries what only SQLite accepts", () => {
  const write = (engine, columns, more = {}, query = "SELECT 1") => writePrescription(engine, [{ name: "ix_a", table: "orders", columns, where: "", unique: false, ...more }], query, false);
  // Express and Standard refuse ONLINE = ON, so it may only be a comment.
  assert.match(write("sqlserver", "a").change, /^CREATE INDEX ix_a\nON dbo\.orders \(a\);\n-- .*ONLINE = ON/);
  assert.ok(write("sqlserver", "date(ordered_at)").change.split("\n").every((line) => line.startsWith("--")));
  // Found on a real MySQL: "LOCK=NONE is not supported" for an index on an expression.
  assert.match(write("mysql", "a, lower(b) DESC").change, /blocks writes[\s\S]*\(a, \(lower\(b\)\) DESC\),[\s\S]*LOCK = SHARED/);
  assert.match(write("mysql", "a, b DESC").change, /^ALTER TABLE[\s\S]*LOCK = NONE/);
  assert.match(write("postgresql", "a || b, c").change, /\(\(a \|\| b\), c\)/);
  // Found on a real PostgreSQL: to_char() and date(timestamptz) are refused in an index, date(timestamp) is not.
  assert.match(write("postgresql", "date(a)").change, /IMMUTABLE[\s\S]*compare it with a range/);
  assert.match(write("postgresql", "a", { where: "WHERE strftime('%Y', a) = '2026'" }).change, /IMMUTABLE/);
  assert.doesNotMatch(write("postgresql", "lower(a), update_date").change, /IMMUTABLE/);
  assert.match(write("postgresql", "a COLLATE NOCASE DESC").change, /COLLATE is left out[\s\S]*\(a DESC\)/);
  assert.match(write("sqlite", "a COLLATE NOCASE").change, /\(a COLLATE NOCASE\)/);
  assert.doesNotMatch(write("mysql", "a", { unique: true, where: "WHERE b = 1" }).change, /ADD UNIQUE/);
  for (const [engine, table, column] of [["sqlserver", "dbo.[Order Details]", "[Unit Price]"], ["postgresql", '"Order Details"', '"Unit Price"'], ["mysql", "`Order Details`", "`Unit Price`"]]) {
    const written = write(engine, '"Unit Price"', { table: "Order Details" }, "SELECT 'a \"b\"' FROM [Order Details]");
    assert.ok(written.change.includes(table) && written.change.includes(`(${column})`), written.change);
    assert.ok(written.check.includes(`'a "b"' FROM ${table.replace("dbo.", "")}`), written.check);
  }
  assert.match(write("mysql", "a", { table: "order" }).undo, /ALTER TABLE `order`/);
  const query = "SELECT strftime('%Y', a), a || 'date(' FROM t";
  assert.match(write("sqlserver", "a", {}, query).check, /-- Rewrite before you run it\. In SQL Server, strftime\(\) is FORMAT or DATEPART; \|\| is CONCAT/);
  assert.match(write("postgresql", "a", {}, query).check, /strftime\(\) is to_char\.\n/);
  assert.doesNotMatch(write("sqlite", "a", {}, query).check, /Rewrite/);
});
