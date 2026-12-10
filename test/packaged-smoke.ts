// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 从解压的 Windows 发布包启动应用，验证真实窗口和下载链路。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ElectronApplication } from "playwright-core";
import { _electron } from "playwright-core";
import {
  executableName,
  releaseDirectory,
  windowsArchiveName,
  windowsDirectory,
} from "../scripts/distribution.ts";
import { sha256 } from "../scripts/electron-runtime.ts";
import { animatedGif, videoBytes } from "./media-fixtures.ts";

const photo = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC";
const savedPost = "https://www.instagram.com/p/PackagedPhoto/";
const waitingPost = "https://www.instagram.com/p/WaitingCarousel/";
const mixedPost = "https://www.instagram.com/p/PackagedMixed/";
const deletedPost = "https://www.instagram.com/p/PackagedDeleted/";
type FixtureState = {
  browsers: number;
  turned: boolean;
  albumReads: number;
  requested: number[];
  opened?: string;
};

// 用一个本地 HTTP 服务提供真实的图片响应和人为指定的失败状态。
async function startCdnFixture(t: TestContext): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url === "/failed") response.writeHead(503).end();
    else if (request.url === "/clip.mp4") response.writeHead(200, { "content-type": "video/mp4" }).end(videoBytes);
    else if (request.url === "/animation.gif")
      response.writeHead(200, { "content-type": "image/gif" }).end(animatedGif);
    else response.writeHead(200, { "content-type": "image/png" }).end(Buffer.from(photo, "base64"));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

// 只替换网络响应和文件管理器入口，保留真正的浏览器、下载器、IPC 和文件写入过程。
async function installFixture(desktop: ElectronApplication, localCdn: string): Promise<void> {
  await desktop.evaluate(
    ({ app, shell }, { photo, savedPost, waitingPost, mixedPost, deletedPost, localCdn }) => {
      const modules = process.getBuiltinModule("node:module");
      if (!modules) throw new Error("Node.js module API unavailable");
      const fromApp = modules.createRequire(`${app.getAppPath()}/package.json`);
      const { chromium } = fromApp("playwright-core") as typeof import("playwright-core");
      const fixture: FixtureState = { browsers: 0, turned: false, albumReads: 0, requested: [] };
      Object.assign(globalThis, { fixture });
      shell.openPath = async (path) => {
        fixture.opened = path;
        return "";
      };

      const imageBase = "https://fixture.cdninstagram.com/slide-";
      const realFetch = globalThis.fetch.bind(globalThis);
      globalThis.fetch = async (input, options) => {
        if (
          typeof input !== "string" ||
          !input.startsWith(imageBase) ||
          new URL(input).pathname !== "/slide-2.mp4"
        ) {
          throw new Error("Unexpected video download request");
        }
        fixture.requested.push(2);
        return realFetch(`${localCdn}/clip.mp4`, options);
      };

      const launch = chromium.launchPersistentContext.bind(chromium);
      chromium.launchPersistentContext = async (profile, options) => {
        const context = await launch(profile, { ...options, headless: true, serviceWorkers: "block" });
        fixture.browsers++;
        context.once("close", () => fixture.browsers--);
        // 合成轮播未预载图片，拦截应用使用的 CDN 请求，并在首次读取时让第三项失败。
        const get = context.request.get.bind(context.request);
        context.request.get = async (url, options) => {
          const position = Number(new URL(url).pathname.match(/^\/slide-(1|3|4)\.(?:png|gif)$/)?.[1]);
          if (!url.startsWith(imageBase) || !position) throw new Error("Unexpected test image request");
          fixture.requested.push(position);
          const path =
            position === 3 && fixture.albumReads === 2
              ? "/failed"
              : position === 4
                ? "/animation.gif"
                : "/photo.png";
          return get(localCdn + path, options);
        };
        await context.route("**/*", async (route) => {
          const url = route.request().url();
          const source = "https://fixture.cdninstagram.com/sample.png";
          if (url === source)
            return route.fulfill({ contentType: "image/png", body: Buffer.from(photo, "base64") });
          if (url === "https://www.instagram.com/test-next") {
            fixture.turned = true;
            return route.fulfill({ status: 204 });
          }
          if (url === mixedPost) {
            fixture.albumReads++;
            if (fixture.albumReads === 1) {
              return route.fulfill({ status: 403, contentType: "text/html", body: "<main>请先登录</main>" });
            }
            const image = (position: number) => ({
              display_url: `${imageBase}${position}.${position === 4 ? "gif" : "png"}?signature=${fixture.albumReads}`,
            });
            const data = {
              code: "PackagedMixed",
              taken_at: new Date(2025, 11, 10).getTime() / 1000,
              carousel_media_count: 4,
              carousel_media: [
                image(1),
                { media_type: 2, id: "fixture-video", video_url: `${imageBase}2.mp4` },
                image(3),
                image(4),
              ],
            };
            return route.fulfill({
              contentType: "text/html",
              body: `<script type="application/json">${JSON.stringify(data)}</script>`,
            });
          }
          if (url === deletedPost) return route.fulfill({ status: 404, body: "Post unavailable" });
          if (url !== savedPost && url !== waitingPost) return route.abort();
          const next =
            url === waitingPost ? `<button aria-label="Next" onclick="fetch('/test-next')">Next</button>` : "";
          const body = `<main><article><img width="420" height="300" style="display:none" src="${source}"
          onload="requestAnimationFrame(() => requestAnimationFrame(() => this.style.display = 'block'))">
          <time datetime="${new Date(2025, 11, 10).toISOString()}">10 December</time>${next}</article></main>`;
          return route.fulfill({ contentType: "text/html", body });
        });
        return context;
      };
    },
    { photo, savedPost, waitingPost, mixedPost, deletedPost, localCdn },
  );
}

