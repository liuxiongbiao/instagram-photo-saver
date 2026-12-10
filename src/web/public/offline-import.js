// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 在访客浏览器中读取 Instagram 官方导出包，将引用的媒体合并到本地素材库。
import {
  canonicalPostUrl,
  extensionOf,
  imageTypes,
  mediaKind,
  metadataPattern,
  parsePosts,
  relativeMedia,
  videoTypes,
} from "/archive-format.js";
import { strFromU8, unzipSync } from "/vendor/fflate.js";
import { dateInBrowser, mergeFiles, updateEntry } from "./archive-storage.js";

const MiB = 1024 ** 2;
const compressedLimit = 256 * MiB;
const metadataLimit = 16 * MiB;
const expandedLimit = 384 * MiB;

async function idFor(post) {
  const input = new TextEncoder().encode(JSON.stringify([post.post, post.date, post.media]));
  const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return `import:${Array.from(checksum, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function sameBytes(left, right) {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

// 用同一套检查读取索引和媒体。条目大小异常时拒绝保存，避免把损坏文件当作完整素材。
function extractEntries(archive, select, acceptSize) {
  const declared = new Map();
  const invalid = "ZIP 条目大小不一致，请重新下载导出包。";
  const contents = unzipSync(archive, {
    filter: ({ name, compression, size, originalSize }) => {
      if (!select(name)) return false;
      if (declared.has(name)) throw new Error("同一 ZIP 包含多份同名条目，请重新导出。");
      if (!Number.isSafeInteger(originalSize) || originalSize < 0 || (compression === 0 && size !== originalSize))
        throw new Error(invalid);
      declared.set(name, originalSize);
      return acceptSize(originalSize);
    },
  });
  for (const [name, bytes] of Object.entries(contents)) {
    if (bytes.length !== declared.get(name)) throw new Error(invalid);
  }
  return contents;
}

export async function importExports(files) {
  if (files.reduce((sum, file) => sum + file.size, 0) > compressedLimit) {
    throw new Error("本批 ZIP 超过 256 MiB，请缩小导出日期范围或使用 Windows 版。");
  }
  const archives = await Promise.all(files.map(async (file) => new Uint8Array(await file.arrayBuffer())));
  const posts = new Map();
  let metadataBytes = 0;
  for (const archive of archives) {
    const metadata = extractEntries(
      archive,
      (name) => metadataPattern.test(name),
      (size) => {
        metadataBytes += size;
        if (size > metadataLimit || metadataBytes > metadataLimit * 2) throw new Error("导出包的帖子索引过大。");
        return size > 0;
      },
    );
    for (const [name, bytes] of Object.entries(metadata)) {
      const prefix = name.slice(0, name.match(metadataPattern).index).replace(/\/$/, "");
      for (const post of parsePosts(
        JSON.parse(strFromU8(bytes).replace(/^\uFEFF/, "")),
        prefix,
        canonicalPostUrl,
      )) {
        const id = await idFor(post);
        if (!posts.has(id)) posts.set(id, post);
        if (posts.size > 5000) throw new Error("本批帖子超过 5,000 个，请分批导入。");
      }
    }
  }
  if (!posts.size) throw new Error("没有找到帖子或 Reels 索引。请在 Instagram 账户中心选择 JSON 格式导出。");

  const referenced = new Set();
  for (const { media, prefix } of posts.values()) {
    for (const uri of media) {
      if (!uri) continue;
      referenced.add(uri);
      if (prefix) referenced.add(`${prefix}/${uri}`);
    }
  }

  // 两遍读取按索引筛选。大小上限在解压前检查，冲突的同名文件留待确认。
  let expanded = 0;
  const extracted = new Map();
  for (const archive of archives) {
    const contents = extractEntries(
      archive,
      (name) => referenced.has(name) && relativeMedia(name),
      (size) => {
        if (!size || size > 128 * MiB) return false;
        expanded += size;
        if (expanded > expandedLimit) throw new Error("本批解压的媒体超过 384 MiB，请分批导入或使用 Windows 版。");
        return true;
      },
    );
    for (const [name, bytes] of Object.entries(contents)) {
      const previous = extracted.get(name);
      extracted.set(name, previous === null || (previous && !sameBytes(previous, bytes)) ? null : bytes);
    }
  }

  const summary = { posts: 0, saved: 0, existing: 0, missing: 0 };
  for (const [id, post] of posts) {
    const files = post.media.flatMap((uri, index) => {
      if (!uri) return [];
      const path = `${post.prefix}/${uri}`;
      const bytes = post.prefix && extracted.has(path) ? extracted.get(path) : extracted.get(uri);
      if (!bytes) return [];
      const ext = extensionOf(uri);
      const type = imageTypes[ext] ?? videoTypes[ext];
      const position = index + 1;
      return [
        {
          position,
          kind: mediaKind(uri),
          name: `${String(position).padStart(2, "0")}${ext}`,
          blob: new Blob([bytes], { type }),
        },
      ];
    });
    const entry = await updateEntry(id, (previous) => {
      const media = mergeFiles(previous?.media ?? [], files);
      const existed = previous?.media.length ?? 0;
      summary.saved += media.length - existed;
      summary.existing += existed;
      summary.missing += post.media.length - media.length;
      return media.length
        ? {
            id,
            source: "import",
            post: post.post,
            date: post.date ? dateInBrowser(post.date) : (previous?.date ?? dateInBrowser(Date.now())),
            title: post.title,
            tags: previous?.tags ?? [],
            storedAt: previous?.storedAt ?? Date.now(),
            expectedTotal: post.media.length,
            media,
          }
        : undefined;
    });
    if (entry) summary.posts++;
  }
  return summary;
}
