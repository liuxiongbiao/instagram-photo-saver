// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 封装识别线程的生命周期、请求响应和取消处理。
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { localFile } from "./reports.ts";

export type RecognizeImage = (bytes: Uint8Array) => Promise<string>;
export type OcrRunner = <T>(recognize: (work: RecognizeImage) => Promise<T>, signal?: AbortSignal) => Promise<T>;
export type OcrWorkerResult = { text: string } | { failure: "engine" | "image" };

export class OcrUnavailable extends Error {}

// 每次批量识别复用同一个线程。超时、关闭应用或引擎异常都会释放线程。
export function localOcrRunner(directory = fileURLToPath(new URL("../ocr-models/", import.meta.url))): OcrRunner {
  return async (run, signal) => {
    const langPath = resolve(directory);
    const files = await Promise.all(
      ["eng", "chi_sim"].map((code) => localFile(join(langPath, `${code}.traineddata.gz`))),
    );
    if (files.some((info) => !info?.size)) throw new OcrUnavailable("找不到离线 OCR 语言包，请检查安装文件。");
    signal?.throwIfAborted();
    const entry = new URL(import.meta.url.endsWith(".ts") ? "ocr-worker.ts" : "ocr-worker.js", import.meta.url);
    const worker = new Worker(entry, { workerData: langPath });
    let unavailable: OcrUnavailable | undefined;
    let rejectCurrent: ((error: unknown) => void) | undefined;
    worker.on("error", () => {
      unavailable = new OcrUnavailable("离线 OCR 引擎启动或运行失败。");
      rejectCurrent?.(unavailable);
    });
    worker.on("exit", () => {
      unavailable ??= new OcrUnavailable("离线 OCR 引擎已结束。");
      rejectCurrent?.(unavailable);
    });
    try {
      return await run((bytes) => {
        signal?.throwIfAborted();
        if (unavailable) throw unavailable;
        return new Promise<string>((done, reject) => {
          const abort = () => fail(signal?.reason);
          const timer = setTimeout(() => {
            unavailable = new OcrUnavailable("单张图片识别超时，请试试较小的图片。");
            fail(unavailable);
          }, 60_000);
          function cleanup() {
            rejectCurrent = undefined;
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            worker.off("message", receive);
          }
          function fail(error: unknown) {
            cleanup();
            reject(error);
          }
          function receive(result: OcrWorkerResult) {
            cleanup();
            if ("text" in result) done(result.text);
            else if (result.failure === "engine") reject(new OcrUnavailable("无法加载离线 OCR 引擎或语言包。"));
            else reject(new Error("无法识别这张图片。"));
          }
          rejectCurrent = fail;
          signal?.addEventListener("abort", abort, { once: true });
          worker.once("message", receive);
          try {
            worker.postMessage(bytes);
          } catch (error) {
            fail(error);
          }
        });
      });
    } finally {
      await worker.terminate();
    }
  };
}
