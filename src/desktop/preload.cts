// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 通过 Electron 隔离环境向页面暴露约定好的 IPC 操作。
import type { DesktopApi, DesktopUpdate } from "./protocol.ts";

// 预加载脚本在 Electron 的隔离环境中运行，编译为 CommonJS 文件 preload.cjs。
const { contextBridge, ipcRenderer } = require("electron") as typeof import("electron");

// 将少量操作映射到主进程指定的 IPC 通道，界面通过这些方法发起请求。
const api: DesktopApi = {
  settings: () => ipcRenderer.invoke("desktop:settings"),
  chooseDirectory: () => ipcRenderer.invoke("desktop:choose-directory"),
  start: (link, fresh) => ipcRenderer.invoke("desktop:start", link, fresh),
  retry: (index) => ipcRenderer.invoke("desktop:retry", index),
  resume: () => ipcRenderer.invoke("desktop:resume"),
  cancel: () => ipcRenderer.invoke("desktop:cancel"),
  skip: () => ipcRenderer.invoke("desktop:skip"),
  // 文件夹路径由主进程根据条目索引查找。
  openFolder: (index) => ipcRenderer.invoke("desktop:open-folder", index),
  archiveList: () => ipcRenderer.invoke("archive:list"),
  archivePending: () => ipcRenderer.invoke("archive:pending"),
  archiveContinue: () => ipcRenderer.invoke("archive:continue"),
  archiveImport: () => ipcRenderer.invoke("archive:import"),
  archiveAddFolder: () => ipcRenderer.invoke("archive:add-folder"),
  archiveTags: (id, tags) => ipcRenderer.invoke("archive:tags", id, tags),
  archiveRetry: (id) => ipcRenderer.invoke("archive:retry", id),
  archiveOpen: (id, position) => ipcRenderer.invoke("archive:open", id, position),
  archivePreview: (id, position) => ipcRenderer.invoke("archive:preview", id, position),
  archiveOcr: (id) => ipcRenderer.invoke("archive:ocr", id),
  archiveCancelOcr: () => ipcRenderer.invoke("archive:cancel-ocr"),
  // 转发任务数据，并返回取消订阅的函数。
  subscribe(listener) {
    const forward = (_event: Electron.IpcRendererEvent, update: DesktopUpdate) => listener(update);
    ipcRenderer.on("desktop:update", forward);
    return () => {
      ipcRenderer.removeListener("desktop:update", forward);
    };
  },
};

// 将接口暴露成界面可调用的 window.photoSaver。
contextBridge.exposeInMainWorld("photoSaver", api);
