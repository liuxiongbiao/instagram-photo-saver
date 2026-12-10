// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import { type Entry, openPromise, type ZipFile } from "yauzl";
import {
  canonicalPost,
  hasControlCharacters,
  localFile,
  mediaKind,
  recordObject,
  reportName,
  safeId,
  writeJson,
} from "./reports.ts";

interface ZipItem {
  zip: ZipFile;
  entry: Entry;
}

interface ExportPost {
  title: string;
  date?: string;
  post?: string;
  media: (string | undefined)[];
  prefix: string;
}

const metadataPattern =
  /(?:^|\/)(?:(?:your_instagram_activity\/)?(?:content|media)\/)?(?:posts(?:_\d+)?|reels(?:_\d+)?|igtv(?:_\d+)?)\.json$/i;
const metadataLimit = 16 * 1024 * 1024;

// 文件只能来自 ZIP 内部的相对路径。输出使用程序生成的文件名。
function relativeMedia(uri: unknown): string | undefined {
  if (typeof uri !== "string" || !mediaKind(uri) || /[:\\]/.test(uri) || hasControlCharacters(uri)) return;
  if (uri.split("/").some((part) => !part || part === ".." || part === ".")) return;
  return uri;
}

function parseDate(value: unknown): string | undefined {
  const seconds =
    typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  const date = new Date(seconds * 1000);
  if (seconds > 0 && Number.isFinite(date.valueOf())) return date.toISOString();
}

function parsePosts(value: unknown, prefix: string): ExportPost[] {
  const json = recordObject(value);
  const list = Array.isArray(value)
    ? value
    : (json?.ig_reels_media ?? json?.ig_posts ?? json?.posts ?? json?.reels);
  if (!Array.isArray(list)) return [];
  return list.flatMap((row): ExportPost[] => {
    const info = recordObject(row);
    if (!info) return [];
    const rows = (Array.isArray(info.media) ? info.media : [info]).map(recordObject);
    const media = rows.map((child) => relativeMedia(child?.uri));
    if (!media.some(Boolean) || media.length > 5000) return [];
    const first = rows[0];
    const title = [info.title, first?.title].find((part) => typeof part === "string" && part.trim());
    return [
      {
        title: typeof title === "string" ? title.slice(0, 1000) : "",
        date: parseDate(info.creation_timestamp) ?? parseDate(first?.creation_timestamp),
        post: canonicalPost(info.url ?? info.link ?? first?.url),
        media,
        prefix,
      },
    ];
  });
}

async function readMetadata(item: ZipItem): Promise<unknown> {
  const stream = await item.zip.openReadStreamPromise(item.entry);
  const chunks: Buffer[] = [];
  for await (const bytes of stream) chunks.push(Buffer.from(bytes));
  const bytes = Buffer.concat(chunks);
  if (crc32(bytes) !== item.entry.crc32) throw new Error("导出包中的 JSON 校验错误，请重新下载。");
  return JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
}

async function indexExports(zips: ZipFile[]) {
  const media = new Map<string, ZipItem | null>();
  const posts: ExportPost[] = [];
  let metadataBytes = 0;
  for (const zip of zips) {
    if (zip.entryCount > 250_000) throw new Error("导出包中的条目过多，请拆分后导入。");
    for await (const entry of zip.eachEntry()) {
      const matched = entry.fileName.match(metadataPattern);
      if (matched && entry.uncompressedSize > 0) {
        metadataBytes += entry.uncompressedSize;
        if (entry.uncompressedSize > metadataLimit || metadataBytes > 128 * 1024 * 1024) {
          throw new Error("导出包中的帖子索引过大，请按时间范围分批导出。");
        }
        const prefix = entry.fileName.slice(0, matched.index).replace(/\/$/, "");
        posts.push(...parsePosts(await readMetadata({ zip, entry }), prefix));
      }
      const uri = relativeMedia(entry.fileName);
      if (!uri) continue;
      const item = { zip, entry };
      const previous = media.get(uri);
      if (
        previous &&
        (previous.entry.crc32 !== entry.crc32 || previous.entry.uncompressedSize !== entry.uncompressedSize)
      ) {
        media.set(uri, null);
      } else if (previous !== null) {
        media.set(uri, item);
      }
    }
  }
  return { posts, media };
}

