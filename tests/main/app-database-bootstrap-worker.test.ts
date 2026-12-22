import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { APP_DATABASE_V6_FILENAME } from "../../src-electron/storage/database-schema-v6.js";
import { createAppDatabaseBootstrapWorker } from "../../src-electron/storage/app-database-bootstrap-worker.js";
import { markMainThreadAsNonStorageOwner } from "../../src-electron/storage/sqlite-connection.js";

/** Main を SQLite 非所有者に設定しても、実 Worker が V6 の初期化と進捗を返し、同じ DB を有効かつ互換と診断できる。 */
test("app database bootstrap worker は resolve と diagnostics のcommandを実Workerで処理する", async () => {
  markMainThreadAsNonStorageOwner();
  const userDataPath = await mkdtemp(
    path.join(tmpdir(), "withmate-app-database-bootstrap-worker-"),
  );
  const worker = createAppDatabaseBootstrapWorker();
  try {
    const progressTitles: string[] = [];
    const resolved = await worker.prepare(
      { userDataPath, userDataPathOverrideApplied: false },
      (progress) => progressTitles.push(progress.title),
    );
    assert.equal(path.basename(resolved.dbPath), APP_DATABASE_V6_FILENAME);
    assert.ok(progressTitles.length > 0);

    const diagnostics = await worker.inspect({
      userDataPath,
      userDataPathOverrideApplied: false,
    });
    assert.equal(diagnostics.activeDatabasePath, resolved.dbPath);
    assert.equal(diagnostics.runtimeCompatible, true);
    assert.equal(diagnostics.valid, true);
  } finally {
    await worker.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});
