// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 调度网页下载队列，恢复任务、展示逐项结果并缓存已取得的媒体。
import { canonicalPostUrl } from "/archive-format.js";
import { dateInBrowser, listEntries, mergeFiles, readEntry, updateEntry } from "./archive-storage.js";
import { backupZip, createLibrary, entryTitle } from "./library.js";

const form = document.getElementById("post-form");
const input = document.getElementById("post-url");
const submit = document.getElementById("submit");
const force = document.getElementById("force-download");
const queuePanel = document.getElementById("queue-panel");
const queueList = document.getElementById("queue");
const resume = document.getElementById("resume");
const status = document.getElementById("work-status");
const progress = document.getElementById("progress");
const message = document.getElementById("progress-message");
const errorBox = document.getElementById("error");
const results = document.getElementById("results");
const title = document.getElementById("results-title");
const detail = document.getElementById("result-detail");
const notice = document.getElementById("result-notice");
const photos = document.getElementById("photos");
const zip = document.getElementById("zip");
const retry = document.getElementById("retry");
const queueKey = "ins-web-queue-v1";
const maxLinks = 10;
const previewUrls = new Set();
let selected;
let localPreview;
let selectionRevision = 0;
let running = false;
let queue = [];
try {
  const previous = JSON.parse(localStorage.getItem(queueKey) ?? "[]");
  if (Array.isArray(previous)) queue = previous.slice(0, maxLinks);
} catch {
  // 无法读取浏览器存储时仍可在当前标签页下载。
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, data.error || "操作失败，请稍后重试。");
  return data;
}

function showError(error) {
  errorBox.textContent = error instanceof TypeError ? "无法连接服务。恢复网络后可以继续队列。" : error.message;
  errorBox.hidden = false;
}

function setProgress(value) {
  const known = value.progress?.total > 0;
  message.textContent = known
    ? `已处理 ${value.progress.processed} / ${value.progress.total} 项`
    : value.status === "queued"
      ? "正在排队…"
      : "正在读取帖子…";
  if (known) {
    progress.max = value.progress.total;
    progress.value = value.progress.processed;
  } else progress.removeAttribute("value");
}

function isPending(item) {
  return item.state === "pending" || item.state === "running";
}

function renderQueue() {
  queuePanel.hidden = !queue.length;
  resume.hidden = running || !queue.some(isPending);
  const labels = { pending: "等待中", running: "读取中", ready: "已完成", failed: "读取失败", cached: "本地已有" };
  queueList.replaceChildren(
    ...queue.map((item) => {
      const row = document.createElement("li");
      row.className = "queue-row";
      const main = document.createElement("span");
      main.textContent = item.url;
      const state = document.createElement("span");
      state.className = "result-detail";
      state.textContent = item.error || labels[item.state];
      row.append(main, state);
      if (item.id || item.archive) {
        const view = document.createElement("button");
        view.className = "download-photo";
        view.type = "button";
        view.textContent = "查看结果";
        view.disabled = running;
        view.addEventListener("click", () => void openItem(item));
        row.append(view);
      }
      return row;
    }),
  );
}

// 只持久化队列身份和状态。媒体正文存入 IndexedDB，服务端地址过期后仍可用。
function saveQueue() {
  try {
    localStorage.setItem(queueKey, JSON.stringify(queue));
  } catch {
    // 存储被禁用时，队列仍可在当前页面内继续运行。
  }
  renderQueue();
}

function preview(files) {
  photos.replaceChildren();
  for (const url of previewUrls) URL.revokeObjectURL(url);
  previewUrls.clear();
  photos.replaceChildren(
    ...files.map((file) => {
      const card = document.createElement("li");
      card.className = "photo-card";
      let url = file.url;
      if (file.blob) {
        url = URL.createObjectURL(file.blob);
        previewUrls.add(url);
      }
      const player = document.createElement(file.kind === "video" ? "video" : "img");
      player.src = url;
      const description = `第 ${file.position} 项 · ${file.name}`;
      if (file.kind === "video") {
        player.controls = true;
        player.playsInline = true;
        player.preload = "metadata";
        player.setAttribute("aria-label", description);
      } else {
        player.alt = description;
        player.loading = "lazy";
      }
      const caption = document.createElement("div");
      caption.className = "photo-caption";
      const name = document.createElement("span");
      name.textContent = file.name;
      const download = document.createElement("a");
      download.className = "download-photo";
      download.href = file.blob ? url : `${url}?download=1`;
      download.download = file.name;
      download.textContent = "下载";
      download.setAttribute("aria-label", `下载 ${file.name}`);
      caption.append(name, download);
      card.append(player, caption);
      return card;
    }),
  );
  results.hidden = false;
}

