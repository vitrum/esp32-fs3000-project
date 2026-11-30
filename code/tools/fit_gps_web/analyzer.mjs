import {Tokens, analyzeRecords, defaults, modelSettings, parameters, reasons, toHHMMSS} from "/cda.mjs";
import {findLaps, analyzeLaps, lapChartSamples, lapComparison} from "/gps_laps.mjs";
import {createAnalysisMap} from "/analysis_map.mjs";
import {appendLapComparisonTables} from "/report_table.mjs";
import {appendInteractiveChart} from "/interactive_chart.mjs";

const $ = id => document.getElementById(id);
let activity = null, result = null, plots = [], lapPlots = [], selectedIndex = 0, mode = "stacked", timer;
const selectedLaps = new Set();
let lapListFilter = "all";
const analysisMap = createAnalysisMap(() => { selectedIndex = 0; scheduleRecalculation(); });
const timeFormat = new Intl.DateTimeFormat("zh-CN", {timeZone: "Asia/Shanghai",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  second: "2-digit", hourCycle: "h23"});
const metrics = [
  {key: "power_w", label: "Power / 功率", unit: "W", color: Tokens.power, factor: 1},
  {key: "wind_mps", label: "Airspeed / 传感器风速", unit: "km/h", color: Tokens.windSpeed, factor: 3.6},
  {key: "cda", label: "CdA / 风阻面积", unit: "m²", color: Tokens.cda, factor: 1},
  {key: "speed_mps", label: "Ground speed / 地速", unit: "km/h", color: Tokens.speed, factor: 3.6},
];
function status(text, error = false) {
  $("status").textContent = text; $("status").classList.toggle("error", error);
}
function readSettings() {
  return Object.fromEntries(parameters.map(p => {
    const text = $(`param-${p.key}`).value.trim();
    return [p.key, text ? Number(text) * p.divisor : NaN];
  }));
}
function clearPlots() {
  for (const {plot, observer} of plots) { observer.disconnect(); plot.destroy(); }
  plots = []; $("analysis-charts").replaceChildren();
}
function clearLapPlots() {
  for (const {plot, observer} of lapPlots) { observer.disconnect(); plot.destroy(); }
  lapPlots = []; $("selected-lap-charts").replaceChildren();
}
function clearResult() {
  result = null; clearPlots(); clearLapPlots();
  $("median-cda").textContent = "—"; $("valid-count").textContent = "—";
  $("sample-values").replaceChildren(); $("analysis-warnings").textContent = "";
  $("sample-reason").textContent = ""; $("sample-reason").title = "";
  $("sample-label").textContent = ""; $("sample-label").title = "";
  $("sample-index").disabled = true;
  analysisMap.selectSample(-1);
  $("lap-results").replaceChildren();
}
function clearActivity() {
  clearTimeout(timer); clearResult(); activity = null; selectedIndex = 0;
  selectedLaps.clear(); lapListFilter = "all";
  $("lap-report").replaceChildren();
  $("analysis-workspace").hidden = true;
}
function metricLabel(metric) {
  return metric.label + (metric.key === "cda" && result && result.averageSeconds !== null
    ? ` (${result.averageSeconds}秒窗口平均)` : "");
}
function selectSample(index) {
  if (!result) return;
  selectedIndex = Math.max(0, Math.min(index, result.samples.length - 1));
  const sample = result.samples[selectedIndex];
  analysisMap.selectSample(sample.sourceIndex);
  $("sample-index").value = selectedIndex;
  $("sample-label").textContent = `#${selectedIndex + 1} · ${timeFormat.format(sample.utc_ms)} (UTC+08:00)`;
  $("sample-label").title = $("sample-label").textContent;
  let reason = sample.cda_reason ? `该点不可估算：${reasons[sample.cda_reason]}` : "";
  if (result.averageSeconds !== null) {
    reason = sample.cda_average_samples
      ? `${result.averageSeconds}秒窗口平均 · ${sample.cda_average_samples}个有效点${sample.cda_raw_reason ? `；当前点：${reasons[sample.cda_raw_reason]}` : ""}`
      : `窗口不可估算：最近${result.averageSeconds}秒无有效 CdA`;
  }
  $("sample-reason").textContent = reason; $("sample-reason").title = reason;
  $("sample-values").replaceChildren();
  for (const metric of metrics) {
    const value = sample[metric.key];
    const card = document.createElement("div");
    card.style.color = metric.color;
    const label = document.createElement("span");
    label.textContent = metricLabel(metric) + (metric.key === "speed_mps" ? " (仅展示)" : "");
    const strong = document.createElement("strong");
    strong.textContent = value === null ? "—" : (value * metric.factor).toFixed(metric.key === "cda" ? 5 : 2);
    card.append(label, strong, document.createTextNode(` ${metric.unit}`));
    $("sample-values").append(card);
  }
}
const lapKey = lap => `${lap.start}:${lap.end}`;
function lapValues(lap, index) {
  return [index + 1,
    `${timeFormat.format(activity.records[lap.start].utc_ms)} → ${timeFormat.format(activity.records[lap.end].utc_ms)}`,
    lap.median === null ? "—" : lap.median.toFixed(5), `${lap.valid} / ${lap.samples}`,
    lap.powerMean === null ? "—" : `${lap.powerMean.toFixed(2)} (${lap.powerCount} 点)`,
    lap.normalizedPower === null ? "—" : lap.normalizedPower.toFixed(2),
    lap.windMean === null ? "—" : `${(lap.windMean * 3.6).toFixed(2)} (${lap.windCount} 点)`,
    lap.windWeighted === null ? "—" : (lap.windWeighted * 3.6).toFixed(2),
    Object.entries(lap.counts).map(([reason, count]) => `${reasons[reason]} ${count}`).join("；") || "—"];
}
const lapLabels = ["圈", "起点 → 终点（北京时间）", "CdA 中位数 m²", "有效 CdA / 样本",
  "平均功率 W", "NP 功率 W", "平均传感器风速 km/h", "加权风速 km/h", "原始无效原因"];
