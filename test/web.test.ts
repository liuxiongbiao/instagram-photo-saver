// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 用合成帖子和导出包验证实际网页操作、媒体传输和离线识别。
import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { strToU8, zipSync } from "fflate";
import { chromium, type Page } from "playwright-core";
import { fromBufferPromise } from "yauzl";
import { type DownloadItem, summarize } from "../src/downloader.ts";
import { createInstagramDownload } from "../src/web/browser.ts";
import type { WebDownload } from "../src/web/jobs.ts";
import { createPhotoWebServer } from "../src/web/server.ts";
import { animatedGif } from "./media-fixtures.ts";

const postUrl = "https://www.instagram.com/p/FixturePhotos/";
const loginUrl = "https://www.instagram.com/p/FixtureLogin/";
const cdn = "https://fixture.cdninstagram.com";
const front = await readFile(new URL("./fixtures/ocr-sample.png", import.meta.url));
const launch = () =>
  chromium
    .launch({ channel: "chrome", chromiumSandbox: true })
    .catch(() => chromium.launch({ channel: "msedge", chromiumSandbox: true }));

async function listen(t: TestContext, options: Parameters<typeof createPhotoWebServer>[0]) {
  const app = await createPhotoWebServer(options);
  t.after(() => app.close());
  const listening = once(app.server, "listening");
  app.server.listen(0, "127.0.0.1");
  await listening;
  const address = app.server.address();
  assert(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function exportZip(title: string, slug: string, stored = false): Buffer {
  const timestamp = Date.parse("2025-12-09T16:15:00Z") / 1000;
  return Buffer.from(
    zipSync(
      {
        "your_instagram_activity/content/posts_1.json": strToU8(
          JSON.stringify([
            {
              title,
              url: `https://www.instagram.com/p/${slug}/`,
              media: [{ uri: `media/${slug}.png`, creation_timestamp: timestamp }],
            },
          ]),
        ),
        [`media/${slug}.png`]: new Uint8Array(front),
      },
      stored ? { level: 0 } : undefined,
    ),
  );
}

// 让队列测试走真实的网页接口及 ZIP 输出，读取阶段仅使用本地合成媒体。
const saveFixturePhoto: WebDownload = async (post, output) => {
  const directory = join(output, `post-${post.shortcode}`);
  const filename = join(directory, `${post.shortcode}.png`);
  await mkdir(directory);
  await writeFile(filename, front);
  const items: DownloadItem[] = [{ position: 1, status: "saved", kind: "image", filename }];
  return { directory, items, ...summarize(items) };
};

// 从浏览器生成的有损 WebP 提取一个 VP8 帧，封装为可播放的合成 WebM。
async function createClip(page: Page): Promise<Buffer> {
  const webpData = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 48;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Missing canvas context");
    context.fillStyle = "#d76a78";
    context.fillRect(0, 0, 64, 48);
    return canvas.toDataURL("image/webp", 0.7).split(",")[1];
  });
  const webp = Buffer.from(webpData, "base64");
  const vp8 = webp.indexOf("VP8 ", 12);
  assert(vp8 >= 12);
  const frame = webp.subarray(vp8 + 8, vp8 + 8 + webp.readUInt32LE(vp8 + 4));
  const element = (tag: string, ...parts: Buffer[]) => {
    const data = Buffer.concat(parts);
    assert(data.length < 0x3fff);
    return Buffer.concat([
      Buffer.from(tag, "hex"),
      Buffer.of(0x40 | (data.length >> 8), data.length & 0xff),
      data,
    ]);
  };
  const header = Buffer.from("1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810242858102", "hex");
  const duration = Buffer.alloc(8);
  duration.writeDoubleBE(1000);
  const info = element("1549a966", element("2ad7b1", Buffer.from("0f4240", "hex")), element("4489", duration));
  const shape = element("e0", element("b0", Buffer.of(64)), element("ba", Buffer.of(48)));
  const track = element(
    "ae",
    element("d7", Buffer.of(1)),
    element("73c5", Buffer.of(1)),
    element("83", Buffer.of(1)),
    element("86", Buffer.from("V_VP8")),
    shape,
  );
  const cluster = element(
    "1f43b675",
    element("e7", Buffer.of(0)),
    element("a3", Buffer.of(0x81, 0, 0, 0x80), frame),
  );
  return Buffer.concat([header, element("18538067", info, element("1654ae6b", track), cluster)]);
}