// 等待外部浏览器翻页或主进程收到打开目录请求，再读取记录用于断言。
async function waitForFixture(desktop: ElectronApplication, field: "turned" | "opened"): Promise<FixtureState> {
  return desktop.evaluate(async (_electron, field) => {
    const { fixture } = globalThis as typeof globalThis & { fixture: FixtureState };
    const deadline = Date.now() + 8_000;
    while (!fixture[field] && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    return fixture;
  }, field);
}

// 从解压后的可执行文件验证链接校验、轮播取消、真实落盘和结果目录。
test("the packaged Windows desktop can retry a slide and continue a batch after a post fails", async (t) => {
  const localCdn = await startCdnFixture(t);
  const parent = await realpath(tmpdir());
  const testDirectory = await mkdtemp(join(parent, "instagram-photo-package-test-"));
  try {
    const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
      .version as string;
    // 按当前版本定位 ZIP 并校验后再解压，确认开发命令行入口不在发布包中。
    const name = windowsArchiveName(version);
    const archive = join(releaseDirectory(), name);
    assert.equal(await readFile(`${archive}.sha256`, "utf8"), `${await sha256(archive)}  ${name}\n`);
    execFileSync("tar.exe", ["-xf", archive, "-C", testDirectory], { windowsHide: true });
    const appFiles = await readdir(join(testDirectory, windowsDirectory, "resources", "app"));
    assert.ok(!appFiles.includes("cli.js"));
    const archiveFiles = await readdir(join(testDirectory, windowsDirectory, "resources", "app", "archive"));
    assert.ok(archiveFiles.includes("ocr-worker.js"), "ZIP 缺少 OCR 的独立入口");
    // 准备测试专用的设置和照片目录，让发布包不接触用户的日常配置。
    const profile = join(testDirectory, "profile");
    const outputDirectory = join(testDirectory, "照片 归档");
    await mkdir(profile);
    await writeFile(join(profile, "preferences.json"), JSON.stringify({ outputDirectory }));
    const executablePath = join(testDirectory, windowsDirectory, executableName);
    // 在无界面模式启动解压出的 EXE，使用真实的 Electron 进程和 IPC。
    const desktop = await _electron.launch({
      executablePath,
      args: [`--user-data-dir=${profile}`, "--ins-development", "--headless", "--disable-gpu"],
      timeout: 25_000,
    });
    try {
      const page = await desktop.firstWindow();
      await page.getByText(outputDirectory, { exact: true }).waitFor({ timeout: 8_000 });
      // 用户可以用窗口底部的版本号区分当前发行包和之前解压的程序。
      await page.getByText(`v${version}`, { exact: true }).waitFor({ timeout: 8_000 });
      // 确认发行包使用正式版模式。提交非法链接后，界面应通过真实 IPC 显示错误。
      const application = await desktop.evaluate(({ app, BrowserWindow }) => ({
        packaged: app.isPackaged,
        title: BrowserWindow.getAllWindows()[0].getTitle(),
      }));
      assert.deepEqual(application, { packaged: true, title: "Instagram 照片保存器" });
      const input = page.getByRole("textbox", { name: "帖子链接" });
      await input.fill("https://example.com/p/Example/");
      await input.press("Enter");
      await page.getByText("操作失败", { exact: true }).waitFor({ timeout: 8_000 });
      const invalid = (await page.locator("#status-detail").textContent()) ?? "";
      assert.ok(invalid.includes(`链接校验 · 版本 ${version}`));
      assert.match(invalid, /Instagram 帖子或 Reel/);

      await installFixture(desktop, localCdn);
      await input.fill(waitingPost);
      await input.press("Enter");
      assert.equal((await waitForFixture(desktop, "turned")).turned, true);
      await page.getByRole("button", { name: "取消", exact: true }).click();
      await page.getByRole("heading", { name: "已取消", exact: true }).waitFor({ timeout: 8_000 });
      assert.equal((await waitForFixture(desktop, "turned")).browsers, 0);

      await input.fill(savedPost);
      await input.press("Enter");
      await page.getByText("已保存 1 张照片", { exact: true }).waitFor({ timeout: 12_000 });
      const destination = join(outputDirectory, "post-PackagedPhoto");
      assert.deepEqual((await readdir(destination)).sort(), ["12月10日-1.png", "download-report.json"].sort());
      assert.deepEqual(await readFile(join(destination, "12月10日-1.png")), Buffer.from(photo, "base64"));
      await page.getByRole("button", { name: "打开文件夹" }).click();
      assert.equal((await waitForFixture(desktop, "opened")).opened, destination);

      await input.fill(mixedPost);
      await input.press("Enter");
      await page.getByRole("button", { name: "继续读取" }).click({ timeout: 12_000 });
      await page.getByText("已保存 2 张照片、1 个视频", { exact: true }).waitFor({ timeout: 12_000 });
      await page.getByText("预期共 4 项", { exact: true }).waitFor();
      await page.getByText("第 2 项 · 已保存视频 · PackagedMixed_02.mp4", { exact: true }).waitFor();
      await page.getByText(`第 3 项 · 失败 · 下载图片 · 版本 ${version}`).waitFor();
      const mixedDirectory = join(outputDirectory, "post-PackagedMixed");
      assert.deepEqual(await readFile(join(mixedDirectory, "PackagedMixed_02.mp4")), videoBytes);
      assert.deepEqual(await readFile(join(mixedDirectory, "12月10日-4.gif")), animatedGif);
      const reportFile = join(mixedDirectory, "download-report.json");
      const initial = JSON.parse(await readFile(reportFile, "utf8"));
      assert.equal(initial.items[2].status, "failed");
      assert.equal(initial.version, version);

      // 核对三次打开帖子的过程：首次返回 403、继续读取、重试第三项。
      await page.getByRole("button", { name: "重试失败项" }).click();
      await page.getByText("已保存 3 张照片、1 个视频", { exact: true }).waitFor({ timeout: 12_000 });
      const fixture = await waitForFixture(desktop, "opened");
      assert.equal(fixture.albumReads, 3);
      assert.deepEqual(fixture.requested, [1, 2, 3, 4, 3]);
      assert.deepEqual(await readFile(join(mixedDirectory, "12月10日-3.png")), Buffer.from(photo, "base64"));
      assert.ok(!(await readdir(outputDirectory)).includes("post-PackagedMixed-2"));
      const retried = JSON.parse(await readFile(reportFile, "utf8"));
      assert.equal(retried.items[2].status, "saved");

      // 默认提交重复链接时读取本地记录。素材库用同一份真实记录展示已保存文件。
      await input.fill(mixedPost);
      await input.press("Enter");
      await page.getByText(/这些是本地已有文件/).waitFor();
      assert.equal((await waitForFixture(desktop, "opened")).albumReads, 3);
      await page.getByRole("button", { name: "本地素材库" }).click();
      await page.getByRole("searchbox", { name: "搜索" }).fill("PackagedMixed");
      await page.getByRole("button", { name: "PackagedMixed", exact: true }).click();
      await page.locator("#library-files").getByText("12月10日-4.gif").waitFor();

      // 用合成的官方格式 ZIP 走真实 IPC，覆盖随发布包携带的解压依赖和本地预览。
      const exportName = "example-export";
      const exportRoot = join(testDirectory, exportName);
      const zip = join(testDirectory, "instagram-export.zip");
      await mkdir(join(exportRoot, "your_instagram_activity", "content"), { recursive: true });
      await mkdir(join(exportRoot, "media", "posts"), { recursive: true });
      const ocrPhoto = await readFile(new URL("./fixtures/ocr-sample.png", import.meta.url));
      await writeFile(join(exportRoot, "media", "posts", "photo.png"), ocrPhoto);
      await writeFile(
        join(exportRoot, "your_instagram_activity", "content", "posts_1.json"),
        JSON.stringify([{ title: "Synthetic export", media: [{ uri: "media/posts/photo.png" }] }]),
      );
      execFileSync("tar.exe", ["-acf", zip, "-C", testDirectory, exportName], { windowsHide: true });
      await desktop.evaluate(({ dialog }, exportPath) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [exportPath] });
      }, zip);
      await page.getByRole("button", { name: "离线导入 ZIP" }).click();
      await page.getByText(/导入 1 条记录，新增 1 项/).waitFor();
      await page.getByRole("searchbox", { name: "搜索" }).fill("Synthetic export");
      await page.getByRole("button", { name: "Synthetic export", exact: true }).click();
      await page.getByRole("button", { name: "预览", exact: true }).click();
      await page.waitForFunction(() => {
        const image = document.querySelector<HTMLImageElement>("#library-preview");
        return image && !image.hidden && image.naturalWidth > 0;
      });
      // 打包后的 WASM 线程从自带的语言包读取数据，并把真实识别结果接入搜索。
      await page.getByRole("button", { name: "离线识别图片文字" }).click();
      const ocrFeedback = page.locator("#library-feedback");
      await page
        .getByRole("button", { name: "取消识别", exact: true })
        .waitFor({ state: "hidden", timeout: 65_000 });
      assert.match((await ocrFeedback.textContent()) ?? "", /识别到文字 1 张/);
      await page.getByRole("searchbox", { name: "搜索" }).fill("ARCHIVE OCR 2026");
      await page.getByRole("button", { name: "Synthetic export", exact: true }).waitFor();
      await page.getByRole("searchbox", { name: "搜索" }).fill("本地文字归档");
      await page.getByRole("button", { name: "Synthetic export", exact: true }).waitFor();
      await page.getByRole("button", { name: "本地素材库" }).click();

      // 从真实界面一次提交三帖。中间帖返回 404，仍应保存最后一帖。
      await page.getByRole("checkbox", { name: "另存一份" }).check();
      await input.fill([savedPost, deletedPost, mixedPost].join("\n"));
      await input.press("Enter");
      await page.getByText("已处理 3 / 3 条帖子", { exact: true }).waitFor({ timeout: 20_000 });
      const batchMixed = join(outputDirectory, "post-PackagedMixed-2");
      assert.deepEqual(await readFile(join(batchMixed, "12月10日-4.gif")), animatedGif);

      // 均已结束后切回前两个条目，核对它们各自的报错和结果目录。
      await page.getByRole("button", { name: "第 2 条，PackagedDeleted，失败" }).click();
      await page.getByText("操作失败", { exact: true }).waitFor();
      assert.match((await page.locator("#status-detail").textContent()) ?? "", /HTTP 404/);
      await page.getByRole("button", { name: "第 1 条，PackagedPhoto，已保存 1 项" }).click();
      await page.getByText("已保存 1 张照片", { exact: true }).waitFor();
      await page.getByRole("button", { name: "打开文件夹" }).click();
      await desktop.evaluate(async () => {
        const { fixture } = globalThis as typeof globalThis & { fixture: FixtureState };
        const deadline = Date.now() + 8_000;
        while (!fixture.opened?.endsWith("post-PackagedPhoto-2") && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }
      });
      assert.equal(
        (await waitForFixture(desktop, "opened")).opened,
        join(outputDirectory, "post-PackagedPhoto-2"),
      );
    } finally {
      await desktop.close();
    }
  } finally {
    // 核对临时路径后再清理解压文件和测试配置。
    const resolved = await realpath(testDirectory);
    assert.equal(dirname(resolved), parent);
    assert.match(basename(resolved), /^instagram-photo-package-test-/);
    await rm(resolved, { recursive: true, maxRetries: 3 });
  }
});
