// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 为浏览器 OCR Worker 管理时限，并将逐张识别的文字按位置写回素材库。
import { readEntry, updateEntry } from "./archive-storage.js";

function recognizeImage(worker, blob) {
  return new Promise((resolve, reject) => {
    const settle = (done, value) => {
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      done(value);
    };
    const unavailable = () =>
      settle(reject, new Error("无法启动离线识别。首次使用时请保持网页在线，等识别引擎准备完成。"));
    const timer = setTimeout(() => settle(reject, new Error("离线识别超时，可以重新识别剩余图片。")), 60_000);
    worker.onerror = (event) => {
      event.preventDefault();
      unavailable();
    };
    worker.onmessage = ({ data }) => {
      if (data.error === "engine") unavailable();
      else settle(resolve, data.text);
    };
    try {
      worker.postMessage(blob);
    } catch {
      unavailable();
    }
  });
}

export async function recognizeEntry(id, progress) {
  const entry = await readEntry(id);
  const files = entry?.media.filter((file) => file.kind === "image" && file.text === undefined) ?? [];
  if (!files.length) return { processed: 0, failed: 0 };

  const worker = new Worker(new URL("./ocr-worker.js", import.meta.url), { type: "module" });
  let processed = 0;
  let failed = 0;
  try {
    for (const [index, file] of files.entries()) {
      progress(`正在识别 ${index + 1} / ${files.length} 张图片…`);
      const text = await recognizeImage(worker, file.blob);
      if (text === undefined) {
        failed++;
        continue;
      }
      await updateEntry(
        id,
        (current) =>
          current && {
            ...current,
            // 识别期间重新导入可能修复了同一位置，旧图片的文字不能写到新版文件上。
            media: current.media.map((item) =>
              item.position === file.position && item.zipCrc32 === file.zipCrc32 ? { ...item, text } : item,
            ),
          },
      );
      processed++;
    }
  } finally {
    worker.terminate();
  }
  return { processed, failed };
}