test("mixed carousel preview, failed-item retry, batch history and ZIP preserve original positions", {
  timeout: 60_000,
}, async (t) => {
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ timezoneId: "Asia/Shanghai", viewport: { width: 390, height: 844 } });
  const videoResponses: string[] = [];
  page.on("response", (response) => {
    if (response.request().resourceType() === "media")
      videoResponses.push(`${response.status()} ${response.url()}`);
  });
  const clip = await createClip(page);
  const html = `<script type="application/json">${JSON.stringify({
    shortcode: "FixturePhotos",
    taken_at: Date.parse("2025-12-09T16:15:00Z") / 1000,
    carousel_media_count: 3,
    carousel_media: [
      { display_url: `${cdn}/cover.png` },
      { media_type: 2, video_url: `${cdn}/clip.webm` },
      { display_url: `${cdn}/animation.gif` },
    ],
  })}</script>`;
  const openFixtureBrowser = async () => {
    const browser = await launch();
    const context = browser.newContext.bind(browser);
    browser.newContext = async (options) => {
      const created = await context(options);
      const page = created.newPage.bind(created);
      created.newPage = async () => {
        const fixture = await page();
        await fixture.route(postUrl, (route) => route.fulfill({ contentType: "text/html", body: html }));
        await fixture.route(loginUrl, (route) => route.fulfill({ status: 403, body: "Please sign in" }));
        return fixture;
      };
      return created;
    };
    return browser;
  };
  const reads: string[] = [];
  let gifReads = 0;
  let originalChanged = true;
  const request: typeof fetch = async (input, options) => {
    assert.equal(options?.redirect, "manual");
    const url = String(input);
    reads.push(url);
    if (url === `${cdn}/cover.png`)
      return new Response(new Uint8Array(front), { headers: { "Content-Type": "image/png" } });
    if (url === `${cdn}/clip.webm`)
      return new Response(new Uint8Array(clip), { headers: { "Content-Type": "video/webm" } });
    assert.equal(url, `${cdn}/animation.gif`);
    if (++gifReads === 1) return new Response(null, { status: 503 });
    return new Response(new Uint8Array(animatedGif), { headers: { "Content-Type": "image/gif" } });
  };
  const runDownload = createInstagramDownload(openFixtureBrowser, request);
  const base = await listen(t, {
    download: (post, output, options) => {
      // 首次补存模拟原帖媒体被替换，必须保留此前已成功的文件。
      if (options.retry && originalChanged) {
        originalChanged = false;
        return runDownload(post, output, {
          ...options,
          retry: { ...options.retry, expectedTotal: 4 },
        });
      }
      return runDownload(post, output, options);
    },
  });
  const response = await page.goto(base);
  assert.equal(response?.status(), 200);
  await page.getByRole("textbox", { name: "帖子链接" }).fill(postUrl);
  await page.getByRole("button", { name: "读取链接" }).click();
  await page.getByRole("heading", { name: "媒体预览" }).waitFor({ timeout: 20_000 });
  assert.equal(await page.locator("#photos li").count(), 2);
  assert.match(
    (await page.locator("#result-notice").textContent()) ?? "",
    /第 3 项未能下载。图片服务返回 HTTP 503/,
  );
  const video = page.locator("#photos video");
  const videoUrl = await video.getAttribute("src");
  assert(videoUrl);
  const full = await page.request.get(base + videoUrl);
  assert.equal(full.headers()["content-type"], "video/webm");
  assert.deepEqual(await full.body(), clip);
  const part = await page.request.get(base + videoUrl, { headers: { Range: "bytes=5-20" } });
  assert.equal(part.status(), 206);
  assert.equal(part.headers()["content-range"], `bytes 5-20/${clip.length}`);
  assert.deepEqual(await part.body(), clip.subarray(5, 21));
  await page
    .waitForFunction(
      () => (document.querySelector("#photos video") as HTMLVideoElement)?.videoWidth === 64,
      undefined,
      { timeout: 8_000 },
    )
    .catch(async () => {
      const info = await video.evaluate((node) => {
        const video = node as HTMLVideoElement;
        return { width: video.videoWidth, state: video.readyState, error: video.error?.message };
      });
      const local = await page.evaluate(
        async (data) => {
          const element = document.createElement("video");
          const url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: "video/webm" }));
          try {
            return await new Promise((resolve) => {
              element.onloadedmetadata = () => resolve({ width: element.videoWidth });
              element.onerror = () => resolve({ error: element.error?.message });
              element.src = url;
            });
          } finally {
            URL.revokeObjectURL(url);
          }
        },
        [...clip],
      );
      assert.fail(
        `Video metadata failed: ${JSON.stringify({ ...info, videoResponses, local, header: clip.subarray(0, 30).toString("hex") })}`,
      );
    });
  assert.equal(
    (await page.request.get(base + videoUrl, { headers: { Range: `bytes=${clip.length}-` } })).status(),
    416,
  );
  const retry = page.getByRole("button", { name: "重试失败项" });
  await retry.click();
  await page
    .locator("#result-notice")
    .filter({ hasText: /原帖可能已改动，无法核对失败项的位置/ })
    .waitFor();
  assert.equal(await page.locator("#photos li").count(), 2);
  await retry.click();
  await page.getByRole("link", { name: "下载 12月10日-3.gif" }).waitFor();
  const names = await page.locator(".photo-caption span").allTextContents();
  assert.deepEqual(names, ["12月10日-1.png", "FixturePhotos_02.webm", "12月10日-3.gif"]);
  assert.deepEqual(reads, [
    `${cdn}/cover.png`,
    `${cdn}/clip.webm`,
    `${cdn}/animation.gif`,
    `${cdn}/animation.gif`,
  ]);
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll<HTMLImageElement>(".photo-card img")).every(
      (img) => img.naturalWidth > 0,
    ),
  );
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), true);
  await page.getByRole("button", { name: "读取链接" }).waitFor();
  await page
    .locator("#library-items")
    .getByText(/下载 · 3 \/ 3 项/)
    .waitFor();
  await page.reload();
  await page.getByRole("heading", { name: "媒体预览" }).waitFor();

  const [individual] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "下载 12月10日-1.png" }).click(),
  ]);
  assert.equal(individual.suggestedFilename(), "12月10日-1.png");
  assert.deepEqual(await readFile(await individual.path()), front);
  const [archive] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "下载 ZIP" }).click(),
  ]);
  const zip = await fromBufferPromise(await readFile(await archive.path()));
  const files = [];
  for await (const entry of zip.eachEntry()) {
    files.push([entry.fileName, await buffer(await zip.openReadStreamPromise(entry))]);
  }
  assert.deepEqual(files, [
    [names[0], front],
    [names[1], clip],
    [names[2], animatedGif],
  ]);

  // 中断首个 API 提交，刷新后重新接续，并从本地命中队列中的下一条。
  await page.route(`${base}/api/jobs`, (route) => route.abort(), { times: 1 });
  await page.getByRole("textbox", { name: "帖子链接" }).fill(`${loginUrl}\n${postUrl}?igsh=fixture`);
  await page.getByRole("button", { name: "读取链接" }).click();
  await page.getByRole("button", { name: "继续队列" }).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "继续队列" }).click();
  await page
    .locator("#queue")
    .getByText(/暂时无法公开读取/)
    .waitFor({ timeout: 20_000 });
  await page.locator("#queue").getByText("本地已有").waitFor();
  assert.equal(reads.length, 4);
  await page.locator("#queue li").first().getByRole("button", { name: "查看结果" }).click();
  await page.getByRole("alert").waitFor({ timeout: 20_000 });
  assert.match((await page.getByRole("alert").textContent()) ?? "", /暂时无法公开读取/);

  // 删除素材库记录后仍可查看临时任务，刷新页面也不会重新存入素材库。
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "删除本地记录" }).click();
  await page.getByText("这里还没有本地素材。").waitFor();
  await page.reload();
  await page.getByRole("link", { name: "下载 12月10日-3.gif" }).waitFor();
  await page.waitForFunction(() => {
    const queue = JSON.parse(localStorage.getItem("ins-web-queue-v1") ?? "[]");
    return queue.at(-1)?.state === "ready";
  });
  assert.equal(await page.locator("#library-items .library-row").count(), 0);
});

