import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { CASES, ClinicEngine } from "../js/clinic-engine.js";

const initSqlJs = createRequire(import.meta.url)("../vendor/sql-wasm.js");
let clinic;
const sqlOf = (id) => CASES.find((one) => one.id === id).sql;
before(async () => {
  clinic = new ClinicEngine(await initSqlJs());
  clinic.openShop();
});

test("every sample case runs, returns rows and has a finding", () => {
  for (const one of CASES) {
    const seen = clinic.examine(one.sql);
    assert.ok(seen.ok && seen.rows > 0 && seen.findings.length > 0, `${one.id}: ${JSON.stringify(seen).slice(0, 300)}`);
    if (process.env.SHOW) console.log(one.id, seen.rows, seen.ms, seen.runs, seen.plan.map((p) => p.detail), seen.findings.map((f) => f.kind).join());
  }
});

test("the best index is found by measuring, and nothing is left behind", () => {
  for (const one of CASES) {
    const result = clinic.findBestIndex(one.sql);
    if (process.env.SHOW) console.log(one.id, result.before.ms, result.best?.sql, result.best?.ms, result.faster, result.tried.map((t) => [t.sql.split(" ON ")[1], t.used, t.ms, t.kilobytes].join(" ")));
    if (["customer_history", "pending_queue", "spend_per_customer"].includes(one.id)) assert.ok(result.faster > 3, one.id);
    if (one.id === "deep_page") assert.equal(result.best, null);
  }
  assert.equal(clinic.examine("SELECT name FROM sqlite_master WHERE name = 'clinic_trial'").rows, 0);
});

test("an index is measured before and after, stays, and can be removed", () => {
  const result = clinic.tryIndex("create index ix_c on orders (customer_id, ordered_at desc)", sqlOf("customer_history"));
  assert.ok(result.ok && result.used && result.sameRows && result.sameOrder && result.faster > 10, JSON.stringify(result).slice(0, 400));
  const cost = clinic.sideEffects("ix_c");
  if (process.env.SHOW) console.log(cost);
  assert.ok(cost.insertMsWith > cost.insertMsWithout && cost.kilobytes > 500);
  assert.equal(clinic.tables.find((t) => t.name === "orders").rows, clinic.examine("SELECT id FROM orders").rows);
  assert.equal(clinic.tryIndex("CREATE INDEX ix_c ON orders (total)", sqlOf("customer_history")).ok, false);
  assert.ok(clinic.removeIndex("IX_C").ok);
  assert.equal(clinic.removeIndex("ix_c").ok, false);
});

test("a rewrite is compared row by row", () => {
  const good = clinic.tryRewrite(sqlOf("deep_page"), "SELECT id, customer_id, total FROM orders WHERE id > 100000 ORDER BY id LIMIT 20");
  assert.ok(good.sameRows && good.sameOrder && good.faster > 10);
  const wrong = clinic.tryRewrite(sqlOf("deep_page"), "SELECT id, customer_id, total FROM orders WHERE id >= 100000 ORDER BY id LIMIT 20");
  assert.equal(wrong.sameRows, false);
  const turned = clinic.tryRewrite("SELECT id FROM products ORDER BY id", "SELECT id FROM products ORDER BY id DESC");
  assert.ok(turned.sameRows && !turned.sameOrder);
});

test("anything but one SELECT is refused with a reason", () => {
  for (const sql of ["", "DELETE FROM orders", "SELECT 1; SELECT 2", "WITH a AS (SELECT 1) DELETE FROM orders", "PRAGMA page_size", "SELECT nope FROM orders"]) {
    const result = clinic.examine(sql);
    assert.ok(!result.ok && result.reason, sql);
  }
  for (const sql of ["DROP TABLE orders", "CREATE INDEX a ON nowhere (x)", "CREATE INDEX a ON orders (nope)", "CREATE INDEX a ON orders (id); DROP TABLE orders"]) {
    assert.equal(clinic.tryIndex(sql, "SELECT 1").ok, false, sql);
  }
});

test("own tables from three databases are built and filled", () => {
  const scripts = {
    sqlserver: `USE Shop\nGO\nCREATE TABLE [dbo].[Customers]([Id] [int] IDENTITY(1,1) NOT NULL, [Name] [nvarchar](max) COLLATE Latin1_General_CI_AS NOT NULL, [CreatedOn] datetime2(7) NOT NULL DEFAULT (getdate()), CONSTRAINT [PK_Customers] PRIMARY KEY CLUSTERED ([Id] ASC)) ON [PRIMARY]\nGO\nCREATE TABLE dbo.Orders (Id INT IDENTITY(1,1) PRIMARY KEY, CustomerId INT NOT NULL, Status varchar(20) CHECK (Status IN ('Open','Paid')), Total decimal(18,2));\nCREATE NONCLUSTERED INDEX IX_A ON dbo.Orders (Status);`,
    postgres: `create table public.users (id uuid primary key default gen_random_uuid(), email text unique, is_admin boolean default false, created_at timestamp with time zone default now());\ncreate table events (id bigserial primary key, user_id uuid not null references public.users(id) on delete cascade, kind text, amount numeric(10,2) check (amount > 0));`,
    mysql: "CREATE TABLE `products` (`id` int unsigned NOT NULL AUTO_INCREMENT, `title` varchar(100) DEFAULT 'none', PRIMARY KEY (`id`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;\nCREATE TABLE `tags` (product_id int, tag_id int, primary key (product_id, tag_id));",
  };
  for (const [name, sql] of Object.entries(scripts)) {
    const result = clinic.openOwnTables(sql, 5000);
    if (process.env.SHOW) console.log(name, JSON.stringify(result).slice(0, 900));
    assert.ok(result.ok, `${name}: ${result.reason}`);
    assert.ok(result.tables.every((table) => table.rows >= 100), name);
  }
  assert.equal(clinic.openOwnTables("INSERT INTO a VALUES (1)").ok, false);
  assert.equal(clinic.openOwnTables("CREATE TABLE a (x int); DROP TABLE a").ok, false);
  assert.equal(clinic.tables[0].name, "products");
  clinic.openOwnTables(scripts.sqlserver, 50000);
  const best = clinic.findBestIndex("SELECT o.Id, o.Total FROM Orders o JOIN Customers c ON c.Id = o.CustomerId WHERE c.Id = 77");
  if (process.env.SHOW) console.log(best.before.plan, best.best, best.faster);
  assert.ok(best.best);
});

test("the best index is valid SQL when a table or column name needs quotes", async () => {
  const own = new ClinicEngine(await initSqlJs());
  assert.ok(own.openOwnTables("CREATE TABLE [Order Details] (Id int PRIMARY KEY, [Product Code] int NOT NULL, Note varchar(50) NOT NULL);", 20000).ok);
  const query = "SELECT Id, Note FROM [Order Details] WHERE [Product Code] = 7";
  const { ok, best, tried } = own.findBestIndex(query);
  assert.ok(ok);
  for (const one of best ? [best, ...tried] : tried) {
    const result = own.tryIndex(one.sql, query);
    assert.ok(result.ok, `${one.sql}: ${result.reason}`);
    own.removeIndex(result.treatment.name);
  }
});
