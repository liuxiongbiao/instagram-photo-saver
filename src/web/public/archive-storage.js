// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 保存当前浏览器的历史记录、媒体 Blob、标签和识别文字。
let opening;

function database() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("ins-web-library", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("posts", { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

async function read(operation) {
  const db = await database();
  const request = operation(db.transaction("posts").objectStore("posts"));
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export const readEntry = (id) => read((store) => store.get(id));
export const listEntries = () => read((store) => store.getAll());

// 读改写放在同一个事务里，重试补齐时保留已写入的标签和 OCR 结果。
export async function updateEntry(id, change) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const txn = db.transaction("posts", "readwrite");
    const store = txn.objectStore("posts");
    const request = store.get(id);
    let result;
    let failure;
    request.onsuccess = () => {
      try {
        result = change(request.result);
        if (result) store.put(result);
      } catch (error) {
        failure = error;
        txn.abort();
      }
    };
    txn.oncomplete = () => resolve(result);
    txn.onabort = () => reject(failure ?? txn.error);
  });
}

export async function removeEntry(id) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const txn = db.transaction("posts", "readwrite");
    txn.objectStore("posts").delete(id);
    txn.oncomplete = () => resolve();
    txn.onabort = () => reject(txn.error);
  });
}

export function mergeFiles(existing, incoming) {
  const byPosition = new Map(existing.map((file) => [file.position, file]));
  for (const file of incoming) if (!byPosition.has(file.position)) byPosition.set(file.position, file);
  return [...byPosition.values()].sort((a, b) => a.position - b.position);
}

export function dateInBrowser(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
