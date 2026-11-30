import assert from "node:assert/strict";
import {test} from "node:test";
import {analyzeLaps, distanceMeters, findLaps, lapChartSamples, lapComparison} from "./gps_laps.mjs";

const point = (x, y = 0) => ({lat: y / 111195, lon: x / 111195});
const record = (x, i, y = 0) => ({utc_ms: i * 1000, position: x === null ? null : point(x, y),
  power_w: 250, wind_mps: 10 + i, speed_mps: 8});

test("repeated directed segments use reference path and never bridge GPS gaps", () => {
  const records = [0, 20, 40, 60, 80, 100, 120, 0, 20, 40, 60, 80, 100, null,
    0, 20, null, 80, 100].map((x, i) => record(x, i));
  const result = findLaps(records, point(0), point(100), 10);
  assert.deepEqual(result.laps, [{start: 0, end: 5}, {start: 7, end: 12}]);
  assert.equal(result.rejected, 0);
  assert.ok(Math.abs(distanceMeters(point(0), point(100)) - 100) < 0.1);
  assert.throws(() => findLaps(records, point(0), point(15), 10), /间距/);
});

test("loop mode needs departure and return, rejects different routes and reverse direction", () => {
  const coordinates = [[0,0],[40,0],[40,40],[0,40],[0,0],
    [40,0],[40,40],[0,40],[0,0],
    [0,40],[40,40],[40,0],[0,0]];
  const records = coordinates.map(([x,y], i) => record(x, i, y));
  const {laps, rejected} = findLaps(records, point(0), point(0), 10, true);
  assert.deepEqual(laps, [{start:0,end:4},{start:4,end:8}]);
  assert.equal(rejected, 1);
  assert.deepEqual(findLaps([record(0,0),record(0,1)], point(0), point(0), 10, true).laps, []);
});

test("per-lap statistics use only selected samples and reset time averaging", () => {
  const records = [0,20,40,60,80,100,120,0,20,40,60,80,100].map((x,i) => record(x,i));
  records[7].power_w = 0;
  const laps = findLaps(records, point(0), point(100), 10).laps;
  const result = analyzeLaps(records, laps, undefined, 3);
  assert.equal(result.samples.length, 12);
  assert.equal(result.laps.length, 2);
  assert.equal(result.laps[1].counts.no_power, 1);
  assert.equal(result.samples[6].cda, null);
  assert.equal(result.laps[0].windCount, 6);
  assert.equal(result.laps[0].windMean, 12.5);
  assert.equal(result.laps[1].powerCount, 6);
  assert.equal(result.laps[1].powerMean, 1250 / 6);
  assert.equal(result.samples.at(-1).sourceIndex, 12);
  const chart = lapChartSamples(result.samples);
  assert.equal(chart.length, 13);
  assert.equal(chart[6].selectedIndex, null);
  assert.equal(chart[6].power_w, null);
  assert.equal(chart[7].selectedIndex, 6);
});

test("shared loop boundaries are counted once overall, with duplicate timestamps retained", () => {
  const coordinates = [[0,0],[40,0],[40,40],[0,40],[0,0],
    [40,0],[40,40],[0,40],[0,0]];
  const records = coordinates.map(([x,y], i) => record(x, i, y));
  records[1].utc_ms = records[0].utc_ms;
  records[4].wind_mps = null;
  records[5].wind_mps = 0;
  const laps = findLaps(records, point(0), point(0), 10, true).laps;
  const result = analyzeLaps(records, laps);
  assert.equal(result.samples.length, 9);
  assert.equal(result.samples[0].utc_ms, result.samples[1].utc_ms);
  assert.equal(result.laps[0].samples, 5);
  assert.equal(result.laps[1].samples, 5);
  assert.equal(result.counts.missing_wind, 1);
  assert.equal(result.laps[1].counts.missing_wind, 1);
  assert.equal(result.laps[1].counts.low_wind, 1);
  assert.equal(result.laps[1].windCount, 4);
  assert.equal(result.laps[1].windMean, (0 + 16 + 17 + 18) / 4);
  assert.equal(lapChartSamples(result.samples).length, 8);
});

