// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 验证下载记录核对、历史去重、素材检索和官方导出包导入。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { type ArchiveEntry, createArchive, findPrevious } from "../src/archive/catalog.ts";
import { importInstagramExport } from "../src/archive/import.ts";
import { readRecord, resumableSession, writeJson } from "../src/archive/reports.ts";
import { matchesArchive } from "../src/archive/search.ts";
import { createDownloadQueue } from "../src/desktop/queue.ts";
import { parsePostLink } from "../src/media.ts";

const post = parsePostLink("https://www.instagram.com/p/Fixture/?source=test");

// 测试只写合成文件。清理前确认临时目录仍在创建它的父目录中。
async function scratch(t: TestContext): Promise<string> {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "ins-archive-test-"));
  t.after(async () => {
    const actual = await realpath(root);
    assert.equal(dirname(actual), parent);
    assert.match(basename(actual), /^ins-archive-test-/);
    await rm(actual, { recursive: true, force: true });
  });
  return root;
}

test("reads legacy reports, checks local files, and restores only identified unfinished items", async (t) => {
  const root = await scratch(t);
  const folder = join(root, "post-Fixture");
  const path = join(folder, "download-report.json");
  const items = [
    { position: 1, status: "saved", filename: "first.png", kind: "image" },
    { position: 2, status: "saved", filename: "../outside.png", kind: "image" },
    { position: 3, status: "unverified" },
  ];
  await writeJson(path, { schemaVersion: 2, post: post.url, expectedTotal: 3, items });
  await writeFile(join(folder, "first.png"), "fixture");
  await writeFile(join(root, "outside.png"), "out of scope");
  const legacy = await findPrevious(post, root);
  assert.deepEqual(legacy?.saved, [join(folder, "first.png")]);
  assert.deepEqual(
    legacy?.failures.map((item) => item.position),
    [2],
  );
  assert.equal(legacy && resumableSession(legacy), undefined);

  const snapshot = {
    shortcode: "Fixture",
    positions: [
      { position: 1, identity: "1".repeat(64), kind: "image" },
      { position: 2, identity: "2".repeat(64), kind: "image" },
      { position: 3, identity: "3".repeat(64), kind: "video" },
    ],
  };
  await writeJson(path, { schemaVersion: 3, post: post.url, expectedTotal: 3, items, snapshot });
  const record = await readRecord(folder);
  assert(record);
  const recovered = resumableSession(record.session);
  assert.deepEqual(
    recovered?.failures.map((item) => item.position),
    [2, 3],
  );
  assert.equal(recovered?.items[2].status === "failed" && recovered.items[2].kind, "video");
});

test("persists roots, tags and unfinished queues across restart and filters catalogue metadata", async (t) => {
  const root = await scratch(t);
  const directory = join(root, "archive");
  const settings = join(root, "user-data");
  await writeJson(join(directory, "post-Fixture", "download-report.json"), {
    post: post.url,
    date: "2025-10-02T20:00:00Z",
    items: [],
    title: "合成轮播",
  });
  let archive = createArchive(settings, []);
  await archive.addRoot(directory);
  await archive.remember({ directory, links: [`${post.url}?source=private`, "bad input"] });
  const initial = await archive.list();
  await archive.setTags(initial.entries[0].id, "旅行, sample，旅行");
  archive = createArchive(settings, []);
  assert.deepEqual(await archive.pending(), { directory, links: [post.url] });
  const [entry] = (await archive.list()).entries;
  assert.deepEqual(entry.tags, ["旅行", "sample"]);
  assert(matchesArchive(entry, "Fixture 旅行", "2025-10-02"));
  assert(matchesArchive(entry, "https://m.instagram.com/p/Fixture/?igsh=abc", ""));
  assert(!matchesArchive(entry, "旅行", "2025-10-03"));
  await archive.remember(null);
  assert.equal(await archive.pending(), undefined);
});

test("Chinese search combines separate OCR terms and tags without fusing their text", () => {
  const entry: ArchiveEntry = {
    id: "fixture",
    source: "download",
    title: "样例",
    post: post.url,
    date: "2025-12-10T00:00:00Z",
    tags: ["已授权"],
    resumable: false,
    missing: 0,
    files: [{ position: 1, name: "01.png", kind: "image", text: "活 动 海 报" }],
  };
  assert(matchesArchive(entry, "活动海报 已授权", ""));
  assert(matchesArchive(entry, "已授权　活动海报 https://m.instagram.com/p/Fixture/?igsh=test", "2025-12-10"));
  assert(!matchesArchive(entry, "活动海报 待授权", ""));
  assert(!matchesArchive(entry, "已授权活动海报", ""));
});

function pack(zip: string, root: string) {
  execFileSync("tar", ["-acf", zip, "-C", root, "."], { windowsHide: true });
}