test("a delayed result cannot override the newer queue selection", { timeout: 30_000 }, async (t) => {
  const base = await listen(t, { download: saveFixturePhoto });
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(10_000);
  const first = "https://www.instagram.com/p/FirstSelection/";
  const second = "https://www.instagram.com/p/SecondSelection/";
  await page.goto(base);
  await page.getByRole("textbox", { name: "帖子链接" }).fill(`${first}\n${second}`);
  await page.getByRole("button", { name: "读取链接" }).click();
  const newerImage = page.getByRole("img", { name: "第 1 项 · SecondSelection.png" });
  await newerImage.waitFor();
  await page.locator("#work-status").waitFor({ state: "hidden" });
  const olderId = await page.evaluate((url) => {
    const queue: { url: string; id?: string }[] = JSON.parse(localStorage.getItem("ins-web-queue-v1") ?? "[]");
    return queue.find((item) => item.url === url)?.id;
  }, first);
  assert(olderId);
  let started = () => {};
  let release = () => {};
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const olderPath = `/api/jobs/${olderId}`;
  await page.route(`**${olderPath}`, async (route) => {
    started();
    await hold;
    await route.continue().catch(() => undefined);
  });
  try {
    const row = (url: string) => page.locator("#queue .queue-row").filter({ hasText: url });
    await row(first).getByRole("button", { name: "查看结果" }).click();
    await requested;
    await row(second).getByRole("button", { name: "查看结果" }).click();
    await newerImage.waitFor();
    const zip = page.getByRole("link", { name: "下载 ZIP" });
    const secondZip = await zip.getAttribute("href");
    const late = page.waitForResponse(`${base}${olderPath}`);
    release();
    await (await late).finished();
    // 等浏览器收完旧响应并完成渲染，校验下载入口和预览仍是最新一条。
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    assert(await newerImage.isVisible());
    assert.equal(await zip.getAttribute("href"), secondZip);
  } finally {
    release();
  }
});

