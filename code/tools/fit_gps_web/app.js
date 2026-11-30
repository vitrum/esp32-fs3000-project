"use strict";

const $ = (id) => document.getElementById(id);
let points = [], original = [], summary = null, fitFile = null;
let selected = 0, anchor = 0, history = [], busy = false, downloadUrl = null;
let map, editedLayer, originalLayer, selectedMarker, anchorMarker, tiles;

function status(text, error = false) {
  $("status").textContent = text;
  $("status").classList.toggle("error", error);
}
function invalidateDownload() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  $("download").hidden = true;
  $("download").removeAttribute("href");
}
function setBusy(value) {
  busy = value;
  $("uploads").disabled = value;
  $("controls").disabled = value;
  for (const id of ["undo", "reset", "fit-view", "tiles"]) $(id).disabled = value;
}
function snapshot() {
  history.push({points, selected, anchor, fitTime: $("fit-time").value});
  if (history.length > 10) history.shift();
  invalidateDownload();
}
function iso(time) { return new Date(time * 1000).toISOString(); }
function segments(data) {
  const groups = [];
  let segment = null;
  for (const point of data) {
    if (point.segment !== segment) { groups.push([]); segment = point.segment; }
    groups[groups.length - 1].push([point.lat, point.lon]);
  }
  return groups;
}
function fitAnchor() {
  const text = $("fit-time").value.trim();
  if (!/(Z|[+-]\d{2}:\d{2})$/i.test(text)) throw new Error("FIT 对齐时间须带 Z 或 +08:00 等时区。");
  const time = Date.parse(text) / 1000;
  if (!Number.isFinite(time) || time < summary.start || time > summary.end) {
    throw new Error("FIT 对齐时间必须位于原始 FIT 记录区间内。");
  }
  return time;
}
function updateCoverage() {
  invalidateDownload();
  try {
    const offset = fitAnchor() - points[anchor].time;
    $("coverage").textContent = `GPS 时间平移 ${offset.toFixed(3)} 秒\n覆盖 ${iso(points[0].time + offset)} 至 ${iso(points.at(-1).time + offset)}（段间不插值）。`;
  } catch (error) {
    $("coverage").textContent = error.message;
  }
}
function updateSelection() {
  const point = points[selected];
  $("selected").value = selected + 1;
  $("selected").max = points.length;
  $("lat").value = point.lat;
  $("lon").value = point.lon;
  $("point-time").textContent = `GPX 原时间 ${iso(point.time)}`;
  $("anchor-info").textContent = `对齐点 #${anchor + 1} · ${iso(points[anchor].time)}`;
  selectedMarker.setLatLng([point.lat, point.lon]);
  anchorMarker.setLatLng([points[anchor].lat, points[anchor].lon]);
}
function render() {
  editedLayer.clearLayers();
  L.polyline(segments(points), {color: "#ad65ef", weight: 4}).addTo(editedLayer)
    .on("click", (event) => {
      if (busy) return;
      const click = map.latLngToLayerPoint(event.latlng);
      let distance = Infinity;
      points.forEach((point, index) => {
        const next = click.distanceTo(map.latLngToLayerPoint([point.lat, point.lon]));
        if (next < distance) { distance = next; selected = index; }
      });
      updateSelection();
    });
  const stride = Math.max(1, Math.ceil(points.length / 2000));
  points.forEach((point, index) => {
    if (index % stride && index !== points.length - 1) return;
    L.circleMarker([point.lat, point.lon], {radius: 3, color: "#c79cf3", weight: 1})
      .addTo(editedLayer).on("click", () => { if (!busy) { selected = index; updateSelection(); } });
  });
  $("crop-start").value = 1;
  $("crop-end").value = points.length;
  $("crop-start").max = $("crop-end").max = points.length;
  updateSelection();
  updateCoverage();
}
function ensureMap() {
  if (map) return;
  if (!window.L) throw new Error("Leaflet 未加载，请检查本地 vendor 文件。");
  map = L.map("map", {preferCanvas: true}).setView([31.2359, 121.4805], 12);
  originalLayer = L.layerGroup().addTo(map);
  editedLayer = L.layerGroup().addTo(map);
  anchorMarker = L.marker([0, 0], {icon: L.divIcon({className: "gps-anchor", iconSize: [14, 14]})}).addTo(map);
  selectedMarker = L.marker([0, 0], {draggable: true,
    icon: L.divIcon({className: "gps-marker", iconSize: [18, 18]})}).addTo(map);
  selectedMarker.on("dragend", () => {
    if (busy) { updateSelection(); return; }
    const coordinate = selectedMarker.getLatLng();
    editPoint(coordinate.lat, ((coordinate.lng + 180) % 360 + 360) % 360 - 180);
  });
}
function editPoint(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    status("纬度应为 -90～90，经度应为 -180～180。", true);
    updateSelection();
    return;
  }
  snapshot();
  points = points.map((point, index) => index === selected ? {...point, lat, lon} : point);
  render();
  status(`已修改点 #${selected + 1}，原时间未改变。`);
}
async function checkResponse(response) {
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || `HTTP ${response.status}`);
  }
  return response;
}
function clearWorkspace() {
  invalidateDownload();
  summary = null; points = []; original = []; fitFile = null; history = [];
  $("workspace").hidden = true;
}
for (const type of ["fit", "gpx"]) {
  const input = $(`${type}-file`), zone = $(`${type}-drop`);
  input.addEventListener("change", () => {
    clearWorkspace();
    $(`${type}-name`).textContent = input.files[0]?.name || "未选择文件";
    status("文件已变更，请点击读取文件。");
  });
  zone.addEventListener("dragover", (event) => { event.preventDefault(); if (!busy) zone.classList.add("over"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("over"));
  zone.addEventListener("drop", (event) => {
    event.preventDefault(); zone.classList.remove("over");
    if (busy) return;
    if (event.dataTransfer.files.length !== 1) { status("请一次拖入一个文件。", true); return; }
    input.files = event.dataTransfer.files;
    input.dispatchEvent(new Event("change"));
  });
}
$("upload").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  clearWorkspace();
  const candidate = $("fit-file").files[0], gpx = $("gpx-file").files[0];
  if (!candidate || !gpx) { status("请选择 FIT 与 GPX 文件。", true); return; }
  if (candidate.size + gpx.size > 30 * 1024 * 1024) { status("文件总大小不可超过 30 MiB。", true); return; }
  setBusy(true); status("正在严格校验 FIT CRC 并读取 GPX…");
  try {
    const form = new FormData(); form.append("fit", candidate); form.append("gpx", gpx);
    const result = await (await checkResponse(await fetch("/api/inspect", {method: "POST", body: form}))).json();
    summary = result.fit; points = result.points; original = points; fitFile = candidate;
    selected = anchor = 0; history = []; $("fit-time").value = iso(summary.start);
    $("workspace").hidden = false;
    ensureMap();
    originalLayer.clearLayers();
    L.polyline(segments(original), {color: "#8793a5", weight: 2, dashArray: "5 8", interactive: false}).addTo(originalLayer);
    $("summary").replaceChildren();
    for (const [text, color] of [
      [`${candidate.name} · ${summary.records} 条 FIT 记录`, ""],
      [`${iso(summary.start)} → ${iso(summary.end)}`, ""],
      [`GPX ${points.length} 点`, ""],
      [`风速字段：${summary.developer_fields.includes("airspeed") ? "airspeed 原样保留" : "未找到 airspeed；其他字段仍保留"}`, "wind"],
      ["功率 / 速度 / 距离：不改写", "power"],
    ]) {
      const badge = document.createElement("span"); badge.className = `badge ${color}`; badge.textContent = text;
      $("summary").append(badge);
    }
    render(); map.invalidateSize(); map.fitBounds(L.latLngBounds(points.map(p => [p.lat, p.lon])).pad(.08));
    status("文件已读取。选择 GPS 对齐位置并确认 FIT 对齐时刻，随后可编辑或剪切轨迹。");
  } catch (error) { clearWorkspace(); status(error.message, true); }
  finally { setBusy(false); }
});
$("fit-time").addEventListener("input", updateCoverage);
$("selected").addEventListener("change", () => {
  const index = Number($("selected").value) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= points.length) { status("点序号超出范围。", true); updateSelection(); return; }
  selected = index; updateSelection(); map.panTo([points[index].lat, points[index].lon]);
});
$("set-anchor").addEventListener("click", () => {
  snapshot(); anchor = selected; render();
  status(`已将点 #${anchor + 1} 设为对齐位置，请确认 FIT 对齐时刻。`);
});
$("apply-point").addEventListener("click", () => {
  if (!$("lat").value.trim() || !$("lon").value.trim()) { status("请输入经纬度。", true); return; }
  editPoint(Number($("lat").value), Number($("lon").value));
});
$("delete-point").addEventListener("click", () => {
  if (points.length <= 2) { status("轨迹至少保留两个点。", true); return; }
  snapshot();
  const oldSelected = selected;
  points = points.filter((_, index) => index !== selected);
  if (selected < anchor) anchor--;
  else if (selected === anchor) anchor = Math.min(anchor, points.length - 1);
  selected = Math.min(selected, points.length - 1);
  render(); status(oldSelected === history.at(-1).anchor
    ? "已删除对齐点，替代点成为新对齐位置，请重新确认 FIT 时刻。"
    : "已删除点，两侧同段保留点将按时间插值连接。");
});
$("crop").addEventListener("click", () => {
  const start = Number($("crop-start").value) - 1, end = Number($("crop-end").value) - 1;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end >= points.length || start >= end) {
    status("剪切需要有效的起终点序号，且至少保留两个点。", true); return;
  }
  snapshot();
  const lostAnchor = anchor < start || anchor > end;
  points = points.slice(start, end + 1);
  anchor = lostAnchor ? 0 : anchor - start;
  selected = Math.max(0, Math.min(points.length - 1, selected - start));
  render(); status(lostAnchor ? "已剪切；新首点成为对齐位置，请重新确认 FIT 时刻。" : "已剪切 GPS 区间，FIT 记录全部保留。");
});
$("undo").addEventListener("click", () => {
  const last = history.pop();
  if (!last) { status("没有可撤销的编辑。"); return; }
  ({points, selected, anchor} = last); $("fit-time").value = last.fitTime; render(); status("已撤销上一次编辑。");
});
$("reset").addEventListener("click", () => {
  snapshot(); points = original; selected = anchor = 0; $("fit-time").value = iso(summary.start); render();
  status("已恢复原始轨迹与初始对齐时刻。");
});
$("fit-view").addEventListener("click", () => map.fitBounds(L.latLngBounds(points.map(p => [p.lat, p.lon])).pad(.08)));
$("tiles").addEventListener("click", () => {
  if (!tiles) {
    tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    });
    tiles.on("tileerror", () => status("底图瓦片加载失败，仍可在无底图模式编辑和导出。", true));
  }
  if (map.hasLayer(tiles)) { map.removeLayer(tiles); $("tiles").textContent = "启用免费底图"; }
  else { tiles.addTo(map); $("tiles").textContent = "关闭底图"; }
});
$("merge").addEventListener("click", async () => {
  if (busy) return;
  let time;
  try { time = fitAnchor(); } catch (error) { status(error.message, true); return; }
  invalidateDownload(); setBusy(true); status("正在合并并重新校验 FIT…");
  try {
    const form = new FormData(); form.append("fit", fitFile);
    form.append("settings", JSON.stringify({points, anchor_index: anchor, fit_anchor: time}));
    const response = await checkResponse(await fetch("/api/merge", {method: "POST", body: form}));
    downloadUrl = URL.createObjectURL(await response.blob());
    $("download").href = downloadUrl; $("download").download = fitFile.name.replace(/\.fit$/i, "") + "-gps.fit";
    $("download").hidden = false;
    status(`合并完成：${response.headers.get("X-Matched-Records")} / ${response.headers.get("X-Total-Records")} 条记录匹配 GPS。风速和其他原始字段保留，请下载。`);
  } catch (error) { status(error.message, true); }
  finally { setBusy(false); }
});
