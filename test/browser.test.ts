// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 验证 Chrome 和 Edge 启动参数以及浏览器沙盒设置。
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { runBrowserDownload } from "../src/browser.ts";
import { parsePostLink } from "../src/media.ts";

type BrowserOptions = Parameters<typeof chromium.launchPersistentContext>[1];

// 模拟浏览器启动失败，核对切换到 Edge 时仍然启用沙盒。
test("keeps the Chromium sandbox enabled when falling back from Chrome to Edge", async (t) => {
  const launches: BrowserOptions[] = [];
  t.mock.method(chromium, "launchPersistentContext", async (_profile: string, options: BrowserOptions) => {
    launches.push(options);
    throw new Error("Browser unavailable");
  });

  const root = join(tmpdir(), "instagram-photo-browser-test");
  const post = parsePostLink("https://www.instagram.com/p/Example/");
  await assert.rejects(runBrowserDownload(join(root, "browser"), post, join(root, "output")), /Chrome 或 Edge/);
  assert.deepEqual(
    launches.map((options) => [options?.channel, options?.chromiumSandbox]),
    [
      ["chrome", true],
      ["msedge", true],
    ],
  );
});
