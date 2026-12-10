// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 启动用户机器上的专用 Chrome 或 Edge 会话，并把帖子交给下载器。
import { join } from "node:path";
import { chromium } from "playwright-core";
import { DownloadError } from "./diagnostics.ts";
import type { DownloadOptions, DownloadSession } from "./downloader.ts";
import { downloadPost } from "./downloader.ts";
import type { PostLink } from "./media.ts";

// 依次尝试本机的 Chrome 和 Edge。每个浏览器有独立的持久配置，并保持窗口可见以便登录。
async function launchBrowser(profile: string, signal?: AbortSignal) {
  for (const channel of ["chrome", "msedge"]) {
    signal?.throwIfAborted();
    try {
      return await chromium.launchPersistentContext(join(profile, channel), {
        channel,
        // Playwright 默认关闭 Chromium 沙盒。登录窗口需要显式启用。
        chromiumSandbox: true,
        headless: false,
        locale: "en-US",
        viewport: { width: 1280, height: 900 },
      });
    } catch {
      // 当前浏览器启动失败时，继续尝试列表中的下一个。
    }
  }
  throw new DownloadError(
    "启动浏览器",
    "未能启动 Chrome 或 Edge。请确认已安装浏览器，并关闭占用本工具专用会话的窗口。",
  );
}

// 管理一次下载用到的浏览器。任务结束或被中止时关闭窗口，持久配置留在本机。
export async function runBrowserDownload(
  profile: string,
  post: PostLink,
  output: string,
  { signal, recoverAccess, ...options }: DownloadOptions = {},
): Promise<DownloadSession> {
  const context = await launchBrowser(profile, signal);
  // 取消和收尾等待同一次关闭操作，确保浏览器配置释放后才允许提交新任务。
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= context.close().catch(() => undefined));
  const stop = () => {
    void close();
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    signal?.throwIfAborted();
    const page = context.pages()[0] ?? (await context.newPage());
    // 下载选项携带当前版本及可能的重试结果，浏览器层只负责页面和会话的生命周期。
    return await downloadPost(page, post, output, {
      ...options,
      signal,
      recoverAccess:
        recoverAccess &&
        (async () => {
          // 把帖子所在标签页切到前台，再等用户确认已完成登录。
          await page.bringToFront();
          await recoverAccess();
        }),
    });
  } finally {
    signal?.removeEventListener("abort", stop);
    await close();
  }
}
