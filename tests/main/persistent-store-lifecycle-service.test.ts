import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { prepareAppDatabase } from "../../src-electron/storage/app-database-path.js";
import { PersistentStoreLifecycleService } from "../../src-electron/storage/persistent-store-lifecycle-service.js";
import { RELEASED_V6_SCHEMA_SQL } from "./fixtures/released-v6-schema.js";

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
  const dbPath = await prepareAppDatabase(root);
  const retiredPaths = [
    "withmate-v4.db",
    "withmate-v4.db-wal",
    "withmate-v4.db-shm",
  ];
  for (const name of retiredPaths) await writeFile(join(root, name), name);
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

/** Resetの直後にストアを起動できなくても、次回起動が旧V6の保存内容へ巻き戻らない。 */
test("a reset whose store fails to reopen does not resurrect the previous V6 database", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "withmate-reset-handoff-"));
  /** 自分の検証用プロファイルのみを取り除く。 */
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacyPath = join(root, "withmate-v6.db");
  const legacy = new DatabaseSync(legacyPath);
  try {
    legacy.exec(RELEASED_V6_SCHEMA_SQL);
    legacy.exec(
      "INSERT INTO app_settings VALUES ('reset-fixture', 'old', 'now');",
    );
  } finally {
    legacy.close();
  }
  const dbPath = await prepareAppDatabase(root);
  const before = await new PersistentStoreLifecycleService().initialize(
    dbPath,
    root,
  );
  const interrupted = new PersistentStoreLifecycleService({
    /** 書き込み後のランタイム再作成が失敗する条件で Reset の実経路を通す。 */
    createV6StorageWorker() {
      throw new Error("fixture cannot reopen the storage worker");
    },
  });
  await assert.rejects(
    interrupted.recreate(dbPath, before.storageWorker, root),
    /cannot reopen the storage worker/,
  );

  assert.equal(await prepareAppDatabase(root), dbPath);
  for (const [file, value] of [
    [dbPath, undefined],
    [legacyPath, "old"],
  ] as const) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(
        db
          .prepare(
            "SELECT setting_value FROM app_settings WHERE setting_key = 'reset-fixture'",
          )
          .get()?.setting_value,
        value,
      );
    } finally {
      db.close();
    }
  }
});
