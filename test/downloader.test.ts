// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 用模拟帖子和 CDN 响应验证媒体识别、保存、命名、完整性与重试。
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { after, before, test } from "node:test";
import type { APIResponse, Browser, Page } from "playwright-core";
import { chromium } from "playwright-core";
import { readRecord } from "../src/archive/reports.ts";
import { downloadPost } from "../src/downloader.ts";
import { parsePostLink } from "../src/media.ts";
import { animatedGif, videoBytes } from "./media-fixtures.ts";

// 使用内嵌的小 PNG 样本检查保存的字节和照片顺序。
const images = [
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQe8gLAAItAQ3Si3P2AAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOwOSwFAAJYARonzvjNAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOIWqoOAAKDASe09oSUAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOoaDcBAAKuATQ6jWNzAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYlukIAALZAUFTf3dvAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPY4u0HAAMEAU4NvKFTAAAAAElFTkSuQmCC",
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4pBsNAAMvAVtB3YryAAAAAElFTkSuQmCC",
].map((image) => Buffer.from(image, "base64"));
const imageUrl = (index: number) => `https://fixture.cdninstagram.com/${index}.png?signature=fixture`;
const animatedUrl = "https://fixture.cdninstagram.com/animated.gif";
const videoUrl = "https://fixture.cdninstagram.com/clip.mp4?signature=fixture";
const post = parsePostLink("https://instagram.com/p/MockPost/?img_index=3");
const publication = new Date(2025, 11, 10, 0, 15);
let browser: Browser;

// 所有案例共用一个浏览器进程，单个案例会另建自己的浏览器上下文。
before(async () => {
  browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch({ channel: "msedge" }));
});

after(async () => {
  await browser?.close();
});

// 构造两种帖子布局，并附上头像和推荐帖来验证主照片的识别。
function pageMarkup(media: string, extra = "", container: "article" | "section" = "article"): string {
  return `<!doctype html><meta charset="utf-8">
    <style>
      .viewer { width: 450px; overflow: hidden; }
      .viewer img, .viewer video { display: block; width: 450px; height: 400px; }
      .track { display: flex; width: 450px; padding: 0; margin: 0; transition: transform .15s; }
      .track li { flex: 0 0 450px; list-style: none; }
    </style>
    <main><${container}>
      <img width="40" height="40" src="${imageUrl(7)}" alt="Avatar">
      ${media}
    </${container}><a href="/p/SuggestedPost/"><img width="620" height="520" src="${imageUrl(6)}" alt="Suggested post"></a></main>
    ${extra}`;
}

// 模拟通过按钮操作的轮播。翻页时才给当前图片填入地址，重现延迟加载。
function carousel(
  items: (number | "video")[],
  expected: number | null = items.length,
  container: "article" | "section" = "article",
  extra = "",
): string {
  const total = expected === null ? "" : ` aria-setsize="${expected}"`;
  const slides = items.map(
    (item) => `<li${total}>${item === "video" ? "<video></video>" : `<img data-src="${imageUrl(item)}">`}</li>`,
  );

  return pageMarkup(
    `<div class="viewer"><ul class="track">${slides.join("")}</ul></div>
    <button type="button" id="back" aria-label="Previous" hidden>Back</button>
    <button type="button" id="forward" aria-label="Next">Next</button>
    <script>
      const list = document.querySelector('.track');
      const back = document.querySelector('#back');
      const forward = document.querySelector('#forward');
      let index = 0;
      function display() {
        list.style.transform = 'translateX(' + (-450 * index) + 'px)';
        back.hidden = index === 0;
        forward.hidden = index === list.children.length - 1;
        const image = list.children[index].querySelector('img');
        if (image && !image.hasAttribute('src')) image.src = image.dataset.src;
      }
      back.addEventListener('click', () => { index--; display(); });
      forward.addEventListener('click', () => { index++; display(); });
      display();
    </script>`,
    extra,
    container,
  );
}

