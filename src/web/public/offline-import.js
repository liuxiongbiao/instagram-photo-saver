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
import { dateInBrowser, mergeFiles, readEntry, updateEntry } from "./archive-storage.js";

const MiB = 1024 ** 2;
const compressedLimit = 256 * MiB;
const metadataLimit = 16 * MiB;
const expandedLimit = 384 * MiB;
const badZip = "无法核对 ZIP 条目，请重新下载导出包。";
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = (value >>> 8) ^ crcTable[(value ^ byte) & 0xff];
  return ~value >>> 0;
}

// fflate 的筛选回调按 ZIP 中央目录顺序执行，但不提供 CRC32。这里只取对应的校验值。
function entryChecksums(archive) {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const u16 = (offset) => view.getUint16(offset, true);
  const u32 = (offset) => view.getUint32(offset, true);
  const u64 = (offset) => Number(view.getBigUint64(offset, true));
  const length = view.byteLength;
  let end = length - 22;
  while (end >= Math.max(0, length - 65_557) && u32(end) !== 0x06054b50) end--;
  if (end < Math.max(0, length - 65_557) || end + 22 + u16(end + 20) !== length) throw new Error(badZip);

  let count = u16(end + 10);
  let start = u32(end + 16);
  let size = u32(end + 12);
  if (end >= 20 && u32(end - 20) === 0x07064b50) {
    // ZIP64 中央目录的条目头仍使用 32 位 CRC，只扩展了偏移、大小和计数。
    const zip64 = u64(end - 12);
    if (zip64 + 56 > end - 20 || u32(zip64) !== 0x06064b50 || u32(zip64 + 16) || u32(zip64 + 20)) {
      throw new Error(badZip);
    }
    count = u64(zip64 + 32);
    if (u64(zip64 + 24) !== count) throw new Error(badZip);
    size = u64(zip64 + 40);
    start = u64(zip64 + 48);
    end = zip64;
  } else if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== count) throw new Error(badZip);
  if (count > 250_000) throw new Error("导出包中的条目过多，请分批导入。");
  const limit = start + size;
  if (limit > end || count > size / 46) throw new Error(badZip);
  const checksums = new Uint32Array(count);
  let position = start;
  for (let index = 0; index < count; index++) {
    if (position + 46 > limit || u32(position) !== 0x02014b50) throw new Error(badZip);
    checksums[index] = u32(position + 16);
    position += 46 + u16(position + 28) + u16(position + 30) + u16(position + 32);
  }
  if (position > limit) throw new Error(badZip);
  return checksums;
}

async function idFor(post) {
  const input = new TextEncoder().encode(JSON.stringify([post.post, post.date, post.media]));
  const checksum = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return `import:${Array.from(checksum, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function sameBytes(left, right) {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

// 解包时同时核对长度和原始 CRC。媒体校验失败只跳过该文件，帖子索引校验失败则中止导入。
function extractEntries({ archive, checksums }, select, acceptSize, onCorrupted) {
  const declared = new Map();
  let index = 0;
  const invalid = "ZIP 条目大小不一致，请重新下载导出包。";
  const contents = unzipSync(archive, {
    filter: ({ name, compression, size, originalSize }) => {
      if (index === checksums.length) throw new Error(badZip);
      const checksum = checksums[index++];
      if (!select(name)) return false;
      if (declared.has(name)) throw new Error("同一 ZIP 包含多份同名条目，请重新导出。");
      if (!Number.isSafeInteger(originalSize) || originalSize < 0 || (compression === 0 && size !== originalSize))
        throw new Error(invalid);
      declared.set(name, { size: originalSize, checksum });
      return acceptSize(originalSize);
    },
  });
  if (index !== checksums.length) throw new Error(badZip);
  const verified = new Map();
  for (const [name, bytes] of Object.entries(contents)) {
    const { size, checksum } = declared.get(name);
    if (bytes.length !== size) throw new Error(invalid);
    if (crc32(bytes) === checksum) verified.set(name, { bytes, checksum });
    else onCorrupted();
  }
  return verified;
}

export async function importExports(files) {
  if (files.reduce((sum, file) => sum + file.size, 0) > compressedLimit) {
    throw new Error("本批 ZIP 超过 256 MiB，请缩小导出日期范围或使用 Windows 版。");
  }
  const archives = await Promise.all(
    files.map(async (file) => {
      const archive = new Uint8Array(await file.arrayBuffer());
      return { archive, checksums: entryChecksums(archive) };
    }),
  );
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
      () => {
        throw new Error("导出包的帖子索引校验失败，请重新下载。");
      },
    );
    for (const [name, { bytes }] of metadata) {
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
  const summary = { posts: 0, saved: 0, existing: 0, missing: 0, repaired: 0, corrupted: 0 };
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
      () => {
        summary.corrupted++;
      },
    );
    for (const [name, item] of contents) {
      const previous = extracted.get(name);
      extracted.set(name, previous === null || (previous && !sameBytes(previous.bytes, item.bytes)) ? null : item);
    }
  }

  for (const [id, post] of posts) {
    const files = post.media.flatMap((uri, index) => {
      if (!uri) return [];
      const path = `${post.prefix}/${uri}`;
      const item = post.prefix && extracted.has(path) ? extracted.get(path) : extracted.get(uri);
      if (!item) return [];
      const ext = extensionOf(uri);
      const type = imageTypes[ext] ?? videoTypes[ext];
      const position = index + 1;
      return [
        {
          position,
          kind: mediaKind(uri),
          name: `${String(position).padStart(2, "0")}${ext}`,
          blob: new Blob([item.bytes], { type }),
          zipCrc32: item.checksum,
        },
      ];
    });
    // 旧版保存的 Blob 没有校验信息。用重新导入的已校验素材比对，核对通过的文件保留 OCR。
    const incoming = new Map(files.map((file) => [file.position, file]));
    const matching = new Set();
    const before = files.length ? await readEntry(id) : undefined;
    for (const file of before?.media ?? []) {
      const fresh = incoming.get(file.position);
      if (file.zipCrc32 !== undefined || !fresh || file.blob.size !== fresh.blob.size) continue;
      const bytes = new Uint8Array(await file.blob.arrayBuffer());
      if (crc32(bytes) === fresh.zipCrc32) matching.add(file.position);
    }
    const entry = await updateEntry(id, (previous) => {
      let repaired = 0;
      const existing = (previous?.media ?? []).map((file) => {
        const fresh = incoming.get(file.position);
        if (!fresh || file.zipCrc32 !== undefined) return file;
        if (matching.has(file.position)) return { ...file, zipCrc32: fresh.zipCrc32 };
        repaired++;
        return fresh;
      });
      const media = mergeFiles(existing, files);
      const existed = previous?.media.length ?? 0;
      summary.saved += media.length - existed;
      summary.existing += existed - repaired;
      summary.repaired += repaired;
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
