// Do real servers accept what the clinic writes, and do they use the indexes it tested on SQLite?
// Runs the clinic's own statements (change, check, undo) and counts the pages each query reads. Not part of `npm test`.
//
//   npm install --no-save @electric-sql/pglite && node tests/real-server-check.mjs postgresql
//   npm install --no-save mysql2 && node tests/real-server-check.mjs mysql mysql://root@127.0.0.1:3306
//
// PostgreSQL runs inside Node (PGlite). MySQL needs a test server: the script creates a database there and drops it.
import { writePrescription } from "../js/prescription.js";
import { CASES } from "../js/sample-shop.js";

const DATABASE = "slow_query_clinic_check";
const [engine, address] = process.argv.slice(2);

const SHOP = {
  postgresql: [
    "CREATE TABLE customers (id int PRIMARY KEY, name varchar(100) NOT NULL, email varchar(200) NOT NULL, city varchar(50) NOT NULL, joined_at date NOT NULL)",
    "CREATE TABLE orders (id int PRIMARY KEY, customer_id int NOT NULL, status varchar(20) NOT NULL, ordered_at timestamp NOT NULL, total decimal(10, 2) NOT NULL)",
    "CREATE TABLE \"Order Details\" (id int PRIMARY KEY, \"Unit Price\" decimal(10, 2), seen_at timestamptz)",
    "INSERT INTO customers SELECT i, 'Customer ' || i, 'customer' || i || '@example.com', 'Lahore', date '2023-01-01' + i % 1400 FROM generate_series(1, 20000) i",
    `INSERT INTO orders SELECT i, (i * 7919) % 20000 + 1, CASE WHEN part < 90 THEN 'delivered' WHEN part < 95 THEN 'cancelled' WHEN part < 98 THEN 'shipped' ELSE 'pending' END,
       timestamp '2024-01-01' + i * interval '12 minutes', 5 + (i * 104729 % 50000) / 100.0
     FROM (SELECT i, (i * 2654435761 % 4294967296) / 65536 % 100 AS part FROM generate_series(1::bigint, 120000) i) x`,
  ],
  mysql: [
    "SET SESSION cte_max_recursion_depth = 200000",
    "CREATE TABLE customers (id int PRIMARY KEY, name varchar(100) NOT NULL, email varchar(200) NOT NULL, city varchar(50) NOT NULL, joined_at date NOT NULL)",
    "CREATE TABLE orders (id int PRIMARY KEY, customer_id int NOT NULL, status varchar(20) NOT NULL, ordered_at datetime NOT NULL, total decimal(10, 2) NOT NULL)",
    "CREATE TABLE `Order Details` (id int PRIMARY KEY, `Unit Price` decimal(10, 2), seen_at timestamp NULL)",
    `INSERT INTO customers WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
     SELECT i, CONCAT('Customer ', i), CONCAT('customer', i, '@example.com'), 'Lahore', DATE_ADD('2023-01-01', INTERVAL i % 1400 DAY) FROM n`,
    `INSERT INTO orders WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120000)
     SELECT i, (i * 7919) % 20000 + 1, CASE WHEN part < 90 THEN 'delivered' WHEN part < 95 THEN 'cancelled' WHEN part < 98 THEN 'shipped' ELSE 'pending' END,
       DATE_ADD('2024-01-01', INTERVAL i * 12 MINUTE), 5 + (i * 104729 % 50000) / 100.0
     FROM (SELECT i, ((i * 2654435761) % 4294967296) DIV 65536 % 100 AS part FROM n) x`,
  ],
};

const OPEN = {
  async postgresql() {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite();
    const run = async (sql) => (await db.query(sql)).rows;
    return {
      run,
      version: (await run("SELECT version() AS v"))[0].v.split(" on ")[0],
      settle: () => db.exec("VACUUM ANALYZE"),
      /** The first Buffers line belongs to the whole query. */
      async pages(check) {
        const plan = (await run(check)).map((row) => row["QUERY PLAN"]);
        const buffers = plan.find((line) => line.includes("Buffers:")) ?? "";
        const read = [...buffers.matchAll(/(?:hit|read)=(\d+)/g)].reduce((sum, [, one]) => sum + Number(one), 0);
        return [read, plan.join("\n")];
      },
      close: () => db.close(),
    };
  },
  async mysql() {
    const { default: mysql } = await import("mysql2/promise");
    const db = await mysql.createConnection(address);
    const run = async (sql) => (await db.query(sql))[0];
    if ((await run(`SHOW DATABASES LIKE '${DATABASE}'`)).length) {
      throw new Error(`A database named ${DATABASE} exists. Look at it, then drop it yourself.`);
    }
    await run(`CREATE DATABASE ${DATABASE}`);
    await run(`USE ${DATABASE}`);
    const counter = async () => Number((await run("SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read_requests'"))[0].Value);
    return {
      run,
      version: `MySQL ${(await run("SELECT VERSION() AS v"))[0].v}`,
      settle: () => run("ANALYZE TABLE orders, customers"),
      /** The counter is for the whole server: the smallest of five runs leaves out its own background work. */
      async pages(check) {
        const plan = Object.values((await run(check))[0]).join("\n");
        const reads = [];
        for (let i = 0; i < 5; i += 1) {
          const before = await counter();
          await run(check.replace(/^EXPLAIN ANALYZE\s/, ""));
          reads.push(await counter() - before);
        }
        return [Math.min(...reads), plan];
      },
      async close() {
        await run(`DROP DATABASE ${DATABASE}`);
        await db.end();
      },
    };
  },
};

