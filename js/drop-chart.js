// The chart of a visit. A dashed line marks the first measured time. Each test hangs below it:
// the longer the drop, the faster the query became. The time axis is logarithmic.

const SVG = "http://www.w3.org/2000/svg";
const MARGIN = { top: 26, right: 16, bottom: 34, left: 66 };
const HEIGHT = 300;
const SLOT = 44;
const DOT = 9; // half the space that a dot, a cross or a line takes from the labels
const LETTER = 7.4; // widest average letter of the bold 12 px label

export const formatMs = (ms) => {
  if (ms >= 1000) {
    return `${Number((ms / 1000).toPrecision(3))} s`;
  }
  return `${Number(ms.toPrecision(ms < 0.1 ? 2 : 3))} ms`;
};

export class DropChart {
  /** @param tooltip an element that follows the pointer; it gets text only. */
  constructor(box, tooltip) {
    this.box = box;
    this.tooltip = tooltip;
    this.tests = [];
    new ResizeObserver(() => this.draw(this.firstMs, this.tests)).observe(box);
  }

  /** Positions for every mark, without touching the page. Ignored indexes keep their number and have no dot. */
  static layout(firstMs, tests, width) {
    const measured = tests.filter((one) => one.ms !== null);
    const all = [firstMs, ...measured.map((one) => one.ms)].map((ms) => Math.max(ms, 0.0001));
    const high = Math.ceil(Math.log10(Math.max(...all) * 1.05));
    const full = Math.max(width, MARGIN.left + MARGIN.right + tests.length * SLOT);
    const step = Math.min(96, (full - MARGIN.left - MARGIN.right) / Math.max(tests.length, 1));
    // When the tests stand close together, the label of the fastest one goes below its dot and needs room there.
    const low = Math.min(Math.floor(Math.log10(Math.min(...all) * (step < 80 ? 0.4 : 0.95))), high - 3);
    const y = (ms) => MARGIN.top + ((high - Math.log10(Math.max(ms, 0.0001))) / (high - low)) * (HEIGHT - MARGIN.top - MARGIN.bottom);
    const fastest = measured.filter((one) => one.sameRows !== false).sort((a, b) => a.ms - b.ms)[0];
    const plan = {
      width: full, height: HEIGHT, step, left: MARGIN.left, right: full - MARGIN.right, bottom: HEIGHT - MARGIN.bottom,
      ticks: Array.from({ length: high - low + 1 }, (_, index) => high - index).map((power) => ({ y: y(10 ** power), label: formatMs(10 ** power) })),
      firstY: y(firstMs),
      marks: tests.map((one, index) => ({
        test: one,
        x: MARGIN.left + step * (index + 0.5),
        y: one.ms === null ? null : y(one.ms),
        kind: one.sameRows === false ? "wrong" : one.timesFaster >= 1.25 ? "helped" : "same",
        fastest: one === fastest && one.timesFaster >= 1.25,
      })),
    };
    return { ...plan, labels: DropChart.#labels(plan, firstMs) };
  }

  /** The two labels, each at the first place where it covers no mark. */
  static #labels(plan, firstMs) {
    const taken = plan.marks.filter((one) => one.y !== null).map((one) => ({
      left: one.x - DOT, right: one.x + DOT, top: Math.min(one.y, plan.firstY) - DOT, bottom: Math.max(one.y, plan.firstY) + DOT,
    }));
    const place = (name, text, spots) => {
      const size = text.length * LETTER;
      const all = spots.map(([x, y, anchor]) => {
        const left = anchor === "start" ? x : anchor === "end" ? x - size : x - size / 2;
        return { name, text, x, y, anchor, left, right: left + size, top: y - 11, bottom: y + 3 };
      });
      const free = (one) => one.left >= plan.left && one.right <= plan.right + 1 && one.top >= 0 && one.bottom <= plan.bottom + 2
        && !taken.some((box) => box.left < one.right && one.left < box.right && box.top < one.bottom && one.top < box.bottom);
      const chosen = all.find(free) ?? all[0];
      taken.push(chosen);
      return chosen;
    };
    const { firstY, left, right } = plan;
    const best = plan.marks.find((one) => one.fastest);
    return [
      ...(best ? [place("value", formatMs(best.test.ms), [
        [best.x + 12, best.y + 4, "start"], [best.x, best.y + 23, "middle"], [best.x - 12, best.y + 4, "end"],
        [left, best.y + 23, "start"], [right, best.y + 23, "end"],
      ])] : []),
      // Beside the line first, then higher up, over the dots of tests that took about the same time.
      place("first-label", `First time ${formatMs(firstMs)}`, [7, 14, 21, 28].flatMap((up) => [
        [right, firstY - up, "end"], [left + 2, firstY - up, "start"], [(left + right) / 2, firstY - up, "middle"],
      ])),
    ];
  }