// 为测试创建独立保存目录和浏览器上下文，结束后只清理该案例的目录。
async function fixture(
  t: TestContext,
  html: string,
  unavailable?: number,
  postUrl = post.url,
): Promise<{ page: Page; output: string; requested: number[] }> {
  const root = await realpath(tmpdir());
  const output = await mkdtemp(join(root, "instagram-photo-test-"));
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
  t.after(async () => {
    try {
      await context.close();
    } finally {
      const path = await realpath(output);
      assert.equal(dirname(path), root);
      assert.match(basename(path), /^instagram-photo-test-/);
      await rm(path, { recursive: true });
    }
  });

  // 拦截所有页面请求，合成帖子和 CDN 响应，因此测试不用访问 Instagram。
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url === postUrl) return await route.fulfill({ contentType: "text/html", body: html });
    if (url === videoUrl) return await route.fulfill({ contentType: "video/mp4", body: videoBytes });
    const index = images.findIndex((_, position) => url === imageUrl(position));
    if (index !== -1 && index !== unavailable)
      return await route.fulfill({ contentType: "image/png", body: images[index] });
    return await route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  const requested: number[] = [];
  // 模拟下载器直接向 CDN 取图的路径，使未预载图片和 HTTP 失败都可重复测试。
  t.mock.method(page.request, "get", async (url: string) => {
    if (url === animatedUrl) {
      return {
        status: () => 200,
        headers: () => ({ "content-type": "image/gif" }),
        body: async () => animatedGif,
        dispose: async () => undefined,
      } satisfies Pick<APIResponse, "status" | "headers" | "body" | "dispose">;
    }
    const index = images.findIndex(
      (_, position) => new URL(url).pathname === new URL(imageUrl(position)).pathname,
    );
    assert.notEqual(index, -1);
    requested.push(index);
    const response = {
      status: () => (index === unavailable ? 503 : 200),
      headers: () => ({ "content-type": "image/png" }),
      body: async () => images[index],
      dispose: async () => undefined,
    } satisfies Pick<APIResponse, "status" | "headers" | "body" | "dispose">;
    return response;
  });

  return { page, output, requested };
}

// 检查单图按约定命名、写入原始字节，重下时保留上一份文件。
test("saves the single post image and leaves an earlier download intact", async (t) => {
  const datedPhoto = (url: string, index: number) =>
    pageMarkup(`<div class="viewer"><img src="${imageUrl(index)}"></div>
      <a href="/p/SuggestedPost/"><time datetime="2020-01-02">Other post</time></a>
      <a href="${url}c/comment/"><time datetime="2025-12-11">Comment</time></a>
      <a href="${url}"><time datetime="${publication.toISOString()}">Original post</time></a>`);
  const { page, output } = await fixture(t, datedPhoto(post.url, 0));
  const result = await downloadPost(page, post, output);
  assert.deepEqual(result.failures, []);
  assert.equal(result.incomplete, undefined);
  assert.deepEqual(
    result.saved.map((path) => basename(path)),
    ["12月10日-1.png"],
  );
  assert.deepEqual(await readFile(result.saved[0]), images[0]);

  const repeated = await downloadPost(page, post, output);
  assert.notEqual(repeated.directory, result.directory);
  assert.equal(basename(repeated.saved[0]), "12月10日-1.png");

  const another = parsePostLink("https://www.instagram.com/p/SameDay/");
  await page.route(another.url, (route) =>
    route.fulfill({ contentType: "text/html", body: datedPhoto(another.url, 1) }),
  );
  const sameDay = await downloadPost(page, another, output);
  assert.notEqual(sameDay.directory, result.directory);
  assert.equal(basename(sameDay.saved[0]), "12月10日-1.png");
  assert.deepEqual(await readFile(sameDay.saved[0]), images[1]);
  assert.deepEqual(await readFile(result.saved[0]), images[0]);
});