if (!OPEN[engine]) {
  console.error("Say which server: postgresql or mysql.");
  process.exit(2);
}

const query = (id) => CASES.find((one) => one.id === id).sql;
const oneDay = query("date_function").replace(/date\(ordered_at\) = '2026-03-14'/, "ordered_at >= '2026-03-14' AND ordered_at < '2026-03-15'");
const PENDING = "WHERE status = 'pending'";
// [name, query, index columns, WHERE, INCLUDE]
const MEASURED = [
  ["last orders", query("customer_history")],
  ["last orders", query("customer_history"), "customer_id"],
  ["one day", oneDay],
  ["one day", oneDay, "ordered_at"],
  ["one day", oneDay, "ordered_at, total"],
  ["one day", oneDay, "ordered_at", "", "total"],
  ["pending", query("pending_queue")],
  ["pending", query("pending_queue"), "status, ordered_at"],
  ["pending", query("pending_queue"), "status, ordered_at, customer_id"],
  ["pending", query("pending_queue"), "status, ordered_at", "", "id, customer_id"],
  ["pending", query("pending_queue"), "ordered_at", PENDING],
  ["pending", query("pending_queue"), "ordered_at", PENDING, "id, customer_id"],
  ["spend", query("spend_per_customer")],
  ["spend", query("spend_per_customer"), "customer_id"],
  ["spend", query("spend_per_customer"), "customer_id, total"],
];
// Indexes that SQLite accepts and that need care elsewhere. A refusal is fine only when the statement warns about it.
const ODD = [
  ["orders", "date(ordered_at)"], ["orders", "lower(status), id DESC"], ["orders", "status || 'x', id"], ["orders", "status COLLATE NOCASE DESC"],
  ["orders", "total * 2"], ["orders", "substr(status, 1, 3)"], ["orders", "strftime('%Y', ordered_at)"], ["orders", "ifnull(status, 'a')"],
  ["orders", "id", "WHERE status = 'pending'", true], ["orders", "customer_id, id", "", true], ["Order Details", "\"Unit Price\""], ["Order Details", "date(seen_at)"],
  ["orders", "ordered_at", "WHERE date(ordered_at) > '2026-01-01'"], ["orders", "[status]"], ["orders", "CASE WHEN status = 'pending' THEN 1 END"], ["orders", "status IS NULL"],
];

const bareText = (sql) => sql.replace(/^--.*$/gm, "").trim();
const db = await OPEN[engine]();
let wrong = 0;
const each = async (sql) => {
  for (const one of bareText(sql).split(/;\s*(?:\n|$)/).filter((text) => text.trim())) {
    await db.run(one);
  }
};
try {
  console.log(`${db.version}\n\nPages read`);
  for (const sql of SHOP[engine]) {
    await db.run(sql);
  }
  for (const [name, sql, columns, where = "", include] of MEASURED) {
    if (engine === "mysql" && (include || where)) {
      continue;
    }
    const written = writePrescription(engine, [{ name: "ix_test", table: "orders", columns: columns ?? "id", where, unique: false }], sql, false);
    if (columns) {
      await each(include ? written.change.replace(/(\nON orders \([^)]*\))/, `$1 INCLUDE (${include})`) : written.change);
    }
    await db.settle();
    const [pages, plan] = await db.pages(bareText(written.check).replace(/;$/, ""));
    const index = columns ? `(${columns})${include ? ` INCLUDE (${include})` : ""} ${where}` : "none";
    console.log(`  ${name.padEnd(12)} ${index.padEnd(62)} ${String(pages).padStart(6)}${columns && !plan.includes("ix_test") ? "  index ignored" : ""}`);
    if (columns) {
      await each(written.undo);
    }
  }

  console.log("\nStatements");
  const attempt = async (label, text, undo) => {
    try {
      await each(text);
      console.log(`  accepted  ${label}`);
      if (undo) {
        await each(undo);
      }
    } catch (error) {
      const warned = /-- (?:Rewrite before|If PostgreSQL says)/.test(text);
      wrong += warned ? 0 : 1;
      console.log(`  ${warned ? "refused, with a warning" : "REFUSED WITHOUT A WARNING"}  ${label}: ${error.message}`);
    }
  };
  for (const one of CASES) {
    await attempt(`the query "${one.title}"`, writePrescription(engine, [{ name: "ix", table: "orders", columns: "id", where: "" }], one.sql, false).check);
  }
  for (const [table, columns, where = "", unique = false] of ODD) {
    const written = writePrescription(engine, [{ name: "ix_odd", table, columns, where, unique }], "SELECT 1", false);
    await attempt(`${unique ? "unique " : ""}index on ${table} (${columns}) ${where}`, written.change, written.undo);
  }
} finally {
  await db.close();
}
console.log(wrong ? `\n${wrong} statements were refused without a warning.` : "\nEvery refused statement carried a warning.");
process.exitCode = wrong ? 1 : 0;
