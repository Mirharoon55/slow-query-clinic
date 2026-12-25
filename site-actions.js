// Registers this website's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// Every action calls the operation that the page's own buttons call, so one set of rules
// holds for both. A refusal comes back as {ok: false, reason, field}; nothing throws.

import { App } from "./app.js";
import { CASES, MAX_ROWS } from "./js/clinic.js";
import { DIAGNOSE_INPUT, Diagnosis } from "./js/diagnose.js";
import { ENGINE_NAMES } from "./js/prescription.js";

const BY = "assistant";
const text = (description, maxLength = 8000) => ({ type: "string", minLength: 1, maxLength, description });
const input = (properties = {}) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

/**
 * Describes the clinic's operations as actions the agents can call.
 *
 * The runtime validates arguments against inputSchema before execute runs, and asks the
 * visitor to confirm the "irreversible" action first. A "write" changes only what the
 * visitor can undo on the page.
 */
class SiteActions {
  static ACTIONS = [
    {
      name: "get_clinic_state",
      description: "Read the page now: tables with row counts and indexes, sample cases, the current query with its measured time, plan and findings, every test so far, indexes in place, the prescription and the version. Call it before answering about any of these, and again after the visitor may have used the page.",
      effect: "read",
      inputSchema: input(),
      execute: () => App.page.getState(),
    },
    {
      name: "load_sample_case",
      description: "Open one of the sample slow queries and measure it. It clears the current query's tests and added indexes, so call it only when the visitor asks for a sample.",
      effect: "write",
      inputSchema: input({ case_id: { type: "string", enum: CASES.map((one) => one.id), description: "The sample's id from website_get_clinic_state." } }),
      execute: (args) => App.page.openCase(args.case_id),
    },
    {
      name: "examine_query",
      description: "Run the visitor's SELECT on the open tables; return time, rows, plan and findings. It becomes the current query and clears earlier tests, so call it only when the visitor asks about a new query.",
      effect: "write",
      inputSchema: input({ sql: text("One SELECT statement on the open tables.") }),
      execute: (args) => App.page.examine(args.sql),
    },
    {
      name: "find_best_index",
      description: "Build and time several candidate indexes for the current query, and name the best one. It keeps none of them: pass the best one's sql to website_try_index to put it in place. Call it only when the visitor asks for a fix or an index.",
      effect: "write",
      inputSchema: input(),
      execute: () => App.page.findBestIndex(BY),
    },
    {
      name: "try_index",
      description: "Create one index, time the current query with it, and leave it in place. Tells whether the query used it. Call it only when the visitor asks to test an index.",
      effect: "write",
      inputSchema: input({ index_sql: text("One CREATE INDEX statement on an open table.", 2000) }),
      execute: async (args) => SiteActions.nameField(await App.page.tryIndex(args.index_sql, BY), "index_sql"),
    },
    {
      name: "try_rewrite",
      description: "Time another way to write the current query and compare the rows. It is kept only if the rows are the same. Call it only when the visitor asks for a fix or a rewrite.",
      effect: "write",
      inputSchema: input({ rewrite: text("The rewritten SELECT, meant to return the same rows.") }),
      execute: async (args) => SiteActions.nameField(await App.page.tryRewrite(args.rewrite, BY), "rewrite"),
    },
    {
      name: "remove_index",
      description: "Remove one index that was added here and time the query again. Call it only when the visitor asks.",
      effect: "write",
      inputSchema: input({ name: text("The index name from indexesInPlace.", 200) }),
      execute: (args) => App.page.removeIndex(args.name),
    },
    {
      name: "measure_side_effects",
      description: "Measure what an index in place costs: its size, and the time to insert 2,000 rows with and without it. The result is added to the chart, so call it only when the visitor asks about cost, size or slower writes.",
      effect: "write",
      inputSchema: input({ name: text("The index name from indexesInPlace.", 200) }),
      execute: (args) => App.page.sideEffects(args.name),
    },
    {
      name: "write_prescription",
      description: "Write the tested fix as statements for one database engine, with a check and an undo, and show it on the page. Nothing runs on a real database. Call it only when the visitor asks for it and names the engine.",
      effect: "write",
      inputSchema: input({ engine: { type: "string", enum: ENGINE_NAMES, description: "The visitor's database engine." } }),
      execute: (args) => App.page.prescribe(args.engine),
    },
    {
      name: "reset_clinic",
      description: "Remove every added index and go back to the original query. Call it only when the visitor asks to start again.",
      effect: "write",
      inputSchema: input(),
      execute: () => App.page.reset(),
    },
    {
      name: "load_own_tables",
      description: "Replace the open database with the visitor's own tables, filled with made-up rows. All tests so far are lost. First call website_get_clinic_state in the same turn and pass its version. The page then asks the visitor to confirm.",
      effect: "irreversible",
      inputSchema: input({
        schema_sql: text("The visitor's CREATE TABLE and CREATE INDEX statements, unchanged.", 20000),
        rows_per_table: { type: "integer", minimum: 1000, maximum: MAX_ROWS, description: "Rows to make up per table. Use 50000 unless the visitor says otherwise." },
        expected_version: { type: "integer", minimum: 0, description: "The version from website_get_clinic_state in this turn." },
      }),
      execute: SiteActions.loadOwnTables,
    },
    {
      name: "diagnose_query",
      description: "Test one slow SELECT on empty tables filled with made-up rows, away from the open page. Needs the CREATE TABLE statements. Returns the measured time before, the plan's findings, and the best single-table index with its measured time. Changes nothing on the page.",
      effect: "read",
      inputSchema: DIAGNOSE_INPUT,
      execute: Diagnosis.run,
    },
  ];

  /**
   * Register every site action with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    SiteActions.ACTIONS.forEach((action) => actions.register(action));
  }

  /**
   * Give the arguments the names that the page's own form uses.
   *
   * :param args: The action's arguments.
   * :return: The request for App.page.checkOwnTables() and App.page.openOwnTables().
   */
  static ownTablesRequest(args) {
    return { schemaSql: args.schema_sql, rowsPerTable: args.rows_per_table, expectedVersion: args.expected_version };
  }

  /**
   * Give a refusal the name of this action's own argument, so the agent knows what to correct.
   *
   * :param result: What the operation returned.
   * :param field: The argument that holds the visitor's SQL.
   * :return: The same result, with the field renamed when it was refused.
   */
  static nameField(result, field) {
    return result.ok || !result.field ? result : { ...result, field };
  }

  /**
   * Open the visitor's tables through the same function the page's own form uses.
   *
   * :param args: The validated, visitor-confirmed arguments.
   * :return: A promise of the new tables, or {ok: false, reason, field} when refused.
   */
  static async loadOwnTables(args) {
    const request = SiteActions.ownTablesRequest(args);
    const check = App.page.checkOwnTables(request);
    if (!check.ok) {
      return check;
    }
    return SiteActions.nameField(await App.page.openOwnTables(request), "schema_sql");
  }
}

export const ownTablesRequest = SiteActions.ownTablesRequest;

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