async function importMedia(item: ZipItem, temporary: string, destination: string): Promise<void> {
  if (item.entry.uncompressedSize > 2 * 1024 ** 3) throw new Error("该媒体超过单文件导入上限。");
  let checksum = 0;
  const verify = new Transform({
    transform(bytes: Buffer, _encoding, done) {
      checksum = crc32(bytes, checksum);
      done(null, bytes);
    },
    flush(done) {
      done(checksum === item.entry.crc32 ? undefined : new Error("媒体校验错误。"));
    },
  });
  try {
    await pipeline(
      await item.zip.openReadStreamPromise(item.entry),
      verify,
      createWriteStream(temporary, { flags: "wx" }),
    );
    await copyFile(temporary, destination, constants.COPYFILE_EXCL);
  } finally {
    await rm(temporary, { force: true });
  }
}

export interface ImportResult {
  posts: number;
  saved: number;
  existing: number;
  missing: number;
}

// 打开多卷 ZIP 后先建立索引。归档时每个文件单独校验，重复导入只补齐缺少的文件。
export async function importInstagramExport(paths: string[], output: string): Promise<ImportResult> {
  const zips: ZipFile[] = [];
  const summary = { posts: 0, saved: 0, existing: 0, missing: 0 };
  try {
    for (const path of paths)
      zips.push(await openPromise(path, { autoClose: false, lazyEntries: true, strictFileNames: true }));
    const { posts, media } = await indexExports(zips);
    if (!posts.length) throw new Error("没有找到帖子或 Reels 的 JSON 索引。请在账户中心选择 JSON 格式导出。");
    const visited = new Set<string>();
    for (const post of posts) {
      const id = safeId(JSON.stringify([post.post, post.date, post.media]));
      if (visited.has(id)) continue;
      visited.add(id);
      const folder = join(output, `post-${id}`);
      const filename = join(folder, reportName);
      await mkdir(folder, { recursive: true });
      const folderStats = await lstat(folder);
      if (!folderStats.isDirectory()) throw new Error("无法访问导入目录。");
      const saved = [];
      for (const [index, uri] of post.media.entries()) {
        const position = index + 1;
        if (!uri) {
          saved.push({ position, status: "unverified" });
          summary.missing++;
          continue;
        }
        const name = String(position).padStart(2, "0") + extname(uri).toLowerCase();
        const destination = join(folder, name);
        const kind = mediaKind(uri);
        const wrapped = post.prefix ? media.get(`${post.prefix}/${uri}`) : undefined;
        const item = wrapped === undefined ? media.get(uri) : wrapped;
        if (await localFile(destination)) {
          summary.existing++;
        } else if (item) {
          try {
            await importMedia(item, `${destination}.${randomUUID()}.importing`, destination);
            summary.saved++;
          } catch {
            summary.missing++;
            saved.push({
              position,
              kind,
              status: "failed",
              reason: "无法读取或保存该媒体，请检查 ZIP 和磁盘空间。",
            });
            continue;
          }
        } else {
          summary.missing++;
          saved.push({
            position,
            kind,
            status: "failed",
            reason: "导出包里缺少该媒体，请选择所有 ZIP 分卷后再导入。",
          });
          continue;
        }
        saved.push({ position, kind, status: "saved", filename: name });
      }
      await writeJson(filename, {
        schemaVersion: 3,
        source: "import",
        post: post.post,
        date: post.date,
        title: post.title,
        expectedTotal: post.media.length,
        items: saved,
      });
      summary.posts++;
    }
    return summary;
  } finally {
    for (const zip of zips) zip.close();
  }
}
