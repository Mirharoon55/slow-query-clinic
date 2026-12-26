# Slow Query Clinic

**Live page: https://mirharoon55.github.io/slow-query-clinic/**

Paste a slow SQL query, test fixes on a real database, and leave with a change you have
measured. The database is SQLite, compiled to WebAssembly, and it runs inside the browser tab.

An AI assistant can guess an index for you. It usually can't tell you whether the index
worked. Here two agents share the page with you: they run the query, build an index, run the
query again, check that the rows are still the same, and every test appears in the same chart
and table you use yourself.

## Try it without an assistant

Nothing to install and no key needed.

1. Pick one of the six cases and select **Examine**. You see the time, the query plan and what
   it means in plain words.
2. Select **Find the best index**. The clinic builds several indexes, measures each one and
   marks the smallest that is about as fast as the fastest.
3. Put it in place, then write it for SQL Server, PostgreSQL, MySQL or SQLite.
4. Try to beat it: write your own index, or another way to write the query. The clinic compares
   the rows, so a faster query that returns something else is caught.

| Case | What it teaches |
|---|---|
| A customer's last orders | No index matches the filter, so every order is read to find six |
| One day's sales | A function around a column hides it from an index |
| The pending queue | Column order: the equality column first, then the range or sort |
| Spend per customer | The inner query runs once per customer |
| Page 5,000 of the list | `OFFSET` reads every row it skips |
| Emails that end in 77 | A pattern that starts with a wildcard: no ordinary index helps |

**Use my own tables** takes `CREATE TABLE` statements from any of the four databases and fills
them with made-up rows. You never need to paste real data.

## Try it with the assistant

Under **Ask the query doctor**, open the AI model settings, choose a provider, paste your own
API key and start. Then ask:

- "Why is this query slow?"
- "Find the best index for it and put it in place."
- "What does that index cost me when I insert rows?"
- "Create this index on my production server." (It has no way to do that, and its instructions are to say so.)

Good to know before you paste a key:

- Your messages and the page data the assistant reads go to the LLM provider you choose. There
  is no server of ours in between.
- Use a key with a low spending limit. When you finish, delete the saved setup and close the
  tab: the tab keeps using the key until it is closed.

### The two agents

| Agent | Job |
|---|---|
| `query_doctor` | Talks to you, reads the plan, tests indexes and rewrites |
| `index_pharmacist` | Measures what an index costs in space and slower inserts, and writes the statements for your database |

They use the page's own functions, 12 in all, and nothing else. Eleven work on the open page.
Replacing the open database is the only one that can't be undone, so the browser asks you
first. Every bad input comes back with a reason and the field it belongs to.

## Call it from another agent site

The network URL is:

```
https://mirharoon55.github.io/slow-query-clinic/slow_query_clinic
```

Another site's assistant gets exactly one function, `diagnose_query`. It takes `CREATE TABLE`
statements and one `SELECT`, builds a separate database with made-up rows, and returns the time
before, the plan's findings and the best single-table index with its measured time. The
database is thrown away after the call. It can't see or change what a visitor has open.

## Run it on your computer

Any static file server works. Opening `index.html` from the disk does not, because browsers
don't load JavaScript modules that way. From this folder:

```shell
npx http-server -p 8093 --cors
```

Then open http://localhost:8093/. Agent sites on other origins can call your copy only if the
server sends `Access-Control-Allow-Origin: *`: `--cors` does that here, GitHub Pages does it
by itself, and the `_headers` file does it on Netlify.

The tests need Node.js 22 or later and no packages:

```shell
node --test "tests/*.test.mjs"
```

They run the real SQLite engine and drive the agents with a scripted model, so they need no key.

## Where things are

| Path | What it holds |
|---|---|
| `index.html`, `styles.css`, `app.js` | The page |
| `js/clinic-engine.js`, `js/clinic-worker.js` | The database, the timing and the index search, in a worker |
| `js/sql-reader.js`, `js/own-tables.js`, `js/prescription.js` | Reads your SQL, builds your tables, writes the statements |
| `js/diagnose.js` | The one-call diagnosis that other sites use |
| `site-actions.js`, `site.js` | The functions the agents may call, and the start of the assistant |
| `slow_query_clinic.hocon` | The two agents and their instructions |
| `bridge/` | What other agent sites may call |
| `agent-manifest.json`, `agent-mcp.json`, `links.json`, `.well-known/`, `slow_query_clinic.network.json` | What other agents read to find and call this site |
| `runtime/` | The agent runtime, unchanged |
| `vendor/`, `fonts/` | SQLite and the typeface |