function notesFor(result) {
  const unverified = result?.unverified ?? [];
  return [
    result?.incomplete,
    unverified.length ? `第 ${unverified.join("、")} 项待确认。` : "",
    ...(result?.failures ?? []).map(({ position, reason }) => `第 ${position} 项未能下载。${reason ?? ""}`),
  ].filter(Boolean);
}

function showResult(item, value) {
  const result = value.result;
  selected = item;
  localPreview = undefined;
  retry.hidden = !value.canRetry;
  retry.disabled = running;
  zip.hidden = !result;
  zip.href = result?.zip ?? "#";
  if (result) {
    const expiration = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(
      value.expiresAt,
    );
    const count = result.expectedTotal
      ? `${result.media.length} / ${result.expectedTotal}`
      : String(result.media.length);
    detail.textContent = `已保存 ${count} 项 · 下载链接保留至 ${expiration}`;
  } else detail.textContent = "没有可下载的媒体。";
  notice.textContent = [value.error, ...notesFor(result)].filter(Boolean).join(" ");
  notice.hidden = !notice.textContent;
  preview(result?.media ?? []);
}

function showLocal(entry, focus = false) {
  selected = undefined;
  localPreview = entry;
  retry.hidden = true;
  zip.hidden = false;
  zip.href = "#";
  const total = entry.expectedTotal ? `${entry.media.length} / ${entry.expectedTotal}` : entry.media.length;
  detail.textContent = `${entryTitle(entry)} · 本地已保存 ${total} 项`;
  notice.textContent = notesFor(entry).join(" ");
  notice.hidden = !notice.textContent;
  preview(entry.media);
  if (focus) title.focus();
}

const library = createLibrary((entry) => {
  selectionRevision++;
  errorBox.hidden = true;
  showLocal(entry, true);
});

async function saveMedia(item, result) {
  const id = `job:${item.id}`;
  const existing = await readEntry(id);
  const positions = new Set(existing?.media.map((file) => file.position));
  const current = [];
  for (const { position, name, kind, size, url } of result.media) {
    if (positions.has(position)) continue;
    const response = await fetch(url);
    if (!response.ok) throw new Error("媒体尚未存入本地素材库，可使用页面上的下载链接保存。");
    const blob = await response.blob();
    if (blob.size !== size) throw new Error("媒体文件读取不完整，可使用页面上的下载链接重试。");
    current.push({ position, name, kind, blob });
  }
  await updateEntry(id, (previous) => ({
    id,
    post: item.url,
    title: "",
    source: "download",
    date: result.date ?? previous?.date ?? dateInBrowser(Date.now()),
    storedAt: previous?.storedAt ?? Date.now(),
    tags: previous?.tags ?? [],
    media: mergeFiles(previous?.media ?? [], current),
    expectedTotal: result.expectedTotal,
    failures: result.failures,
    unverified: result.unverified,
    incomplete: result.incomplete,
  }));
  item.archive = id;
  await library.render();
}

