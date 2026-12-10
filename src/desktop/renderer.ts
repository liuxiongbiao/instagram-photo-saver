// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 绑定桌面下载表单，渲染队列、登录提示、进度和逐项结果。
import type { DownloadItem, DownloadResult } from "../downloader.ts";
import { setupLibrary } from "./library-ui.ts";
import type { DesktopUpdate, JobUpdate } from "./protocol.ts";

// 按 HTML 元素的 ID 绑定控件。缺少必需控件时立即指出对应 ID。
function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`缺少界面元素 ${id}`);
  return found as T;
}

// 集中保存页面控件引用，方便后续事件处理复用。
const form = element<HTMLFormElement>("post-form");
const input = element<HTMLTextAreaElement>("post-link");
const save = element<HTMLButtonElement>("save");
const chooseFolder = element<HTMLButtonElement>("choose-folder");
const directory = element<HTMLElement>("directory");
const status = element<HTMLElement>("status");
const freshDownload = element<HTMLInputElement>("fresh-download");
const statusTitle = element<HTMLElement>("status-title");
const statusDetail = element<HTMLElement>("status-detail");
const resultTotal = element<HTMLParagraphElement>("result-total");
const resultItems = element<HTMLOListElement>("result-items");
const progress = element<HTMLProgressElement>("progress");
const resume = element<HTMLButtonElement>("resume");
const cancel = element<HTMLButtonElement>("cancel");
const cancelQueue = element<HTMLButtonElement>("cancel-queue");
const skip = element<HTMLButtonElement>("skip");
const retry = element<HTMLButtonElement>("retry");
const openFolder = element<HTMLButtonElement>("open-folder");
const versionLabel = element<HTMLElement>("version");
const queueSection = element<HTMLElement>("queue");
const queueStatus = element<HTMLParagraphElement>("queue-status");
const queueList = element<HTMLOListElement>("queue-list");
// 主进程操作通过 preload 暴露的接口调用，busy 在界面侧防止重复提交。
const api = window.photoSaver;
const library = setupLibrary(api);
let busy = false;
let version = "";
let currentResult: DownloadResult | undefined;
// selected 表示用户正在查看的条目，active 表示后台正在处理的条目，两者可独立变化。
let entries: { label: string; button: HTMLButtonElement; state: HTMLSpanElement; update?: JobUpdate }[] = [];
let selected = 0;
let active: number | undefined;
let followActive = true;
let runningBatch = false;
let stopping = false;
let finished = 0;

// 目录过长时界面可以省略显示，鼠标悬停会看到完整路径。
function setDirectory(path: string): void {
  directory.textContent = path;
  directory.title = path;
}

// 统一更新状态标题、详情和颜色，CSS 按 data-tone 值应用相应样式。
function setStatus(title: string, detail = "", tone = "neutral"): void {
  status.dataset.tone = tone;
  statusTitle.textContent = title;
  statusDetail.textContent = detail;
  statusDetail.hidden = detail === "";
}

// 任务运行时锁定链接和目录选择，避免用户修改当前任务的参数。
function setBusy(value: boolean): void {
  busy = value;
  input.readOnly = value;
  save.disabled = value;
  chooseFolder.disabled = value;
  freshDownload.disabled = value;
  library.busy(value);
}

// 清空详情区的临时内容。各帖的历史结果仍由队列条目保留，切回来时重新显示。
function clearResult(): void {
  resume.hidden = true;
  retry.hidden = true;
  openFolder.hidden = true;
  resultTotal.hidden = true;
  resultItems.hidden = true;
  resultItems.replaceChildren();
  progress.hidden = true;
}

// 把阶段和当前应用版本一起显示，方便把报错关联到具体的操作和发布包。
function diagnostic(stage: string, message: string): string {
  return [stage, version && `版本 ${version}`, message].filter(Boolean).join(" · ");
}

// 每个位置显示对应状态。已保存的条目只展示文件名，完整路径交给打开目录操作。
function itemText(item: DownloadItem): string {
  const label = `第 ${item.position} 项`;
  if (item.status === "saved") {
    const name = item.filename.split(/[\\/]/).at(-1);
    return item.kind === "video" ? `${label} · 已保存视频 · ${name}` : `${label} · 已保存 · ${name}`;
  }
  if (item.status === "failed") return `${label} · 失败 · ${diagnostic(item.stage, item.reason)}`;
  return `${label} · 待确认`;
}

