import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { APP_DATABASE_V6_FILENAME } from "../../src-electron/storage/database-schema-v6.js";
import { createAppDatabaseBootstrapWorker } from "../../src-electron/storage/app-database-bootstrap-worker.js";
import { markMainThreadAsNonStorageOwner } from "../../src-electron/storage/sqlite-connection.js";

// @test-value v2
// kind = "contract"
// claim = "起動用のDB解決と診断はMainの同期SQLではなく同一Workerの公開commandを通る"
// oracle = { type = "contract", ref = "src-electron/storage/app-database-v6-bootstrap.ts" }
// fault = "Worker commandがDB解決・fresh作成・診断を実行せず、Main側の同期SQLへ処理が戻る"
// observable = "同期SQLiteを禁止した呼出し元からWorker APIで取得するdbPath・progress・runtimeCompatible"
// observation_boundary = "public-boundary"
// scope = "app-database-bootstrap-worker"
// lifecycle = "permanent"
// impact = "起動時にMain event loopを同期SQLite処理で塞がず、DB選択結果と診断結果を同じWorker経路から取得できる"
// distinction = "既存のapp-database-path単体testは同期関数本体を確認するが、実Workerのcommand dispatchとclient lifecycleは確認しない"
// @end-test-value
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

/** 実際の保存先を使い、旧世代のファイルに変更がないことを確かめる。 */
test("startup stops before initializing profiles that only have retired DBs", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "withmate-retired-db-"));
  /** 検証用データだけを後片付けする。 */
  t.after(() => rm(root, { recursive: true, force: true }));
  const worker = createAppDatabaseBootstrapWorker();
  /** 保存先を取り除く前に Worker 接続を解放する。 */
  t.after(() => worker.close());

  for (const fileName of [
    "withmate.db",
    "withmate-v2.db",
    "withmate-v3.db",
    "withmate-v4.db",
    "withmate-v5.db",
  ]) {
    const userDataPath = path.join(root, fileName);
    await mkdir(userDataPath);
    const legacyPath = path.join(userDataPath, fileName);
    await writeFile(legacyPath, "archived database");
    await assert.rejects(
      worker.prepare({ userDataPath, userDataPathOverrideApplied: false }),
      fileName === "withmate-v5.db"
        ? /withmate-v5\.db is not a supported migration source[\s\S]*Restore a V1–V4 backup/
        : /No database was initialized[\s\S]*WithMate v10\.0\.0[\s\S]*settings and Characters, not Session history from V5 or earlier/,
    );
    assert.deepEqual(await readdir(userDataPath), [fileName]);
    assert.equal(await readFile(legacyPath, "utf8"), "archived database");
  }
});
