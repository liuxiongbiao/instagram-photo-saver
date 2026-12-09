// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

import { copyFile, cp, mkdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

// 定义便携版目录布局和要随发行版附带的项目许可文件。
export const executableName = "Instagram Photo Saver.exe";
export const windowsDirectory = "Instagram-Photo-Saver-win32-x64";
export const noticeFiles = ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES"] as const;

// 拼出打包脚本和发布包测试共用的带版本号文件名。
export function windowsArchiveName(version: string): string {
  return `Instagram-Photo-Saver-v${version}-windows-x64.zip`;
}

// 本地默认输出到系统临时目录，GitHub Actions 可用环境变量指定上传目录。
export function releaseDirectory(): string {
  return resolve(process.env.INS_RELEASE_DIR || join(tmpdir(), "instagram-photo-saver", "releases"));
}

// 开发构建和发布包都在源码目录之外运行，因此将下载所需的 Playwright 依赖一并复制。
export async function copyPlaywright(project: string, appDirectory: string): Promise<void> {
  const dependencies = join(appDirectory, "node_modules");
  await mkdir(dependencies, { recursive: true });
  await cp(join(project, "node_modules", "playwright-core"), join(dependencies, "playwright-core"), {
    recursive: true,
  });
}

// 根据指定的运行时和编译结果组装便携版，项目源码和用户数据均不参与复制。
export async function stageWindowsRelease({
  project,
  runtime,
  built,
  destination,
}: {
  project: string;
  runtime: string;
  built: string;
  destination: string;
}): Promise<void> {
  // 复制 Electron 文件时跳过上游示例应用、缓存标记及将单独命名的 Electron 许可证。
  await cp(runtime, destination, {
    recursive: true,
    filter(source) {
      const item = relative(runtime, source);
      return item !== "LICENSE" && item !== ".archive-sha256" && item !== join("resources", "default_app.asar");
    },
  });

  // 安装项目应用入口和依赖，保留 Electron 与项目各自的许可文件。
  await rename(join(destination, "electron.exe"), join(destination, executableName));
  await copyFile(join(runtime, "LICENSE"), join(destination, "LICENSE.electron.txt"));
  const appDirectory = join(destination, "resources", "app");
  await cp(built, appDirectory, { recursive: true });
  await copyPlaywright(project, appDirectory);
  for (const notice of noticeFiles) {
    await copyFile(join(project, notice), join(destination, notice));
  }
}
