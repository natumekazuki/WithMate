import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { handoffV6Database } from "../../src-electron/storage/app-database-handoff.js";
import { prepareAppDatabase } from "../../src-electron/storage/app-database-path.js";
import { RELEASED_V6_SCHEMA_SQL } from "./fixtures/released-v6-schema.js";

/** 初期 V6 の保存データを、稼働DBとは別の旧ファイル名で用意する。 */
async function fixture(t: TestContext) {
  const profile = await mkdtemp(path.join(tmpdir(), "WithMate 引継ぎ "));
  /** WAL と一時DBを含め、検証用プロファイルだけを取り除く。 */
  t.after(() => rm(profile, { recursive: true, force: true }));
  const previous = path.join(profile, "withmate-v6.db");
  const active = path.join(profile, "withmate.sqlite");
  const db = new DatabaseSync(previous);
  try {
    db.exec(RELEASED_V6_SCHEMA_SQL);
    db.exec(
      "PRAGMA journal_mode = WAL; INSERT INTO app_settings VALUES ('baseline', 'old', 'now');",
    );
  } finally {
    db.close();
  }
  return { profile, previous, active };
}

/** DB上の設定を読み、ランタイムがどちらのファイルで動作するか比較できるようにする。 */
function setting(dbPath: string, key: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT setting_value FROM app_settings WHERE setting_key = ?")
      .get(key)?.setting_value;
  } finally {
    db.close();
  }
}

/** 異常終了で旧DBの本体に未反映の変更も引き継ぎ、通常起動で残された旧DBに戻らない。 */
test("hands off committed WAL data and keeps using the destination on retry", async (t) => {
  const { profile, previous, active } = await fixture(t);
  const original = await readFile(previous);
  execFileSync(
    process.execPath,
    [
      "-e",
      `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO app_settings VALUES ('wal', 'committed', 'now'); INSERT INTO characters (id, name, is_default, created_at, updated_at) VALUES ('wal-character', 'WAL Character', 1, 'now', 'now');");
    process.exit(0);
  `,
      previous,
    ],
    { windowsHide: true, stdio: "pipe" },
  );
  assert.ok(existsSync(`${previous}-wal`));
  assert.deepEqual(await readFile(previous), original);

  assert.equal(await handoffV6Database(profile), active);
  assert.equal(setting(active, "wal"), "committed");
  assert.equal(setting(previous, "wal"), "committed");

  const db = new DatabaseSync(active);
  try {
    db.exec(
      "UPDATE app_settings SET setting_value = 'new' WHERE setting_key = 'baseline'",
    );
  } finally {
    db.close();
  }
  assert.equal(await prepareAppDatabase(profile), active);
  assert.equal(setting(active, "baseline"), "new");
  assert.equal(setting(previous, "baseline"), "old");
  assert.equal(setting(active, "wal"), "committed");
  const migrated = new DatabaseSync(active, { readOnly: true });
  try {
    assert.equal(
      migrated
        .prepare("SELECT name FROM characters WHERE id = 'wal-character'")
        .get()?.name,
      "WAL Character",
    );
    assert.equal(
      migrated
        .prepare(
          "SELECT 1 FROM pragma_table_info('characters') WHERE name = 'is_default'",
        )
        .get(),
      undefined,
    );
  } finally {
    migrated.close();
  }
});

/** WAL を利用中の接続が書込みトランザクションを持たなくても、旧DBのスナップショットを公開しない。 */
test("blocks startup while the previous database is open, then retries after close", async (t) => {
  const { profile, previous, active } = await fixture(t);
  const db = new DatabaseSync(previous, { readOnly: true });
  try {
    db.prepare("SELECT 1 FROM app_settings").get();
    await assert.rejects(prepareAppDatabase(profile), /still in use/);
    assert.equal(existsSync(active), false);
  } finally {
    db.close();
  }
  assert.equal(await prepareAppDatabase(profile), active);
  assert.equal(setting(active, "baseline"), "old");
});

