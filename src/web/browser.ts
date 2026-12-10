// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 在隔离的 Chromium 会话中读取公开帖子，限制访问地址和媒体大小。
import type { Browser, Route } from "playwright-core";
import { chromium } from "playwright-core";
import { localFile } from "../archive/reports.ts";
import { DownloadError } from "../diagnostics.ts";
import { downloadPost } from "../downloader.ts";
import { isMediaUrl, postIsOpen } from "../media.ts";
import type { WebDownload } from "./jobs.ts";
import { publicAccessMessage } from "./jobs.ts";

const singleImageLimit = 16 * 1024 * 1024;
const singleVideoLimit = 96 * 1024 * 1024;
const totalMediaLimit = 128 * 1024 * 1024;
const instagramOrigins = new Set([
  "https://www.instagram.com",
  "https://instagram.com",
  "https://m.instagram.com",
]);

// Windows 本地调试可使用系统浏览器，容器用随 Playwright 安装的 Chromium。
async function launchWebBrowser(): Promise<Browser> {
  const channels = process.platform === "win32" ? ["chrome", "msedge"] : [undefined];
  for (const channel of channels) {
    try {
      return await chromium.launch({ channel, headless: true, chromiumSandbox: true, timeout: 12_000 });
    } catch {
      // 系统没有当前浏览器时，继续尝试下一项。
    }
  }
  throw new DownloadError("启动浏览器", "暂时无法启动照片读取服务。请检查 Chromium 安装和沙盒配置。");
}

function instagramUrl(url: URL): boolean {
  return instagramOrigins.has(url.origin) && !url.username && !url.password;
}

// 每次跳转都重新校验目标。导航只接受原帖，子资源也只从 Instagram 和媒体 CDN 加载。
async function sendAllowedResource(route: Route, isAllowed: (url: URL) => boolean): Promise<void> {
  let url = URL.parse(route.request().url());
  for (let attempt = 0; attempt < 3 && url && isAllowed(url); attempt++) {
    const response = await route.fetch({ url: url.href, maxRedirects: 0, timeout: 15_000 });
    try {
      const location = response.headers().location;
      if (response.status() < 300 || response.status() >= 400 || !location) {
        await route.fulfill({ response });
        return;
      }
      url = URL.parse(location, url);
    } finally {
      await response.dispose();
    }
  }
  await route.fulfill({ status: 403, body: "Post unavailable" });
}

// 照片和视频共用流量上限，重试时计入已保存文件。
function boundedMediaReader(signal: AbortSignal, request: typeof fetch, alreadySaved: number) {
  let downloaded = alreadySaved;
  const fetchMedia = async (url: string, ceiling: number, timeout: number) => {
    const limit = Math.min(ceiling, totalMediaLimit - downloaded);
    if (limit <= 0) throw new Error("本次任务已达到媒体大小上限。");
    const response = await request(url, {
      headers: { referer: "https://www.instagram.com/" },
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    });
    if (response.status !== 200 || !response.body) return response;
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body.cancel().catch(() => undefined);
      throw new Error("媒体超过网页下载大小上限。");
    }
    let size = 0;
    const stream = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, control) {
          size += chunk.byteLength;
          downloaded += chunk.byteLength;
          if (size > limit) throw new Error("媒体超过网页下载大小上限。");
          control.enqueue(chunk);
        },
      }),
    );
    return new Response(stream, { status: 200, headers: response.headers });
  };
  return {
    async requestImage(url: string) {
      const response = await fetchMedia(url, singleImageLimit, 15_000);
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`图片服务返回 HTTP ${response.status}。`);
      }
      return {
        bytes: Buffer.from(await response.arrayBuffer()),
        contentType: response.headers.get("content-type"),
      };
    },
    requestVideo: (url: string) => fetchMedia(url, singleVideoLimit, 60_000),
  };
}

// 每个任务独立创建无持久会话的浏览器，结束或超时后关闭整个浏览器进程。
export function createInstagramDownload(launch = launchWebBrowser, request: typeof fetch = fetch): WebDownload {
  return async (post, output, { signal, onProgress, timeZone, retry }) => {
    const browser = await launch();
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= browser.close().catch(() => undefined));
    const stop = () => void close();
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      const context = await browser.newContext({
        serviceWorkers: "block",
        acceptDownloads: false,
        locale: "en-US",
      });
      await context.routeWebSocket("**/*", (socket) => socket.close());
      await context.route("**/*", async (route) => {
        const request = route.request();
        try {
          if (request.isNavigationRequest()) {
            await sendAllowedResource(route, (url) => instagramUrl(url) && postIsOpen(url.href, post));
          } else if (request.resourceType() !== "media") {
            await sendAllowedResource(route, (url) => instagramUrl(url) || isMediaUrl(url.href));
          } else await route.abort();
        } catch {
          await route.abort().catch(() => undefined);
        }
      });
      const page = await context.newPage();
      const existing = await Promise.all((retry?.saved ?? []).map(localFile));
      const bytes = existing.reduce((sum, info) => sum + (info?.size ?? 0), 0);
      return await downloadPost(page, post, output, {
        timeZone,
        signal,
        onProgress,
        retry,
        ...boundedMediaReader(signal, request, bytes),
        recoverAccess: async () => {
          throw new DownloadError("读取帖子", publicAccessMessage);
        },
      });
    } finally {
      signal.removeEventListener("abort", stop);
      await close();
    }
  };
}
