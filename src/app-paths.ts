// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 集中定义应用名称和开发版、发布版各自的数据目录。
import { homedir } from "node:os";
import { join } from "node:path";

// 这个名称同时用于应用标识和发布版的数据目录。
export const productName = "Instagram Photo Saver";

// 按操作系统选择用户数据目录。开发版使用独立名称，隔离设置和浏览器会话。
export function applicationDataDirectory(development = false): string {
  const name = development ? `${productName} Dev` : productName;
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), name);
  }
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", name);
  return join(
    process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
    development ? "instagram-photo-saver-dev" : "instagram-photo-saver",
  );
}

// 在系统下载目录下为发布版创建专用子目录，调用方可以传入系统实际配置的路径。
export function defaultDownloadDirectory(downloads = join(homedir(), "Downloads")): string {
  return join(downloads, productName);
}
