// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 给下载错误标注阶段与版本，并清理错误中可能出现的敏感链接。
// 下载流程各处使用这一组阶段名称，界面和保存记录可以用同样的词定位失败。
export type DownloadStage =
  | "启动浏览器"
  | "读取帖子"
  | "核对原帖"
  | "下载图片"
  | "下载视频"
  | "写入本地"
  | "保存记录";

// 给已知问题附上准确阶段。调用方接到普通异常时再补充默认阶段。
export class DownloadError extends Error {
  readonly stage: DownloadStage;

  constructor(stage: DownloadStage, message: string) {
    super(message);
    this.stage = stage;
  }
}

// 对外展示错误首行，并将其中的 HTTP 地址替换成占位文字，避免把 CDN 签名地址写入结果。
export function describeFailure(error: unknown, stage: DownloadStage) {
  const firstLine = error instanceof Error ? error.message.split(/\r?\n/, 1)[0] : "操作失败。";
  return {
    stage: error instanceof DownloadError ? error.stage : stage,
    reason: firstLine.replace(/https?:\/\/[^\s]+/gi, "链接"),
  };
}
