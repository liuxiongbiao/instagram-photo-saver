// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 在独立 Worker 内启动 Tesseract，使网页能在初始化失败或超时时释放整组识别资源。
import Tesseract from "/vendor/ocr/tesseract.js";

const asset = (name) => new URL(`/vendor/ocr/${name}`, self.location.origin).href;
let engine;
let ready = false;

function start() {
  return Tesseract.createWorker("eng+chi_sim", 1, {
    workerPath: asset("worker.js"),
    corePath: asset("core.js"),
    langPath: asset("lang"),
    workerBlobURL: false,
    cacheMethod: "none",
    errorHandler() {
      // 语言包加载失败时 Tesseract 只通知回调，等待初始化的调用可能一直挂起。
      if (!ready) self.postMessage({ error: "engine" });
    },
  });
}

// 将其它图片格式的首帧统一为 PNG，并限制识别时使用的像素数。
async function prepareImage(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 3000 / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    const context = canvas.getContext("2d", { alpha: false });
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await canvas.convertToBlob();
  } finally {
    bitmap.close();
  }
}

self.addEventListener("message", async ({ data: image }) => {
  try {
    engine ??= start();
    const worker = await engine;
    ready = true;
    const { data } = await worker.recognize(await prepareImage(image));
    self.postMessage({ text: data.text.trim().slice(0, 80_000) });
  } catch {
    self.postMessage({ error: ready ? "image" : "engine" });
  }
});
