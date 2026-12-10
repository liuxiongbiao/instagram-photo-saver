// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { DownloadItem, DownloadSession } from "../downloader.ts";
import { summarize } from "../downloader.ts";
import { parsePostLink } from "../media.ts";

export const reportName = "download-report.json";
export const imageTypes: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".apng": "image/apng",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
};
const videoExtensions = new Set([".mp4", ".m4v", ".mov", ".webm"]);

export interface MediaRecord {
  id: string;
  folder: string;
  source: "download" | "import";
  post?: string;
  title: string;
  date: string;
  session: DownloadSession;
}

// 记录中的文件名来自外部资料，只接受帖子目录内的单个媒体文件名。
export function mediaKind(filename: string): "image" | "video" | undefined {
  const extension = extname(filename).toLowerCase();
  if (Object.hasOwn(imageTypes, extension)) return "image";
  return videoExtensions.has(extension) ? "video" : undefined;
}

export function recordObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => character.charCodeAt(0) < 32);
}

export function localFile(filename: string) {
  return lstat(filename).then(
    (stats) => (stats.isFile() ? stats : undefined),
    () => undefined,
  );
}

export function canonicalPost(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    return parsePostLink(value).url;
  } catch {
    return;
  }
}

export function safeId(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function writeJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function position(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 5000;
}

// 每次打开历史重新核对磁盘。外部文件、符号链接和已经搬走的媒体不会被当成下载成功。
async function readItem(folder: string, value: unknown): Promise<DownloadItem | undefined> {
  const entry = recordObject(value);
  if (!entry || !position(entry.position)) return;
  const index = entry.position;
  const kind = entry.kind;
  if (kind !== "image" && kind !== "video") return { position: index, status: "unverified" };
  if (entry.status === "failed") {
    return {
      position: index,
      kind,
      status: "failed",
      stage: "读取帖子",
      reason:
        typeof entry.reason === "string"
          ? entry.reason.slice(0, 400).replace(/https?:\/\/[^\s]+/gi, "链接")
          : "上次未完成。",
    };
  }
  const name = entry.filename;
  if (entry.status !== "saved") return { position: index, status: "unverified" };
  if (
    typeof name === "string" &&
    name === basename(name) &&
    !/[\\/:]/.test(name) &&
    !hasControlCharacters(name) &&
    mediaKind(name) === kind
  ) {
    const filename = join(folder, name);
    if (await localFile(filename)) return { position: index, kind, status: "saved", filename };
  }
  return { position: index, kind, status: "failed", stage: "写入本地", reason: "本地文件已移走或无法访问。" };
}

function safeSnapshot(value: unknown, post?: string): DownloadSession["snapshot"] {
  const data = recordObject(value);
  if (!data || !post || data.shortcode !== parsePostLink(post).shortcode || !Array.isArray(data.positions)) return;
  const positions: NonNullable<DownloadSession["snapshot"]>["positions"] = [];
  const seen = new Set<number>();
  for (const item of data.positions) {
    const entry = recordObject(item);
    if (!entry || !position(entry.position) || seen.has(entry.position) || typeof entry.identity !== "string")
      return;
    if (!/^(?:[a-f0-9]{64}|image|video)$/.test(entry.identity)) return;
    seen.add(entry.position);
    const kind = entry.kind === "image" || entry.kind === "video" ? entry.kind : undefined;
    positions.push({ position: entry.position, identity: entry.identity, kind });
  }
  const photoDate = data.photoDate;
  return {
    shortcode: parsePostLink(post).shortcode,
    photoDate:
      photoDate === null || (typeof photoDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(photoDate))
        ? photoDate
        : undefined,
    positions,
  };
}

// 旧版记录可以浏览。能恢复的记录还需带有下载时生成的媒体指纹。
export async function readRecord(folder: string): Promise<MediaRecord | undefined> {
  try {
    if (!(await lstat(folder)).isDirectory()) return;
    const filename = join(folder, reportName);
    const info = await localFile(filename);
    if (!info || info.size > 8 * 1024 * 1024) return;
    const data = recordObject(JSON.parse(await readFile(filename, "utf8")));
    if (!data || !Array.isArray(data.items) || data.items.length > 5000) return;
    const source = data.source === "import" ? "import" : "download";
    const post = canonicalPost(data.post);
    if (source === "download" && !post) return;
    const parsed = await Promise.all(data.items.map((item) => readItem(folder, item)));
    const items = parsed
      .filter((item): item is DownloadItem => Boolean(item))
      .sort((a, b) => a.position - b.position);
    if (items.some((item, index) => item.position !== index + 1)) return;
    const savedDate = typeof data.date === "string" ? Date.parse(data.date) : NaN;
    const date = new Date(Number.isFinite(savedDate) ? savedDate : info.birthtimeMs).toISOString();
    return {
      id: safeId(folder),
      folder,
      source,
      post,
      date,
      title:
        typeof data.title === "string" && data.title.trim()
          ? data.title.trim().slice(0, 1000)
          : post
            ? parsePostLink(post).shortcode
            : basename(folder),
      session: {
        directory: folder,
        items,
        ...summarize(items),
        expectedTotal: position(data.expectedTotal) ? data.expectedTotal : undefined,
        incomplete: typeof data.incomplete === "string" ? data.incomplete.slice(0, 400) : undefined,
        snapshot: safeSnapshot(data.snapshot, post),
      },
    };
  } catch {
    return;
  }
}

// 把中断前的待确认位置纳入补存，但只能补指纹明确且仍能在原帖核对的位置。
export function resumableSession(session: DownloadSession): DownloadSession | undefined {
  const positions = new Map(
    session.snapshot?.positions
      .filter((item) => item.identity.length === 64)
      .map((item) => [item.position, item.kind]),
  );
  const items = session.items.map(
    (item): DownloadItem =>
      item.status === "unverified" && positions.has(item.position)
        ? {
            position: item.position,
            status: "failed",
            kind: positions.get(item.position) ?? "image",
            stage: "读取帖子",
            reason: "上次未处理。",
          }
        : item,
  );
  const summary = summarize(items);
  if (!summary.failures.length || summary.failures.some((item) => !positions.has(item.position))) return;
  return { ...session, items, ...summary };
}