test("submitting links appends to a paused queue and retains the order across reload", {
  timeout: 30_000,
}, async (t) => {
  const completed: string[] = [];
  const base = await listen(t, {
    download: async (post, output, options) => {
      completed.push(post.url);
      return saveFixturePhoto(post, output, options);
    },
  });
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(10_000);
  let paused = true;
  await page.route("**/api/jobs", (route) =>
    paused && route.request().method() === "POST"
      ? route.fulfill({ status: 429, json: { error: "暂时无法开始任务。" } })
      : route.continue(),
  );
  await page.goto(base);
  const input = page.getByRole("textbox", { name: "帖子链接" });
  const submit = page.getByRole("button", { name: "读取链接" });
  const resume = page.getByRole("button", { name: "继续队列" });
  const order = ["PausedFirst", "PausedSecond", "AppendedThird"].map(
    (name) => `https://www.instagram.com/p/${name}/`,
  );
  await input.fill(order.slice(0, 2).join("\n"));
  await submit.click();
  await resume.waitFor();
  await input.fill(`${order[0]}?igsh=duplicate\n${order[2]}`);
  await submit.click();
  await resume.waitFor();
  const urls = page.locator("#queue .queue-row > span:first-child");
  assert.deepEqual(await urls.allTextContents(), order);

  await input.fill(
    Array.from({ length: 8 }, (_, index) => `https://www.instagram.com/p/Extra${index}/`).join("\n"),
  );
  await submit.click();
  await page.getByText("队列还有 3 条未完成，最多可再添加 7 条。").waitFor();
  assert.deepEqual(await urls.allTextContents(), order);
  assert.deepEqual(completed, []);

  await page.reload();
  await resume.waitFor();
  assert.deepEqual(await urls.allTextContents(), order);
  paused = false;
  await resume.click();
  await page.getByRole("img", { name: "第 1 项 · AppendedThird.png" }).waitFor();
  await page.locator("#work-status").waitFor({ state: "hidden" });
  assert.deepEqual(completed, order);
});

