// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 在浏览器中运行桌面渲染进程的页面，检查控件和结果交互。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright-core";
import ts from "typescript";
import type { DesktopUpdate } from "../src/desktop/protocol.ts";

// 使用真实 HTML、CSS 和渲染器脚本，测试桌面用户可以操作的流程。
test("pasting a link and pressing Enter saves once and opens the resulting folder", async (t) => {
  const readAsset = (filename: string) => readFile(new URL(`../src/desktop/${filename}`, import.meta.url), "utf8");
  const [html, css, source] = await Promise.all([
    readAsset("index.html"),
    readAsset("styles.css"),
    readAsset("renderer.ts"),
  ]);
  const compile = (text: string) =>
    ts.transpileModule(text, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.ESNext,
        rewriteRelativeImportExtensions: true,
      },
    }).outputText;
  const renderer = compile(source);
  const library = compile(await readAsset("library-ui.ts"));
  const [searchSource, searchText, exportFormat] = await Promise.all(
    ["search.ts", "search-text.mjs", "export-format.mjs"].map((name) =>
      readFile(new URL(`../src/archive/${name}`, import.meta.url), "utf8"),
    ),
  );
  const archiveScripts = new Map([
    ["/archive/search.js", compile(searchSource)],
    ["/archive/search-text.mjs", searchText],
    ["/archive/export-format.mjs", exportFormat],
  ]);
  const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch({ channel: "msedge" }));
  t.after(() => browser.close());
  const page = await browser.newPage();
  const starts: string[] = [];
  let opened = 0;
  let cancelled = 0;
  let retried = 0;
  await page.exposeFunction("recordStart", (link: string) => starts.push(link));
  await page.exposeFunction("recordOpenFolder", () => {
    opened++;
  });
  await page.exposeFunction("recordCancel", () => {
    cancelled++;
  });
  await page.exposeFunction("recordRetry", () => {
    retried++;
  });
  // 用测试接口替代 Electron 的预加载桥接，记录界面发起的调用。
  await page.addInitScript(() => {
    const fixture = window as unknown as {
      recordStart(link: string): Promise<void>;
      recordOpenFolder(): Promise<void>;
      recordCancel(): Promise<void>;
      recordRetry(): Promise<void>;
      update?: (event: DesktopUpdate) => void;
    };
    let indexed = false;
    window.photoSaver = {
      settings: async () => ({ directory: "D:\\Instagram Photos", version: "0.1.0" }),
      chooseDirectory: async () => "D:\\My Photos",
      start: async (link) => {
        await fixture.recordStart(link);
        fixture.update?.({ phase: "submission", labels: ["Example"] });
        fixture.update?.({ phase: "entry", index: 0, update: { phase: "reading" } });
        return true;
      },
      resume: async () => undefined,
      retry: async (index) => {
        await fixture.recordRetry();
        fixture.update?.({ phase: "retrying", index });
        fixture.update?.({ phase: "entry", index, update: { phase: "reading", retrying: true } });
        return true;
      },
      cancel: async () => {
        await fixture.recordCancel();
        fixture.update?.({ phase: "entry", index: 0, update: { phase: "cancelling" } });
      },
      skip: async () => undefined,
      openFolder: () => fixture.recordOpenFolder(),
      archiveList: async () => ({
        pending: 0,
        entries: [
          {
            id: "fixture",
            title: "归档样本",
            post: "https://www.instagram.com/p/Example/",
            source: "download" as const,
            date: "2026-01-01T00:00:00.000Z",
            tags: ["旅行"],
            missing: 0,
            resumable: false,
            files: [
              {
                position: 1,
                name: "sample.png",
                kind: "image" as const,
                text: indexed ? "图片文字样例" : undefined,
              },
            ],
          },
        ],
      }),
      archivePending: async () => 0,
      archiveContinue: async () => false,
      archiveImport: async () => null,
      archiveAddFolder: async () => false,
      archiveTags: async () => undefined,
      archiveRetry: async () => false,
      archiveOpen: async () => undefined,
      archivePreview: async () =>
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
      archiveOcr: async () => {
        indexed = true;
        return { recognized: 1, blank: 0, cached: 0, failed: 0 };
      },
      archiveCancelOcr: async () => undefined,
      subscribe: (update) => {
        fixture.update = update;
        return () => {
          fixture.update = undefined;
        };
      },
    };
  });
  // 由 Playwright 提供测试页面和脚本，不需要运行服务器。
  await page.route("https://desktop.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (path === "/styles.css") return route.fulfill({ contentType: "text/css", body: css });
    if (path === "/renderer.js") return route.fulfill({ contentType: "text/javascript", body: renderer });
    if (path === "/library-ui.js") return route.fulfill({ contentType: "text/javascript", body: library });
    const archiveScript = archiveScripts.get(path);
    if (archiveScript) return route.fulfill({ contentType: "text/javascript", body: archiveScript });
    return route.abort();
  });
  await page.goto("https://desktop.test/");
  await page.getByText("D:\\Instagram Photos", { exact: true }).waitFor();
  await page.getByRole("button", { name: "更改" }).click();
  await page.getByText("D:\\My Photos", { exact: true }).waitFor();

  // 下载和导入都能通过同一个素材库查找。筛选后可以查看单张照片。
  await page.getByRole("button", { name: "本地素材库" }).click();
  await page.getByRole("button", { name: "归档样本", exact: true }).waitFor();
  await page.getByRole("searchbox", { name: "搜索" }).fill("未知标签");
  await page.getByText("未找到素材记录").waitFor();
  await page.getByRole("searchbox", { name: "搜索" }).fill("Example 旅行");
  await page.getByRole("button", { name: "归档样本", exact: true }).click();
  await page.getByRole("button", { name: "预览", exact: true }).click();
  await page.getByRole("img", { name: "sample.png" }).waitFor();
  await page.getByRole("button", { name: "离线识别图片文字" }).click();
  await page.getByText(/识别到文字 1 张/).waitFor();
  await page.getByRole("searchbox", { name: "搜索" }).fill("图片文字样例 旅行");
  await page.getByRole("button", { name: "归档样本", exact: true }).waitFor();
  await page.getByRole("button", { name: "本地素材库" }).click();

  // 连续按回车，确认下载入口只被调用一次。
  const input = page.getByRole("textbox", { name: "帖子链接" });
  await input.fill("https://www.instagram.com/p/Example/");
  await input.press("Enter");
  await page.getByText("正在读取帖子").waitFor();
  await input.press("Enter");
  assert.deepEqual(starts, ["https://www.instagram.com/p/Example/"]);

  // 注入有照片但完整性未知的结果，检查警告和打开文件夹按钮可以同时出现。
  await page.evaluate(() => {
    const fixture = window as unknown as { update?: (event: DesktopUpdate) => void };
    const saved = Array.from({ length: 8 }, (_, index) => `${index + 1}.jpg`);
    fixture.update?.({
      phase: "entry",
      index: 0,
      update: {
        phase: "result",
        result: {
          directory: "D:\\My Photos\\post-Example",
          items: [
            ...saved.map((filename, index) => ({
              position: index + 1,
              status: "saved" as const,
              kind: "image" as const,
              filename,
            })),
            { position: 9, status: "saved", kind: "video", filename: "09.mp4" },
            {
              position: 10,
              status: "failed",
              kind: "image",
              stage: "下载图片",
              reason: "图片服务返回 HTTP 503。",
            },
            { position: 11, status: "unverified" },
          ],
          saved: [...saved, "09.mp4"],
          savedVideos: 1,
          failures: [{ position: 10, reason: "图片服务返回 HTTP 503。" }],
          incomplete: "无法确认轮播是否完整。页面读取了 8 项。",
        },
      },
    });
    fixture.update?.({ phase: "idle" });
  });
  await page.getByText("已保存 8 张照片").waitFor();
  await page.getByText("无法确认轮播是否完整。页面读取了 8 项。").waitFor();
  await page.getByText("预期总数待确认", { exact: true }).waitFor();
  await page.getByText("第 9 项 · 已保存视频 · 09.mp4", { exact: true }).waitFor();
  await page.getByText("第 10 项 · 失败 · 下载图片 · 版本 0.1.0", { exact: false }).waitFor();
  await page.getByText("第 11 项 · 待确认", { exact: true }).waitFor();
  assert.equal(await page.locator("#status").getAttribute("data-tone"), "attention");
  await page.getByRole("button", { name: "打开文件夹" }).click();
  await page.waitForFunction(() =>
    (document.querySelector("#status-title")?.textContent ?? "").includes("已保存"),
  );
  assert.equal(opened, 1);

  // 从部分完成的详情重试。界面沿用同一条目，避免把补图当成新提交。
  await page.getByRole("button", { name: "重试失败项" }).click();
  await page.getByText("正在重新读取原帖").waitFor();
  assert.equal(retried, 1);
  assert.equal(starts.length, 1);
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByText("正在取消", { exact: true }).waitFor();
  assert.equal(cancelled, 1);
  assert.equal(await page.getByRole("button", { name: "保存媒体" }).isDisabled(), true);
  await page.evaluate(() => {
    const fixture = window as unknown as { update?: (event: DesktopUpdate) => void };
    fixture.update?.({ phase: "entry", index: 0, update: { phase: "cancelled" } });
    fixture.update?.({ phase: "idle" });
  });
  await page.getByRole("heading", { name: "已取消", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "保存媒体" }).isEnabled(), true);
});