test("uses the unlinked date inside the article that contains the original photo", async (t) => {
  const html = pageMarkup(`<div class="viewer"><img src="${imageUrl(0)}"></div>
    <section aria-label="评论"><time datetime="2025-12-11">Comment</time></section>
    <time datetime="${publication.toISOString()}">10 December</time>`).replace(
    "</main>",
    `<article><time datetime="2025-12-09">Recommendation</time></article></main>`,
  );
  const { page, output } = await fixture(t, html);
  const result = await downloadPost(page, post, output);
  assert.deepEqual(
    result.saved.map((file) => basename(file)),
    ["12月10日-1.png"],
  );
});

test("does not use comment and recommendation dates when naming the post's photo", async (t) => {
  const html = pageMarkup(`<div class="viewer"><img src="${imageUrl(0)}"></div>
    <section aria-label="Comments"><time datetime="2025-12-11">Comment</time></section>
    <aside><time datetime="2025-12-09">Recommendation</time></aside>`);
  const { page, output } = await fixture(t, html);
  const result = await downloadPost(page, post, output);
  assert.deepEqual(
    result.saved.map((file) => basename(file)),
    ["日期未知-1.png"],
  );
});

// 原样保存轮播中的照片、视频和动图，视频有多个版本时选择最大分辨率。
test("keeps original bytes and positions for photos, videos and GIFs in a mixed carousel", async (t) => {
  const inline = {
    code: post.shortcode,
    taken_at_timestamp: String(publication.getTime() / 1000),
    carousel_media: [
      { display_url: imageUrl(0) },
      {
        media_type: 2,
        pk: "fixture-video",
        display_url: imageUrl(1),
        video_versions: [
          { url: "https://fixture.cdninstagram.com/low.mp4", width: 120, height: 120 },
          { url: videoUrl, width: 720, height: 720 },
        ],
      },
      { display_url: animatedUrl },
    ],
  };
  const { page, output } = await fixture(
    t,
    pageMarkup("", `<script type="application/json">${JSON.stringify(inline)}</script>`),
  );
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, videoUrl);
    return new Response(videoBytes, { headers: { "content-type": "video/mp4" } });
  });

  const result = await downloadPost(page, post, output);
  assert.deepEqual(
    result.saved.map((path) => basename(path)),
    ["12月10日-1.png", "MockPost_02.mp4", "12月10日-3.gif"],
  );
  assert.equal(result.savedVideos, 1);
  assert.deepEqual(await Promise.all(result.saved.map((path) => readFile(path))), [
    images[0],
    videoBytes,
    animatedGif,
  ]);
});

// Reel 的播放器即使用临时地址，也可以从当前页面收到的同帖 JSON 找到直接视频。
test("reads a Reel video URL from the post's browser response", async (t) => {
  const reel = parsePostLink("https://www.instagram.com/reel/FixtureReel/?igsh=test");
  const html = pageMarkup(
    `<div class="viewer"><img src="${imageUrl(0)}"></div>
     <script>fetch('/api/graphql', {method:'POST'}).then(response => response.json()).then(() => {
       const video = document.createElement('video');
       document.querySelector('.viewer').replaceChildren(video);
     });</script>`,
  );
  const { page, output } = await fixture(t, html, undefined, reel.url);
  await page.route("https://www.instagram.com/api/graphql", (route) =>
    route.fulfill({
      json: {
        data: {
          recommended: {
            shortcode: "OtherReel",
            __typename: "GraphVideo",
            video_url: "https://fixture.cdninstagram.com/other.mp4",
          },
          target: { shortcode: reel.shortcode, __typename: "GraphVideo", video_url: videoUrl },
        },
      },
    }),
  );
  const getVideo = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, videoUrl);
    return new Response(videoBytes, { headers: { "content-type": "video/mp4" } });
  });
  const result = await downloadPost(page, reel, output);
  assert.equal(getVideo.mock.callCount(), 1);
  assert.equal(basename(result.saved[0]), "FixtureReel_01.mp4");
  assert.deepEqual(await readFile(result.saved[0]), videoBytes);
});

