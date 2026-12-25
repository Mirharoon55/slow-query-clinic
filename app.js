// The page: draws the clinic's record and passes the visitor's clicks to it.
// The assistant's tools (site-actions.js) call the same App.page operations, so both see one state.

import { Clinic, CASES, ENGINE_NAMES } from "./js/clinic.js";
import { ClinicClient } from "./js/clinic-client.js";
import { DropChart, formatMs } from "./js/drop-chart.js";
import { engineLabel } from "./js/prescription.js";

const $ = (id) => document.getElementById(id);

/** Make an element. Text always goes in as text, never as HTML. */
function el(tag, properties = {}, ...children) {
  const made = document.createElement(tag);
  for (const [name, value] of Object.entries(properties)) {
    if (name in made) {
      made[name] = value;
    } else {
      made.setAttribute(name, value);
    }
  }
  made.append(...children.filter((child) => child !== null));
  return made;
}

const shorten = (sql) => sql.replace(/^CREATE INDEX /i, "").replace(/\s+/g, " ");
const faster = (factor) => (factor >= 1.25 ? `${factor.toLocaleString("en-US")}x` : factor >= 0.8 ? "no change" : "slower");

export class App {
  /** The one page object. Buttons and the assistant's tools both use it. */
  static page = new Clinic(new ClinicClient());

  static async start() {
    const { page } = App;
    App.chart = new DropChart($("chart"), $("tooltip"));
    $("cases").append(...CASES.map((one) => el("li", {}, el("button", { type: "button", id: `case-${one.id}`, onclick: () => App.#do(() => page.openCase(one.id), "sql-refusal") },
      el("b", { textContent: one.title }), el("span", { textContent: one.complaint })))));
    $("engine").append(...ENGINE_NAMES.map((name) => el("option", { value: name, textContent: engineLabel(name) })));
    App.#listen();
    page.onChange(App.render);
    try {
      await page.start();
      await page.openCase("customer_history");
    } catch (error) {
      console.error(error);
      $("clinic-status").textContent = "The database could not start in this browser. It needs WebAssembly and module workers.";
    }
  }

  static #listen() {
    const { page } = App;
    const submit = (id, run) => $(id).addEventListener("submit", (event) => {
      event.preventDefault();
      run();
    });
    submit("query-form", () => App.#do(() => page.examine($("sql").value), "sql-refusal"));
    $("find-best").addEventListener("click", () => App.#do(async () => {
      // Test the query that is in the box, also when Examine was not pressed after an edit.
      if ($("sql").value.trim().replace(/;$/, "") !== page.exam?.sql) {
        const examined = await page.examine($("sql").value);
        if (!examined.ok) {
          return examined;
        }
      }
      return page.findBestIndex();
    }, "sql-refusal"));
    submit("index-form", () => App.#do(() => page.tryIndex($("index-sql").value), "index-refusal"));
    submit("rewrite-form", () => App.#do(() => page.tryRewrite($("rewrite-sql").value), "rewrite-refusal"));
    submit("prescription-form", () => App.#do(() => page.prescribe($("engine").value), "prescription-refusal"));
    submit("own-form", async () => {
      const request = { schemaSql: $("own-schema").value, rowsPerTable: Number($("own-rows").value) };
      const opened = await App.#do(() => page.openOwnTables(request), "own-refusal");
      if (opened?.ok) {
        App.#showOwn(false);
        $("sql").focus();
      }
    });
    $("own-open").addEventListener("click", () => {
      App.#showOwn(true);
      $("own-schema").focus();
    });
    $("own-close").addEventListener("click", () => {
      App.#showOwn(false);
      $("own-open").focus();
    });
    $("reset").addEventListener("click", () => App.#do(() => page.reset(), "tests-refusal"));
  }

  static #showOwn(open) {
    $("own").hidden = !open;
  }

  /** Run one operation for the visitor and show its refusal beside the control that asked. */
  static async #do(operation, refusalId) {
    document.querySelectorAll(".refusal").forEach((one) => { one.textContent = ""; });
    try {
      const result = await operation();
      if (!result.ok) {
        $(refusalId).textContent = result.reason;
      }
      return result;
    } catch (error) {
      console.error(error);
      $(refusalId).textContent = `Something went wrong: ${error.message}`;
      return null;
    }
  }

  // ---- drawing ----------------------------------------------------------------

  static render(page) {
    $("clinic-status").textContent = page.busy ? `${page.busy}…` : App.#summary(page);
    document.body.classList.toggle("busy", Boolean(page.busy));
    if (page.busy && page.exam) {
      return; // The last results stay on the page while the next ones are measured.
    }
    App.#drawDatabase(page);
    $("visit").hidden = !page.exam;
    if (page.exam) {
      App.#drawQuery(page);
      App.#drawReading(page);
      App.#drawFindings(page);
      App.#drawTests(page);
      App.#drawPrescription(page);
    }
  }

  static #summary(page) {
    if (!page.open) {
      return "Starting the database.";
    }
    if (!page.exam) {
      return page.examples.length ? "Your tables are ready. Write a query for them." : "The database is ready.";
    }
    const last = page.tests.at(-1);
    return last ? `${page.tests.length} ${page.tests.length === 1 ? "test" : "tests"} done. The query takes ${formatMs(page.exam.ms)} now.` : `Measured: ${formatMs(page.exam.ms)}, ${page.exam.rows.toLocaleString("en-US")} rows.`;
  }

