// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 验证离线识别、文字搜索、旧索引失效和任务取消。
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { copyOcrModels } from "../scripts/distribution.ts";
import { createArchive } from "../src/archive/catalog.ts";
import { localOcrRunner } from "../src/archive/ocr-engine.ts";
import { createOcrIndex } from "../src/archive/ocr-index.ts";
import { readRecord, writeJson } from "../src/archive/reports.ts";
import { matchesArchive } from "../src/archive/search.ts";

async function scratch(t: TestContext): Promise<string> {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "ins-ocr-test-"));
  t.after(async () => {
    const actual = await realpath(root);
    assert.equal(dirname(actual), parent);
    assert.match(basename(actual), /^ins-ocr-test-/);
    await rm(actual, { recursive: true, force: true });
  });
  return root;
}

async function seed(root: string, ...images: Buffer[]) {
  const directory = join(root, "media");
  const folder = join(directory, "post-Example");
  const items = images.map((_, index) => ({
    position: index + 1,
    kind: "image",
    status: "saved",
    filename: `test-${index + 1}.png`,
  }));
  await writeJson(join(folder, "download-report.json"), {
    post: "https://www.instagram.com/p/Example/",
    items,
  });
  await Promise.all(items.map((file, index) => writeFile(join(folder, file.filename), images[index])));
  const record = await readRecord(folder);
  assert(record);
  return { directory, record, settings: join(root, "app-data") };
}

test("real OCR uses the bundled English and Chinese models and the text is searchable after reopening", async (t) => {
  const root = await scratch(t);
  const models = join(root, "models");
  await copyOcrModels(fileURLToPath(new URL("..", import.meta.url)), models);
  const image = await readFile(new URL("./fixtures/ocr-sample.png", import.meta.url));
  const { record, settings, directory } = await seed(root, image);
  const catalog = createArchive(settings, [directory]);
  const [before] = (await catalog.list()).entries;
  assert(!matchesArchive(before, "ARCHIVE OCR 2026", ""));
  const index = createOcrIndex(settings, localOcrRunner(models));
  assert.deepEqual(await index.recognize(record), { recognized: 1, blank: 0, cached: 0, failed: 0 });
  const [after] = (await createArchive(settings, [directory]).list()).entries;
  assert.match(after.files[0].text ?? "", /ARCHIVE OCR 2026/);
  assert(matchesArchive(after, "archive ocr 2026", ""));
  assert(matchesArchive(after, "本地文字归档", ""));
  assert.deepEqual(await index.recognize(record), { recognized: 0, blank: 0, cached: 1, failed: 0 });
});

test("OCR index ignores stale text and caches valid blank results", async (t) => {
  const root = await scratch(t);
  const { record, settings, directory } = await seed(root, Buffer.from("old"), Buffer.from("blank"));
  const seen: string[] = [];
  const index = createOcrIndex(settings, (run) =>
    run(async (bytes) => {
      const label = Buffer.from(bytes).toString();
      seen.push(label);
      return label === "blank" ? "" : `text-${label}`;
    }),
  );
  assert.deepEqual(await index.recognize(record), { recognized: 1, blank: 1, cached: 0, failed: 0 });
  await writeFile(join(record.folder, "test-1.png"), "new image bytes");
  const [entry] = (await createArchive(settings, [directory]).list()).entries;
  assert(!matchesArchive(entry, "text-old", ""));
  assert.equal(entry.files[1].text, "");
  assert.deepEqual(await index.recognize(record), { recognized: 1, blank: 0, cached: 1, failed: 0 });
  assert.deepEqual(seen, ["old", "blank", "new image bytes"]);
});

test("legacy tags and OCR follow a copied archive without applying text to replaced media", async (t) => {
  const root = await scratch(t);
  const { record, settings, directory } = await seed(root, Buffer.from("old image"));
  const archive = createArchive(settings, [directory]);
  await archive.list();
  await archive.setTags(record.id, "已授权");

  const cell = join(settings, "ocr-index", record.id, "1.json");
  const image = await stat(join(record.folder, "test-1.png"));
  await writeJson(cell, {
    schemaVersion: 1,
    position: 1,
    name: "test-1.png",
    size: image.size,
    modified: image.mtimeMs,
    changed: image.ctimeMs,
    text: "活动海报",
  });
  const [original] = (await archive.list()).entries;
  assert(matchesArchive(original, "活动海报", ""));
  assert.equal(JSON.parse(await readFile(cell, "utf8")).schemaVersion, 2);

  const restored = join(root, "restored");
  await cp(directory, restored, { recursive: true });
  await rename(directory, join(root, "backup"));
  const moved = createArchive(settings, [restored]);
  const [entry] = (await moved.list()).entries;
  assert.equal(entry.id, record.id);
  assert.deepEqual(entry.tags, ["已授权"]);
  assert(matchesArchive(entry, "活动海报", ""));

  await writeFile(join(restored, basename(record.folder), "test-1.png"), "new image");
  const [replaced] = (await moved.list()).entries;
  assert(!matchesArchive(replaced, "活动海报", ""));
  assert.deepEqual(replaced.tags, ["已授权"]);
});

test("OCR fails locally when the offline language models are absent", async (t) => {
  const root = await scratch(t);
  let entered = false;
  const run = localOcrRunner(join(root, "missing-models"));
  await assert.rejects(
    run(async () => {
      entered = true;
    }),
    /找不到离线 OCR 语言包/,
  );
  assert.equal(entered, false);
});

test("canceling OCR keeps indexes for images completed before cancellation", async (t) => {
  const { record, settings } = await seed(await scratch(t), Buffer.from("first"), Buffer.from("second"));
  const abort = new AbortController();
  const index = createOcrIndex(settings, (run) =>
    run(async (bytes) => {
      if (Buffer.from(bytes).toString() === "second") abort.abort();
      return "indexed text";
    }),
  );
  await assert.rejects(index.recognize(record, abort.signal), { name: "AbortError" });
  assert.deepEqual([...(await index.texts(record))], [[1, "indexed text"]]);
});
