// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 把素材库、搜索、标签、导入和识别事件接到桌面渲染页面。
import type { ArchiveEntry } from "../archive/catalog.ts";
import { matchesArchive } from "../archive/search.ts";
import type { DesktopApi } from "./protocol.ts";

function control<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function button(label: string, action: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "secondary";
  element.textContent = label;
  element.addEventListener("click", action);
  return element;
}

// 素材库独立于下载详情。筛选和渲染只用主进程整理后的元数据。
export function setupLibrary(api: DesktopApi) {
  const panel = control<HTMLElement>("library");
  const toggle = control<HTMLButtonElement>("library-toggle");
  const pending = control<HTMLButtonElement>("library-pending");
  const search = control<HTMLInputElement>("library-search");
  const date = control<HTMLInputElement>("library-date");
  const rows = control<HTMLOListElement>("library-results");
  const count = control<HTMLParagraphElement>("library-count");
  const feedback = control<HTMLParagraphElement>("library-feedback");
  const details = control<HTMLElement>("library-detail");
  const image = control<HTMLImageElement>("library-preview");
  const tags = control<HTMLInputElement>("library-tags");
  const importer = control<HTMLButtonElement>("library-import");
  const recognize = control<HTMLButtonElement>("library-ocr");
  const cancelRecognition = control<HTMLButtonElement>("library-ocr-cancel");
  let selected: ArchiveEntry | undefined;
  let collection: ArchiveEntry[] = [];
  let busy = false;
  let loadRequest = 0;
  let previewRequest = 0;
  let recognizing = false;

  function feedbackError(error: unknown) {
    feedback.textContent =
      error instanceof Error
        ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
        : "素材库操作失败，请重试。";
  }

  function open(show: boolean): void {
    panel.hidden = !show;
    toggle.setAttribute("aria-expanded", String(show));
  }

  // 复用主进程提供的元数据。预览请求返回时只更新仍处于选中状态的条目。
  function renderDetail(entry?: ArchiveEntry): void {
    selected = entry;
    previewRequest++;
    image.hidden = true;
    image.removeAttribute("src");
    details.hidden = !entry;
    if (!entry) return;
    tags.value = entry.tags.join("，");
    control("library-title").textContent = entry.title;
    control("library-origin").textContent = entry.post ?? "";
    control("library-retry").hidden = !entry.resumable;
    recognize.hidden = !entry.files.some((file) => file.kind === "image");
    const files = control("library-files");
    files.replaceChildren();
    for (const file of entry.files) {
      const item = document.createElement("li");
      item.textContent = file.name;
      if (file.kind === "image") {
        item.append(
          button("预览", () => {
            const request = ++previewRequest;
            void api
              .archivePreview(entry.id, file.position)
              .then((src) => {
                if (request !== previewRequest) return;
                if (!src) {
                  image.hidden = true;
                  feedback.textContent = "无法内嵌预览这张图片，可点击「打开」。";
                  return;
                }
                image.alt = file.name;
                image.src = src;
                image.hidden = false;
              })
              .catch(feedbackError);
          }),
        );
      }
      item.append(
        button(file.kind === "video" ? "播放" : "打开", () => {
          void api.archiveOpen(entry.id, file.position).catch(feedbackError);
        }),
      );
      if (file.text !== undefined) {
        const extracted = document.createElement("details");
        const label = document.createElement("summary");
        const text = document.createElement("p");
        label.textContent = "识别文字";
        text.textContent = file.text || "未识别到文字";
        extracted.className = "library-ocr-text";
        extracted.append(label, text);
        item.append(extracted);
      }
      files.append(item);
    }
  }

  function renderRows(): void {
    const found = collection.filter((entry) => matchesArchive(entry, search.value, date.value));
    count.textContent = found.length ? `${String(found.length)} 条素材记录` : "未找到素材记录";
    rows.replaceChildren();
    for (const entry of found.slice(0, 200)) {
      const row = document.createElement("li");
      const summary = [
        entry.source === "import" ? "导入" : "下载",
        entry.date.slice(0, 10),
        `${entry.files.length} 项`,
        entry.missing ? `缺 ${entry.missing} 项` : "",
      ].filter(Boolean);
      const control = button(entry.title, () => {
        renderDetail(entry);
        for (const child of rows.querySelectorAll("button"))
          child.setAttribute("aria-pressed", String(child === control));
      });
      control.title = entry.title;
      control.setAttribute("aria-pressed", String(selected?.id === entry.id));
      const description = document.createElement("small");
      description.textContent = summary.join(" · ");
      row.append(control, description);
      rows.append(row);
    }
    if (found.length > 200) count.textContent += "，当前显示前 200 条";
    if (selected && !found.some((entry) => entry.id === selected?.id)) renderDetail();
  }

  function setPending(total: number): void {
    pending.hidden = total === 0;
    pending.textContent = `继续上次队列（${total} 条）`;
  }

  // 面板关闭时只刷新待处理数量。展开时重新读取归档和 OCR 索引。
  async function refresh(): Promise<void> {
    if (panel.hidden) {
      setPending(await api.archivePending());
      return;
    }
    const request = ++loadRequest;
    const data = await api.archiveList();
    if (request !== loadRequest) return;
    setPending(data.pending);
    collection = data.entries;
    renderDetail(collection.find((entry) => entry.id === selected?.id));
    renderRows();
  }

  function start(action: () => Promise<boolean>): void {
    if (busy) return;
    void action()
      .then((started) => {
        if (started) open(false);
        else feedback.textContent = "目前没有可继续的任务，请先结束当前下载。";
      })
      .catch(feedbackError);
  }

  toggle.addEventListener("click", () => {
    open(panel.hidden);
    if (!panel.hidden) void refresh().catch(feedbackError);
  });
  pending.addEventListener("click", () => start(() => api.archiveContinue()));
  search.addEventListener("input", renderRows);
  date.addEventListener("change", renderRows);
  control("library-refresh").addEventListener("click", () => void refresh().catch(feedbackError));
  control("library-add").addEventListener("click", () => {
    void api.archiveAddFolder().then(refresh).catch(feedbackError);
  });
  importer.addEventListener("click", () => {
    importer.disabled = true;
    feedback.textContent = "选择导出 ZIP 后，程序会在本机读取和复制媒体。";
    void api
      .archiveImport()
      .then(async (result) => {
        feedback.textContent = result
          ? "导入 " +
            result.posts +
            " 条记录，新增 " +
            result.saved +
            " 项，已有 " +
            result.existing +
            " 项，缺少 " +
            result.missing +
            " 项。"
          : "";
        await refresh();
      })
      .catch(feedbackError)
      .finally(() => {
        importer.disabled = false;
      });
  });
  control("library-tag-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (selected) void api.archiveTags(selected.id, tags.value).then(refresh).catch(feedbackError);
  });
  control("library-open").addEventListener("click", () => {
    if (selected) void api.archiveOpen(selected.id).catch(feedbackError);
  });
  control("library-retry").addEventListener("click", () => {
    if (selected) {
      const id = selected.id;
      start(() => api.archiveRetry(id));
    }
  });
  recognize.addEventListener("click", () => {
    if (!selected || recognizing) return;
    recognizing = true;
    recognize.disabled = true;
    cancelRecognition.hidden = false;
    cancelRecognition.disabled = false;
    feedback.textContent = "正在本机识别图片文字…";
    void api
      .archiveOcr(selected.id)
      .then(async (result) => {
        feedback.textContent = result
          ? "识别到文字 " +
            result.recognized +
            " 张，未识别到文字 " +
            result.blank +
            " 张，已有索引 " +
            result.cached +
            " 张，失败 " +
            result.failed +
            " 张。"
          : "识别已取消，已保存的文字仍可搜索。";
        await refresh();
      })
      .catch(async (error: unknown) => {
        feedbackError(error);
        await refresh().catch(() => undefined);
      })
      .finally(() => {
        recognizing = false;
        recognize.disabled = false;
        cancelRecognition.hidden = true;
      });
  });
  cancelRecognition.addEventListener("click", () => {
    cancelRecognition.disabled = true;
    void api.archiveCancelOcr().catch(feedbackError);
  });

  return {
    refresh: () => {
      void refresh().catch(feedbackError);
    },
    busy(value: boolean) {
      busy = value;
      pending.disabled = value;
      control<HTMLButtonElement>("library-retry").disabled = value;
    },
  };
}