test("Instagram export, tags and OCR are searchable after reopening offline", { timeout: 90_000 }, async (t) => {
  const base = await listen(t, {
    download: async () => {
      throw new Error("Offline library started a server download");
    },
  });
  const browser = await launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ timezoneId: "Asia/Shanghai" });
  const requests: string[] = [];
  context.on("request", (request) => {
    if (/^https?:/.test(request.url()) && (!request.url().startsWith(`${base}/`) || request.method() !== "GET")) {
      requests.push(request.url());
    }
  });
  const page = await context.newPage();
  const diagnostics: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") diagnostics.push(message.text());
  });
  page.on("pageerror", (error) => diagnostics.push(error.message));
  context.on("response", (response) => {
    if (response.url().includes("/vendor/ocr/")) diagnostics.push(`${response.status()} ${response.url()}`);
  });
  context.on("requestfailed", (request) => diagnostics.push(`${request.failure()?.errorText} ${request.url()}`));
  const recognized = async () => {
    await page
      .getByText("已识别 1 张图片。可按图片文字搜索。")
      .waitFor({ timeout: 15_000 })
      .catch(async () => {
        assert.fail(
          `OCR did not finish: ${await page.locator("#library-message").textContent()}\n${diagnostics.join("\n")}`,
        );
      });
  };
  await page.goto(base);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));

  const importer = page.getByLabel("导入 Instagram JSON 导出包");
  const search = page.getByRole("searchbox", { name: "搜索素材" });
  const damaged = exportZip("损坏的导出包", "DamagedExport", true);
  // 模拟导出包索引条目的大小字段损坏，验证错误提示和素材库保持空白。
  const indexSizeOffset = damaged.readUInt32LE(damaged.length - 22 + 16) + 24;
  damaged.writeUInt32LE(damaged.readUInt32LE(indexSizeOffset) + 1, indexSizeOffset);
  await importer.setInputFiles({ name: "damaged.zip", mimeType: "application/zip", buffer: damaged });
  await page.getByRole("button", { name: "导入 ZIP" }).click();
  await page
    .locator("#library-message")
    .filter({ hasText: /ZIP 条目大小不一致/ })
    .waitFor();
  assert.equal(await page.locator("#library-items li").count(), 0);

  const importZip = async (title: string, slug: string) => {
    await importer.setInputFiles({
      name: `${slug}.zip`,
      mimeType: "application/zip",
      buffer: exportZip(title, slug),
    });
    await page.getByRole("button", { name: "导入 ZIP" }).click();
    await page.locator("#library-items .library-row").filter({ hasText: title }).waitFor();
    return page.locator("#library-items .library-row").filter({ hasText: title });
  };
  const first = await importZip("在线准备", "OnlineFixture");
  await first.getByRole("button", { name: "识别图片文字" }).click();
  await recognized();

  await context.setOffline(true);
  await page.reload();
  await search.fill("archive ocr 2026");
  await first.waitFor();
  await search.fill("");
  const second = await importZip("断网导入", "OfflineFixture");
  await second.getByRole("button", { name: "识别图片文字" }).click();
  await recognized();
  await second.getByText("编辑标签").click();
  await second.getByLabel("标签（用逗号分隔）").fill("旅行, 冬天");
  await second.getByRole("button", { name: "保存标签" }).click();
  await page.getByText("标签已保存。").waitFor();
  await search.fill("本地文字归档 冬天");
  await second.waitFor();
  await first.waitFor({ state: "hidden" });
  await page.getByLabel("日期", { exact: true }).fill("2025-12-10");
  await second.getByRole("button", { name: "查看素材" }).click();
  const [archive] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "下载 ZIP" }).click(),
  ]);
  const zip = await fromBufferPromise(await readFile(await archive.path()));
  const contents = [];
  for await (const entry of zip.eachEntry())
    contents.push([entry.fileName, await buffer(await zip.openReadStreamPromise(entry))]);
  assert.deepEqual(contents, [["01.png", front]]);
  assert.deepEqual(requests, []);
});