// 模拟用户登录前后访问同一地址，确认继续操作确实触发第二次导航。
for (const status of [401, 403]) {
  test(`requests the original post again after signing in past HTTP ${status}`, async (t) => {
    const { page, output } = await fixture(t, pageMarkup(`<div class="viewer"><img src="${imageUrl(0)}"></div>`));
    let signedIn = false;
    let requests = 0;
    await page.route(post.url, (route) => {
      requests++;
      if (signedIn) return route.fallback();
      return route.fulfill({ status, contentType: "text/html", body: "<main>Please sign in</main>" });
    });

    const result = await downloadPost(page, post, output, {
      recoverAccess: async () => {
        assert.equal(page.url(), post.url);
        assert.equal(requests, 1);
        signedIn = true;
      },
    });

    assert.equal(requests, 2);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(
      result.saved.map((path) => basename(path)),
      ["日期未知-1.png"],
    );
    assert.deepEqual(await readFile(result.saved[0]), images[0]);
  });
}

// 即使同一张照片在不同位置重复出现，也要保留原帖顺序。
test("walks an eight-photo carousel and writes each image in the displayed order", async (t) => {
  const order = [1, 2, 3, 4, 5, 4, 0, 2];
  const { page, output } = await fixture(t, carousel(order, order.length, "section"));
  const result = await downloadPost(page, post, output);
  assert.equal(result.incomplete, undefined);
  assert.deepEqual(result.failures, []);
  assert.equal(result.saved.length, order.length);
  assert.ok(result.directory);
  assert.deepEqual(
    (await readdir(result.directory)).sort(),
    [...order.map((_, index) => `日期未知-${index + 1}.png`), "download-report.json"].sort(),
  );
  assert.deepEqual(
    await Promise.all(result.saved.map((path) => readFile(path))),
    order.map((index) => images[index]),
  );
});

// 覆盖没有 article 标签的备用页面布局。
test("saves a single photo from the main layout without an article", async (t) => {
  const { page, output } = await fixture(
    t,
    pageMarkup(`<div class="viewer"><img src="${imageUrl(0)}"></div>`, "", "section"),
  );
  const result = await downloadPost(page, post, output);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(
    result.saved.map((path) => basename(path)),
    ["日期未知-1.png"],
  );
  assert.deepEqual(await readFile(result.saved[0]), images[0]);
});

// 验证内嵌数据只选目标帖，并从候选图中读取分辨率最高的有效图片。
test("uses the matching post's embedded carousel even before the main photo has loaded", async (t) => {
  const inline = {
    data: [
      { code: "OtherPost", carousel_media: [{ display_url: imageUrl(5) }, { display_url: imageUrl(6) }] },
      {
        code: post.shortcode,
        carousel_media_count: 2,
        carousel_media: [
          { display_url: imageUrl(0) },
          {
            image_versions2: {
              candidates: [
                { url: imageUrl(1), width: 150, height: 150 },
                { url: imageUrl(2), width: 1080, height: 1080 },
              ],
            },
          },
        ],
      },
    ],
  };
  const { page, output } = await fixture(
    t,
    pageMarkup(
      `<div class="viewer"><img></div>`,
      `<script type="application/json">${JSON.stringify(inline)}</script>`,
      "section",
    ),
  );
  const result = await downloadPost(page, post, output);
  assert.deepEqual(result.failures, []);
  assert.equal(result.incomplete, undefined);
  assert.deepEqual(await Promise.all(result.saved.map((path) => readFile(path))), [images[0], images[2]]);
});

