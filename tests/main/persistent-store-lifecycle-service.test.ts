import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { prepareAppDatabase } from "../../src-electron/storage/app-database-path.js";
import { PersistentStoreLifecycleService } from "../../src-electron/storage/persistent-store-lifecycle-service.js";

/** DB リセットや終了で接続を閉じる前に、Worker が行う WAL 保守が完了することを確かめる。 */
test("closing the storage worker waits for WAL maintenance", async () => {
  const service = new PersistentStoreLifecycleService();
  const checkpoint = Promise.withResolvers<boolean>();
  let closed = false;
  const worker = {
    /** チェックポイントの完了をテストから制御する。 */
    truncateWal: () => checkpoint.promise,
    client: {
      /** WAL 保守に先行して終了しないかを観察する。 */
      async close() {
        closed = true;
      },
    },
  };

  const closing = service.close(worker);
  try {
    assert.equal(closed, false);
  } finally {
    checkpoint.resolve(true);
    await closing;
  }
  assert.equal(closed, true);
});

/** 実際の保存先を使い、旧世代のファイルに変更がないことを確かめる。 */
test("database reset reopens V6 without removing the old DB or its files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "withmate-v6-reset-"));
  /** 検証用データだけを後片付けする。 */
  t.after(() => rm(root, { recursive: true, force: true }));
  const retiredPaths = [
    "withmate-v6.db",
    "withmate-v6.db-wal",
    "withmate-v6.db-shm",
    "withmate-v6.db.migration-backup-123-456",
  ];
  for (const name of retiredPaths) await writeFile(join(root, name), name);
  const dbPath = await prepareAppDatabase(root);
  assert.equal(dbPath, join(root, "withmate.sqlite"));
  const service = new PersistentStoreLifecycleService();
  const before = await service.initialize(dbPath, root);
  try {
    await before.characterStorage.createCharacter({ name: "Before Reset" });
  } catch (error) {
    await service.close(before.storageWorker);
    throw error;
  }
  const after = await service.recreate(dbPath, before.storageWorker, root);
  try {
    const entries = await after.characterStorage.listCharacters();
    assert.equal(
      entries.some(({ name }) => name === "Before Reset"),
      false,
    );
    for (const name of retiredPaths) {
      assert.equal(await readFile(join(root, name), "utf8"), name);
    }
  } finally {
    await service.close(after.storageWorker);
  }
});
