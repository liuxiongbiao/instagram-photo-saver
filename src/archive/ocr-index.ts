// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 维护桌面素材的文字索引，核对文件版本并保存识别结果。
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { DownloadItem } from "../downloader.ts";
import { localOcrRunner, type OcrRunner, OcrUnavailable } from "./ocr-engine.ts";
import { localFile, type MediaRecord, recordObject, writeJson } from "./reports.ts";

export interface OcrSummary {
  recognized: number;
  blank: number;
  cached: number;
  failed: number;
}

const imageLimit = 24 * 1024 * 1024;

function stamp(position: number, name: string, info: Stats) {
  return { position, name, size: info.size, modified: info.mtimeMs, changed: info.ctimeMs };
}

function matches(item: Record<string, unknown>, current: ReturnType<typeof stamp>): boolean {
  return Object.entries(current).every(([key, value]) => item[key] === value);
}

function fileIdentity(info: Stats): string {
  return `${info.dev}:${info.ino}`;
}

function contentHash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function imageFiles(record: MediaRecord) {
  return record.session.items.filter(
    (item): item is Extract<DownloadItem, { status: "saved" }> => item.status === "saved" && item.kind === "image",
  );
}

// 索引保存在应用数据目录。图片被移走或替换时，旧文字在下一次刷新后不再参与搜索。
export function createOcrIndex(settings: string, runOcr: OcrRunner = localOcrRunner()) {
  function indexDirectory(record: MediaRecord): string {
    if (!/^[a-f0-9]{64}$/.test(record.id)) throw new Error("素材记录无效。");
    return join(settings, "ocr-index", record.id);
  }

  async function readCell(path: string): Promise<Record<string, unknown> | undefined> {
    try {
      const info = await localFile(path);
      if (info && info.size <= 128 * 1024) return recordObject(JSON.parse(await readFile(path, "utf8")));
    } catch {
      // 单个索引损坏不影响其余图片，下一次识别会重新生成。
    }
  }

  async function texts(record: MediaRecord): Promise<Map<number, string>> {
    const directory = indexDirectory(record);
    const storedFiles = new Set(await readdir(directory).catch(() => []));
    const index = new Map<number, string>();
    for (const file of imageFiles(record)) {
      const name = `${file.position}.json`;
      if (!storedFiles.has(name)) continue;
      const path = join(directory, name);
      const stored = await readCell(path);
      if (typeof stored?.text !== "string") continue;
      const stats = await localFile(file.filename);
      if (!stats?.size || stats.size > imageLimit) continue;
      const current = stamp(file.position, basename(file.filename), stats);
      const identity = fileIdentity(stats);
      const verified =
        stored.schemaVersion === 2 && typeof stored.digest === "string" && /^[a-f0-9]{64}$/.test(stored.digest);
      if (verified && matches(stored, current) && stored.identity === identity) {
        index.set(file.position, stored.text);
        continue;
      }
      if (verified) {
        if (stored.position !== current.position || stored.name !== current.name || stored.size !== current.size)
          continue;
      } else if (stored.schemaVersion !== 1 || !matches(stored, current)) continue;

      // 已搬迁或复制的图片可能有新的文件时间。只有字节一致才复用文字，并迁移可核对的旧索引。
      const bytes = await readFile(file.filename).catch(() => undefined);
      if (bytes?.length !== current.size) continue;
      const latest = await localFile(file.filename);
      if (
        !latest ||
        !matches(current, stamp(file.position, current.name, latest)) ||
        fileIdentity(latest) !== identity
      )
        continue;
      const digest = contentHash(bytes);
      if (verified && digest !== stored.digest) continue;
      index.set(file.position, stored.text);
      await writeJson(path, { schemaVersion: 2, ...current, identity, digest, text: stored.text }).catch(
        () => undefined,
      );
    }
    return index;
  }

  return {
    texts,
    async recognize(record: MediaRecord, signal?: AbortSignal): Promise<OcrSummary> {
      const cells = await texts(record);
      const files = imageFiles(record).filter((file) => !cells.has(file.position));
      const summary = { recognized: 0, blank: 0, cached: cells.size, failed: 0 };
      if (!files.length) return summary;
      const output = indexDirectory(record);

      await runOcr(async (recognize) => {
        for (const file of files) {
          signal?.throwIfAborted();
          const info = await localFile(file.filename);
          if (!info?.size || info.size > imageLimit) {
            summary.failed++;
            continue;
          }
          const current = stamp(file.position, basename(file.filename), info);
          const identity = fileIdentity(info);
          let text: string;
          let digest: string;
          try {
            const bytes = await readFile(file.filename, { signal });
            if (bytes.length !== info.size) {
              summary.failed++;
              continue;
            }
            digest = contentHash(bytes);
            text = (await recognize(bytes)).trim().slice(0, 16_000);
          } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof OcrUnavailable) throw error;
            summary.failed++;
            continue;
          }
          signal?.throwIfAborted();
          const latest = await localFile(file.filename);
          if (
            !latest ||
            !matches(current, stamp(file.position, current.name, latest)) ||
            fileIdentity(latest) !== identity
          ) {
            summary.failed++;
            continue;
          }
          if (text) summary.recognized++;
          else summary.blank++;
          // 每张图单独写入，关闭应用仍可查到已完成的文字。
          await writeJson(join(output, `${file.position}.json`), {
            schemaVersion: 2,
            ...current,
            identity,
            digest,
            text,
          });
        }
      }, signal);
      return summary;
    },
  };
}
