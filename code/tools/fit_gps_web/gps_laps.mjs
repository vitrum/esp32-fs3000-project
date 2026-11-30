import {analyzeRecords, chartSamples, defaults} from "./cda.mjs";

const EARTH_RADIUS_M = 6371008.8;

export function distanceMeters(a, b) {
  const radians = Math.PI / 180;
  const lat1 = a.lat * radians, lat2 = b.lat * radians;
  const dlat = lat2 - lat1, dlon = (b.lon - a.lon) * radians;
  const h = Math.sin(dlat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dlon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, h)));
}

function routeSamples(records, start, end) {
  const points = records.slice(start, end + 1).map(record => record.position);
  const lengths = [0];
  for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + distanceMeters(points[i - 1], points[i]));
  const total = lengths.at(-1), result = [];
  if (!total) return {total, points: []};
  let cursor = 0;
  for (let i = 0; i < 32; i++) {
    const target = total * i / 31;
    while (cursor + 1 < lengths.length - 1 && lengths[cursor + 1] < target) cursor++;
    const span = lengths[cursor + 1] - lengths[cursor];
    const ratio = span ? (target - lengths[cursor]) / span : 0;
    const left = points[cursor], right = points[cursor + 1];
    const dlon = ((right.lon - left.lon + 540) % 360) - 180;
    result.push({lat: left.lat + (right.lat - left.lat) * ratio,
      lon: ((left.lon + dlon * ratio + 540) % 360) - 180});
  }
  return {total, points: result};
}

export function findLaps(records, start, end, radius, loop = false) {
  if (!start || !end || !Number.isFinite(radius) || radius < 1 || radius > 100)
    throw new Error("请选择有效起终点及 1～100 米判定半径。");
  if (!loop && distanceMeters(start, end) <= 2 * radius)
    throw new Error("区间起终点间距须大于判定半径的两倍；重合起终点请选择环路模式。");
  const candidates = [];
  let entry = null, departed = false;
  for (let i = 0; i < records.length; i++) {
    const position = records[i].position;
    if (!position) { entry = null; departed = false; continue; }
    const inStart = distanceMeters(position, start) <= radius;
    const inEnd = distanceMeters(position, loop ? start : end) <= radius;
    if (entry === null) {
      if (inStart) entry = i;
      continue;
    }
    if (!departed && inStart) { entry = i; continue; }
    if (!inStart) departed = true;
    if (departed && inEnd) {
      const route = routeSamples(records, entry, i);
      if (route.total > 2 * radius) candidates.push({start: entry, end: i, route});
      entry = loop ? i : null;
      departed = false;
    }
  }
  if (!candidates.length) return {laps: [], rejected: 0};
  const reference = candidates[0].route.points;
  const laps = [], rejected = [];
  for (const candidate of candidates) {
    const errors = candidate.route.points.map((point, index) => distanceMeters(point, reference[index]));
    const mean = errors.reduce((sum, value) => sum + value, 0) / errors.length;
    if (mean <= 2 * radius && Math.max(...errors) <= 4 * radius)
      laps.push({start: candidate.start, end: candidate.end});
    else rejected.push(candidate);
  }
  return {laps, rejected: rejected.length};
}

function normalizedPower(records) {
  const window = [];
  let sum = 0, fourthSum = 0, count = 0, previousTime = null;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (i + 1 < records.length && records[i + 1].utc_ms === record.utc_ms) continue;
    const power = record.power_w;
    if (!Number.isFinite(power) || power < 0 ||
        (previousTime !== null && record.utc_ms - previousTime !== 1000)) {
      window.length = 0; sum = 0;
    }
    previousTime = record.utc_ms;
    if (!Number.isFinite(power) || power < 0) continue;
    window.push(power); sum += power;
    if (window.length > 30) sum -= window.shift();
    if (window.length === 30) {
      fourthSum += (sum / 30) ** 4;
      count++;
    }
  }
  return count ? (fourthSum / count) ** 0.25 : null;
}

export function analyzeLaps(records, laps, settings = defaults, averageSeconds = null) {
  const unique = new Map(), summaries = [];
  for (const lap of laps) {
    const subset = records.slice(lap.start, lap.end + 1);
    const result = analyzeRecords(subset, settings, averageSeconds);
    const winds = subset.map(record => record.wind_mps).filter(value => Number.isFinite(value) && value >= 0);
    const powers = subset.map(record => record.power_w).filter(value => Number.isFinite(value) && value >= 0);
    result.samples.forEach((sample, index) => {
      const sourceIndex = lap.start + index;
      if (!unique.has(sourceIndex)) unique.set(sourceIndex, {...sample, sourceIndex,
        elapsed_s: (sample.utc_ms - records[0].utc_ms) / 1000});
    });
    summaries.push({...lap, median: result.median, valid: result.valid,
      samples: result.samples.length, counts: result.counts,
      windMean: winds.length ? winds.reduce((sum, value) => sum + value, 0) / winds.length : null,
      windCount: winds.length,
      windWeighted: winds.length ? Math.cbrt(winds.reduce((sum, value) => sum + value ** 3, 0) / winds.length) : null,
      powerMean: powers.length ? powers.reduce((sum, value) => sum + value, 0) / powers.length : null,
      powerCount: powers.length, normalizedPower: normalizedPower(subset)});
  }
  const samples = [...unique.values()], values = samples.flatMap(sample =>
    sample.cda === null ? [] : [sample.cda]).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2), counts = {};
  for (const sample of samples)
    if (sample.cda_raw_reason) counts[sample.cda_raw_reason] = (counts[sample.cda_raw_reason] || 0) + 1;
  return {samples, median: values.length ? (values.length % 2 ? values[middle] :
    (values[middle - 1] + values[middle]) / 2) : null,
    valid: values.length, rawValid: samples.filter(sample => sample.cda_raw !== null).length,
    counts, averageSeconds, laps: summaries};
}

export function lapChartSamples(samples) {
  const unique = chartSamples(samples.map((sample, index) => ({...sample, selectedIndex: index})));
  const result = [];
  for (const sample of unique) {
    const previous = result.at(-1);
    if (previous && sample.sourceIndex - previous.sourceIndex > sample.selectedIndex - previous.selectedIndex
        && sample.elapsed_s > previous.elapsed_s) {
      result.push({elapsed_s: (previous.elapsed_s + sample.elapsed_s) / 2, selectedIndex: null,
        power_w: null, wind_mps: null, cda: null, speed_mps: null});
    }
    result.push(sample);
  }
  return result;
}

export function lapComparison(records, laps, settings = defaults, averageSeconds = null) {
  return laps.map(({lap, number}) => {
    const subset = records.slice(lap.start, lap.end + 1);
    const samples = analyzeRecords(subset, settings, averageSeconds).samples;
    return {lap, number, samples: chartSamples(samples)};
  });
}