// 两项内嵌数据无法覆盖页面标明的第 3 项。页面能继续翻页时仍能读到第 3 项。
for (const order of [
  [0, 1],
  [0, 1, 2],
]) {
  test(`uses the displayed carousel total when the embedded list has two of ${order.length} visible slides`, async (t) => {
    const inline = {
      code: post.shortcode,
      carousel_media: [0, 1].map((index) => ({ display_url: imageUrl(index) })),
    };
    const { page, output } = await fixture(
      t,
      carousel(order, 3, "article", `<script type="application/json">${JSON.stringify(inline)}</script>`),
    );
    const result = await downloadPost(page, post, output);
    assert.equal(result.expectedTotal, 3);
    assert.equal(result.saved.length, order.length);
    if (order.length === 2) {
      assert.match(result.incomplete ?? "", /共有 3 项/);
      assert.equal(result.items[2]?.status, "unverified");
    } else {
      assert.equal(result.incomplete, undefined);
      assert.deepEqual(await readFile(result.saved[2]), images[2]);
    }
  });
}

test("warns when explicit carousel totals conflict even after reading all visible slides", async (t) => {
  const inline = {
    code: post.shortcode,
    carousel_media_count: 2,
    carousel_media: [0, 1].map((index) => ({ display_url: imageUrl(index) })),
  };
  const { page, output } = await fixture(
    t,
    carousel([0, 1, 2], 3, "article", `<script type="application/json">${JSON.stringify(inline)}</script>`),
  );
  const result = await downloadPost(page, post, output);
  assert.equal(result.saved.length, 3);
  assert.match(result.incomplete ?? "", /数量标记不一致/);
});

// 视频没有可保存的地址时仍占原位，后续照片保留原始编号。
test("preserves original indices around a video and reports a truncated carousel", async (t) => {
  const { page, output } = await fixture(t, carousel([1, "video", 4], 4));
  const result = await downloadPost(page, post, output);
  assert.equal(result.failures[0]?.position, 2);
  assert.equal(result.savedVideos, 0);
  assert.match(result.incomplete ?? "", /4 项/);
  assert.equal(result.expectedTotal, 4);
  assert.deepEqual(
    result.items.map((item) => [item.position, item.status]),
    [
      [1, "saved"],
      [2, "failed"],
      [3, "saved"],
      [4, "unverified"],
    ],
  );
  assert.deepEqual(
    result.saved.map((path) => basename(path)),
    ["日期未知-1.png", "日期未知-3.png"],
  );
});

// 页面直接跳到第 3 项时，第 2 项必须保留为待确认，第 3 张的文件名也应保留对应的编号。
test("preserves a gap when the page exposes positions one and three", async (t) => {
  let nextPosition = 1;
  const html = carousel([0, 2], 3).replace(/<li aria-setsize="3">/g, () => {
    const position = nextPosition;
    nextPosition += 2;
    return `<li aria-setsize="3" aria-posinset="${position}">`;
  });
  const { page, output } = await fixture(t, html);
  const result = await downloadPost(page, post, output);
  assert.deepEqual(
    result.items.map((item) => item.status),
    ["saved", "unverified", "saved"],
  );
  assert.deepEqual(
    result.saved.map((path) => basename(path)),
    ["日期未知-1.png", "日期未知-3.png"],
  );
  assert.match(result.incomplete ?? "", /3 项/);
});

// 覆盖已知有多项却只能读到封面的情况。
test("reports missing slides when the post identifies a carousel but exposes only its cover", async (t) => {
  const inline = {
    code: post.shortcode,
    media_type: 8,
    carousel_media_count: 3,
    carousel_media: [{ display_url: imageUrl(0) }],
  };
  const { page, output } = await fixture(
    t,
    pageMarkup(
      `<div class="viewer"><img src="${imageUrl(0)}"></div>`,
      `<script type="application/json">${JSON.stringify(inline)}</script>`,
    ),
  );
  const result = await downloadPost(page, post, output);
  assert.deepEqual(
    result.saved.map((path) => basename(path)),
    ["日期未知-1.png"],
  );
  assert.match(result.incomplete ?? "", /3 项/);
});

