import {distanceMeters} from "./gps_laps.mjs";

const $ = id => document.getElementById(id);

export function createAnalysisMap(onChange) {
  let map, tracks, markers, sampleMarker, tiles, records = [], start = null, end = null;
  let selecting = "start";

  function showMessage(text) { $("map-message").textContent = text; }
  function drawMarkers() {
    if (!markers) return;
    markers.clearLayers();
    for (const [position, color, label] of [[start, "#16a34a", "起点"], [end, "#f59e0b", "终点"]]) {
      if (!position) continue;
      L.circleMarker([position.lat, position.lon], {radius: 8, color, weight: 3})
        .bindTooltip(label).addTo(markers);
      L.circle([position.lat, position.lon], {radius: Number($("lap-radius").value),
        color, weight: 1, fillOpacity: 0.06}).addTo(markers);
    }
  }
  function initialize() {
    if (map) return;
    if (!window.L) throw new Error("Leaflet 未加载，请检查本地 vendor 文件。");
    map = L.map("analysis-map", {preferCanvas: true}).setView([0, 0], 2);
    tracks = L.layerGroup().addTo(map);
    markers = L.layerGroup().addTo(map);
    sampleMarker = L.circleMarker([0, 0], {radius: 6, color: "#1e88e5", weight: 3});
    map.on("click", event => {
      if ($("lap-mode").value === "all") { showMessage("先选择区间或环路模式，再选择起终点。"); return; }
      let nearest = null, best = Infinity;
      for (const record of records) {
        if (!record.position) continue;
        const distance = distanceMeters(record.position, {lat: event.latlng.lat, lon: event.latlng.lng});
        if (distance < best) { best = distance; nearest = record.position; }
      }
      if (!nearest || best > 100) { showMessage("请点击轨迹附近 100 米内的位置。"); return; }
      if (selecting === "start") {
        start = nearest;
        selecting = $("lap-mode").value === "loop" ? "start" : "end";
      } else {
        end = nearest;
        selecting = "start";
      }
      drawMarkers();
      showMessage(selecting === "end" ? "已选择起点；请在地图点击终点。" : "点位已选择；识别结果将自动更新。");
      onChange();
    });
  }
  $("lap-mode").addEventListener("change", () => {
    selecting = "start"; start = end = null;
    $("select-start").disabled = $("lap-mode").value === "all";
    $("select-end").disabled = $("lap-mode").value !== "segment";
    showMessage($("lap-mode").value === "all" ? "当前分析全部记录。" : "点击“选起点”，然后点击地图轨迹。");
    drawMarkers(); onChange();
  });
  $("lap-radius").addEventListener("input", () => { drawMarkers(); onChange(); });
  $("select-start").addEventListener("click", () => { selecting = "start"; showMessage("请在地图轨迹上点击起点。"); });
  $("select-end").addEventListener("click", () => { selecting = "end"; showMessage("请在地图轨迹上点击终点。"); });
  $("analysis-tiles").addEventListener("click", () => {
    if (!map) return;
    if (!tiles) {
      tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      });
      tiles.on("tileerror", () => showMessage("底图加载失败；仍可使用无底图轨迹。"));
    }
    if (map.hasLayer(tiles)) { map.removeLayer(tiles); $("analysis-tiles").textContent = "启用在线底图"; }
    else { tiles.addTo(map); $("analysis-tiles").textContent = "关闭在线底图"; }
  });
  return {
    setRecords(next) {
      records = next; start = end = null; selecting = "start";
      $("lap-mode").value = "all";
      initialize(); tracks.clearLayers(); markers.clearLayers(); sampleMarker.remove();
      const groups = [[]], points = [];
      for (const record of records) {
        if (!record.position) { if (groups.at(-1).length) groups.push([]); continue; }
        const point = [record.position.lat, record.position.lon];
        groups.at(-1).push(point); points.push(point);
      }
      for (const group of groups) {
        if (group.length > 1) L.polyline(group, {color:"#ad65ef", weight:4}).addTo(tracks);
        else if (group.length === 1) L.circleMarker(group[0], {radius:3, color:"#ad65ef"}).addTo(tracks);
      }
      $("lap-mode").disabled = !points.length;
      $("select-start").disabled = $("select-end").disabled = true;
      if (points.length) {
        map.invalidateSize();
        if (points.length === 1) map.setView(points[0], 16);
        else map.fitBounds(L.latLngBounds(points).pad(.08), {maxZoom:17});
        showMessage(`共 ${points.length} 个 GPS 样本；选择区间或环路模式可分析每圈。`);
      } else showMessage("此 FIT 没有有效 GPS 坐标；可继续分析全部记录。");
    },
    selection() {
      const mode = $("lap-mode").value;
      if (mode === "all") return {mode};
      if (!start || (mode === "segment" && !end))
        throw new Error(mode === "loop" ? "请选择环路起终点。" : "请选择地图上的区间起点和终点。");
      return {mode, start, end: mode === "loop" ? start : end, radius: Number($("lap-radius").value)};
    },
    selectSample(index) {
      if (!map) return;
      const position = records[index]?.position;
      if (!position) { sampleMarker.remove(); return; }
      sampleMarker.setLatLng([position.lat, position.lon]).addTo(map);
    },
  };
}
