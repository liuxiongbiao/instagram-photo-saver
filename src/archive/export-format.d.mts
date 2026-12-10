// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 为桌面 TypeScript 入口声明浏览器可直接加载的导出格式模块。
export interface ExportPost {
  title: string;
  date?: string;
  post?: string;
  media: (string | undefined)[];
  prefix: string;
}

export const metadataPattern: RegExp;
export const imageTypes: Readonly<Record<string, string>>;
export const videoTypes: Readonly<Record<string, string>>;
export function extensionOf(filename: string): string;
export function mediaKind(filename: string): "image" | "video" | undefined;
export function recordObject(value: unknown): Record<string, unknown> | undefined;
export function hasControlCharacters(value: string): boolean;
export function relativeMedia(uri: unknown): string | undefined;
export function parsePosts(
  value: unknown,
  prefix: string,
  canonicalPost: (value: unknown) => string | undefined,
): ExportPost[];
export function canonicalPostUrl(value: unknown): string | undefined;