test("ZIP import skips damaged media and repairs a legacy copy on reimport", { timeout: 30_000 }, async (t) => {
  const base = await listen(t, {});
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.goto(base);
  const verified = exportZip("待修复素材", "RepairFixture", true);
  const damaged = Buffer.from(verified);
  const offset = damaged.indexOf(front);
  assert(offset >= 0);
  damaged[offset + 20] ^= 1;
  const importFiles = async (...files: { name: string; buffer: Buffer }[]) => {
    await page
      .getByLabel("导入 Instagram JSON 导出包")
      .setInputFiles(files.map((file) => ({ ...file, mimeType: "application/zip" })));
    await page.getByRole("button", { name: "导入 ZIP" }).click();
  };
  const message = page.locator("#library-message");
  await importFiles(
    { name: "damaged.zip", buffer: damaged },
    { name: "good.zip", buffer: exportZip("完整素材", "GoodFixture") },
  );
  await message.filter({ hasText: /新增 1 项.*跳过 1 个校验失败的 ZIP 条目/ }).waitFor();
  await page.getByText("完整素材", { exact: true }).waitFor();
  assert.equal(await page.getByText("待修复素材", { exact: true }).count(), 0);

  await importFiles({ name: "good-copy.zip", buffer: verified });
  await page.getByText("待修复素材", { exact: true }).waitFor();
  // 模拟旧版本曾经缓存了损坏文件及文字。修复时标签应保留，旧文字应随文件版本一起失效。
  const storage = "/archive-storage.js";
  await page.evaluate(async (modulePath) => {
    const { listEntries, updateEntry } = await import(modulePath);
    const entries: { id: string; title: string }[] = await listEntries();
    const imported = entries.find((entry) => entry.title === "待修复素材");
    if (!imported) throw new Error("Missing imported fixture");
    await updateEntry(imported.id, (entry: { media: { blob: Blob; zipCrc32?: number; text?: string }[] }) => {
      const [file] = entry.media;
      const blob = new Blob([new Uint8Array(file.blob.size)], { type: file.blob.type });
      return { ...entry, tags: ["已授权"], media: [{ ...file, zipCrc32: undefined, blob, text: "过期文字" }] };
    });
  }, storage);

  await importFiles({ name: "repaired.zip", buffer: verified });
  await message.filter({ hasText: "已修复 1 项。" }).waitFor();
  const restored = await page.evaluate(async (modulePath) => {
    const { listEntries } = await import(modulePath);
    const entries: { title: string; tags: string[]; media: { blob: Blob; text?: string }[] }[] =
      await listEntries();
    const entry = entries.find(({ title }) => title === "待修复素材");
    if (!entry) throw new Error("Missing repaired fixture");
    const [file] = entry.media;
    return { tags: entry.tags, text: file.text, bytes: Array.from(new Uint8Array(await file.blob.arrayBuffer())) };
  }, storage);
  assert.deepEqual(restored.tags, ["已授权"]);
  assert.equal(restored.text, undefined);
  assert.deepEqual(Buffer.from(restored.bytes), front);
});

test("an unavailable OCR model reports the error and a second attempt can finish", {
  timeout: 35_000,
}, async (t) => {
  const base = await listen(t, {});
  const browser = await launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const model = `${base}/vendor/ocr/lang/eng.traineddata.gz`;
  await context.route(model, (route) => route.fulfill({ status: 503 }));
  const page = await context.newPage();
  await page.goto(base);
  await page.getByLabel("导入 Instagram JSON 导出包").setInputFiles({
    name: "ocr.zip",
    mimeType: "application/zip",
    buffer: exportZip("模型重试", "OcrRetry"),
  });
  await page.getByRole("button", { name: "导入 ZIP" }).click();
  const scan = page.getByRole("button", { name: "识别图片文字" });
  await scan.click();
  await page
    .locator("#library-message")
    .filter({ hasText: /无法启动离线识别/ })
    .waitFor({ timeout: 10_000 });
  await context.unroute(model);
  await scan.click();
  await page
    .locator("#library-message")
    .filter({ hasText: /已识别 1 张图片/ })
    .waitFor({ timeout: 15_000 });
});