test("imports split JSON export files without duplicates and preserves original order and dates", async (t) => {
  const root = await scratch(t);
  const first = join(root, "part-one", "wrapped");
  const second = join(root, "part-two", "wrapped");
  const apk = join(root, "first.zip");
  const bpk = join(root, "second.zip");
  const output = join(root, "user-data", "imported-media");
  await writeJson(join(first, "your_instagram_activity", "content", "posts_1.json"), [
    {
      media: [
        { uri: "media/posts/photo.png", creation_timestamp: 1735689600, title: "我的样例" },
        { uri: "../outside.png" },
        { uri: "media/posts/video.mp4" },
      ],
    },
  ]);
  await mkdir(join(first, "media", "posts"), { recursive: true });
  await mkdir(join(second, "media", "posts"), { recursive: true });
  await writeFile(join(first, "media", "posts", "photo.png"), "photo bytes");
  await writeFile(join(second, "media", "posts", "video.mp4"), "video bytes");
  // 只归档识别到的帖子媒体。“其他资料”不会被复制。
  await writeFile(join(first, "unrelated.txt"), "not media");
  execFileSync("tar", ["-acf", apk, "-C", dirname(first), basename(first)], { windowsHide: true });
  execFileSync("tar", ["-acf", bpk, "-C", dirname(second), basename(second)], { windowsHide: true });
  assert.deepEqual(await importInstagramExport([apk], output), { posts: 1, saved: 1, existing: 0, missing: 2 });
  assert.deepEqual(await importInstagramExport([apk, bpk], output), {
    posts: 1,
    saved: 1,
    existing: 1,
    missing: 1,
  });
  assert.deepEqual(await importInstagramExport([apk, bpk], output), {
    posts: 1,
    saved: 0,
    existing: 2,
    missing: 1,
  });
  const folders = await readdir(output);
  assert.equal(folders.length, 1);
  const folder = join(output, folders[0]);
  assert.deepEqual((await readdir(folder)).sort(), ["01.png", "03.mp4", "download-report.json"]);
  assert.equal(await readFile(join(folder, "03.mp4"), "utf8"), "video bytes");
  const archive = createArchive(join(root, "user-data"), []);
  const [entry] = (await archive.list()).entries;
  assert.equal(entry.title, "我的样例");
  assert.equal(entry.date, "2025-01-01T00:00:00.000Z");
  assert.deepEqual(
    entry.files.map(({ position, kind }) => [position, kind]),
    [
      [1, "image"],
      [3, "video"],
    ],
  );
});

test("rejects exports without JSON indexes and leaves earlier archive files alone", async (t) => {
  const root = await scratch(t);
  const input = join(root, "flat");
  const archive = join(root, "flat.zip");
  const output = join(root, "output");
  await mkdir(input);
  await writeFile(join(input, "index.html"), "<p>HTML export</p>");
  pack(archive, input);
  await assert.rejects(importInstagramExport([archive], output), /JSON/);
  await assert.rejects(readdir(output), { code: "ENOENT" });
});

test("imports Reel indexes from the media layout and uses a canonical post link when present", async (t) => {
  const root = await scratch(t);
  const content = join(root, "export");
  const zip = join(root, "reel.zip");
  await writeJson(join(content, "your_instagram_activity", "media", "reels.json"), {
    ig_reels_media: [
      {
        url: "https://www.instagram.com/reel/Clip/?igsh=sample",
        media: [{ uri: "media/reels/clip.mp4", creation_timestamp: 1735689600 }],
      },
    ],
  });
  await mkdir(join(content, "media", "reels"), { recursive: true });
  await writeFile(join(content, "media", "reels", "clip.mp4"), "reel fixture");
  execFileSync("tar", ["-acf", zip, "-C", root, "export"], { windowsHide: true });
  const archive = createArchive(join(root, "app-data"), []);
  assert.equal((await importInstagramExport([zip], archive.imports)).saved, 1);
  const [entry] = (await archive.list()).entries;
  assert.equal(entry.post, "https://www.instagram.com/reel/Clip/");
  assert.deepEqual(entry.files, [{ position: 1, name: "01.mp4", kind: "video" }]);
});

test("a stored result skips downloading and a stopped queue remains available after restart", async (t) => {
  const root = await scratch(t);
  const archive = createArchive(root, []);
  let downloads = 0;
  let notify = () => {};
  const started = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const reused = { items: [], saved: [join(root, "01.png")], savedVideos: 0, failures: [] };
  const queue = createDownloadQueue(
    async (_post, _directory, options) => {
      downloads++;
      notify();
      await options.recoverAccess?.();
      return reused;
    },
    () => undefined,
    {
      remember: archive.remember,
      previous: async (candidate) => (candidate.shortcode === "Fixture" ? reused : undefined),
    },
  );
  assert(queue.start(post.url, root));
  await queue.wait();
  assert.equal(downloads, 0);
  assert.equal(await archive.pending(), undefined);

  assert(queue.start(`${post.url}\nhttps://www.instagram.com/reel/Other/`, root, true));
  await started;
  await queue.close();
  assert.equal(downloads, 1);
  const reopened = createArchive(root, []);
  assert.deepEqual((await reopened.pending())?.links, [post.url, "https://www.instagram.com/reel/Other/"]);
});

test("a reopened queue reads the original post when its report has no usable files or retry positions", async (t) => {
  const root = await scratch(t);
  const folder = join(root, "post-Fixture");
  const path = join(folder, "download-report.json");
  const report = {
    post: post.url,
    items: [{ position: 1, status: "failed", kind: "video", reason: "未找到可保存的视频地址。" }],
  };
  await writeJson(path, report);
  const archive = createArchive(join(root, "settings"), []);
  await archive.remember({ directory: root, links: [post.url] });
  let downloads = 0;
  const queue = createDownloadQueue(
    async (selected, directory, options) => {
      assert.equal(selected.url, post.url);
      assert.equal(directory, root);
      assert.equal(options.retry, undefined);
      downloads++;
      return { items: [], saved: [join(root, "post-Fixture-2", "01.mp4")], savedVideos: 1, failures: [] };
    },
    () => undefined,
    { previous: findPrevious, remember: archive.remember },
  );
  const pending = await archive.pending();
  assert(pending);
  assert(queue.start(pending.links.join("\n"), pending.directory, false, true));
  await queue.wait();
  assert.equal(downloads, 1);
  assert.equal(await archive.pending(), undefined);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), report);
});
