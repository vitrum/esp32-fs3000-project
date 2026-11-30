"use strict";

const $ = id => document.getElementById(id);
let files = [], downloadUrl = null, busy = false;

function status(text, error = false) {
  $("wind-status").textContent = text;
  $("wind-status").classList.toggle("error", error);
}
function invalidate() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  $("wind-download").hidden = true;
  $("wind-download").removeAttribute("href");
}
function render() {
  invalidate();
  const list = $("wind-list");
  list.replaceChildren();
  files.forEach((file, index) => {
    const item = document.createElement("li"), name = document.createElement("span");
    name.textContent = `${index === 0 ? "基准 · " : `风速 ${index} · `}${file.name}`;
    item.append(name);
    for (const [label, target] of [["上移", index - 1], ["下移", index + 1], ["删除", -1]]) {
      const button = document.createElement("button");
      button.type = "button"; button.textContent = label;
      button.disabled = busy || (target !== -1 && (target < 0 || target >= files.length));
      button.setAttribute("aria-label", `${label} ${file.name}`);
      button.addEventListener("click", () => {
        if (target === -1) files.splice(index, 1);
        else [files[index], files[target]] = [files[target], files[index]];
        render(); status("文件顺序已更新，请重新合并。");
      });
      item.append(button);
    }
    list.append(item);
  });
  $("wind-submit").disabled = busy || files.length < 2;
  $("wind-clear").disabled = busy || !files.length;
  $("wind-files").disabled = busy;
}
$("wind-files").addEventListener("change", event => {
  files.push(...event.target.files);
  event.target.value = "";
  render(); status(`已选择 ${files.length} 个文件，请确认顺序。`);
});
$("wind-clear").addEventListener("click", () => {
  files = []; render(); status("已清空文件。");
});
$("wind-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (busy) return;
  if (files.length < 2 || files.length > 20) { status("请选择 2～20 个 FIT 文件。", true); return; }
  if (files.reduce((total, file) => total + file.size, 0) > 30 * 1024 * 1024) {
    status("文件总大小不可超过 30 MiB。", true); return;
  }
  busy = true; render(); status("正在校验并合并 FIT…");
  try {
    const form = new FormData();
    files.forEach(file => form.append("fits", file));
    const response = await fetch("/api/merge-fits", {method:"POST", body:form});
    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error || `HTTP ${response.status}`);
    }
    downloadUrl = URL.createObjectURL(await response.blob());
    $("wind-download").href = downloadUrl;
    $("wind-download").download = files[0].name.replace(/\.fit$/i, "") + "-wind.fit";
    $("wind-download").hidden = false;
    const counts = response.headers.get("X-Source-Matches").split(",");
    status(`合并完成：基准 ${response.headers.get("X-Total-Records")} 条记录。\n`
      + counts.map((count, i) => `文件 ${i + 2}：${count} 条记录匹配`).join("\n"));
  } catch (error) {
    invalidate(); status(error.message, true);
  } finally {
    busy = false;
    $("wind-submit").disabled = files.length < 2;
    $("wind-clear").disabled = !files.length;
    $("wind-files").disabled = false;
    for (const button of $("wind-list").querySelectorAll("button")) button.disabled = false;
    const items = $("wind-list").children;
    if (items.length) {
      items[0].querySelectorAll("button")[0].disabled = true;
      items[items.length - 1].querySelectorAll("button")[1].disabled = true;
    }
  }
});
render();
