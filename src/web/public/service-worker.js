// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 仅缓存网页和 OCR 程序资源，断网后仍可打开素材库并识别本地图片。
const cacheName = "ins-web-shell-v4";
const shell = [
  "/",
  "/app.js",
  "/library.js",
  "/archive-storage.js",
  "/offline-import.js",
  "/offline-ocr.js",
  "/ocr-worker.js",
  "/archive-format.js",
  "/search-text.js",
  "/styles.css",
  "/vendor/fflate.js",
];
const models = [
  "/vendor/ocr/tesseract.js",
  "/vendor/ocr/worker.js",
  "/vendor/ocr/core.js",
  "/vendor/ocr/lang/eng.traineddata.gz",
  "/vendor/ocr/lang/chi_sim.traineddata.gz",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) => cache.addAll(shell))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys())
        if (name.startsWith("ins-web-shell-") && name !== cacheName) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== "GET") return;
  const model = models.includes(url.pathname);
  if (!model && !shell.includes(url.pathname)) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(cacheName);
      const cached = await cache.match(url.pathname);
      if (model && cached) return cached;
      try {
        const response = await fetch(event.request);
        if (response.ok) await cache.put(url.pathname, response.clone()).catch(() => undefined);
        return response;
      } catch (error) {
        if (cached) return cached;
        throw error;
      }
    })(),
  );
});