function showLaps(laps, rejected) {
  const container = $("lap-results"), title = document.createElement("h3");
  container.replaceChildren();
  title.textContent = `识别到 ${laps.length} 圈（路线不符 ${rejected} 圈）`;
  container.append(title);
  const controls = document.createElement("div"); controls.className = "toolbar";
  const tabs = document.createElement("div"); tabs.className = "toolbar";
  tabs.setAttribute("role", "tablist"); tabs.setAttribute("aria-label", "记圈列表筛选");
  for (const [filter, label] of [["all", "全部记圈"], ["selected", "已选记圈"]]) {
    const button = document.createElement("button");
    button.type = "button"; button.textContent = label;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(lapListFilter === filter));
    button.setAttribute("aria-pressed", String(lapListFilter === filter));
    button.addEventListener("click", () => {
      lapListFilter = filter; showLaps(laps, rejected); refreshSelectedCharts(laps);
    });
    tabs.append(button);
  }
  const print = document.createElement("button"); print.type = "button";
  print.textContent = `生成 PDF 报告（${selectedLaps.size} 圈）`;
  print.disabled = !selectedLaps.size;
  print.addEventListener("click", () => printLapReport(laps));
  controls.append(tabs, print); container.append(controls);
  if (lapListFilter === "selected" && !selectedLaps.size) {
    const message = document.createElement("p"); message.textContent = "尚未选择记圈；请切换到全部记圈勾选。";
    container.append(message); return;
  }
  const table = document.createElement("table"), head = document.createElement("tr");
  for (const label of ["选择", ...lapLabels]) {
    const cell = document.createElement("th"); cell.textContent = label; head.append(cell);
  }
  table.append(head);
  laps.forEach((lap, index) => {
    if (lapListFilter === "selected" && !selectedLaps.has(lapKey(lap))) return;
    const row = document.createElement("tr");
    const selectCell = document.createElement("td"), checkbox = document.createElement("input");
    checkbox.type = "checkbox"; checkbox.checked = selectedLaps.has(lapKey(lap));
    checkbox.setAttribute("aria-label", `选择第 ${index + 1} 圈`);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) selectedLaps.add(lapKey(lap)); else selectedLaps.delete(lapKey(lap));
      print.disabled = !selectedLaps.size;
      print.textContent = `生成 PDF 报告（${selectedLaps.size} 圈）`;
      if (lapListFilter === "selected" && !checkbox.checked) showLaps(laps, rejected);
      refreshSelectedCharts(laps);
    });
    selectCell.append(checkbox); row.append(selectCell);
    for (const value of lapValues(lap, index)) {
      const cell = document.createElement("td"); cell.textContent = value; row.append(cell);
    }
    table.append(row);
  });
  container.append(table);
}
const reportColor = (index, count) => `hsl(${index * 360 / count}, 85%, 35%)`;
const lapMetricColors = ["#a54600", "#005ba8", "#5943a6", "#08727a"];
function drawLapChart(canvas, samples, group) {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法生成单圈图表。");
  const width = canvas.width, height = canvas.height, multi = group.length > 1;
  const left = multi ? 180 : 85, right = width - (multi ? 180 : 20), top = 18, bottom = height - 38;
  const maxTime = samples.reduce((max, sample) => Math.max(max, sample.elapsed_s), 0);
  const ranges = group.map(metric => {
    let min = Infinity, max = -Infinity;
    for (const sample of samples) if (Number.isFinite(sample[metric.key])) {
      const value = sample[metric.key] * metric.factor;
      min = Math.min(min, value); max = Math.max(max, value);
    }
    if (min === Infinity) return null;
    if (min === max) { min -= 1; max += 1; }
    return {min, max};
  });
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, width, height);
  ctx.font = "19px sans-serif";
  for (let i = 0; i <= 4; i++) {
    const yy = top + i * (bottom - top) / 4;
    ctx.strokeStyle = "#ccd2d9"; ctx.beginPath(); ctx.moveTo(left, yy); ctx.lineTo(right, yy); ctx.stroke();
    ctx.fillStyle = "#222";
    ctx.fillText(toHHMMSS(maxTime * i / 4), left + i * (right - left) / 4 - 12, height - 12);
    group.forEach((metric, index) => {
      if (!ranges[index]) return;
      const {min, max} = ranges[index];
      ctx.fillStyle = lapMetricColors[metrics.indexOf(metric)];
      const x = multi ? [0, 88, right + 8, right + 96][index] : 0;
      ctx.fillText((max - i * (max - min) / 4).toFixed(metric.key === "cda" ? 3 : 1), x, yy + 5);
    });
  }
  group.forEach((metric, index) => {
    if (!ranges[index]) return;
    const {min, max} = ranges[index];
    ctx.strokeStyle = lapMetricColors[metrics.indexOf(metric)]; ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = 2; ctx.beginPath();
    let active = false;
    for (const sample of samples) {
      const value = sample[metric.key];
      if (!Number.isFinite(value)) { active = false; continue; }
      const x = left + sample.elapsed_s / (maxTime || 1) * (right - left);
      const y = bottom - (value * metric.factor - min) / (max - min) * (bottom - top);
      if (active) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      active = true; ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
    }
    ctx.stroke();
  });
  if (ranges.every(range => !range)) {
    ctx.fillStyle = "#222"; ctx.fillText("没有有效数据", left, top + 24);
  }
}
function appendReportLapCharts(container, samples, number) {
  for (const group of [metrics, ...metrics.map(metric => [metric])]) {
    const section = document.createElement("section");
    section.className = "report-chart";
    const heading = document.createElement("h4");
    heading.textContent = group.length > 1 ? `第 ${number} 圈 · 四指标多轴叠图`
      : `第 ${number} 圈 · ${metricLabel(group[0])} (${group[0].unit})`;
    section.append(heading);
    if (group.length > 1) {
      const legend = document.createElement("div"); legend.className = "lap-metric-legend";
      group.forEach((metric, index) => {
        const label = document.createElement("span");
        label.style.color = lapMetricColors[index];
        label.textContent = `■ ${metricLabel(metric)} (${metric.unit}) · ${["左外", "左内", "右内", "右外"][index]}刻度`;
        legend.append(label);
      });
      section.append(legend);
    }
    const canvas = document.createElement("canvas");
    canvas.width = 1200; canvas.height = 360;
    canvas.setAttribute("aria-label", heading.textContent);
    drawLapChart(canvas, samples, group);
    const host = document.createElement("div"); host.className = "lap-canvas-host";
    host.append(canvas); section.append(host); container.append(section);
  }
}
function selectedLapData(laps) {
  return laps.flatMap((lap, index) =>
    selectedLaps.has(lapKey(lap)) ? [{lap, number: index + 1}] : []);
}
function updateSelectedCharts(laps) {
  clearLapPlots();
  const container = $("selected-lap-charts");
  if (lapListFilter !== "selected" || !selectedLaps.size) return;
  const title = document.createElement("h2"); title.textContent = "已选记圈独立图表";
  container.append(title);
  for (const {lap, number, samples} of lapComparison(activity.records, selectedLapData(laps), readSettings(), result.averageSeconds)) {
    const section = document.createElement("section");
    section.className = "selected-lap";
    const heading = document.createElement("h2"); heading.textContent = `第 ${number} 圈`;
    section.append(heading);
    container.append(section);
    for (const group of [metrics, ...metrics.map(metric => [metric])]) {
      const title = group.length > 1 ? `第 ${number} 圈 · 四指标多轴叠图`
        : `第 ${number} 圈 · ${metricLabel(group[0])} (${group[0].unit})`;
      lapPlots.push(appendInteractiveChart(section, title, group, samples,
        `fit-cda-lap-${lap.start}-${lap.end}`, metricLabel));
    }
  }
}
function refreshSelectedCharts(laps) {
  try { updateSelectedCharts(laps); }
  catch (error) {
    clearLapPlots();
    status(`无法生成单圈图表：${error.message}`, true);
  }
}
function drawReportChart(canvas, series, metric) {
  const ctx = canvas.getContext("2d"), width = canvas.width, height = canvas.height;
  if (!ctx) throw new Error("无法生成报告图表。");
  const left = 75, right = width - 18, top = 18, bottom = height - 38;
  let maxTime = 0, minValue = Infinity, maxValue = -Infinity;
  for (const {samples} of series) for (const sample of samples) {
    maxTime = Math.max(maxTime, sample.elapsed_s);
    if (Number.isFinite(sample[metric.key])) {
      const value = sample[metric.key] * metric.factor;
      minValue = Math.min(minValue, value); maxValue = Math.max(maxValue, value);
    }
  }
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, width, height);
  ctx.font = "14px sans-serif"; ctx.fillStyle = "#222"; ctx.strokeStyle = "#ccd2d9";
  if (minValue === Infinity) { ctx.fillText("没有有效数据", left, top + 24); return; }
  if (minValue === maxValue) { minValue -= 1; maxValue += 1; }
  const x = t => left + t / (maxTime || 1) * (right - left);
  const y = v => bottom - (v - minValue) / (maxValue - minValue) * (bottom - top);
  for (let i = 0; i <= 4; i++) {
    const yy = top + i * (bottom - top) / 4;
    ctx.beginPath(); ctx.moveTo(left, yy); ctx.lineTo(right, yy); ctx.stroke();
    ctx.fillText((maxValue - i * (maxValue - minValue) / 4).toFixed(metric.key === "cda" ? 3 : 1), 2, yy + 5);
    const xx = left + i * (right - left) / 4;
    ctx.fillText(toHHMMSS(maxTime * i / 4), xx - 12, height - 12);
  }
  series.forEach(({samples}, index) => {
    ctx.strokeStyle = reportColor(index, series.length);
    ctx.fillStyle = ctx.strokeStyle; ctx.lineWidth = 2; ctx.beginPath();
    let active = false;
    for (const sample of samples) {
      const value = sample[metric.key];
      if (!Number.isFinite(value)) { active = false; continue; }
      const px = x(sample.elapsed_s), py = y(value * metric.factor);
      if (active) ctx.lineTo(px, py); else ctx.moveTo(px, py);
      active = true;
      ctx.fillRect(px - 1.5, py - 1.5, 3, 3);
    }
    ctx.stroke();
  });
}
function printLapReport(laps) {
  try {
    const selected = selectedLapData(laps);
    if (!selected.length) throw new Error("请先选择至少一圈。");
    const report = $("lap-report"); report.replaceChildren();
    const addText = (parent, tag, text) => {
      const node = document.createElement(tag); node.textContent = text; parent.append(node); return node;
    };
    addText(report, "h1", "CdA 记圈分析报告");
    addText(report, "p", `文件：${$("activity-title").textContent} · 已选 ${selected.length} 圈`);
    addText(report, "p", `CdA：${result.averageSeconds === null ? "逐点" : `${result.averageSeconds} 秒窗口平均（每圈独立）`}；时间为北京时间。`);
    const settings = readSettings();
    const series = lapComparison(activity.records, selected, settings, result.averageSeconds);
    addText(report, "p", `模型参数：${parameters.map(p => `${p.label} ${settings[p.key] / p.divisor}${p.unit}`).join("；")}`);
    addText(report, "h2", "选中记圈数据对照");
    appendLapComparisonTables(report, selected, lapLabels, lapValues);
    addText(report, "h2", "选中记圈详情");
    for (const {lap, number, samples} of series) {
      const section = document.createElement("section"); section.className = "report-lap";
      addText(section, "h3", `第 ${number} 圈`);
      const list = document.createElement("dl");
      lapValues(lap, number - 1).slice(1).forEach((value, i) => {
        addText(list, "dt", lapLabels[i + 1]); addText(list, "dd", String(value));
      });
      section.append(list);
      appendReportLapCharts(section, samples, number);
      report.append(section);
    }
    addText(report, "h2", "选中记圈叠加图");
    addText(report, "p", "各圈按圈内经过时间对齐；同一时间的重复样本显示最后一条。缺失值不补零。");
    const legend = document.createElement("div"); legend.className = "report-legend";
    series.forEach(({number}, index) => {
      const item = addText(legend, "span", `■ 第 ${number} 圈`);
      item.style.color = reportColor(index, series.length);
    });
    report.append(legend);
    for (const metric of metrics) {
      const section = document.createElement("section"); section.className = "report-chart";
      addText(section, "h3", `${metricLabel(metric)} (${metric.unit})`);
      const canvas = document.createElement("canvas");
      canvas.width = 1000; canvas.height = 270;
      canvas.setAttribute("aria-label", `${metric.label}，各圈按圈内时间叠加`);
      drawReportChart(canvas, series, metric);
      section.append(canvas); report.append(section);
    }
    addText(report, "p", "路线按 GPS 采样点近似识别；风速为传感器相对风速，CdA 为简化模型估算。NP 需连续 30 个有效 1 Hz 功率样本；加权风速为风速三次方均值的立方根。");
    document.documentElement.classList.add("printing-lap-report");
    window.print();
  } catch (error) {
    document.documentElement.classList.remove("printing-lap-report");
    status(`无法生成报告：${error.message}`, true);
  }
}
window.addEventListener("afterprint", () => document.documentElement.classList.remove("printing-lap-report"));
function buildCharts() {
  clearPlots();
  const data = lapChartSamples(result.samples);
  const groups = mode === "overlay" ? [metrics] : metrics.map(metric => [metric]);
  for (const group of groups) {
    const title = mode === "overlay" ? "Activity / 多轴叠图" : `${metricLabel(group[0])} (${group[0].unit})`;
    plots.push(appendInteractiveChart($("analysis-charts"), title, group, data,
      "fit-cda-analysis", metricLabel, sample => {
        if (sample?.selectedIndex != null) selectSample(sample.selectedIndex);
      }));
  }
}
function recalculate() {
  clearResult();
  try {
    const settings = readSettings(), model = modelSettings(settings);
    $("environment-summary").textContent =
      `计算空气密度 ${model.density.toFixed(5)} kg/m³ · 修正气压 ${(model.pressurePa / 100).toFixed(2)} hPa`;
    if (!activity) { status("参数已更新，请上传 FIT。"); return; }
    const averageSeconds = $("cda-average-enabled").checked ? Number($("cda-average-seconds").value) : null;
    const selection = analysisMap.selection();
    if (selection.mode === "all") {
      selectedLaps.clear(); lapListFilter = "all";
      result = analyzeRecords(activity.records, settings, averageSeconds);
      result.samples.forEach((sample, index) => { sample.sourceIndex = index; });
    } else {
      const found = findLaps(activity.records, selection.start, selection.end, selection.radius,
        selection.mode === "loop");
      if (!found.laps.length) throw new Error("未找到完整区间；请检查点位、方向、GPS 缺失及判定半径。");
      result = analyzeLaps(activity.records, found.laps, settings, averageSeconds);
      const keys = new Set(result.laps.map(lapKey));
      for (const key of selectedLaps) if (!keys.has(key)) selectedLaps.delete(key);
      showLaps(result.laps, found.rejected);
      updateSelectedCharts(result.laps);
    }
    $("cda-stat-label").textContent = averageSeconds === null ? "有效点 CdA 中位数" : `${averageSeconds}秒窗口平均 CdA 中位数`;
    $("median-cda").textContent = result.median === null ? "—" : result.median.toFixed(5);
    $("valid-count").textContent = `${result.valid} / ${result.samples.length}${averageSeconds === null ? "" : `（原始有效 ${result.rawValid}）`}`;
    const excluded = Object.entries(result.counts).map(([reason, count]) => `${reasons[reason]} ${count} 点`);
    const warnings = [...activity.summary.warnings, ...excluded.map(text =>
      averageSeconds === null ? text : `原始逐点不可估算：${text}`)];
    if (averageSeconds !== null) {
      warnings.push(`显示最近${averageSeconds}秒内有效 CdA 的算术平均；允许使用窗口内历史有效点，原始无效点不按零计入。`);
    }
    warnings.unshift("CdA 沿用参考项目风速三次方公式；地速仅作展示，不参与计算。");
    if (activity.records.some(r => r.air_density !== null)) {
      warnings.push("FIT 自带空气密度仅保留在原数据中；本次估算按右侧气温/气压/海拔重新计算。");
    }
    warnings.push("图表同秒重复样本仅显示最后一条；统计和样本滑块保留全部记录。");
    if (selection.mode !== "all") {
      warnings.push("仅统计识别出的完整圈段；窗口平均在每圈重新开始，重合边界在总统计中只计一次。路线匹配为近似判断。");
    }
    $("analysis-warnings").textContent = warnings.join("\n");
    $("sample-index").disabled = false;
    $("sample-index").max = result.samples.length - 1;
    selectSample(selectedIndex); buildCharts();
    status(result.valid ? `计算完成。调整右侧参数可重算，移动图表光标或样本滑块查看${averageSeconds === null ? "逐点 CdA" : `${averageSeconds}秒窗口平均 CdA`}。`
      : "没有可估算的 CdA 样本。请检查有效功率和本项目传感器 airspeed；缺失、滑行或风速过低的样本不估算。", !result.valid);
  } catch (error) {
    clearResult(); $("environment-summary").textContent = "未完成分析，请检查错误信息。";
    status(error.message, true);
  }
}
function scheduleRecalculation() {
  clearTimeout(timer); clearResult();
  status("参数已更改，正在重新计算…");
  timer = setTimeout(recalculate, 150);
}
for (const p of parameters) {
  const block = document.createElement("div"); block.className = "parameter-control";
  const label = document.createElement("label"); label.htmlFor = `param-${p.key}`;
  label.textContent = `${p.label} ${p.unit ? `(${p.unit})` : ""}`;
  const number = document.createElement("input"); number.type = "number"; number.id = `param-${p.key}`;
  number.min = p.min / p.divisor; number.max = p.max / p.divisor;
  number.step = p.step / p.divisor; number.value = p.value / p.divisor;
  const slider = document.createElement("input"); slider.type = "range"; slider.id = `range-${p.key}`;
  slider.min = p.min; slider.max = p.max; slider.step = p.step; slider.value = p.value;
  slider.setAttribute("aria-label", `${p.label}滑块`);
  number.addEventListener("input", () => { slider.value = Number(number.value) * p.divisor; scheduleRecalculation(); });
  slider.addEventListener("input", () => { number.value = Number(slider.value) / p.divisor; scheduleRecalculation(); });
  block.append(label, number, slider); $("analysis-parameters").append(block);
}
$("parameter-defaults").addEventListener("click", () => {
  for (const p of parameters) {
    $(`param-${p.key}`).value = defaults[p.key] / p.divisor; $(`range-${p.key}`).value = defaults[p.key];
  }
  $("cda-average-enabled").checked = false;
  $("cda-average-seconds").value = 3; $("cda-average-seconds").disabled = true;
  $("cda-average-label").textContent = "3";
  clearTimeout(timer); recalculate();
});
$("cda-average-enabled").addEventListener("change", () => {
  $("cda-average-seconds").disabled = !$("cda-average-enabled").checked;
  scheduleRecalculation();
});
$("cda-average-seconds").addEventListener("input", () => {
  $("cda-average-label").textContent = $("cda-average-seconds").value;
  scheduleRecalculation();
});
$("sample-index").addEventListener("input", event => selectSample(Number(event.target.value)));
for (const view of ["stacked", "overlay"]) {
  $(view).addEventListener("click", () => {
    mode = view;
    for (const id of ["stacked", "overlay"]) $(id).setAttribute("aria-pressed", String(id === mode));
    if (result) {
      try { buildCharts(); } catch (error) { clearPlots(); status(error.message, true); }
    }
  });
}
$("analysis-reset").addEventListener("click", () => {
  clearActivity(); $("analysis-file").value = ""; $("analysis-filename").textContent = "未选择文件";
  status("已清空分析，计算参数保持不变。");
});
$("analysis-file").addEventListener("change", () => {
  clearActivity();
  $("analysis-filename").textContent = $("analysis-file").files[0]?.name || "未选择文件";
  status("文件已变更，请点击读取并分析。");
});
const drop = $("analysis-drop");
drop.addEventListener("dragover", event => { event.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", event => {
  event.preventDefault(); drop.classList.remove("over");
  if ($("analysis-files").disabled) return;
  if (event.dataTransfer.files.length !== 1) { status("请一次上传一个 FIT。", true); return; }
  $("analysis-file").files = event.dataTransfer.files;
  $("analysis-file").dispatchEvent(new Event("change"));
});
$("analysis-upload").addEventListener("submit", async event => {
  event.preventDefault();
  if ($("analysis-files").disabled) return;
  const file = $("analysis-file").files[0];
  clearActivity();
  if (!file) { status("请选择 FIT 文件。", true); return; }
  if (file.size > 30 * 1024 * 1024) { status("FIT 不可超过 30 MiB。", true); return; }
  $("analysis-files").disabled = true;
  status("正在严格校验 CRC 并读取传感器风速、功率与地速…");
  try {
    const form = new FormData(); form.append("fit", file);
    const response = await fetch("/api/analyze", {method: "POST", body: form});
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
    activity = payload; $("analysis-workspace").hidden = false;
    $("activity-title").textContent = file.name;
    $("activity-time").textContent = `${timeFormat.format(activity.summary.start_utc_ms)} → ${timeFormat.format(activity.summary.end_utc_ms)} (UTC+08:00)`;
    analysisMap.setRecords(activity.records);
    recalculate();
  } catch (error) { clearActivity(); status(error.message, true); }
  finally { $("analysis-files").disabled = false; }
});
recalculate();
