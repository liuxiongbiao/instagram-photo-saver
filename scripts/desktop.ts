// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 提供桌面开发启动、类型检查和便携版打包入口。
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { productName } from "../src/app-paths.ts";
import {
  copyRuntimeDependencies,
  executableName,
  noticeFiles,
  releaseDirectory,
  stageWindowsRelease,
  windowsArchiveName,
  windowsDirectory,
} from "./distribution.ts";
import { desktopRuntime, installDesktopTypes, sha256 } from "./electron-runtime.ts";

// 从项目目录定位 TypeScript 编译器，并读取各构建命令共用的版本和许可信息。
const require = createRequire(import.meta.url);
const root = await realpath(fileURLToPath(new URL("..", import.meta.url)));
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
  name: string;
  version: string;
  author: string;
  license: string;
};

// 在临时目录准备 Electron 类型和 TypeScript 配置。传入输出目录时编译，否则仅检查类型。
async function compile(workspace: string, built?: string): Promise<void> {
  const types = join(workspace, "electron.d.cts");
  await installDesktopTypes(types);
  const config = join(workspace, "tsconfig.json");
  await writeFile(
    config,
    JSON.stringify({
      extends: join(root, built ? "tsconfig.build.json" : "tsconfig.json"),
      files: [types],
      compilerOptions: {
        typeRoots: [join(root, "node_modules", "@types")],
        ...(built && { outDir: built, noEmit: false }),
      },
    }),
  );
  execFileSync(process.execPath, [require.resolve("typescript/lib/tsc.js"), "-p", config], {
    cwd: root,
    stdio: "inherit",
    windowsHide: true,
  });
}

// 将编译后的 JavaScript、静态页面和桌面入口清单组装成 Electron 应用目录。
async function build(workspace: string, built: string): Promise<void> {
  await compile(workspace, built);
  for (const asset of ["index.html", "styles.css"]) {
    await copyFile(join(root, "src", "desktop", asset), join(built, "desktop", asset));
  }
  for (const module of ["export-format.mjs", "search-text.mjs"]) {
    await copyFile(join(root, "src", "archive", module), join(built, "archive", module));
  }
  const appManifest = {
    name: manifest.name,
    version: manifest.version,
    author: manifest.author,
    license: manifest.license,
    private: true,
    productName,
    type: "module",
    main: "desktop/main.js",
  };
  await writeFile(join(built, "package.json"), `${JSON.stringify(appManifest, null, 2)}\n`);
}

// 在临时目录组装 Windows 便携版。完成归档和检查后，再把 ZIP 与校验文件复制到发布目录。
async function makePackage(workspace: string, built: string): Promise<void> {
  const runtime = await desktopRuntime();
  await build(workspace, built);
  const distribution = join(workspace, windowsDirectory);
  await stageWindowsRelease({ project: root, runtime, built, destination: distribution });
  const name = windowsArchiveName(manifest.version);
  const archive = join(workspace, name);
  // 将可执行文件与所需文件放在同一个顶层文件夹，用户可整目录解压。
  execFileSync("tar.exe", ["-acf", archive, "-C", workspace, windowsDirectory], {
    stdio: "inherit",
    windowsHide: true,
  });

  // 用 ZIP 条目核对可执行文件、许可和署名，并检查是否意外包含本地数据。
  const entries = execFileSync("tar.exe", ["-tf", archive], { encoding: "utf8", windowsHide: true }).split(
    /\r?\n/,
  );
  for (const item of [...noticeFiles, executableName]) {
    if (!entries.includes(`${windowsDirectory}/${item}`)) throw new Error(`发行包缺少 ${item}`);
  }
  if (
    entries.some((entry) =>
      /(?:^|\/)(?:downloads|\.instagram-browser|\.npm-cache|\.archive-sha256)(?:\/|$)/i.test(entry),
    )
  ) {
    throw new Error("发行包包含不应分发的目录或缓存。");
  }
  const release = releaseDirectory();
  await mkdir(release, { recursive: true });
  const destination = join(release, name);
  const digest = await sha256(archive);
  await copyFile(archive, destination);
  await writeFile(`${destination}.sha256`, `${digest}  ${name}\n`);
  console.log(`Windows 发布包 ${destination}`);
}

// 清理前核对解析后的绝对路径，避免递归删除跑到预期的临时目录之外。
async function removeWorkspace(workspace: string, parent: string): Promise<void> {
  const actual = await realpath(workspace);
  if (actual !== workspace || dirname(actual) !== parent) throw new Error("无法确认构建临时目录的位置。");
  await rm(actual, { recursive: true, maxRetries: 3 });
}

// 根据 npm 脚本参数选择类型检查、开发构建、启动或打包。
async function main(): Promise<void> {
  const action = process.argv[2];
  if (action !== "typecheck" && action !== "build" && action !== "package" && action !== "start") {
    throw new Error("用法：node scripts/desktop.ts <typecheck|build|start|package>");
  }

  const parent = await realpath(tmpdir());
  const workspace = await mkdtemp(join(parent, "instagram-photo-build-"));
  const built = join(workspace, "app");
  // 每次运行使用单独的工作目录。显式执行 build 时保留产物供调试，其余命令结束后清理。
  let keepBuild = false;
  try {
    if (action === "typecheck") await compile(workspace);
    else if (action === "package") await makePackage(workspace, built);
    else {
      await build(workspace, built);
      await copyRuntimeDependencies(root, built);
      if (action === "build") {
        console.log(`开发构建 ${built}`);
        keepBuild = true;
      } else {
        const runtime = await desktopRuntime();
        const result = spawnSync(
          join(runtime, "electron.exe"),
          [built, "--ins-development", ...process.argv.slice(3)],
          {
            stdio: "inherit",
          },
        );
        if (result.error) throw result.error;
        process.exitCode = result.status ?? 1;
      }
    }
  } finally {
    if (!keepBuild) await removeWorkspace(workspace, parent);
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
