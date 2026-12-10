// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 创建 Electron 窗口，连接 IPC、下载队列和系统文件操作。
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IpcMainInvokeEvent } from "electron";
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import { applicationDataDirectory, defaultDownloadDirectory, productName } from "../app-paths.ts";
import { createArchive, findPrevious } from "../archive/catalog.ts";
import { importInstagramExport } from "../archive/import.ts";
import { imageTypes, localFile } from "../archive/reports.ts";
import { runBrowserDownload } from "../browser.ts";
import { parsePostLink } from "../media.ts";
import { readDirectoryPreference, saveDirectoryPreference } from "./preferences.ts";
import { createDownloadQueue } from "./queue.ts";

// Electron 主进程负责启动窗口和下载任务，并提供文件系统等本机操作。
async function start(): Promise<void> {
  app.setName(productName);
  // 在创建窗口和请求单实例锁之前确定用户数据目录，区分开发版、发布版和显式指定的目录。
  const development = !app.isPackaged && app.commandLine.hasSwitch("ins-development");
  const specifiedData = app.commandLine.getSwitchValue("user-data-dir");
  const settingsDirectory = specifiedData ? resolve(specifiedData) : applicationDataDirectory(development);
  mkdirSync(settingsDirectory, { recursive: true });
  app.setPath("userData", settingsDirectory);

  // 同一个应用数据目录只保留一个运行实例。
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  // 从应用数据目录读取上次选择的保存位置，并为下载浏览器指定独立配置目录。
  const rendererFile = new URL("./index.html", import.meta.url);
  const preferences = join(settingsDirectory, "preferences.json");
  const profile = join(settingsDirectory, "browser");
  const defaultDirectory = development
    ? join(settingsDirectory, "photos")
    : defaultDownloadDirectory(app.getPath("downloads"));
  let directory = await readDirectoryPreference(preferences, defaultDirectory);
  const archive = createArchive(settingsDirectory, [defaultDirectory, directory]);
  let importing = false;
  let ocr: { abort: AbortController; pending: ReturnType<typeof archive.recognize> } | undefined;
  let window: BrowserWindow | undefined;
  let quitting = false;
  let closeRequested = false;

  // 主进程按顺序处理帖子，窗口收取每条的进度、登录提示或结果。
  const queue = createDownloadQueue(
    (post, output, options) =>
      runBrowserDownload(profile, post, output, { ...options, version: app.getVersion() }),
    (update) => {
      if (window && !window.webContents.isDestroyed()) window.webContents.send("desktop:update", update);
    },
    { previous: findPrevious, remember: archive.remember },
  );

  // 处理进程间通信（IPC）前，确认请求来自这个窗口中加载的本地页面主框架。
  function trust(event: IpcMainInvokeEvent): BrowserWindow {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      event.senderFrame?.url !== rendererFile.href
    ) {
      throw new Error("无法确认窗口来源。");
    }
    return window;
  }

  // 目录相关接口读取当前设置，或通过系统对话框选取并记住新位置。
  ipcMain.handle("desktop:settings", (event) => {
    trust(event);
    return { directory, version: app.getVersion() };
  });
  ipcMain.handle("desktop:choose-directory", async (event) => {
    const owner = trust(event);
    const selection = await dialog.showOpenDialog(owner, {
      title: "选择照片保存目录",
      defaultPath: directory,
      properties: ["openDirectory", "createDirectory"],
    });
    const chosen = selection.filePaths[0];
    if (selection.canceled || !chosen) return null;
    await archive.addRoot(directory, chosen);
    await saveDirectoryPreference(preferences, chosen);
    directory = chosen;
    return directory;
  });
  // 提交一条或多条链接。校验由队列和单帖任务负责，选择的目录一并传入。
  ipcMain.handle("desktop:start", (event, link: unknown, fresh: unknown) => {
    trust(event);
    if (typeof link !== "string") throw new Error("请输入 Instagram 图片帖链接。");
    return queue.start(link, directory, fresh === true);
  });
  // 窗口只指定队列索引。原帖地址、原目录和重试依据由主进程保留。
  ipcMain.handle("desktop:retry", (event, index: unknown) => {
    trust(event);
    return typeof index === "number" && Number.isSafeInteger(index) && queue.retry(index);
  });
  // 继续、取消和跳过都由队列转发给当前正在运行的任务。
  ipcMain.handle("desktop:resume", (event) => {
    trust(event);
    queue.resume();
  });
  ipcMain.handle("desktop:cancel", (event) => {
    trust(event);
    queue.cancel();
  });
  ipcMain.handle("desktop:skip", (event) => {
    trust(event);
    queue.skip();
  });
  // 打开主进程记录的结果目录，路径由实际下载结果决定。
  ipcMain.handle("desktop:open-folder", async (event, index: unknown) => {
    trust(event);
    const savedDirectory =
      typeof index === "number" && Number.isSafeInteger(index) ? queue.resultDirectory(index) : undefined;
    if (!savedDirectory) throw new Error("当前没有可打开的结果目录。");
    const error = await shell.openPath(savedDirectory);
    if (error) throw new Error(error);
  });

  // 素材库操作通过主进程解析本地 ID，窗口不传任意文件路径。
  ipcMain.handle("archive:list", (event) => {
    trust(event);
    return archive.list();
  });
  ipcMain.handle("archive:pending", async (event) => {
    trust(event);
    return (await archive.pending())?.links.length ?? 0;
  });
  ipcMain.handle("archive:continue", async (event) => {
    trust(event);
    const saved = await archive.pending();
    return saved ? queue.start(saved.links.join("\n"), saved.directory, false, true) : false;
  });
  ipcMain.handle("archive:add-folder", async (event) => {
    const owner = trust(event);
    const selected = await dialog.showOpenDialog(owner, {
      title: "选择含帖子子目录的归档目录",
      properties: ["openDirectory"],
    });
    const root = selected.filePaths[0];
    if (!root) return false;
    await archive.addRoot(root);
    return true;
  });
  ipcMain.handle("archive:import", async (event) => {
    const owner = trust(event);
    if (importing) return null;
    importing = true;
    try {
      const selected = await dialog.showOpenDialog(owner, {
        title: "选择 Instagram 的 JSON 导出 ZIP",
        filters: [{ name: "ZIP 导出包", extensions: ["zip"] }],
        properties: ["openFile", "multiSelections"],
      });
      return selected.canceled ? null : await importInstagramExport(selected.filePaths, archive.imports);
    } finally {
      importing = false;
    }
  });
  ipcMain.handle("archive:tags", (event, id: unknown, tags: unknown) => {
    trust(event);
    if (typeof id !== "string" || typeof tags !== "string") throw new Error("标签内容无效。");
    return archive.setTags(id, tags);
  });
  ipcMain.handle("archive:retry", async (event, id: unknown) => {
    trust(event);
    const record = typeof id === "string" ? await archive.get(id) : undefined;
    if (!record?.post || record.source !== "download") return false;
    return queue.retryRecord(parsePostLink(record.post), dirname(record.folder), record.session);
  });
  ipcMain.handle("archive:open", async (event, id: unknown, position: unknown) => {
    trust(event);
    const record = typeof id === "string" ? await archive.get(id) : undefined;
    const item = record?.session.items.find((candidate) => candidate.position === position);
    const path = position === undefined ? record?.folder : item?.status === "saved" ? item.filename : undefined;
    if (!path) throw new Error("素材已经移走，请刷新列表。");
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  });
  ipcMain.handle("archive:preview", async (event, id: unknown, position: unknown) => {
    trust(event);
    const record = typeof id === "string" ? await archive.get(id) : undefined;
    const item = record?.session.items.find((candidate) => candidate.position === position);
    if (item?.status !== "saved" || item.kind !== "image") return null;
    const type = imageTypes[extname(item.filename).toLowerCase()];
    const info = await localFile(item.filename);
    if (!type || !info || info.size > 12 * 1024 * 1024) return null;
    return `data:${type};base64,${(await readFile(item.filename)).toString("base64")}`;
  });
  // 识别只接受素材库的本地 ID。关闭程序或点击取消时，终止正在运行的 OCR 线程。
  ipcMain.handle("archive:ocr", async (event, id: unknown) => {
    trust(event);
    if (typeof id !== "string") throw new Error("素材记录无效。");
    if (ocr) throw new Error("已有图片正在离线识别，请等待完成。");
    const abort = new AbortController();
    const pending = archive.recognize(id, abort.signal);
    ocr = { abort, pending };
    try {
      return await pending;
    } catch (error) {
      if (abort.signal.aborted) return null;
      throw error;
    } finally {
      ocr = undefined;
    }
  });
  ipcMain.handle("archive:cancel-ocr", (event) => {
    trust(event);
    ocr?.abort.abort();
  });

  // 重复启动时把现有窗口带回前台。
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on("window-all-closed", () => app.quit());
  // 第一次收到退出请求时先等待下载任务收尾，然后才允许应用退出。
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    if (closeRequested) return;
    closeRequested = true;
    ocr?.abort.abort();
    void Promise.allSettled([queue.close(), ocr?.pending]).then(() => {
      quitting = true;
      app.quit();
    });
  });

  // Electron 准备就绪后创建窗口。界面在沙箱里运行，通过预加载脚本使用有限的主进程接口。
  await app.whenReady();
  Menu.setApplicationMenu(null);
  const mainWindow = new BrowserWindow({
    title: development ? "Instagram 照片保存器（开发版）" : "Instagram 照片保存器",
    width: 680,
    height: 560,
    minWidth: 495,
    minHeight: 400,
    useContentSize: true,
    show: false,
    backgroundColor: "#e7ede8",
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window = mainWindow;
  if (development) mainWindow.on("page-title-updated", (event) => event.preventDefault());
  // 桌面窗口只加载本地界面，访问 Instagram 的工作交给单独启动的 Chrome 或 Edge。
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("closed", () => {
    window = undefined;
  });
  await mainWindow.loadFile(fileURLToPath(rendererFile));
}

// 启动失败时用系统对话框显示错误，再关闭应用。
void start().catch((error: unknown) => {
  dialog.showErrorBox(productName, error instanceof Error ? error.message : "应用启动失败。");
  app.quit();
});