async function track(id) {
  while (true) {
    const value = await readJson(`/api/jobs/${id}`);
    if (value.status === "ready" || value.status === "failed") return value;
    setProgress(value);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function finishItem(item, value, revision, cache = true) {
  item.state = value.status;
  item.error = value.error;
  if (revision === selectionRevision) showResult(item, value);
  if (cache && value.result) {
    try {
      await saveMedia(item, value.result);
    } catch (error) {
      if (revision === selectionRevision) {
        showError(
          error.name === "QuotaExceededError" ? new Error("浏览器空间不足。可通过预览区下载本次结果。") : error,
        );
      }
    }
  }
  if (revision === selectionRevision && value.status === "failed" && value.error)
    showError(new Error(value.error));
  saveQueue();
}

// 每次选择使先前的异步预览失效，下载链接和重试按钮始终使用当前结果。
async function openItem(item, revision = ++selectionRevision) {
  if (revision !== selectionRevision) return;
  errorBox.hidden = true;
  results.hidden = true;
  selected = undefined;
  localPreview = undefined;
  try {
    if (item.id && navigator.onLine) {
      const value = await readJson(`/api/jobs/${item.id}`).catch((error) => {
        if (!(error instanceof TypeError) && error.status !== 404) throw error;
      });
      if (revision !== selectionRevision) return;
      if (value?.status === "ready" || value?.status === "failed") {
        // 已存入过素材库的任务只预览。打开旧结果时保留用户的本地删除操作。
        await finishItem(item, value, revision, !item.archive);
        return;
      }
    }
    const local = item.archive && (await readEntry(item.archive));
    if (revision !== selectionRevision) return;
    if (local) showLocal(local);
    else showError(new Error(item.error || "服务器上的结果已过期，可以重新读取链接。"));
  } catch (error) {
    if (revision === selectionRevision) showError(error);
  }
}

async function findLocal(url) {
  const entries = await listEntries().catch(() => []);
  return entries
    .filter((entry) => entry.post === url && entry.media.length)
    .sort((a, b) => b.storedAt - a.storedAt)[0];
}

async function processItem(item, revision) {
  if (item.id) {
    try {
      return await finishItem(item, await track(item.id), revision);
    } catch (error) {
      if (error.status !== 404) throw error;
      item.id = undefined;
    }
  }
  const local = !item.force && (await findLocal(item.url));
  if (local) {
    item.state = "cached";
    item.archive = local.id;
    if (local.id.startsWith("job:")) item.id = local.id.slice(4);
    await openItem(item, revision);
    item.state = "cached";
    saveQueue();
    return;
  }
  const job = await readJson("/api/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: item.url, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  });
  item.id = job.id;
  item.state = "running";
  saveQueue();
  await finishItem(item, await track(item.id), revision);
}

async function work(action) {
  if (running) return;
  const revision = ++selectionRevision;
  running = true;
  submit.disabled = true;
  input.readOnly = true;
  retry.disabled = true;
  errorBox.hidden = true;
  status.hidden = false;
  setProgress({ status: "running" });
  renderQueue();
  try {
    await action(revision);
  } catch (error) {
    if (revision === selectionRevision) showError(error);
  } finally {
    running = false;
    status.hidden = true;
    submit.disabled = false;
    input.readOnly = false;
    retry.disabled = false;
    saveQueue();
  }
}

function runQueue() {
  return work(async (revision) => {
    for (const item of queue) {
      if (!isPending(item)) continue;
      try {
        await processItem(item, revision);
      } catch (error) {
        if (error instanceof TypeError || error.status === 429) throw error;
        item.error = error.message;
        item.state = "failed";
        if (revision === selectionRevision) showError(error);
        saveQueue();
      }
    }
  });
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (running) return;
  const lines = input.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const urls = [...new Set(lines.map((line) => canonicalPostUrl(line) || line))];
  if (!urls.length || urls.length > maxLinks) {
    showError(new Error(`每批请输入 1 到 ${maxLinks} 条帖子链接。`));
    return;
  }
  // 追加新链接时始终保留还没处理完的任务。同一待处理链接只保留原来的条目。
  const pending = queue.filter(isPending);
  const pendingUrls = new Set(pending.map((item) => item.url));
  const additions = urls.filter((url) => !pendingUrls.has(url));
  const pendingCount = pending.length;
  if (pendingCount + additions.length > maxLinks) {
    showError(new Error(`队列还有 ${pendingCount} 条未完成，最多可再添加 ${maxLinks - pendingCount} 条。`));
    return;
  }
  results.hidden = true;
  if (pendingCount) {
    // 队列面板保留最近的已完成条目，满额时为新增任务腾出位置。
    let discard = Math.max(0, queue.length + additions.length - maxLinks);
    queue = queue.filter((item) => {
      if (isPending(item) || discard === 0) return true;
      discard--;
      return false;
    });
  } else queue = [];
  queue.push(...additions.map((url) => ({ url, state: "pending", force: force.checked })));
  saveQueue();
  void runQueue();
});

retry.addEventListener("click", () => {
  const item = selected;
  if (!item?.id) return;
  void work(async (revision) => {
    await readJson(`/api/jobs/${item.id}/retry`, { method: "POST" });
    item.state = "running";
    saveQueue();
    await finishItem(item, await track(item.id), revision);
  });
});

zip.addEventListener("click", async (event) => {
  if (!localPreview) return;
  event.preventDefault();
  if (zip.getAttribute("aria-busy") === "true") return;
  zip.setAttribute("aria-busy", "true");
  try {
    const url = URL.createObjectURL(await backupZip(localPreview));
    const link = document.createElement("a");
    link.href = url;
    link.download = "Instagram-媒体.zip";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  } catch {
    showError(new Error("本地 ZIP 生成失败，可以逐项下载媒体。"));
  } finally {
    zip.removeAttribute("aria-busy");
  }
});

resume.addEventListener("click", () => void runQueue());
renderQueue();
const previous = queue.findLast((item) => !isPending(item) && (item.id || item.archive));
if (previous) void openItem(previous);
if ("serviceWorker" in navigator)
  void navigator.serviceWorker.register("/service-worker.js").catch(() => undefined);
