// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 读取网页服务运行参数，启动 HTTP 监听并在进程退出时清理。
import { once } from "node:events";
import { createPhotoWebServer } from "./server.ts";

const host = process.env.INS_WEB_HOST || "127.0.0.1";
const port = Number(process.env.PORT ?? "8080");
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("PORT 必须是有效的端口号。");

const { server, close } = await createPhotoWebServer({ secureCookies: process.env.INS_WEB_SECURE_COOKIE === "1" });
try {
  const started = once(server, "listening");
  server.listen(port, host);
  await started;
} catch (error) {
  await close();
  throw error;
}

console.log(`Instagram Photo Saver · http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
const stop = () => {
  void close().catch(() => {
    process.exitCode = 1;
  });
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
