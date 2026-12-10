// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 用可控下载器验证桌面任务的登录等待、取消、重试和状态更新。
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { createDownloadJob } from "../src/desktop/job.ts";
import { readDirectoryPreference, saveDirectoryPreference } from "../src/desktop/preferences.ts";
import type { JobUpdate } from "../src/desktop/protocol.ts";

const output = join(tmpdir(), "Instagram Photo Saver");
const url = "https://www.instagram.com/p/Example/?img_index=2";

// 注入模拟下载函数，验证链接检查、重复提交保护及状态更新顺序。
test("validates the pasted link and starts a single job on repeated submissions", async () => {
  const updates: JobUpdate[] = [];
  let starts = 0;
  const job = createDownloadJob(
    async (post, directory, options) => {
      starts++;
      assert.equal(post.url, "https://www.instagram.com/p/Example/");
      assert.equal(directory, output);
      options.onProgress?.({ processed: 8, total: 8, saved: 8, failed: 0 });
      const saved = Array.from({ length: 8 }, (_, position) => join(directory, `${position + 1}.jpg`));
      return {
        directory,
        items: saved.map((filename, index) => ({ position: index + 1, status: "saved", kind: "image", filename })),
        saved,
        savedVideos: 0,
        failures: [],
      };
    },
    (update) => updates.push(update),
  );

  assert.throws(() => job.start("https://example.com/p/Example/", output), /Instagram/);
  assert.equal(starts, 0);
  assert.equal(job.start(url, output), true);
  assert.equal(job.start(url, output), false);
  await job.wait();

  assert.equal(starts, 1);
  assert.deepEqual(
    updates.map((update) => update.phase),
    ["reading", "saving", "result"],
  );
  const final = updates.at(-1);
  assert.equal(final?.phase === "result" && final.result.saved.length, 8);
});

// 分别验证继续沿用同一任务，和退出时终止等待登录。
test("continues a login prompt in the same job and aborts it when the app closes", async () => {
  const updates: JobUpdate[] = [];
  let starts = 0;
  let notifyAccess = () => {};
  const job = createDownloadJob(
    async (_post, _directory, options) => {
      starts++;
      await options.recoverAccess?.();
      return { items: [], saved: [], savedVideos: 0, failures: [] };
    },
    (update) => {
      updates.push(update);
      if (update.phase === "access") notifyAccess();
    },
  );

  // 等任务确实进入 access 状态后，再模拟用户点击继续或退出。
  const loginPrompt = () =>
    new Promise<void>((resolve) => {
      notifyAccess = resolve;
    });
  let waiting = loginPrompt();
  job.start(url, output);
  await waiting;
  job.resume();
  await job.wait();

  assert.equal(starts, 1);
  assert.deepEqual(
    updates.map((update) => update.phase),
    ["reading", "access", "reading", "result"],
  );

  waiting = loginPrompt();
  job.start(url, output);
  await waiting;
  await job.close();
  assert.equal(updates.at(-1)?.phase, "access");
});

test("cancels a login wait and accepts the next post after browser cleanup", async () => {
  const updates: JobUpdate[] = [];
  let reachedAccess = () => {};
  let finishedCleanup = () => {};
  const access = new Promise<void>((resolve) => {
    reachedAccess = resolve;
  });
  const cleanup = new Promise<void>((resolve) => {
    finishedCleanup = resolve;
  });
  let starts = 0;
  const job = createDownloadJob(
    async (_post, _directory, options) => {
      starts++;
      if (starts === 1) {
        try {
          await options.recoverAccess?.();
        } finally {
          await cleanup;
        }
      }
      return { items: [], saved: [], savedVideos: 0, failures: [] };
    },
    (update) => {
      updates.push(update);
      if (update.phase === "access") reachedAccess();
    },
  );

  assert.equal(job.start(url, output), true);
  await access;
  job.cancel();
  assert.equal(job.start(url, output), false);
  finishedCleanup();
  await job.wait();
  assert.deepEqual(
    updates.map(({ phase }) => phase),
    ["reading", "access", "cancelling", "cancelled"],
  );

  assert.equal(job.start(url, output), true);
  await job.wait();
  assert.equal(updates.at(-1)?.phase, "result");
});

// 将设置读写限制在独立的临时目录中，测试结束后清理。
async function tempPreferences(t: TestContext): Promise<string> {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, "instagram-photo-settings-test-"));
  t.after(async () => {
    const resolved = await realpath(directory);
    assert.equal(dirname(resolved), root);
    assert.match(basename(resolved), /^instagram-photo-settings-test-/);
    await rm(resolved, { recursive: true });
  });
  return join(directory, "preferences.json");
}

// 依次检查缺失设置、正常保存、相对路径和损坏 JSON 的处理。
test("remembers the chosen directory and falls back when preferences are missing or invalid", async (t) => {
  const preferences = await tempPreferences(t);
  const selected = join(output, "我的照片");

  assert.equal(await readDirectoryPreference(preferences, output), output);
  await saveDirectoryPreference(preferences, selected);
  assert.equal(await readDirectoryPreference(preferences, output), selected);
  await writeFile(preferences, '{ "outputDirectory": "relative" }');
  assert.equal(await readDirectoryPreference(preferences, output), output);
  await writeFile(preferences, "{broken JSON");
  assert.equal(await readDirectoryPreference(preferences, output), output);
});
