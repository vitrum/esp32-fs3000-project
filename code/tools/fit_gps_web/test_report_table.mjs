import assert from "node:assert/strict";
import {test} from "node:test";
import {appendLapComparisonTables} from "./report_table.mjs";

test("report comparison includes only selected laps in order and splits wide tables", () => {
  const previous = globalThis.document;
  globalThis.document = {createElement: tag => ({
    tag, children: [], textContent: "", append(...nodes) { this.children.push(...nodes); },
  })};
  try {
    const selected = [2, 4, 5, 7, 9].map(number => ({number, lap: {power: number === 4 ? null : number * 10}}));
    const root = document.createElement("section");
    appendLapComparisonTables(root, selected, ["圈", "平均功率 W"], (lap, index) =>
      [index + 1, lap.power === null ? "—" : lap.power]);
    assert.equal(root.children.length, 2);
    const first = root.children[0], second = root.children[1];
    assert.deepEqual(first.children[0].children[0].children.map(cell => cell.textContent),
      ["指标", "第 2 圈", "第 4 圈", "第 5 圈", "第 7 圈"]);
    assert.deepEqual(first.children[1].children[0].children.map(cell => cell.textContent),
      ["平均功率 W", "20", "—", "50", "70"]);
    assert.deepEqual(second.children[0].children[0].children.map(cell => cell.textContent),
      ["指标", "第 9 圈"]);
    assert.deepEqual(second.children[1].children[0].children.map(cell => cell.textContent),
      ["平均功率 W", "90"]);
    const empty = document.createElement("section");
    appendLapComparisonTables(empty, [], ["圈", "平均功率 W"], () => { throw Error("unexpected"); });
    assert.equal(empty.children.length, 0);
  } finally {
    globalThis.document = previous;
  }
});