// 从选中结果填充逐项清单。队列仍在运行时可以查看和打开目录，重试要等本轮结束。
function displayItems(result?: DownloadResult): void {
  clearResult();
  currentResult = result;
  if (!result) return;
  retry.hidden = busy || !result.directory || result.retryable === false || result.failures.length === 0;
  openFolder.hidden = !result.directory;
  resultTotal.textContent =
    result.expectedTotal === undefined ? "预期总数待确认" : `预期共 ${result.expectedTotal} 项`;
  resultTotal.hidden = result.items.length === 0;
  for (const row of result.items) {
    const item = document.createElement("li");
    item.dataset.state = row.status;
    item.textContent = itemText(row);
    resultItems.append(item);
  }
  resultItems.hidden = result.items.length === 0;
}

// 去掉 Electron 的内部调用前缀，保留用户能理解的失败原因和选中帖子的旧结果。
function showError(error: unknown, stage: string, result?: DownloadResult): void {
  displayItems(result);
  const message =
    error instanceof Error
      ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
      : "请稍后再试。";
  setStatus("操作失败", diagnostic(stage, message), "attention");
}

// 混合帖子分别统计照片和视频，动图在文件清单中保留实际扩展名。
function savedLabel(result: DownloadResult): string {
  const photos = result.saved.length - result.savedVideos;
  const counts: string[] = [];
  if (photos) counts.push(`${photos} 张照片`);
  if (result.savedVideos) counts.push(`${result.savedVideos} 个视频`);
  return counts.join("、");
}

// 汇总实际保存数量和完整性提示，已有结果目录时可打开它查看媒体和保存记录。
function showResult(result: DownloadResult): void {
  displayItems(result);
  const count = result.saved.length;
  const hasProblems = Boolean(result.incomplete || result.failures.length || result.recordError);
  const title = count > 0 ? `已保存 ${savedLabel(result)}` : "未保存文件";
  const details = [result.incomplete];
  if (result.existing) details.push("这些是本地已有文件。需要重新保存时可选择「另存一份」。");
  if (result.existing && result.retryable === false && result.failures.length)
    details.push("旧记录缺少媒体指纹，无法核对原位置。");
  if (result.failures.length) details.push(`${result.failures.length} 项下载失败。`);
  if (result.recordError) details.push(diagnostic(result.recordError.stage, result.recordError.reason));

  setStatus(title, details.filter(Boolean).join(" "), hasProblems || count === 0 ? "attention" : "success");
}

// 取消后继续显示当前帖已经保存的照片和结果。
function showCancelled(result?: DownloadResult): void {
  displayItems(result);
  setStatus("已取消", result?.saved.length ? `已保留 ${savedLabel(result)}。` : "");
}

// 根据主进程发来的阶段切换界面，只有等待访问确认时才展示继续按钮。
function render(update?: JobUpdate): void {
  clearResult();
  currentResult = undefined;
  if (!update) {
    setStatus("等待处理");
  } else if (update.phase === "reading") {
    setStatus(
      update.retrying ? "正在重新读取原帖" : "正在读取帖子",
      update.retrying ? "正在核对之前失败的媒体位置。" : "正在查找当前帖子中的照片和视频。",
      "working",
    );
  } else if (update.phase === "access") {
    setStatus("请在浏览器中确认页面", "如需登录，请在打开的浏览器中完成，再点击「继续读取」。", "attention");
  } else if (update.phase === "saving") {
    const state = update.progress;
    resume.hidden = true;
    progress.max = Math.max(1, state.total);
    progress.value = state.processed;
    progress.hidden = false;
    setStatus(
      "正在保存媒体",
      `已处理 ${state.processed} / ${state.total} 项，已保存 ${state.saved} 个文件`,
      "working",
    );
  } else if (update.phase === "result") {
    showResult(update.result);
  } else if (update.phase === "cancelling") {
    setStatus(runningBatch && !stopping ? "正在跳过当前帖" : "正在取消", "正在结束浏览器任务。");
  } else if (update.phase === "cancelled") {
    showCancelled(update.result);
  } else {
    showError(new Error(update.message), update.stage, update.result);
  }
}

