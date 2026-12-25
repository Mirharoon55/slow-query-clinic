// The action this site shares with other agent sites, through its action bridge.
// The build names this file in bridge/agent-manifest.json. When another site's assistant
// calls this site, the bridge loads it in a hidden frame on this site's origin, which has
// no page. Only the names in the manifest's "actions.agentTools" reach a partner's agents.

import { DIAGNOSE_INPUT, Diagnosis } from "../js/diagnose.js";

/**
 * Shares one read with any site: test a slow query on made-up rows and return the best index.
 *
 * It uses only what the caller sends, on a database that exists for that one call, so
 * there is nothing of the site or of another visitor to see. That is why every site may call it.
 */
class BridgeActions {
  /**
   * Register the shared read.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register(BridgeActions.diagnoseAction());
  }

  /**
   * Describe the shared read. The page's own action has the same name and input.
   *
   * :return: The action definition.
   */
  static diagnoseAction() {
    return {
      name: "diagnose_query",
      description: "Test one slow SELECT on empty tables filled with made-up rows, away from the open page. Needs the CREATE TABLE statements. Returns the measured time before, the plan's findings, and the best single-table index with its measured time.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      inputSchema: DIAGNOSE_INPUT,
      execute: Diagnosis.run,
    };
  }
}

// The bridge calls the module's registerActions export.
export const registerActions = BridgeActions.registerActions;
