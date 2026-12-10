// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 检查 Windows 发行目录布局、许可文件和本地项目数据的排除规则。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { stageWindowsRelease } from "../scripts/distribution.ts";

// 用小型占位文件模拟 Electron 运行时和应用构建，独立验证发布目录的布局。
test("stages an executable, project attribution and runtime notices without source-tree data", async (t) => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "instagram-photo-release-test-"));
  t.after(async () => {
    const absolute = await realpath(root);
    assert.equal(dirname(absolute), parent);
    assert.match(basename(absolute), /^instagram-photo-release-test-/);
    await rm(absolute, { recursive: true });
  });

  const project = join(root, "project");
  const runtime = join(root, "electron");
  const built = join(root, "app");
  const destination = join(root, "release");
  // 混合放入应随包分发的文件和应排除的下载、会话及上游示例应用。
  const files = [
    [
      join(project, "package-lock.json"),
      JSON.stringify({
        packages: {
          "": {},
          "node_modules/playwright-core": {},
          "node_modules/yauzl": {},
          "node_modules/pend": {},
          "node_modules/tesseract.js": {},
          "node_modules/fflate": {},
          "node_modules/yazl": {},
          "node_modules/buffer-crc32": {},
          "node_modules/@tesseract.js-data/eng": {},
          "node_modules/@tesseract.js-data/chi_sim": {},
        },
      }),
    ],
    [join(project, "LICENSE"), "project license"],
    [join(project, "NOTICE"), "original author"],
    [join(project, "THIRD_PARTY_NOTICES"), "component notices"],
    [join(project, "node_modules", "playwright-core", "LICENSE"), "Playwright"],
    [join(project, "node_modules", "yauzl", "LICENSE"), "yauzl license"],
    [join(project, "node_modules", "pend", "LICENSE"), "pend license"],
    [join(project, "node_modules", "tesseract.js", "LICENSE"), "OCR license"],
    [join(project, "node_modules", "fflate", "LICENSE"), "Web ZIP license"],
    [join(project, "node_modules", "yazl", "LICENSE"), "Web archive license"],
    [join(project, "node_modules", "buffer-crc32", "LICENSE"), "Web archive checksum license"],
    [
      join(project, "node_modules", "@tesseract.js-data", "eng", "4.0.0_best_int", "eng.traineddata.gz"),
      "English model",
    ],
    [
      join(project, "node_modules", "@tesseract.js-data", "chi_sim", "4.0.0_best_int", "chi_sim.traineddata.gz"),
      "Chinese model",
    ],
    [join(project, "downloads", "photo.jpg"), "user photo"],
    [join(project, ".instagram-browser", "Cookies"), "user data"],
    [join(runtime, "electron.exe"), "Electron runtime"],
    [join(runtime, "LICENSE"), "Electron license"],
    [join(runtime, "LICENSES.chromium.html"), "Chromium license"],
    [join(runtime, "resources", "default_app.asar"), "upstream default app"],
    [join(built, "package.json"), "{}"],
    [join(built, "desktop", "main.js"), "application entry point"],
  ];
  for (const [path, content] of files) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  // 执行真实发布组装，并核对文件名、许可内容和排除项。
  await stageWindowsRelease({ project, runtime, built, destination });
  assert.equal(await readFile(join(destination, "Instagram Photo Saver.exe"), "utf8"), "Electron runtime");
  assert.equal(await readFile(join(destination, "NOTICE"), "utf8"), "original author");
  assert.equal(await readFile(join(destination, "LICENSE"), "utf8"), "project license");
  assert.equal(await readFile(join(destination, "LICENSE.electron.txt"), "utf8"), "Electron license");
  assert.equal(await readFile(join(destination, "THIRD_PARTY_NOTICES"), "utf8"), "component notices");
  assert.equal(
    await readFile(join(destination, "resources", "app", "node_modules", "playwright-core", "LICENSE"), "utf8"),
    "Playwright",
  );
  assert.deepEqual(await readdir(join(destination, "resources")), ["app"]);
  const packages = await readdir(join(destination, "resources", "app", "node_modules"));
  assert.deepEqual(packages.sort(), ["pend", "playwright-core", "tesseract.js", "yauzl"]);
  for (const name of ["yauzl", "pend"]) {
    assert.equal(
      await readFile(join(destination, "resources", "app", "node_modules", name, "LICENSE"), "utf8"),
      `${name} license`,
    );
  }
  assert.equal(
    await readFile(join(destination, "resources", "app", "ocr-models", "eng.traineddata.gz"), "utf8"),
    "English model",
  );
  assert.equal(
    await readFile(join(destination, "resources", "app", "ocr-models", "chi_sim.traineddata.gz"), "utf8"),
    "Chinese model",
  );
  const topLevel = await readdir(destination);
  assert.ok(!topLevel.includes("downloads") && !topLevel.includes(".instagram-browser"));
});