/** 読めない旧DBや既存の不正な移行先を、不用意な初期化や移行コピーで置き換えない。 */
test("blocks startup without replacing corrupt source or destination", async (t) => {
  const { profile, previous, active } = await fixture(t);
  await writeFile(previous, "corrupt legacy");
  await assert.rejects(prepareAppDatabase(profile));
  assert.deepEqual(await readdir(profile), ["withmate-v6.db"]);
  assert.equal(await readFile(previous, "utf8"), "corrupt legacy");

  await writeFile(active, "do not overwrite");
  await assert.rejects(
    prepareAppDatabase(profile),
    /withmate\.sqlite does not have a supported/,
  );
  assert.equal(await readFile(active, "utf8"), "do not overwrite");
});

/** 旧DBがない場合、インストール時の入口だけでは空の稼働DBを作らない。 */
test("lets normal startup initialize a fresh installation", async (t) => {
  const profile = await mkdtemp(path.join(tmpdir(), "withmate-fresh-handoff-"));
  /** 新規起動で作成されたDBを含め、検証用プロファイルを取り除く。 */
  t.after(() => rm(profile, { recursive: true, force: true }));
  const active = path.join(profile, "withmate.sqlite");
  assert.equal(await handoffV6Database(profile), null);
  assert.deepEqual(await readdir(profile), []);
  assert.equal(await prepareAppDatabase(profile), active);
});

/** ユーザー版番号だけがV6の不完全なDBを、ensureで埋めて本物として公開しない。 */
test("rejects a version-only database before schema repair can initialize it", async (t) => {
  const profile = await mkdtemp(
    path.join(tmpdir(), "withmate-invalid-handoff-"),
  );
  /** 不完全なDBを含め、検証用プロファイルを取り除く。 */
  t.after(() => rm(profile, { recursive: true, force: true }));
  const previous = path.join(profile, "withmate-v6.db");
  const db = new DatabaseSync(previous);
  try {
    db.exec("PRAGMA user_version=6");
  } finally {
    db.close();
  }
  await assert.rejects(
    prepareAppDatabase(profile),
    /does not have a supported, readable V6 schema/,
  );
  assert.deepEqual(await readdir(profile), ["withmate-v6.db"]);
});

/** 有効な旧データがあっても、V6 を名乗るだけの移行先を補修して空DBで起動しない。 */
test("rejects a version-only destination without overwriting either database", async (t) => {
  const { profile, previous, active } = await fixture(t);
  const db = new DatabaseSync(active);
  try {
    db.exec("PRAGMA user_version=6;");
  } finally {
    db.close();
  }
  const before = await readFile(active);
  await assert.rejects(
    handoffV6Database(profile),
    /withmate\.sqlite does not have a supported/,
  );
  await assert.rejects(
    prepareAppDatabase(profile),
    /withmate\.sqlite does not have a supported/,
  );
  assert.deepEqual(await readFile(active), before);
  assert.equal(setting(previous, "baseline"), "old");
});

/** スキーマ更新前から外部キー違反がある V6 は、検証途中のスナップショットを公開しない。 */
test("blocks handoff with foreign key violations without changing the previous DB", async (t) => {
  const { profile, previous, active } = await fixture(t);
  const legacy = new DatabaseSync(previous);
  try {
    legacy.exec(`PRAGMA foreign_keys = OFF;
      INSERT INTO session_messages_v6 (session_id, seq, role, body, created_at)
      VALUES ('missing-session', 1, 'user', '{}', 'now');`);
  } finally {
    legacy.close();
  }

  await assert.rejects(prepareAppDatabase(profile), /foreign key/i);
  assert.equal(existsSync(active), false);
  const retained = new DatabaseSync(previous, { readOnly: true });
  try {
    assert.equal(
      retained.prepare("PRAGMA foreign_key_check").get()?.table,
      "session_messages_v6",
    );
    assert.ok(
      retained
        .prepare(
          "SELECT 1 FROM pragma_table_info('characters') WHERE name = 'is_default'",
        )
        .get(),
    );
  } finally {
    retained.close();
  }
});
