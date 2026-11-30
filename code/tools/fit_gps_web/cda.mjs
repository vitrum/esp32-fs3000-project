// Adapted from vitrumzhu/FIT-tools: src/utils/index.js and src/styles/tokens.js.
export const Tokens = Object.freeze({
  speed: "#3EE8F5", power: "#FB8C00", windSpeed: "#1E88E5", cda: "#a0a8da",
});

export const parameters = Object.freeze([
  {key: "weight", label: "骑士 + 自行车总重", min: 6.8, max: 200, step: 0.1, value: 80, divisor: 1, unit: "kg"},
  {key: "crr", label: "滚动阻力系数 CRR", min: 150, max: 650, step: 1, value: 366, divisor: 100000, unit: ""},
  {key: "dte", label: "传动效率", min: 900, max: 1000, step: 1, value: 965, divisor: 10, unit: "%"},
  {key: "temperature", label: "气温", min: -40, max: 60, step: 0.1, value: 20, divisor: 1, unit: "°C"},
  {key: "pressure", label: "海平面气压（非当地站压）", min: 870, max: 1085, step: 0.01, value: 1013.25, divisor: 1, unit: "hPa"},
  {key: "altitude", label: "计算海拔", min: -500, max: 9000, step: 1, value: 0, divisor: 1, unit: "m"},
]);
export const defaults = Object.freeze(Object.fromEntries(parameters.map(p => [p.key, p.value])));

export const reasons = Object.freeze({
  missing_power: "缺少有效功率", no_power: "零功率/滑行", missing_wind: "缺少传感器风速",
  low_wind: "风速低于 10.8 km/h",
  nonpositive_aero: "扣除滚阻后无正风阻功率",
  empty_window: "窗口内没有有效 CdA",
});

export function toHHMMSS(secs) {
  const secNum = Math.floor(secs);
  return [Math.floor(secNum / 3600), Math.floor(secNum / 60) % 60, secNum % 60]
    .map(v => String(v).padStart(2, "0"))
    .filter((v, i) => v !== "00" || i > 0).join(":");
}

// FIT-tools' troposphere pressure calculation, restricted to cycling altitudes.
export function calculateMTotal(pressureAtSealevel, temperatureKelvin, altitude) {
  const M = 0.0289644, g = 9.80665, R = 8.31432, lapse = -0.0065;
  return pressureAtSealevel * (temperatureKelvin / (temperatureKelvin + lapse * altitude)) ** (g * M / (R * lapse));
}

export function modelSettings(settings) {
  for (const p of parameters) {
    const value = settings[p.key];
    if (!Number.isFinite(value) || value < p.min || value > p.max) {
      throw new Error(`${p.label}须在 ${p.min / p.divisor}～${p.max / p.divisor} ${p.unit} 范围内。`);
    }
  }
  const kelvin = settings.temperature + 273.15;
  const pressurePa = calculateMTotal(settings.pressure * 100, kelvin, settings.altitude);
  const density = 0.0289644 * pressurePa / (8.31432 * kelvin);
  if (!Number.isFinite(density) || density <= 0) throw new Error("环境参数无法计算出有效空气密度。");
  return {mass: settings.weight, crr: settings.crr / 100000,
    efficiency: settings.dte / 1000, density, pressurePa};
}

export function estimate(record, model) {
  const {power_w: power, wind_mps: air} = record;
  if (!Number.isFinite(power) || power < 0) return {cda: null, cda_reason: "missing_power"};
  if (!Number.isFinite(air) || air < 0) return {cda: null, cda_reason: "missing_wind"};
  if (power === 0) return {cda: null, cda_reason: "no_power"};
  if (air < 3) return {cda: null, cda_reason: "low_wind"};
  const aeroPower = power * model.efficiency - air * model.mass * 9.80665 * model.crr;
  if (aeroPower <= 0) return {cda: null, cda_reason: "nonpositive_aero"};
  return {cda: aeroPower / (0.5 * model.density * air ** 3), cda_reason: null};
}

export function analyzeRecords(records, settings = defaults, averageSeconds = null) {
  if (averageSeconds !== null && (!Number.isInteger(averageSeconds) || averageSeconds < 3 || averageSeconds > 10)) {
    throw new Error("CdA 平均窗口须为 3～10 秒的整数，或关闭时间平均。");
  }
  const model = modelSettings(settings), counts = {};
  const rawSamples = records.map((record, index) => {
    if (!Number.isFinite(record.utc_ms) || (index && record.utc_ms < records[index - 1].utc_ms)) {
      throw new Error("FIT 时间轴无效或倒序。");
    }
    const result = estimate(record, model);
    if (result.cda_reason) counts[result.cda_reason] = (counts[result.cda_reason] || 0) + 1;
    return {...record, ...result, cda_raw: result.cda, cda_raw_reason: result.cda_reason,
      elapsed_s: (record.utc_ms - records[0].utc_ms) / 1000};
  });
  let start = 0, total = 0, count = 0;
  const samples = averageSeconds === null ? rawSamples : rawSamples.map(sample => {
    if (sample.cda !== null) { total += sample.cda; count++; }
    // A trailing (t - N seconds, t] window contains N samples at 1 Hz.
    while (rawSamples[start].utc_ms <= sample.utc_ms - averageSeconds * 1000) {
      if (rawSamples[start].cda !== null) { total -= rawSamples[start].cda; count--; }
      start++;
    }
    if (!count) total = 0;
    return {...sample, cda: count ? total / count : null,
      cda_reason: count ? null : "empty_window", cda_average_samples: count};
  });
  const valid = samples.flatMap(r => r.cda === null ? [] : [r.cda]).sort((a, b) => a - b);
  const middle = Math.floor(valid.length / 2);
  const median = valid.length ? (valid.length % 2 ? valid[middle] : (valid[middle - 1] + valid[middle]) / 2) : null;
  return {samples, model, median, valid: valid.length, counts, averageSeconds,
    rawValid: rawSamples.filter(sample => sample.cda !== null).length};
}

export function chartSamples(samples) {
  const unique = [];
  for (const sample of samples) {
    if (unique.at(-1)?.elapsed_s === sample.elapsed_s) unique[unique.length - 1] = sample;
    else unique.push(sample);
  }
  return unique;
}