  draw(firstMs, tests) {
    this.firstMs = firstMs;
    this.tests = tests;
    const width = Math.floor(this.box.clientWidth);
    if (!firstMs || width === 0) {
      return;
    }
    const plan = DropChart.layout(firstMs, tests, width);
    const svg = node("svg", { viewBox: `0 0 ${plan.width} ${plan.height}`, width: plan.width, height: plan.height, role: "img", "aria-labelledby": "chart-caption" });
    for (const tick of plan.ticks) {
      svg.append(
        node("line", { class: "grid", x1: plan.left, x2: plan.right, y1: tick.y, y2: tick.y }),
        node("text", { class: "tick", x: plan.left - 10, y: tick.y + 4, "text-anchor": "end" }, tick.label),
      );
    }
    svg.append(node("line", { class: "first", x1: plan.left, x2: plan.right, y1: plan.firstY, y2: plan.firstY }));
    for (const mark of plan.marks) {
      svg.append(this.#mark(mark, plan));
    }
    for (const { name, text, x, y, anchor } of plan.labels) {
      svg.append(node("text", { class: name, x, y, "text-anchor": anchor }, text));
    }
    this.box.replaceChildren(svg);
  }

  #mark({ test, x, y, kind }, plan) {
    const group = node("g", { class: `mark ${kind}` });
    group.append(node("text", { class: "tick", x, y: plan.bottom + 20, "text-anchor": "middle" }, String(test.number)));
    if (y === null) {
      if (plan.step >= 48) {
        group.append(node("text", { class: "tick", x, y: plan.bottom - 8, "text-anchor": "middle" }, "ignored"));
      }
      return group;
    }
    group.append(node("line", { class: "fall", x1: x, x2: x, y1: plan.firstY, y2: y }));
    if (kind === "wrong") {
      group.append(node("path", { class: "cross", d: `M${x - 5} ${y - 5}l10 10m0 -10l-10 10` }));
    } else {
      group.append(node("circle", { class: "dot", cx: x, cy: y, r: 6 }));
    }
    const target = node("rect", { class: "target", x: x - 16, width: 32, y: Math.min(plan.firstY, y) - 14, height: Math.abs(y - plan.firstY) + 28 });
    target.addEventListener("pointermove", (event) => this.#show(test, event));
    target.addEventListener("pointerleave", () => { this.tooltip.hidden = true; });
    group.append(target);
    return group;
  }

  #show(test, event) {
    const lines = [
      `Test ${test.number}: ${formatMs(test.ms)}`,
      test.sameRows === false ? "Different rows, so not a fix" : `${test.timesFaster} times the first speed`,
      test.kind === "index" ? test.sql.replace(/^CREATE INDEX /i, "") : "Rewritten query",
    ];
    this.tooltip.replaceChildren(...lines.map((line) => Object.assign(document.createElement("div"), { textContent: line })));
    this.tooltip.hidden = false;
    const { width, height } = this.tooltip.getBoundingClientRect();
    this.tooltip.style.left = `${Math.max(8, Math.min(event.clientX + 14, innerWidth - width - 8))}px`;
    this.tooltip.style.top = `${event.clientY - height - 14 < 8 ? event.clientY + 18 : event.clientY - height - 14}px`;
  }
}

function node(tag, attributes, text) {
  const made = document.createElementNS(SVG, tag);
  Object.entries(attributes).forEach(([name, value]) => made.setAttribute(name, value));
  if (text !== undefined) {
    made.textContent = text;
  }
  return made;
}