// 轮播没有总数且无法继续翻页时，必须提示完整性未知，同时保存已读到的照片。
test("warns when the next button disappears without a known carousel total", async (t) => {
  const inline = { code: post.shortcode, media_type: 8 };
  const { page, output } = await fixture(
    t,
    carousel([0, 1], null, "article", `<script type="application/json">${JSON.stringify(inline)}</script>`),
  );
  const result = await downloadPost(page, post, output);

  assert.match(result.incomplete ?? "", /无法确认轮播是否完整/);
  assert.equal(result.expectedTotal, undefined);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(
    result.saved.map((path) => basename(path)),
    ["日期未知-1.png", "日期未知-2.png"],
  );
  assert.deepEqual(await Promise.all(result.saved.map((path) => readFile(path))), [images[0], images[1]]);
});

// 只有图片封面时保留视频的失败记录，避免把封面标成保存成功。
test("reports a video without a direct URL even when its cover is visible", async (t) => {
  const inline = [
    { code: post.shortcode, media_type: 1, display_url: imageUrl(0) },
    { code: post.shortcode, media_type: 2, display_url: imageUrl(0) },
  ];
  const { page, output } = await fixture(
    t,
    pageMarkup(
      `<div class="viewer"><img src="${imageUrl(0)}"></div>`,
      `<script type="application/json">${JSON.stringify(inline)}</script>`,
      "section",
    ),
  );
  const result = await downloadPost(page, post, output);
  assert.deepEqual(result.saved, []);
  assert.equal(result.savedVideos, 0);
  assert.match(result.failures[0]?.reason ?? "", /完整视频文件/);
});

test("saves a DOM video and retries an incomplete response in the same folder", async (t) => {
  const { page, output } = await fixture(
    t,
    pageMarkup(`<div class="viewer"><video preload="none" src="${videoUrl}"></video></div>`),
  );
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, videoUrl);
    return new Response(videoBytes, {
      status: requests++ === 0 ? 206 : 200,
      headers: { "content-type": "video/mp4" },
    });
  });
  const first = await downloadPost(page, post, output);
  assert.deepEqual(first.saved, []);
  assert.match(first.failures[0]?.reason ?? "", /部分视频数据/);
  assert.ok(first.directory);
  assert.deepEqual(await readdir(first.directory), ["download-report.json"]);

  const second = await downloadPost(page, post, output, { retry: first });
  assert.equal(second.directory, first.directory);
  assert.equal(second.savedVideos, 1);
  assert.deepEqual(await readFile(second.saved[0]), videoBytes);
});

// 有内容的未完成传输仍不可当作成功。取消后应清理正在写入的临时视频。
test("keeps no partial video file when a video transfer is cancelled", async (t) => {
  const inline = { code: post.shortcode, media_type: 2, video_url: videoUrl };
  const { page, output } = await fixture(
    t,
    pageMarkup("", `<script type="application/json">${JSON.stringify(inline)}</script>`),
  );
  const abort = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(videoBytes);
      },
      pull() {
        setImmediate(() => abort.abort());
      },
    });
    return new Response(body, { headers: { "content-type": "video/mp4" } });
  });
  const result = await downloadPost(page, post, output, { signal: abort.signal });
  assert.ok(result.directory);
  assert.deepEqual(result.saved, []);
  assert.deepEqual(await readdir(result.directory), ["download-report.json"]);
});

// 第一张落盘即取消，确认保存记录与已写入的照片保留，后续照片停止写入。
test("cancelling while saving keeps earlier photos and stops the remaining downloads", async (t) => {
  const inline = {
    code: post.shortcode,
    carousel_media: [0, 1, 2].map((index) => ({ display_url: imageUrl(index) })),
  };
  const { page, output } = await fixture(
    t,
    pageMarkup("", `<script type="application/json">${JSON.stringify(inline)}</script>`),
  );
  const abort = new AbortController();
  const result = await downloadPost(page, post, output, {
    signal: abort.signal,
    onProgress: ({ saved }) => {
      if (saved === 1) abort.abort();
    },
  });

  assert.ok(result.directory);
  assert.deepEqual((await readdir(result.directory)).sort(), ["日期未知-1.png", "download-report.json"].sort());
  assert.deepEqual(await readFile(result.saved[0]), images[0]);
  assert.deepEqual(result.failures, []);
});