The page loads no scripts from other sites, and a content security policy enforces that.

## What the numbers mean

Times are measured in your browser with SQLite. Another engine will show other numbers, but the
reason a query is slow is usually the same. Test the statements on a copy before production.

## Checked on a real SQL Server

`tests/sql-server-check.sql` builds the same kind of shop on SQL Server (120,000 orders), runs four
of the cases with and without an index, counts the 8 KB pages each query reads, and removes the
shop again. On SQL Server 2019 (LocalDB):

| Query | Index | Pages read |
|---|---|---|
| A customer's last orders | none | 671 |
| | `(customer_id)`, the clinic's pick | 20 |
| One day's sales, with a date range | none | 671 |
| | `(ordered_at)`, the clinic's pick | 410 |
| | `(ordered_at) INCLUDE (total)` | 2 |
| The pending queue | none | 671 |
| | `(status, ordered_at, customer_id)`, the clinic's pick | 4 |
| | `(status, ordered_at)` | 671, index ignored |
| | `(status, ordered_at) INCLUDE (customer_id)` | 4 |
| | `(ordered_at) WHERE status = 'pending'` | 671, index ignored |
| | `(ordered_at) INCLUDE (customer_id) WHERE status = 'pending'` | 3 |
| Spend per customer | none | 673 |
| | `(customer_id, total)`, the clinic's pick | 5 |
| | `(customer_id)` | 796, more than with no index |

SQLite has no `INCLUDE`. It used all the other indexes in this table, and each one made the query
much faster. SQL Server ignored two of them, because they lack a column the query reads. So the
statement for SQL Server, PostgreSQL and MySQL now names the missing columns.

One limit: the clinic picks by measured time, and two good indexes can be close. For the pending
queue it sometimes picks `(status, ordered_at)`, one of the two that SQL Server ignored. The
statement then tells you to add `INCLUDE (customer_id)`.

## Checked on real PostgreSQL and MySQL

`tests/real-server-check.mjs` builds the shop there, runs the clinic's own statements (change, check
and undo) and counts the pages each query reads. PostgreSQL runs inside Node, so it needs no server:

```shell
npm install --no-save @electric-sql/pglite
node tests/real-server-check.mjs postgresql
npm install --no-save mysql2
node tests/real-server-check.mjs mysql mysql://root@127.0.0.1:3306
```

For MySQL, give it a test server that nobody else uses: it creates a database there and drops it.
On PostgreSQL 19.0 (PGlite, 8 KB pages) and MySQL 8.4.8 (16 KB pages):

| Query | Index | PostgreSQL | MySQL |
|---|---|---|---|
| A customer's last orders | none | 1,000 | 460 |
| | `(customer_id)` | 8 | 25 |
| One day's sales, with a date range | none | 1,000 | 460 |
| | `(ordered_at)` | 5 | 366 |
| | `(ordered_at, total)` | 4 | 8 |
| The pending queue | none | 1,000 | 456 |
| | `(status, ordered_at)` | 22 | 204 |
| | `(status, ordered_at, customer_id)` | 22 | 7 |
| | `(status, ordered_at) INCLUDE (id, customer_id)` | 4 | not in MySQL |
| | `(ordered_at) WHERE status = 'pending'` | 21 | not in MySQL |
| Spend per customer | none | 40,003 | 18,409 |
| | `(customer_id)` | 323 | 849 |
| | `(customer_id, total)` | 124 | 129 |

A page that is read twice counts twice. Both servers used every index in this table, also the two
that SQL Server ignored. MySQL gains the most from the missing columns.

The check found two mistakes, both fixed. MySQL refuses `LOCK = NONE` for an index on an expression,
so that statement now says `LOCK = SHARED` and warns that writes wait. PostgreSQL refuses `to_char()`
in an index, and `date()` of a text or `timestamptz` column, so the statement now says so. Functions
that only SQLite has are still yours to replace: the statement names each one.

## Licences

The clinic is under the [MIT licence](LICENSE). It includes the agent runtime from the Open
Agentic Web project ([Apache 2.0](runtime/LICENSE.txt)), [sql.js](vendor/SQLJS-LICENSE.txt)
(MIT) and the B612 typeface ([Open Font License](fonts/OFL.txt)).
