"use strict";

const $ = id => document.getElementById(id);
let times = [], downloadUrl = null;

function status(text, error = false) {
  $("trim-status").textContent = text;
  $("trim-status").classList.toggle("error", error);
}
function invalidate() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  $("trim-download").hidden = true;
  $("trim-download").removeAttribute("href");
}
function displayTime(seconds) {
  return new Date((seconds + 8 * 3600) * 1000).toISOString().slice(0, 19);
}
function inputTime(id) {
  const value = $(id).value;
  return value ? Date.parse(`${value}+08:00`) / 1000 : NaN;
}
function nearestIndex(value) {
  let low = 0, high = times.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (times[middle] < value) low = middle + 1;
    else high = middle;
  }
  if (low === 0) return 0;
  if (low === times.length) return low - 1;
  return value - times[low - 1] <= times[low] - value ? low - 1 : low;
}
function reset() {
  invalidate(); times = [];
  $("trim-selection").hidden = true;
}
async function errorMessage(response) {
  const body = await response.json();
  return body.error || `HTTP ${response.status}`;
}
$("trim-file").addEventListener("change", () => {
  reset();
  $("trim-filename").textContent = $("trim-file").files[0]?.name || "未选择文件";
  status("文件已变更，请读取时间轴。");
});
for (const part of ["start", "end"]) {
  $(`trim-${part}-slider`).addEventListener("input", event => {
    $(`trim-${part}`).value = displayTime(times[Number(event.target.value)]);
    invalidate();
  });
  $(`trim-${part}`).addEventListener("input", event => {
    const time = inputTime(`trim-${part}`);
    if (Number.isFinite(time)) $(`trim-${part}-slider`).value = nearestIndex(time);
    invalidate();
  });
}
$("trim-read").addEventListener("click", async () => {
  const file = $("trim-file").files[0];
  reset();
  if (!file) { status("请选择 FIT 文件。", true); return; }
  if (file.size > 30 * 1024 * 1024) { status("FIT 不可超过 30 MiB。", true); return; }
  $("trim-controls").disabled = true;
  status("正在校验 FIT 并读取时间轴…");
  try {
    const form = new FormData(); form.append("fit", file);
    const response = await fetch("/api/trim/inspect", {method: "POST", body: form});
    if (!response.ok) throw new Error(await errorMessage(response));
    const result = await response.json();
    times = result.times;
    for (const [part, index] of [["start", 0], ["end", times.length - 1]]) {
      const input = $(`trim-${part}`), slider = $(`trim-${part}-slider`);
      input.min = displayTime(times[0]); input.max = displayTime(times.at(-1));
      input.value = displayTime(times[index]);
      slider.max = times.length - 1; slider.value = index;
    }
    $("trim-range").textContent = `共 ${result.records} 条记录，${times.length} 个不同的采样时间。`;
    $("trim-selection").hidden = false;
    status("请选择起点和终点。");
  } catch (error) {
    reset(); status(error.message, true);
  } finally {
    $("trim-controls").disabled = false;
  }
});
$("trim-form").addEventListener("submit", async event => {
  event.preventDefault();
  const start = inputTime("trim-start"), end = inputTime("trim-end");
  if (!times.length || !Number.isInteger(start) || !Number.isInteger(end)
      || start > end || start < times[0] || end > times.at(-1)) {
    invalidate(); status("请选择时间轴内有效且先后有序的起点和终点。", true); return;
  }
  invalidate(); $("trim-controls").disabled = true;
  status("正在裁剪并校验 FIT…");
  try {
    const form = new FormData();
    form.append("fit", $("trim-file").files[0]);
    form.append("settings", JSON.stringify({start, end}));
    const response = await fetch("/api/trim", {method: "POST", body: form});
    if (!response.ok) throw new Error(await errorMessage(response));
    downloadUrl = URL.createObjectURL(await response.blob());
    $("trim-download").href = downloadUrl;
    $("trim-download").download = $("trim-file").files[0].name.replace(/\.fit$/i, "") + "-trimmed.fit";
    $("trim-download").hidden = false;
    const unknown = [];
    if (response.headers.get("X-Timer-Known") === "0") unknown.push("计时时长");
    if (response.headers.get("X-Distance-Known") === "0") unknown.push("区间距离");
    status(`裁剪完成，保留 ${response.headers.get("X-Trimmed-Records")} 条记录。`
      + (unknown.length ? ` ${unknown.join("、")}无法可靠计算，已留空。` : ""));
  } catch (error) {
    invalidate(); status(error.message, true);
  } finally {
    $("trim-controls").disabled = false;
  }
});