// 构造可调整顺序及签名参数的相同媒体清单，分别模拟帖子编辑和 CDN 链接更新。
function embeddedPhotos(order: number[], signature = "fixture", publishedAt?: Date): string {
  const inline = {
    code: post.shortcode,
    taken_at: publishedAt === undefined ? undefined : publishedAt.getTime() / 1000,
    carousel_media: order.map((index) => ({
      display_url: imageUrl(index).replace("signature=fixture", `signature=${signature}`),
    })),
  };
  return pageMarkup("", `<script type="application/json">${JSON.stringify(inline)}</script>`);
}

// 更新 CDN 签名后仍能认出同一张图，第二次只请求失败的第 3 项。
test("retries only the failed third photo in the original directory with a fresh URL", async (t) => {
  const initial = await fixture(t, embeddedPhotos([0, 1, 2], "fixture", publication), 2);
  const before = await downloadPost(initial.page, post, initial.output);
  assert.ok(before.directory);
  assert.deepEqual(
    before.items.map((item) => item.status),
    ["saved", "saved", "failed"],
  );

  const refreshed = await fixture(t, embeddedPhotos([0, 1, 2], "fresh"));
  const saved = await readRecord(before.directory);
  assert.equal(saved?.session.snapshot?.photoDate, "2025-12-10");
  assert(saved);
  const after = await downloadPost(refreshed.page, post, refreshed.output, { retry: saved.session });
  assert.equal(after.directory, before.directory);
  assert.match(before.archiveId ?? "", /^[a-f0-9]{64}$/);
  assert.equal(after.archiveId, before.archiveId);
  assert.deepEqual(refreshed.requested, [2]);
  assert.deepEqual(
    after.items.map((item) => item.status),
    ["saved", "saved", "saved"],
  );
  assert.deepEqual(await Promise.all(after.saved.map((path) => readFile(path))), images.slice(0, 3));
  assert.deepEqual(
    after.saved.map((file) => basename(file)),
    ["12月10日-1.png", "12月10日-2.png", "12月10日-3.png"],
  );
  assert.deepEqual(
    before.failures.map((item) => item.position),
    [3],
  );
  const record = await readFile(join(before.directory, "download-report.json"), "utf8");
  assert.deepEqual(
    JSON.parse(record).items.map((item: { status: string }) => item.status),
    ["saved", "saved", "saved"],
  );
  assert.doesNotMatch(record, /signature=|cdninstagram/);
});

test("retries a legacy report with its original photo naming scheme", async (t) => {
  const initial = await fixture(t, embeddedPhotos([0, 1, 2]), 2);
  const before = await downloadPost(initial.page, post, initial.output);
  assert(before.directory);
  const reportPath = join(before.directory, "download-report.json");
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  delete report.archiveId;
  delete report.snapshot.photoDate;
  report.expectedTotal = 3;
  for (const [index, name] of ["MockPost_01.png", "MockPost_02.png"].entries()) {
    await rename(before.saved[index], join(before.directory, name));
    report.items[index].filename = name;
  }
  await writeFile(reportPath, JSON.stringify(report));
  const saved = await readRecord(before.directory);
  assert(saved);

  const refreshed = await fixture(t, embeddedPhotos([0, 1, 2], "fresh", publication));
  const result = await downloadPost(refreshed.page, post, refreshed.output, { retry: saved.session });
  assert.equal(result.directory, before.directory);
  assert.equal(result.expectedTotal, undefined);
  assert.match(result.incomplete ?? "", /无法确认轮播是否完整/);
  assert.deepEqual(
    result.saved.map((file) => basename(file)),
    ["MockPost_01.png", "MockPost_02.png", "MockPost_03.png"],
  );
  assert.deepEqual(refreshed.requested, [2]);
});

