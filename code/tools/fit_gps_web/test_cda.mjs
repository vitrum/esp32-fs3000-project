import assert from "node:assert/strict";
import {test} from "node:test";
import {analyzeRecords, chartSamples, defaults, estimate, modelSettings} from "./cda.mjs";

test("reference wind-cubed formula produces known 0.3 m² without any ground speed", () => {
  const model = modelSettings(defaults);
  assert.ok(Math.abs(model.density - 1.2041054298790525) < 1e-10);
  const power = 359.13033457476727;
  const result = estimate({power_w: power, wind_mps: 12}, model);
  assert.ok(Math.abs(result.cda - .3) < 1e-12);
  for (const speed of [null, 0, 3, 10, 100, NaN]) {
    assert.deepEqual(estimate({power_w: power, wind_mps: 12, speed_mps: speed}, model), result);
  }
  assert.ok(Math.abs(modelSettings({...defaults, altitude: 1000}).pressurePa - 90060.66324112134) < 1e-6);
});

test("environment and reference parameter controls affect results with correct units", () => {
  const record = {power_w: 250, wind_mps: 11.2, speed_mps: 10};
  const base = estimate(record, modelSettings(defaults)).cda;
  for (const [key, value, direction] of [
    ["weight", 100, -1], ["crr", 500, -1], ["dte", 1000, 1],
    ["temperature", 30, 1], ["pressure", 950, 1], ["altitude", 1000, 1],
  ]) {
    const next = estimate(record, modelSettings({...defaults, [key]: value})).cda;
    assert.ok((next - base) * direction > 0, key);
  }
  for (const settings of [{...defaults, weight: NaN}, {...defaults, pressure: 101325},
    {...defaults, temperature: -273.15}, {...defaults, dte: 96.5}]) {
    assert.throws(() => modelSettings(settings));
  }
});

test("missing/invalid wind never falls back to ground speed; zero and low signals are not estimates", () => {
  const model = modelSettings(defaults);
  const record = {power_w: 250, wind_mps: 11.2, speed_mps: 10};
  for (const [values, reason] of [
    [{power_w: null}, "missing_power"], [{power_w: -1}, "missing_power"],
    [{power_w: 0}, "no_power"], [{wind_mps: null}, "missing_wind"],
    [{wind_mps: NaN}, "missing_wind"], [{wind_mps: 0}, "low_wind"],
    [{wind_mps: 2.99}, "low_wind"],
    [{power_w: 1}, "nonpositive_aero"],
  ]) {
    assert.deepEqual(estimate({...record, ...values}, model), {cda: null, cda_reason: reason});
  }
  assert.ok(estimate({...record, wind_mps: 3, speed_mps: 3}, model).cda > 0);
});

test("all records retained, missing CdA remains null, only plot timestamps are deduplicated", () => {
  const records = [
    {utc_ms: 1000, power_w: 250, wind_mps: 11.2, speed_mps: 10},
    {utc_ms: 1000, power_w: 200, wind_mps: 11.2, speed_mps: 10},
    {utc_ms: 2000, power_w: 250, wind_mps: null, speed_mps: 10},
  ];
  const source = JSON.stringify(records);
  const result = analyzeRecords(records);
  assert.equal(result.samples.length, 3);
  assert.equal(result.valid, 2);
  assert.equal(result.counts.missing_wind, 1);
  assert.equal(result.samples[2].cda, null);
  assert.equal(JSON.stringify(records), source);
  assert.equal(chartSamples(result.samples).length, 2);
  assert.equal(chartSamples(result.samples)[0].power_w, 200);
  assert.deepEqual(analyzeRecords([]).samples, []);
  assert.throws(() => analyzeRecords([...records].reverse()));
});

test("trailing CdA window uses elapsed time, excludes invalid values, and can fill coasting points", () => {
  const records = [0, 1000, 2000, 3000, 6000, 10000].map((utc_ms, index) => ({
    utc_ms, power_w: [100, 0, 300, 0, 200, 0][index], wind_mps: 12, speed_mps: 0,
  }));
  const raw = analyzeRecords(records), source = JSON.stringify(records);
  const averaged = analyzeRecords(records, defaults, 3);
  assert.equal(averaged.rawValid, 3);
  assert.equal(averaged.valid, 5);
  assert.equal(averaged.averageSeconds, 3);
  assert.equal(averaged.samples[1].cda, raw.samples[0].cda);
  assert.equal(averaged.samples[1].cda_raw, null);
  assert.equal(averaged.samples[1].cda_raw_reason, "no_power");
  assert.equal(averaged.samples[1].cda_reason, null);
  assert.equal(averaged.samples[1].cda_average_samples, 1);
  assert.ok(Math.abs(averaged.samples[2].cda - (raw.samples[0].cda + raw.samples[2].cda) / 2) < 1e-12);
  assert.ok(Math.abs(averaged.samples[3].cda - raw.samples[2].cda) < 1e-12);
  assert.equal(averaged.samples[3].cda_average_samples, 1);
  assert.ok(Math.abs(averaged.samples[4].cda - raw.samples[4].cda) < 1e-12);
  assert.equal(averaged.samples[5].cda, null);
  assert.equal(averaged.samples[5].cda_reason, "empty_window");
  assert.equal(JSON.stringify(records), source);
  assert.equal(analyzeRecords(records).samples[1].cda, null);
});

test("3–10 second window boundaries, fractional timestamps and duplicate samples are respected", () => {
  const records = [0, 0, 500, 3000, 10000].map((utc_ms, i) => ({
    utc_ms, power_w: 100 + i * 50, wind_mps: 12,
  }));
  const three = analyzeRecords(records, defaults, 3);
  const ten = analyzeRecords(records, defaults, 10);
  assert.equal(three.samples[1].cda_average_samples, 2);
  assert.equal(three.samples[3].cda_average_samples, 2);
  assert.equal(ten.samples[3].cda_average_samples, 4);
  assert.equal(ten.samples[4].cda_average_samples, 3);
  assert.equal(three.samples.length, records.length);
  for (const seconds of [2, 11, 3.5, NaN, true, "3"]) {
    assert.throws(() => analyzeRecords(records, defaults, seconds), /3～10/);
  }
});
