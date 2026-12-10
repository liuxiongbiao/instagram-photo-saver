// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 验证多链接队列的执行顺序、失败隔离和中断后的恢复。
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DesktopUpdate } from "../src/desktop/protocol.ts";
import { createDownloadQueue } from "../src/desktop/queue.ts";

// 链接只用于构造测试输入，队列测试注入模拟下载函数，不会请求 Instagram。
const link = (name: string) => `https://www.instagram.com/p/${name}/`;

// 一批输入同时包含空行、非法链接、下载失败和成功项，检查顺序和逐帖保留的结果。
test("runs links in order, keeps per-post results and can retry an earlier entry", async () => {
  const visited: string[] = [];
  const updates: DesktopUpdate[] = [];
  let active = 0;
  const queue = createDownloadQueue(
    async (post, folder, options) => {
      // 正在运行的计数超过一说明两条任务同时占用了浏览器，应当判定测试失败。
      assert.equal(active++, 0);
      try {
        visited.push(post.shortcode);
        await Promise.resolve();
        if (post.shortcode === "Unavailable") throw new Error("帖子已删除。");
        const directory = join(folder, post.shortcode);
        if (post.shortcode === "Partial" && !options.retry) {
          const reason = "图片服务返回 HTTP 503。";
          return {
            directory,
            saved: [],
            savedVideos: 0,
            failures: [{ position: 1, reason }],
            items: [{ position: 1, status: "failed", kind: "image", stage: "下载图片", reason }],
            snapshot: { shortcode: post.shortcode, positions: [{ position: 1, identity: "fixture" }] },
          };
        }
        if (post.shortcode === "Partial") assert.equal(options.retry?.directory, directory);
        const filename = join(directory, "01.png");
        return {
          directory,
          saved: [filename],
          savedVideos: 0,
          failures: [],
          items: [{ position: 1, status: "saved", kind: "image", filename }],
        };
      } finally {
        active--;
      }
    },
    (update) => updates.push(update),
  );

  assert.equal(
    queue.start(`${link("Partial")}\r\n\r\ninvalid\r\n${link("Unavailable")}\r\n${link("Last")}`, tmpdir()),
    true,
  );
  assert.equal(queue.start(link("Duplicate"), tmpdir()), false);
  await queue.wait();
  assert.deepEqual(visited, ["Partial", "Unavailable", "Last"]);
  assert.deepEqual(
    updates.flatMap((entry) =>
      entry.phase === "entry" && ["result", "error"].includes(entry.update.phase)
        ? [[entry.index, entry.update.phase]]
        : [],
    ),
    [
      [0, "result"],
      [1, "error"],
      [2, "error"],
      [3, "result"],
    ],
  );
  assert.equal(queue.resultDirectory(0), join(tmpdir(), "Partial"));
  assert.equal(queue.resultDirectory(3), join(tmpdir(), "Last"));
  // 队列结束后回到第一条补图，最后一条的结果目录仍然可以查询。
  assert.equal(queue.retry(0), true);
  await queue.wait();
  assert.deepEqual(visited, ["Partial", "Unavailable", "Last", "Partial"]);
  assert.equal(queue.resultDirectory(3), join(tmpdir(), "Last"));
});

// 第一次只跳过当前条目。第二次停止整批，最后一个链接就不会交给下载函数。
test("skips a waiting login, and cancelling the remaining queue keeps later links unopened", async () => {
  const visited: string[] = [];
  const updates: DesktopUpdate[] = [];
  let notifyAccess = () => {};
  const queue = createDownloadQueue(
    async (post, _folder, options) => {
      visited.push(post.shortcode);
      await options.recoverAccess?.();
      return { items: [], saved: [], failures: [], savedVideos: 0 };
    },
    (update) => {
      updates.push(update);
      if (update.phase === "entry" && update.update.phase === "access") notifyAccess();
    },
  );
  // 等待明确的登录事件再触发跳过或取消，测试无需猜测任务执行时间。
  const atAccess = () =>
    new Promise<void>((resolve) => {
      notifyAccess = resolve;
    });
  let waiting = atAccess();
  queue.start(["First", "Second", "Unopened"].map(link).join("\n"), tmpdir());
  await waiting;
  waiting = atAccess();
  queue.skip();
  await waiting;
  queue.cancel();
  await queue.wait();
  assert.deepEqual(visited, ["First", "Second"]);
  assert.deepEqual(
    updates.flatMap((entry) =>
      entry.phase === "entry" && entry.update.phase === "cancelled" ? [entry.index] : [],
    ),
    [0, 1, 2],
  );
  assert.equal(updates.at(-1)?.phase, "idle");
});