// 完成、失败和取消都表示该条目已结束，可计入队列进度。
function terminal(update?: JobUpdate): boolean {
  return update?.phase === "result" || update?.phase === "error" || update?.phase === "cancelled";
}

// 列表显示简短摘要，完整的错误阶段和逐项结果留在详情区。
function rowStatus(update?: JobUpdate): string {
  switch (update?.phase) {
    case "result": {
      const { result } = update;
      if (result.incomplete || result.recordError || result.failures.length) {
        return result.saved.length ? "部分完成" : "需处理";
      }
      return result.saved.length ? `已保存 ${result.saved.length} 项` : "已处理";
    }
    case "error":
      return "失败";
    case "cancelled":
      return "已取消";
    case "cancelling":
      return "正在停止";
    case "access":
      return "等待登录确认";
    case "saving":
      return "正在保存";
    case "reading":
      return "正在读取";
    default:
      return "等待处理";
  }
}

// 根据当前运行的是单帖还是整批，以及实际正在等待登录的条目，决定显示哪些操作。
function refreshControls(): void {
  const activeUpdate = active === undefined ? undefined : entries[active]?.update;
  cancel.hidden = !busy || runningBatch;
  cancel.disabled = stopping || activeUpdate?.phase === "cancelling";
  cancelQueue.hidden = !busy || !runningBatch;
  cancelQueue.disabled = stopping;
  skip.hidden = !busy || !runningBatch;
  skip.disabled = stopping || active === undefined || activeUpdate?.phase === "cancelling";
  resume.hidden = !busy || stopping || active !== selected || activeUpdate?.phase !== "access";
  queueStatus.textContent = `已处理 ${finished} / ${entries.length} 条帖子`;
}

// 切换详情时更新按钮选中态和该帖详情，后台任务继续按原队列处理。
function viewEntry(index: number): void {
  entries[selected]?.button.setAttribute("aria-pressed", "false");
  const changed = index !== selected;
  selected = index;
  const button = entries[selected]?.button;
  button?.setAttribute("aria-pressed", "true");
  if (changed && button && !queueSection.hidden) {
    const row = button.getBoundingClientRect();
    const list = queueList.getBoundingClientRect();
    queueList.scrollTop += Math.max(0, row.bottom - list.bottom) + Math.min(0, row.top - list.top);
  }
  render(entries[selected]?.update);
  refreshControls();
}

// 单条状态更新只改对应按钮，避免重新创建队列后丢失焦点。
function updateRow(index: number): void {
  const entry = entries[index];
  const description = rowStatus(entry.update);
  entry.state.textContent = description;
  entry.button.dataset.phase = entry.update?.phase ?? "queued";
  entry.button.setAttribute("aria-label", `第 ${index + 1} 条，${entry.label}，${description}`);
  if (index === active) entry.button.setAttribute("aria-current", "true");
  else entry.button.removeAttribute("aria-current");
}

// 用户切到其他条目后，后台仍会继续更新状态，不抢走正在查看的结果。
function receive(event: DesktopUpdate): void {
  if (event.phase === "submission") {
    // 新提交生成一套结果列表。单帖沿用原有详情布局。
    active = undefined;
    finished = 0;
    followActive = true;
    stopping = false;
    runningBatch = event.labels.length > 1;
    queueList.replaceChildren();
    entries = event.labels.map((label, index) => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "queue-entry";
      button.setAttribute("aria-pressed", "false");
      const number = document.createElement("span");
      number.className = "queue-number";
      number.textContent = String(index + 1).padStart(2, "0");
      const name = document.createElement("span");
      name.className = "queue-label";
      name.textContent = label;
      name.title = label;
      const state = document.createElement("span");
      state.className = "queue-state";
      button.addEventListener("click", () => {
        followActive = false;
        viewEntry(index);
      });
      button.append(number, name, state);
      row.append(button);
      queueList.append(row);
      return { label, button, state };
    });
    for (const index of entries.keys()) updateRow(index);
    queueSection.hidden = !runningBatch;
    setBusy(true);
    viewEntry(0);
  } else if (event.phase === "entry") {
    const entry = entries[event.index];
    if (!entry) return;
    // 重试会让已结束的条目重新进入运行中，按状态变化增减已处理数。
    finished += Number(terminal(event.update)) - Number(terminal(entry.update));
    entry.update = event.update;
    if (!terminal(event.update)) active = event.index;
    else if (active === event.index) active = undefined;
    updateRow(event.index);
    if (selected === event.index || (followActive && event.update.phase === "reading")) {
      viewEntry(event.index);
    } else {
      refreshControls();
    }
  } else if (event.phase === "retrying") {
    stopping = false;
    runningBatch = false;
    setBusy(true);
    if (selected !== event.index) viewEntry(event.index);
    else refreshControls();
  } else {
    active = undefined;
    runningBatch = false;
    stopping = false;
    setBusy(false);
    viewEntry(selected);
    library.refresh();
  }
}

