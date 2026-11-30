import {toHHMMSS} from "./cda.mjs";

export function appendInteractiveChart(container, headingText, group, data, syncKey, metricLabel, onCursor) {
  if (!window.uPlot) throw new Error("本地 uPlot 未加载，请检查 vendor 文件。");
  const card = document.createElement("section"); card.className = "chart-card";
  const heading = document.createElement("h2"); heading.textContent = headingText;
  const host = document.createElement("div"); host.className = "chart-host";
  card.append(heading, host); container.append(card);
  const chartData = [data.map(s => s.elapsed_s), ...group.map(metric => data.map(s =>
    s[metric.key] === null ? null : s[metric.key] * metric.factor))];
  const scales = {x: {time: false}};
  group.forEach(metric => { scales[metric.key] = {auto: true}; });
  const plot = new uPlot({
    width: Math.max(280, Math.floor(host.clientWidth)), height: 240,
    cursor: {sync: {key: syncKey}},
    series: [{label: "Time", value: (_, v) => v == null ? "—" : toHHMMSS(v)},
      ...group.map(metric => ({label: metricLabel(metric), scale: metric.key, stroke: metric.color,
        width: 1.5, points: {show: false}, spanGaps: false,
        value: (_, v) => v == null ? "—" : `${v.toFixed(metric.key === "cda" ? 5 : 2)} ${metric.unit}`}))],
    scales,
    axes: [{stroke: "#aeb7c6", grid: {stroke: "#293241"},
      values: (_, ticks) => ticks.map(toHHMMSS)},
    ...group.map((metric, i) => ({scale: metric.key, side: i % 2 ? 1 : 3,
      size: group.length > 1 ? 42 : 62, stroke: metric.color,
      grid: {show: i === 0, stroke: "#293241"}, label: metric.unit, labelSize: 16}))],
    hooks: {setCursor: [chart => {
      const index = chart.cursor.idx;
      if (onCursor && index != null) onCursor(data[index]);
    }]},
  }, chartData, host);
  const observer = new ResizeObserver(entries => {
    const width = Math.floor(entries[0].contentRect.width);
    if (width > 0 && width !== plot.width) plot.setSize({width: Math.max(280, width), height: 240});
  });
  observer.observe(host);
  return {plot, observer};
}
