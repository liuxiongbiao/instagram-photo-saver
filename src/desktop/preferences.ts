// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 持久化桌面选择的保存目录并恢复有效设置。
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

// 读取上次的保存目录。文件缺失、JSON 损坏或路径无效时使用默认值。
export async function readDirectoryPreference(filename: string, fallback: string): Promise<string> {
  try {
    const data = JSON.parse(await readFile(filename, "utf8")) as { outputDirectory?: unknown } | null;
    const directory = data?.outputDirectory;
    return typeof directory === "string" && isAbsolute(directory) ? directory : fallback;
  } catch {
    return fallback;
  }
}

// 先将设置写入带唯一名称的临时文件，再替换正式文件，降低写到一半损坏设置的风险。
export async function saveDirectoryPreference(filename: string, outputDirectory: string): Promise<void> {
  if (!isAbsolute(outputDirectory)) throw new Error("请选择有效的保存目录。");
  await mkdir(dirname(filename), { recursive: true });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ outputDirectory }), { flag: "wx" });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
