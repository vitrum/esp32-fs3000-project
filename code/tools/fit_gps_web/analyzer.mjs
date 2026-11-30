import {Tokens, analyzeRecords, chartSamples, defaults, modelSettings, parameters, reasons, toHHMMSS} from "/cda.mjs";

const $ = id => document.getElementById(id);
let activity = null, result = null, plots = [], selectedIndex = 0, mode = "stacked", timer;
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
function clearResult() {
  result = null; clearPlots();
  $("median-cda").textContent = "—"; $("valid-count").textContent = "—";
  $("sample-values").replaceChildren(); $("analysis-warnings").textContent = "";
  $("sample-reason").textContent = ""; $("sample-reason").title = "";
}
function clearActivity() {
  clearTimeout(timer); clearResult(); activity = null; selectedIndex = 0;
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
function buildCharts() {
  clearPlots();
  if (!window.uPlot) throw new Error("本地 uPlot 未加载，请检查 vendor 文件。");
  const data = chartSamples(result.samples.map((s, sourceIndex) => ({...s, sourceIndex})));
  const groups = mode === "overlay" ? [metrics] : metrics.map(metric => [metric]);
  for (const group of groups) {
    const card = document.createElement("section"); card.className = "chart-card";
    const heading = document.createElement("h2");
    heading.textContent = mode === "overlay" ? "Activity / 多轴叠图" : `${metricLabel(group[0])} (${group[0].unit})`;
    const host = document.createElement("div"); host.className = "chart-host";
    card.append(heading, host); $("analysis-charts").append(card);
    const chartData = [data.map(s => s.elapsed_s), ...group.map(metric => data.map(s =>
      s[metric.key] === null ? null : s[metric.key] * metric.factor))];
    const scales = {x: {time: false}};
    group.forEach(metric => { scales[metric.key] = {auto: true}; });
    const plot = new uPlot({
      width: Math.max(280, Math.floor(host.clientWidth)), height: 240,
      cursor: {sync: {key: "fit-cda-analysis"}},
      series: [{label: "Time", value: (_, v) => v == null ? "—" : toHHMMSS(v)},
        ...group.map(metric => ({label: metricLabel(metric), scale: metric.key, stroke: metric.color,
          width: 1.5, points: {show: false}, spanGaps: false,
          value: (_, v) => v == null ? "—" : `${v.toFixed(metric.key === "cda" ? 5 : 2)} ${metric.unit}`}))],
      scales,
      axes: [{stroke: "#aeb7c6", grid: {stroke: "#293241"},
        values: (_, ticks) => ticks.map(toHHMMSS)},
      ...group.map((metric, i) => ({scale: metric.key, side: i % 2 ? 1 : 3,
        size: mode === "overlay" ? 42 : 62, stroke: metric.color,
        grid: {show: i === 0, stroke: "#293241"}, label: metric.unit, labelSize: 16}))],
      hooks: {setCursor: [chart => {
        const index = chart.cursor.idx;
        if (index != null && data[index]) selectSample(data[index].sourceIndex);
      }]},
    }, chartData, host);
    const observer = new ResizeObserver(entries => {
      const width = Math.floor(entries[0].contentRect.width);
      if (width > 0 && width !== plot.width) plot.setSize({width: Math.max(280, width), height: 240});
    });
    observer.observe(host); plots.push({plot, observer});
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
    result = analyzeRecords(activity.records, settings, averageSeconds);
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
    $("analysis-warnings").textContent = warnings.join("\n");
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
    recalculate();
  } catch (error) { clearActivity(); status(error.message, true); }
  finally { $("analysis-files").disabled = false; }
});
recalculate();