// 同一个帖子交换两个项目的位置时，补图应在写入之前终止。
test("refuses to retry when the original photos have changed positions", async (t) => {
  const initial = await fixture(t, embeddedPhotos([0, 1, 2]), 2);
  const before = await downloadPost(initial.page, post, initial.output);
  const changed = await fixture(t, embeddedPhotos([0, 2, 1]));
  await assert.rejects(downloadPost(changed.page, post, changed.output, { retry: before }), /无法核对原帖/);
  assert.deepEqual(changed.requested, []);
  assert.ok(before.directory);
  assert.deepEqual(
    (await readdir(before.directory)).sort(),
    ["日期未知-1.png", "日期未知-2.png", "download-report.json"].sort(),
  );
});

// 用户在两次尝试之间放入的同名文件，即使其位置原先失败，重试也必须保护它。
test("does not replace a file placed in the original directory before retry", async (t) => {
  const initial = await fixture(t, embeddedPhotos([0, 1, 2]), 2);
  const before = await downloadPost(initial.page, post, initial.output);
  assert.ok(before.directory);
  const target = join(before.directory, "日期未知-3.png");
  await writeFile(target, "existing file");

  const refreshed = await fixture(t, embeddedPhotos([0, 1, 2]));
  const after = await downloadPost(refreshed.page, post, refreshed.output, { retry: before });
  assert.deepEqual(refreshed.requested, [2]);
  assert.equal(await readFile(target, "utf8"), "existing file");
  assert.deepEqual(after.items[2], {
    position: 3,
    status: "failed",
    kind: "image",
    stage: "写入本地",
    reason: "目标文件已经存在，已保留该文件。",
  });
  assert.deepEqual(
    (await readdir(before.directory)).sort(),
    ["日期未知-1.png", "日期未知-2.png", "日期未知-3.png", "download-report.json"].sort(),
  );
});

test("recognizes an identical file left by an interruption before the report was updated", async (t) => {
  const initial = await fixture(t, embeddedPhotos([0, 1, 2]), 2);
  const before = await downloadPost(initial.page, post, initial.output);
  assert(before.directory);
  const refreshed = await fixture(t, embeddedPhotos([0, 1, 2]));
  const successful = await downloadPost(refreshed.page, post, refreshed.output);
  const bytes = await readFile(successful.saved[2]);
  const original = join(before.directory, "日期未知-3.png");
  await writeFile(original, bytes);
  const after = await downloadPost(refreshed.page, post, refreshed.output, { retry: before });
  assert.deepEqual(after.failures, []);
  assert.deepEqual(after.saved, [before.saved[0], before.saved[1], original]);
  assert.deepEqual(await readFile(original), bytes);
});

// 中间一张图失败时，后续照片继续保存，且进度区分已处理、已保存和失败数。
test("continues after a CDN failure and reports progress after each item is processed", async (t) => {
  const inline = {
    code: post.shortcode,
    carousel_media: [0, 1, 2].map((index) => ({ display_url: imageUrl(index) })),
  };
  const { page, output } = await fixture(
    t,
    pageMarkup("", `<script type="application/json">${JSON.stringify(inline)}</script>`),
    1,
  );
  const progress: number[][] = [];
  const result = await downloadPost(page, post, output, {
    onProgress: (event: { processed: number; total: number; saved: number; failed: number }) => {
      progress.push([event.processed, event.total, event.saved, event.failed]);
    },
  });

  assert.deepEqual(
    result.saved.map((path) => basename(path)),
    ["日期未知-1.png", "日期未知-3.png"],
  );
  assert.deepEqual(result.failures, [{ position: 2, reason: "图片服务返回 HTTP 503。" }]);
  assert.deepEqual(progress, [
    [0, 3, 0, 0],
    [1, 3, 1, 0],
    [2, 3, 1, 1],
    [3, 3, 2, 1],
  ]);
});