  static #drawDatabase(page) {
    const key = page.tables.map((one) => `${one.name}${one.rows}`).join();
    if (key !== App.shownTables) {
      App.shownTables = key;
      $("tables").replaceChildren(...page.tables.flatMap((one) => [
        el("dt", { textContent: `${one.name}, ${one.rows.toLocaleString("en-US")} rows` }),
        el("dd", { textContent: one.columns.map((column) => column.name).join(", ") }),
      ]));
      if (page.source === "own") {
        App.#fillQuery(page.examples[0]?.sql ?? page.examples[0] ?? "", true);
      }
    }
    for (const one of CASES) {
      $(`case-${one.id}`).setAttribute("aria-pressed", String(page.caseId === one.id));
    }
  }

  /** Follow the clinic's query, but never write over text the visitor is editing. */
  static #fillQuery(sql, force = false) {
    if (force || $("sql").value === (App.shownQuery ?? "")) {
      $("sql").value = sql;
    }
    App.shownQuery = sql;
  }

  static #drawQuery(page) {
    if (App.visit !== page.first) {
      App.visit = page.first;
      const sample = CASES.find((one) => one.id === page.caseId);
      App.#fillQuery(sample?.sql ?? page.exam.sql, Boolean(sample));
      return;
    }
    if (page.exam.sql !== App.examined) {
      App.#fillQuery(page.exam.sql);
    }
    App.examined = page.exam.sql;
  }

  static #drawReading(page) {
    const factor = Number((page.first.ms / page.exam.ms).toPrecision(page.first.ms / page.exam.ms >= 100 ? 3 : 2));
    $("now-ms").textContent = formatMs(page.exam.ms);
    $("now-note").textContent = page.tests.some((one) => one.inPlace || one.current)
      ? `now. It took ${formatMs(page.first.ms)} at first${factor >= 1.25 ? `, so it is ${factor.toLocaleString("en-US")} times faster with the same rows.` : ", so this fix does not help."}`
      : `with nothing changed, for ${page.exam.rows.toLocaleString("en-US")} ${page.exam.rows === 1 ? "row" : "rows"}.`;
    $("chart-empty").hidden = page.tests.length > 0;
    App.chart.draw(page.first.ms, page.tests);
  }

  static #drawFindings(page) {
    const { findings, plan, columns, firstRows } = page.exam;
    $("findings").replaceChildren(...(findings.length
      ? findings.map((one) => el("li", {}, el("b", { textContent: `${one.title}.` }), ` ${one.detail}`))
      : [el("li", { className: "well", textContent: "Nothing wasteful in this plan." })]));
    const sample = CASES.find((one) => one.id === page.caseId);
    $("lesson").textContent = sample && page.tests.length ? `The lesson: ${sample.lesson}` : "";
    $("plan").replaceChildren(...plan.map((step) => el("li", { textContent: step.detail, style: `margin-left:${step.depth * 1.5}em` })));
    $("rows-summary").textContent = `First rows of the result (${page.exam.rows.toLocaleString("en-US")} in total)`;
    $("rows").replaceChildren(
      el("thead", {}, el("tr", {}, ...columns.map((name) => el("th", { scope: "col", textContent: name })))),
      el("tbody", {}, ...firstRows.map((row) => el("tr", {}, ...row.map((value) => el("td", { textContent: value ?? "NULL" }))))),
    );
  }

  static #drawTests(page) {
    const focused = document.activeElement?.dataset?.key;
    $("best-note").hidden = !page.tests.some((one) => one.best);
    $("tests").replaceChildren(...(page.tests.length
      ? page.tests.map((one) => App.#testRow(page, one))
      : [el("tr", {}, el("td", { colSpan: 8, className: "fine", textContent: "Each index and rewrite you try is listed here." }))]));
    if (focused) {
      document.querySelector(`[data-key="${focused}"]`)?.focus();
    }
  }

  static #testRow(page, one) {
    const button = (label, key, run) => {
      const made = el("button", { type: "button", className: "small", textContent: label, onclick: () => App.#do(run, "tests-refusal") });
      made.dataset.key = `${key}-${one.number}`;
      made.setAttribute("aria-label", `${label}: test ${one.number}`);
      return made;
    };
    const buttons = [];
    if (one.inPlace) {
      buttons.push(button("Remove", "remove", () => page.removeIndex(one.name)));
      if (!one.cost) {
        buttons.push(button("Measure cost", "cost", () => page.sideEffects(one.name)));
      }
    } else if (one.kind === "index" && one.used) {
      buttons.push(button("Put in place", "place", () => page.tryIndex(one.sql)));
    }
    if (one.current) {
      buttons.push(button("Use original", "original", () => page.useOriginal()));
    }
    const cost = [
      one.kilobytes ? `${one.kilobytes.toLocaleString("en-US")}\u00a0KB` : null,
      one.cost?.with ? `2,000 inserts: ${formatMs(one.cost.without)}, then ${formatMs(one.cost.with)}` : null,
    ].filter(Boolean).join(". ");
    const tags = [one.best ? "best" : null, one.inPlace ? "in place" : null, one.current ? "current query" : null].filter(Boolean);
    return el("tr", { className: tags.length ? "marked" : "" },
      el("td", { textContent: one.number }),
      el("td", {}, el("code", { textContent: one.kind === "index" ? shorten(one.sql) : one.sql.replace(/\s+/g, " ") }), ...tags.map((tag) => el("em", { textContent: tag }))),
      el("td", { textContent: one.by }),
      el("td", { className: "number", textContent: one.ms === null ? "ignored" : formatMs(one.ms) }),
      el("td", { className: "number", textContent: one.ms === null ? "" : faster(one.timesFaster) }),
      el("td", { textContent: one.sameRows === null ? "" : one.sameRows ? "yes" : "no, not a fix" }),
      el("td", { textContent: cost }),
      el("td", { className: "row-buttons" }, ...buttons));
  }

  static #drawPrescription(page) {
    if (App.shownPrescription === page.prescription) {
      return;
    }
    App.shownPrescription = page.prescription;
    const written = page.prescription;
    if (!written) {
      $("prescription").replaceChildren();
      return;
    }
    $("engine").value = written.engineId;
    const part = (title, sql) => {
      const copy = el("button", { type: "button", className: "small", textContent: "Copy" });
      copy.setAttribute("aria-label", `Copy: ${title}`);
      copy.onclick = async () => {
        await navigator.clipboard.writeText(sql);
        copy.textContent = "Copied";
        setTimeout(() => { copy.textContent = "Copy"; }, 1500);
      };
      return el("section", {}, el("h3", { textContent: title }), copy, el("pre", {}, el("code", { textContent: sql })));
    };
    $("prescription").replaceChildren(
      el("p", { textContent: `For ${written.engine}. Measured here: ${formatMs(written.measured.firstMs)} before, ${formatMs(written.measured.nowMs)} after. ${written.note}` }),
      part("Make the change", written.change),
      part("Check that it worked", written.check),
      part("Undo it", written.undo),
    );
  }
}

if (typeof document !== "undefined") {
  App.start();
}
