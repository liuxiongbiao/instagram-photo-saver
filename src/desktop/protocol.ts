// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 约定 Electron 主进程、预加载层和页面之间的接口与消息类型。
import type { ArchiveOverview } from "../archive/catalog.ts";
import type { ImportResult } from "../archive/import.ts";
import type { OcrSummary } from "../archive/ocr-index.ts";
import type { DownloadStage } from "../diagnostics.ts";
import type { DownloadProgress, DownloadResult } from "../downloader.ts";

// phase 指明任务阶段，每个阶段只包含界面在当时需要的数据。
export type JobUpdate =
  | { phase: "reading"; retrying?: boolean }
  | { phase: "access" }
  | { phase: "saving"; progress: DownloadProgress }
  | { phase: "cancelling" }
  | { phase: "cancelled"; result?: DownloadResult }
  | { phase: "result"; result: DownloadResult }
  | { phase: "error"; stage: DownloadStage | "链接校验"; message: string; result?: DownloadResult };

// submission 建立列表，entry 定位单条变化，retrying 和 idle 控制界面是否允许再次提交。
// 图片进度变化时仅传当前条目的更新，其他条目的结果保留在窗口中。
export type DesktopUpdate =
  | { phase: "submission"; labels: string[] }
  | { phase: "entry"; index: number; update: JobUpdate }
  | { phase: "retrying"; index: number }
  | { phase: "idle" };

// 约定预加载脚本提供的方法和返回值，供界面代码和测试共用。
export interface DesktopApi {
  settings(): Promise<{ directory: string; version: string }>;
  chooseDirectory(): Promise<string | null>;
  start(links: string, fresh?: boolean): Promise<boolean>;
  retry(index: number): Promise<boolean>;
  resume(): Promise<void>;
  cancel(): Promise<void>;
  skip(): Promise<void>;
  openFolder(index: number): Promise<void>;
  archiveList(): Promise<ArchiveOverview>;
  archivePending(): Promise<number>;
  archiveContinue(): Promise<boolean>;
  archiveImport(): Promise<ImportResult | null>;
  archiveAddFolder(): Promise<boolean>;
  archiveTags(id: string, tags: string): Promise<void>;
  archiveRetry(id: string): Promise<boolean>;
  archiveOpen(id: string, position?: number): Promise<void>;
  archivePreview(id: string, position: number): Promise<string | null>;
  archiveOcr(id: string): Promise<OcrSummary | null>;
  archiveCancelOcr(): Promise<void>;
  subscribe(listener: (update: DesktopUpdate) => void): () => void;
}

// 给 window.photoSaver 加上 TypeScript 类型，方便编辑器提示和编译检查。
declare global {
  interface Window {
    photoSaver: DesktopApi;
  }
}
