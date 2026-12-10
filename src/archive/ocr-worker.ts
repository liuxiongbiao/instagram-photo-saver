// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 在独立工作线程中载入本地语言模型并执行图片识别。
import { parentPort, workerData } from "node:worker_threads";
import Tesseract from "tesseract.js";
import type { OcrWorkerResult } from "./ocr-engine.ts";

const port = parentPort;
if (!port) throw new Error("OCR requires a worker thread.");

let engine: Promise<Tesseract.Worker> | undefined;

// 明确指定已核验的本地目录，语言文件读取失败时由引擎直接返回错误。
function initialize(): Promise<Tesseract.Worker> {
  return new Promise((resolve, reject) => {
    void Tesseract.createWorker("eng+chi_sim", Tesseract.OEM.LSTM_ONLY, {
      langPath: workerData,
      cacheMethod: "none",
      errorHandler: reject,
    }).then(resolve, reject);
  });
}

port.on("message", async (image: Uint8Array) => {
  let worker: Tesseract.Worker | undefined;
  try {
    engine ??= initialize();
    worker = await engine;
    const { data } = await worker.recognize(Buffer.from(image));
    port.postMessage({ text: data.text } satisfies OcrWorkerResult);
  } catch {
    port.postMessage({ failure: worker ? "image" : "engine" } satisfies OcrWorkerResult);
  }
});
