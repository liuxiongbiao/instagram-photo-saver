// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 渲染浏览器本地素材库，提供搜索、标签、离线导入、识别和本地备份下载。
import { canonicalPostUrl } from "/archive-format.js";
import { zipSync } from "/vendor/fflate.js";
import { listEntries, removeEntry, updateEntry } from "./archive-storage.js";
import { importExports } from "./offline-import.js";
import { recognizeEntry } from "./offline-ocr.js";

export function entryTitle(entry) {
  return entry.title || entry.post?.split("/").at(-2) || "导入的帖子";
}

function normalized(value) {
  return value.normalize("NFKC").toLowerCase();
}

export async function backupZip(entry) {
  const files = await Promise.all(
    entry.media.map(async (file) => [file.name, new Uint8Array(await file.blob.arrayBuffer())]),
  );
  return new Blob([zipSync(Object.fromEntries(files), { level: 0 })], { type: "application/zip" });
}

function element(tag, content, classes) {
  const node = document.createElement(tag);
  if (content) node.textContent = content;
  if (classes) node.className = classes;
  return node;
}

function button(text, action) {
  const node = element("button", text, "download-photo");
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

export function createLibrary(select) {
  const items = document.getElementById("library-items");
  const search = document.getElementById("search");
  const date = document.getElementById("filter-date");
  const count = document.getElementById("library-count");
  const more = document.getElementById("more-posts");
  const status = document.getElementById("library-message");
  const exportInput = document.getElementById("export-files");
  const importButton = document.getElementById("import-button");
  let revision = 0;
  let ocrBusy = false;
  let limit = 40;

  function message(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  async function runOcr(entry, trigger) {
    if (ocrBusy) return;
    ocrBusy = true;
    trigger.disabled = true;
    try {
      const { processed, failed } = await recognizeEntry(entry.id, message);
      message(
        `已识别 ${processed} 张图片。${failed ? `${failed} 张识别失败，可重新识别。` : "可按图片文字搜索。"}`,
      );
    } catch (error) {
      message(
        error.name === "QuotaExceededError" ? "浏览器存储空间不足，已经保存的识别结果仍可搜索。" : error.message,
      );
    } finally {
      ocrBusy = false;
      await render();
    }
  }

  function row(entry) {
    const item = element("li", undefined, "library-row");
    const label = element("strong", entryTitle(entry));
    const source = entry.source === "import" ? "导出包" : "下载";
    const total = entry.expectedTotal ? `${entry.media.length} / ${entry.expectedTotal}` : entry.media.length;
    const meta = element("p", `${entry.date} · ${source} · ${total} 项`, "result-detail");
    const tags = element("p", entry.tags.map((tag) => `#${tag}`).join(" "), "result-detail");
    tags.hidden = !entry.tags.length;
    const actions = element("div", undefined, "actions");
    const preview = button("查看素材", () => select(entry));
    const scan = button("识别图片文字", () => void runOcr(entry, scan));
    scan.hidden = !entry.media.some((file) => file.kind === "image" && file.text === undefined);
    scan.disabled = ocrBusy;
    const remove = button("删除本地记录", async () => {
      if (!confirm(`从当前浏览器删除「${entryTitle(entry)}」及已缓存的媒体？`)) return;
      try {
        await removeEntry(entry.id);
        message("已删除本地记录。");
        await render();
      } catch {
        message("删除失败，请重新打开素材库后再试。");
      }
    });
    remove.disabled = ocrBusy;
    actions.append(preview, scan, remove);

    const tagEditor = element("details", undefined, "tag-editor");
    tagEditor.append(element("summary", "编辑标签"));
    const form = element("form", undefined, "input-row");
    const tagInput = element("input");
    tagInput.setAttribute("aria-label", "标签（用逗号分隔）");
    tagInput.maxLength = 600;
    tagInput.placeholder = "用逗号分隔标签";
    tagInput.value = entry.tags.join(", ");
    const save = element("button", "保存标签", "download-photo");
    save.type = "submit";
    form.append(tagInput, save);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const tags = [
        ...new Set(
          tagInput.value
            .split(/[,，、]/)
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      ];
      try {
        await updateEntry(entry.id, (current) => current && { ...current, tags });
        message("标签已保存。");
        await render();
      } catch {
        message("标签保存失败，请稍后再试。");
      }
    });
    tagEditor.append(form);

    item.append(label, meta, tags, actions, tagEditor);
    const recognized = entry.media.filter((file) => file.text).map((file) => `${file.name}\n${file.text}`);
    if (recognized.length) {
      const text = element("details", undefined, "recognized");
      text.append(element("summary", "已识别文字"), element("pre", recognized.join("\n\n")));
      item.append(text);
    }
    return item;
  }

  // 同时搜索帖子链接、日期、标签和 OCR，按最近保存时间展示。
  async function render() {
    const current = ++revision;
    try {
      const entries = await listEntries();
      if (current !== revision) return;
      const words = search.value
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((word) => canonicalPostUrl(word)?.split("/").at(-2) || word);
      const query = normalized(words.join(" ")).split(/\s+/).filter(Boolean);
      const all = entries.filter((entry) => {
        if (date.value && entry.date !== date.value) return false;
        if (!query.length) return true;
        const content = normalized(
          [entry.title, entry.post, entry.date, ...entry.tags, ...entry.media.map((file) => file.text)].join(" "),
        ).replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
        return query.every((word) => content.includes(word));
      });
      all.sort((a, b) => b.storedAt - a.storedAt);
      count.textContent = all.length
        ? `${all.length} 条本地记录`
        : entries.length
          ? "没有匹配的素材。"
          : "这里还没有本地素材。";
      items.replaceChildren(...all.slice(0, limit).map(row));
      more.hidden = all.length <= limit;
    } catch {
      if (current === revision) message("浏览器存储不可用，无法读取本地素材库。");
    }
  }

  function filter() {
    limit = 40;
    void render();
  }
  search.addEventListener("input", filter);
  date.addEventListener("change", filter);
  more.addEventListener("click", () => {
    limit += 40;
    void render();
  });
  document.getElementById("import-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (importButton.disabled || !exportInput.files.length) return;
    importButton.disabled = true;
    message("正在本地读取 ZIP…");
    try {
      const result = await importExports(Array.from(exportInput.files));
      message(
        `导入 ${result.posts} 条帖子，新增 ${result.saved} 项，已有 ${result.existing} 项。${result.missing ? `有 ${result.missing} 项缺失或无法确认，请核对所有 ZIP 分卷。` : ""}`,
      );
      exportInput.value = "";
    } catch (error) {
      message(
        error.name === "QuotaExceededError"
          ? "浏览器存储空间不足，已保存的素材可以继续使用。"
          : `导入失败。${error.message}`,
      );
    } finally {
      importButton.disabled = false;
      await render();
    }
  });
  void render();
  return { render, message };
}
