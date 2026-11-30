import assert from "node:assert/strict";
import {test} from "node:test";
import {appendInteractiveChart} from "./interactive_chart.mjs";

test("interactive charts preserve values, units, cursor callbacks and sync groups", () => {
  const saved = {document: globalThis.document, window: globalThis.window,
    uPlot: globalThis.uPlot, ResizeObserver: globalThis.ResizeObserver};
  class Plot {
    constructor(options, data, host) {
      this.options = options; this.data = data; this.host = host; this.width = options.width;
    }
    setSize(size) { this.width = size.width; }
  }
  class Observer {
    constructor(callback) { this.callback = callback; }
    observe(host) { this.host = host; }
  }
  globalThis.document = {createElement: tag => ({
    tag, clientWidth: 500, children: [], append(...nodes) { this.children.push(...nodes); },
  })};
  globalThis.window = {uPlot: Plot};
  globalThis.uPlot = Plot;
  globalThis.ResizeObserver = Observer;
  try {
    const power = {key: "power_w", label: "功率", unit: "W", color: "orange", factor: 1};
    const wind = {key: "wind_mps", label: "风速", unit: "km/h", color: "blue", factor: 3.6};
    const samples = [{elapsed_s: 0, power_w: 0, wind_mps: 10},
      {elapsed_s: 2, power_w: 250, wind_mps: null}];
    const root = document.createElement("div");
    let cursor = null;
    const {plot, observer} = appendInteractiveChart(root, "第 3 圈", [power, wind], samples,
      "lap-3", metric => metric.label, sample => { cursor = sample; });
    assert.deepEqual(plot.data, [[0, 2], [0, 250], [36, null]]);
    assert.equal(plot.options.cursor.sync.key, "lap-3");
    assert.equal(plot.options.series[1].value(null, 0), "0.00 W");
    assert.equal(plot.options.series[2].value(null, 36), "36.00 km/h");
    assert.equal(plot.options.series[2].value(null, null), "—");
    assert.equal(plot.options.series[2].spanGaps, false);
    plot.options.hooks.setCursor[0]({cursor: {idx: 1}});
    assert.equal(cursor, samples[1]);
    observer.callback([{contentRect: {width: 350}}]);
    assert.equal(plot.width, 350);
    const other = appendInteractiveChart(root, "第 5 圈", [power], samples,
      "lap-5", metric => metric.label);
    assert.equal(other.plot.options.cursor.sync.key, "lap-5");
    other.plot.options.hooks.setCursor[0]({cursor: {idx: 0}});
    globalThis.window.uPlot = null;
    assert.throws(() => appendInteractiveChart(root, "", [power], samples, "x", metric => metric.label),
      /uPlot/);
  } finally {
    Object.assign(globalThis, saved);
  }
});