test("per-lap power and airspeed means include valid zero and exclude invalid measurements", () => {
  const records = [0,20,40,60,80,100,120,0,20,40,60,80,100].map((x,i) => record(x,i));
  [100, 0, null, -1, Infinity, 300].forEach((value, i) => { records[i].power_w = value; });
  [10, 0, null, -1, NaN, 20].forEach((value, i) => { records[i].wind_mps = value; });
  for (let i = 7; i < records.length; i++) {
    records[i].power_w = null; records[i].wind_mps = null;
  }
  const laps = findLaps(records, point(0), point(100), 10).laps;
  const {laps: summaries} = analyzeLaps(records, laps, undefined, 3);
  assert.equal(summaries[0].powerMean, 400 / 3);
  assert.equal(summaries[0].powerCount, 3);
  assert.equal(summaries[0].windMean, 10);
  assert.equal(summaries[0].windCount, 3);
  assert.equal(summaries[0].windWeighted, Math.cbrt(9000 / 3));
  assert.equal(summaries[0].normalizedPower, null);
  assert.equal(summaries[1].powerMean, null);
  assert.equal(summaries[1].powerCount, 0);
  assert.equal(summaries[1].windMean, null);
  assert.equal(summaries[1].windCount, 0);
  assert.equal(summaries[1].windWeighted, null);
  assert.equal(summaries[1].normalizedPower, null);
});

test("NP uses complete one-second 30-sample windows and restarts at gaps and invalid power", () => {
  const records = Array.from({length: 60}, (_, i) => record(i, i));
  records.forEach((item, i) => { item.power_w = i < 30 ? 100 : 300; });
  const expectedWindows = Array.from({length: 31}, (_, i) => (3000 + 200 * i) / 30);
  const expected = (expectedWindows.reduce((sum, value) => sum + value ** 4, 0) / 31) ** 0.25;
  const full = analyzeLaps(records, [{start: 0, end: 59}]).laps[0];
  assert.ok(Math.abs(full.normalizedPower - expected) < 1e-10);
  const short = analyzeLaps(records, [{start: 0, end: 28}]).laps[0];
  assert.equal(short.normalizedPower, null);
  records[29].power_w = null;
  const invalid = analyzeLaps(records, [{start: 0, end: 59}]).laps[0];
  assert.equal(invalid.normalizedPower, 300);
  records[29].power_w = 100;
  records.forEach((item, i) => { if (i >= 30) item.utc_ms += 1000; });
  const gap = analyzeLaps(records, [{start: 0, end: 59}]).laps[0];
  assert.ok(Math.abs(gap.normalizedPower - ((100 ** 4 + 300 ** 4) / 2) ** 0.25) < 1e-10);
});

test("NP uses the last record for duplicate timestamps, including an invalid last reading", () => {
  const records = Array.from({length: 30}, (_, i) => record(i, i));
  records.splice(15, 0, {...records[15], power_w: 400});
  assert.equal(analyzeLaps(records, [{start: 0, end: 30}]).laps[0].normalizedPower, 250);
  records[16].power_w = null;
  assert.equal(analyzeLaps(records, [{start: 0, end: 30}]).laps[0].normalizedPower, null);
});

test("comparison aligns selected laps by elapsed time and resets averaging at shared boundaries", () => {
  const records = Array.from({length: 7}, (_, i) => record(i * 20, i));
  records[1].utc_ms = records[0].utc_ms;
  records[3].power_w = 0;
  const chosen = [{lap: {start: 0, end: 3}, number: 1}, {lap: {start: 3, end: 6}, number: 3}];
  const comparison = lapComparison(records, chosen, undefined, 3);
  assert.deepEqual(comparison.map(item => item.number), [1, 3]);
  assert.deepEqual(comparison[0].samples.map(item => item.elapsed_s), [0, 2, 3]);
  assert.equal(comparison[0].samples[0].utc_ms, records[1].utc_ms);
  assert.notEqual(comparison[0].samples.at(-1).cda, null);
  assert.equal(comparison[1].samples[0].elapsed_s, 0);
  assert.equal(comparison[1].samples[0].cda, null);
});

test("single-lap chart data retains only that lap's measurements and missing signals", () => {
  const records = Array.from({length: 7}, (_, i) => record(i * 20, i));
  records[4].power_w = 0;
  records[5].wind_mps = null;
  records[6].speed_mps = null;
  const [lap] = lapComparison(records, [{lap: {start: 4, end: 6}, number: 2}]);
  assert.equal(lap.number, 2);
  assert.deepEqual(lap.samples.map(sample => sample.elapsed_s), [0, 1, 2]);
  assert.deepEqual(lap.samples.map(sample => sample.power_w), [0, 250, 250]);
  assert.deepEqual(lap.samples.map(sample => sample.wind_mps), [14, null, 16]);
  assert.deepEqual(lap.samples.map(sample => sample.speed_mps), [8, 8, null]);
  assert.equal(lap.samples[0].cda, null);
  assert.equal(lap.samples[1].cda, null);
  assert.ok(lap.samples[2].cda > 0);
});