// 启动界面时订阅任务更新、聚焦链接输入框并读取已保存的目录设置。
api.subscribe(receive);
input.focus();
library.refresh();
void api
  .settings()
  .then((settings) => {
    version = settings.version;
    versionLabel.textContent = `v${version}`;
    versionLabel.hidden = false;
    setDirectory(settings.directory);
  })
  .catch((error: unknown) => showError(error, "读取设置"));

// 回车和点击保存都通过表单提交进入同一个处理流程。
form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy) return;
  const previous = currentResult;
  setBusy(true);
  clearResult();
  setStatus("正在读取帖子", "", "working");
  void api
    .start(input.value.trim(), freshDownload.checked)
    .then((started) => {
      if (!started) {
        setBusy(false);
        viewEntry(selected);
      }
    })
    .catch((error: unknown) => {
      setBusy(false);
      showError(error, "链接校验", previous);
      refreshControls();
    });
});

// Enter 仍可直接提交。Shift+Enter 用于编辑多行，输入法组合期间保留确认行为。
input.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  form.requestSubmit();
});

// 等待系统目录对话框期间暂时禁用按钮。取消选择时沿用原来的目录。
chooseFolder.addEventListener("click", () => {
  chooseFolder.disabled = true;
  void api
    .chooseDirectory()
    .then((path) => {
      if (path) setDirectory(path);
    })
    .catch((error: unknown) => showError(error, "更改保存目录", currentResult))
    .finally(() => {
      chooseFolder.disabled = busy;
    });
});

// 请主进程恢复当前任务，先隐藏按钮以免用户重复触发。
resume.addEventListener("click", () => {
  resume.hidden = true;
  void api.resume().catch((error: unknown) => showError(error, "继续读取", currentResult));
});

// 整批取消和单帖取消共用入口，先停用操作按钮，再等待主进程发布结束状态。
function stopDownloads(): void {
  stopping = true;
  refreshControls();
  void api.cancel().catch((error: unknown) => {
    stopping = false;
    showError(error, "取消下载", currentResult);
    refreshControls();
  });
}

cancel.addEventListener("click", stopDownloads);
cancelQueue.addEventListener("click", stopDownloads);

// 跳过只发送给当前正在处理的帖子。选中哪条历史结果不会改变跳过目标。
skip.addEventListener("click", () => {
  skip.disabled = true;
  void api.skip().catch((error: unknown) => {
    showError(error, "跳过当前帖", currentResult);
    refreshControls();
  });
});

// 重试的目标由选中条目决定，请求失败时仍可展示之前的结果。
retry.addEventListener("click", () => {
  if (busy) return;
  const previous = currentResult;
  setBusy(true);
  retry.hidden = true;
  openFolder.hidden = true;
  void api
    .retry(selected)
    .then((started) => {
      if (!started) {
        setBusy(false);
        showError(new Error("当前结果没有可重试的失败项。"), "重试失败项", previous);
        refreshControls();
      }
    })
    .catch((error: unknown) => {
      setBusy(false);
      showError(error, "重试失败项", previous);
      refreshControls();
    });
});

// 让系统文件管理器打开结果目录，失败时在当前界面解释原因。
openFolder.addEventListener("click", () => {
  void api.openFolder(selected).catch((error: unknown) => {
    setStatus(
      "无法打开保存目录",
      diagnostic("打开结果目录", error instanceof Error ? error.message : "请在文件管理器中检查目录。"),
      "attention",
    );
  });
});