test("a timed out job retains completed media and can retry its known unfinished position", async (t) => {
  const download: WebDownload = async (post, output, { signal, retry }) => {
    const directory = join(output, `post-${post.shortcode}`);
    const file = (position: number) => join(directory, `photo-${position}.png`);
    const items: DownloadItem[] = [
      { position: 1, kind: "image", status: "saved", filename: file(1) },
      { position: 2, status: "unverified" },
    ];
    const snapshot = {
      shortcode: post.shortcode,
      positions: [
        { position: 1, kind: "image", identity: "a".repeat(64) },
        { position: 2, kind: "image", identity: "b".repeat(64) },
      ] as const,
    };
    if (retry) {
      assert.deepEqual(
        retry.failures.map(({ position }) => position),
        [2],
      );
      await writeFile(file(2), front);
      items[1] = { position: 2, kind: "image", status: "saved", filename: file(2) };
    } else {
      await mkdir(directory);
      await writeFile(file(1), front);
      if (!signal.aborted) await once(signal, "abort");
    }
    return {
      directory,
      items,
      expectedTotal: 2,
      snapshot: { ...snapshot, positions: [...snapshot.positions] },
      ...summarize(items),
    };
  };
  const base = await listen(t, { download, timeout: 450 });
  const submitted = await fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url: postUrl }),
  });
  assert.equal(submitted.status, 202);
  const location = submitted.headers.get("location");
  const cookie = submitted.headers.get("set-cookie")?.split(";", 1)[0];
  assert(location && cookie);
  const headers = { Cookie: cookie };
  const settled = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const status = await fetch(base + location, { headers }).then((response) => response.json());
      if (["ready", "failed"].includes(status.status)) return status;
      await delay(25);
    }
    assert.fail("Web job did not settle");
  };

  const partial = await settled();
  assert.equal(partial.status, "ready");
  assert.match(partial.error, /超时/);
  assert.equal(partial.canRetry, true);
  assert.equal(partial.result.expectedTotal, 2);
  assert.deepEqual(partial.result.unverified, [2]);
  assert.deepEqual(
    partial.result.media.map(({ position }: { position: number }) => position),
    [1],
  );
  const saved = await fetch(base + partial.result.media[0].url, { headers });
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()), front);

  assert.equal((await fetch(`${base}${location}/retry`, { method: "POST", headers })).status, 202);
  const complete = await settled();
  assert.equal(complete.status, "ready");
  assert.equal(complete.canRetry, false);
  assert.equal(complete.error, undefined);
  assert.equal(complete.result.media.length, 2);
});

test("the API validates requests, isolates a user's result and removes expired files", async (t) => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taskDirectory = "";
  const download: WebDownload = async (post, output) => {
    await wait;
    taskDirectory = output;
    const directory = join(output, `post-${post.shortcode}`);
    const filename = join(directory, "12月10日-1.png");
    await mkdir(directory);
    await writeFile(filename, front);
    const items = [{ position: 1, kind: "image", status: "saved", filename }] as const;
    return { directory, items: [...items], ...summarize([...items]) };
  };
  const base = await listen(t, { download, ttl: 1_000 });
  const home = await fetch(base);
  const setCookie = home.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly; SameSite=Strict/);
  await home.text();
  const cookie = setCookie.split(";", 1)[0];
  const submit = (url: string, origin = base) =>
    fetch(`${base}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookie },
      body: JSON.stringify({ url }),
    });
  try {
    assert.equal((await submit("https://example.com/p/Other/")).status, 400);
    assert.equal((await submit(postUrl, "https://example.com")).status, 403);
    assert.equal((await submit(`${postUrl}?extra=${"x".repeat(5_000)}`)).status, 413);
    const created = await submit(postUrl);
    assert.equal(created.status, 202);
    const location = created.headers.get("location");
    assert(location);
    assert.equal((await submit(postUrl)).status, 429);
    assert.equal((await fetch(base + location)).status, 404);
    release();

    let status = await fetch(base + location, { headers: { Cookie: cookie } }).then((response) => response.json());
    for (let i = 0; status.status === "running" && i < 30; i++) {
      await delay(25);
      status = await fetch(base + location, { headers: { Cookie: cookie } }).then((response) => response.json());
    }
    assert.equal(status.status, "ready");
    assert(!JSON.stringify(status).includes(JSON.stringify(taskDirectory).slice(1, -1)));
    assert.equal((await fetch(`${base}${status.result.media[0].url}`)).status, 404);
    assert.equal((await fetch(base + status.result.zip)).status, 404);
    assert.equal((await fetch(`${base}${location}/retry`, { method: "POST" })).status, 404);
    assert.equal(
      (
        await fetch(`${base}${location}/retry`, {
          method: "POST",
          headers: { Cookie: cookie, Origin: "https://example.com" },
        })
      ).status,
      403,
    );

    for (let i = 0; i < 40; i++) {
      const exists = await access(taskDirectory).then(
        () => true,
        () => false,
      );
      if (!exists) break;
      await delay(75);
    }
    await assert.rejects(access(taskDirectory), { code: "ENOENT" });
    const expired = await fetch(base + location, { headers: { Cookie: cookie } });
    assert.equal(expired.status, 404);
  } finally {
    release();
  }
});
