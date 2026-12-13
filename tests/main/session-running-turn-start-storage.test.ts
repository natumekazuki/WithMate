import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { DEFAULT_APPROVAL_MODE } from "../../src-shared/settings/approval-mode.js";
import type { CharacterRuntimeSnapshot } from "../../src-shared/character/character-catalog.js";
import {
  buildNewSession,
  type Message,
  type MessageArtifact,
} from "../../src-shared/session/session-state.js";
import { SessionRunningTurnStartConflictError } from "../../src-electron/session/session-storage-errors.js";
import { SessionStorageV6 } from "../../src-electron/session/session-storage-v6.js";

/** DBファイルの一時的なロックに限って一時ディレクトリー削除を再試行し、回復しない失敗は伝播する。 */
async function removeDirectoryWithRetry(
  targetPath: string,
  attempts = 5,
): Promise<void> {
  for (let index = 0; index < attempts; index += 1) {
    try {
      await rm(targetPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const isBusyError =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "EBUSY";
      if (!isBusyError || index === attempts - 1) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (index + 1)));
    }
  }
}

/** 指定のIDとメッセージ履歴を持つ、開始保存前のSession入力を用意する。 */
function createSessionInput(id: string, messages: Message[]) {
  return {
    ...buildNewSession({
      id,
      taskTitle: "Running turn start",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "char-a",
      character: "A",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
    updatedAt: "2026-08-30T00:00:00.000Z",
    messages,
  };
}

/** ターン開始前からある成果物の詳細が保持されたかを比較するためのサンプルを返す。 */
function createArtifact(): MessageArtifact {
  return {
    title: "Run result",
    activitySummary: ["edited file"],
    operationTimeline: [
      {
        type: "tool",
        summary: "apply patch",
        details: "large operation details",
      },
    ],
    changedFiles: [
      {
        kind: "edit",
        path: "src/example.ts",
        summary: "updated example",
        diffRows: [
          { kind: "add", rightNumber: 1, rightText: "const value = true;" },
        ],
      },
    ],
    runChecks: [{ label: "npm test", value: "pass" }],
  };
}

/** 表示名に対応するアイコン・配色と定義を含み、更新前後を区別できる人格スナップショットを作る。 */
function createCharacterRuntimeSnapshot(
  name: string,
): CharacterRuntimeSnapshot {
  return {
    characterId: "char-a",
    name,
    description: name + " description",
    iconFilePath: "C:/characters/char-a/" + name.toLowerCase() + ".png",
    theme: { main: "#123456", sub: "#abcdef" },
    definitionMarkdown: "# " + name,
    definitionSha256: name.toLowerCase() + "-sha",
    definitionByteSize: name.length + 2,
    snapshotAt: "2026-08-30T00:00:00.000Z",
  };
}

/** スナップショットの参照先となるCharacter行をテストDBへ登録する。 */
function insertCharacter(
  dbPath: string,
  snapshot: CharacterRuntimeSnapshot,
): void {
  const characterDb = new DatabaseSync(dbPath);
  try {
    characterDb
      .prepare(
        `
      INSERT INTO characters (id, name, description, icon_file_path, theme_main, theme_sub, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        snapshot.characterId,
        snapshot.name,
        snapshot.description,
        snapshot.iconFilePath,
        snapshot.theme.main,
        snapshot.theme.sub,
        "2026-08-30T00:00:00.000Z",
        "2026-08-30T00:00:00.000Z",
      );
  } finally {
    characterDb.close();
  }
}

// @test-value v2
// kind = "invariant"
// claim = "running turn開始は既存messageとartifact detailと非所有metadataを維持し、user messageとrunning metadataだけを追加する"
// oracle = { type = "contract", ref = "src-electron/session/session-storage-v6.ts: appendRunningTurnStart" }
// fault = "古いSession snapshotの全体保存によりpin、既存message、artifact detailが上書きまたは欠落する"
// observable = "保存後のSession summary、message本文、artifact detail、workspacePath、およびretry時の競合例外"
// observation_boundary = "component-behavior"
// scope = "SessionStorageV6.appendRunningTurnStart"
// lifecycle = "permanent"
// distinction = "generic upsertのartifact保持ではなく、専用incremental operationの所有範囲とretry競合を同じDB境界で観測する"
// @end-test-value
/** 開始保存で履歴と成果物や直前のタイトル・pinを壊さず、同じ開始の再試行による重複追記を競合で拒否する。 */
it("running turn開始は既存内容と非所有metadataを保持し、retryを重複appendにしない", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-session-running-start-v6-"),
  );
  const dbPath = path.join(tempDirectory, "withmate-v6.db");
  const storage = new SessionStorageV6(dbPath);

  try {
    const artifact = createArtifact();
    const initial = storage.insertSession(
      createSessionInput("running-start-preserve", [
        { role: "user", text: "existing user" },
        { role: "assistant", text: "existing assistant", artifact },
      ]),
    );
    storage.setSessionPinned(initial.id, true);
    const concurrentDb = new DatabaseSync(dbPath);
    try {
      concurrentDb
        .prepare("UPDATE sessions_v6 SET title = ?, is_pinned = 1 WHERE id = ?")
        .run("Concurrent title", initial.id);
    } finally {
      concurrentDb.close();
    }

    const storedResult = storage.appendRunningTurnStart({
      sessionId: initial.id,
      incarnationId: initial.incarnationId,
      expectedMessageCount: 2,
      userMessage: { role: "user", text: "new prompt" },
      updatedAt: "2026-08-30T00:01:00.000Z",
    });

    const storedSummary = storedResult.summary;
    assert.equal(storedSummary.taskTitle, "Concurrent title");
    assert.equal(storedSummary.isPinned, true);
    assert.equal(storedSummary.status, "running");
    assert.equal(storedSummary.runState, "running");
    assert.equal(storedSummary.updatedAt, "2026-08-30T00:01:00.000Z");
    const hydrated = storage.getSession(initial.id);
    assert.deepEqual(
      hydrated?.messages.map((message) => message.text),
      ["existing user", "existing assistant", "new prompt"],
    );
    const storedArtifact = storage.getSessionMessageArtifact(initial.id, 1);
    assert.equal(
      storedArtifact?.operationTimeline?.[0]?.details,
      "large operation details",
    );
    assert.equal(
      storedArtifact?.changedFiles[0]?.diffRows[0]?.rightText,
      "const value = true;",
    );
    assert.deepEqual(storedArtifact?.runChecks, artifact.runChecks);
    assert.equal(hydrated?.workspacePath, "C:/workspace");

    assert.throws(
      () =>
        storage.appendRunningTurnStart({
          sessionId: initial.id,
          incarnationId: initial.incarnationId,
          expectedMessageCount: 2,
          userMessage: { role: "user", text: "new prompt" },
          updatedAt: "2026-08-30T00:02:00.000Z",
        }),
      SessionRunningTurnStartConflictError,
    );
    assert.equal(storage.getSession(initial.id)?.messages.length, 3);
  } finally {
    storage.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "invalid character-authoring snapshotの専用metadata transactionはsnapshot、relational owner、threadだけをatomicにclearし、message、run state、stable owner、display metadataを維持する"
// oracle = { type = "adr", ref = "ADR-010#Authoring-snapshot-lifecycle" }
// fault = "composer前のclearが部分commitするか、user message、running metadata、stable owner、display metadataを変更する"
// observable = "clear失敗後と成功後のSession summary、runtime snapshot、thread、message、state、およびruntime policyのDB read-back"
// observation_boundary = "component-behavior"
// scope = "SessionStorageV6.clearCharacterAuthoringRuntimeState"
// lifecycle = "permanent"
// distinction = "running開始transactionではなく、message tableを触らないvalidation前metadata clearのrollbackとcommitをDB read-backで観測する"
// @end-test-value
/** 人格作成Sessionの失効したスナップショットとスレッドを一緒に消し、履歴・状態・表示と固定ownerは保つ。 */
it("character-authoring runtime metadataだけをatomicにclearしてmessageとrunning stateを変更しない", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-session-authoring-runtime-clear-"),
  );
  const dbPath = path.join(tempDirectory, "withmate-v6.db");
  const storage = new SessionStorageV6(dbPath);

  try {
    const oldSnapshot = createCharacterRuntimeSnapshot("Old");
    insertCharacter(dbPath, oldSnapshot);
    const initial = storage.insertSession({
      ...createSessionInput("authoring-runtime-clear", [
        { role: "assistant", text: "existing" },
      ]),
      sessionKind: "character-authoring",
      character: oldSnapshot.name,
      characterIconPath: oldSnapshot.iconFilePath,
      characterThemeColors: oldSnapshot.theme,
      characterRuntimeSnapshot: oldSnapshot,
      threadId: "thread-old",
    });
    const failureDb = new DatabaseSync(dbPath);
    try {
      failureDb.exec(`
        CREATE TRIGGER fail_authoring_runtime_clear
        BEFORE UPDATE OF character_snapshot_json, character_id, thread_id ON sessions_v6
        WHEN OLD.id = 'authoring-runtime-clear'
        BEGIN SELECT RAISE(ABORT, 'authoring runtime clear failed'); END;
      `);
    } finally {
      failureDb.close();
    }

    assert.throws(
      () =>
        storage.clearCharacterAuthoringRuntimeState({
          sessionId: initial.id,
          incarnationId: initial.incarnationId,
        }),
      /authoring runtime clear failed/,
    );
    const rolledBack = storage.getSession(initial.id);
    assert.deepEqual(rolledBack?.characterRuntimeSnapshot, oldSnapshot);
    assert.equal(rolledBack?.threadId, "thread-old");
    assert.deepEqual(
      rolledBack?.messages.map((message) => message.text),
      ["existing"],
    );
    assert.equal(rolledBack?.runState, "idle");
    assert.equal(rolledBack?.status, "idle");

    const cleanupDb = new DatabaseSync(dbPath);
    try {
      cleanupDb.exec("DROP TRIGGER fail_authoring_runtime_clear;");
    } finally {
      cleanupDb.close();
    }
    const storedResult = storage.clearCharacterAuthoringRuntimeState({
      sessionId: initial.id,
      incarnationId: initial.incarnationId,
    });

    assert.equal(storedResult.characterRuntimeSnapshot, null);
    assert.equal(storedResult.summary.characterId, oldSnapshot.characterId);
    assert.equal(storedResult.summary.character, oldSnapshot.name);
    assert.equal(
      storedResult.summary.characterIconPath,
      oldSnapshot.iconFilePath,
    );
    assert.deepEqual(
      storedResult.summary.characterThemeColors,
      oldSnapshot.theme,
    );
    assert.equal(storedResult.summary.threadId, "");
    assert.equal(storedResult.summary.runState, "idle");
    const hydrated = storage.getSession(initial.id);
    assert.equal(hydrated?.characterRuntimeSnapshot, null);
    assert.equal(hydrated?.characterId, oldSnapshot.characterId);
    assert.equal(hydrated?.threadId, "");
    assert.deepEqual(
      hydrated?.messages.map((message) => message.text),
      ["existing"],
    );
    assert.equal(hydrated?.runState, "idle");
    assert.equal(hydrated?.status, "idle");
    assert.equal(hydrated?.updatedAt, initial.updatedAt);
    const inspectionDb = new DatabaseSync(dbPath);
    try {
      const row = inspectionDb
        .prepare(
          `
        SELECT character_id, character_snapshot_json, thread_id, runtime_policy_json
        FROM sessions_v6
        WHERE id = ?
      `,
        )
        .get(initial.id) as {
        character_id: string | null;
        character_snapshot_json: string | null;
        thread_id: string;
        runtime_policy_json: string;
      };
      const runtimePolicy = JSON.parse(row.runtime_policy_json) as Record<
        string,
        unknown
      >;
      assert.equal(row.character_id, null);
      assert.equal(row.character_snapshot_json, null);
      assert.equal(row.thread_id, "");
      assert.equal(runtimePolicy.characterId, oldSnapshot.characterId);
      assert.equal(runtimePolicy.characterName, oldSnapshot.name);
      assert.equal(runtimePolicy.appStatus, "idle");
      assert.equal(runtimePolicy.runState, "idle");
      const messageCount = inspectionDb
        .prepare(
          `
        SELECT COUNT(*) AS count FROM session_messages_v6 WHERE session_id = ?
      `,
        )
        .get(initial.id) as { count: number };
      assert.equal(messageCount.count, 1);
    } finally {
      inspectionDb.close();
    }
  } finally {
    storage.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "regression"
// claim = "character-authoringのrunning turn開始は最新runtime snapshotと表示metadataをuser messageと同じtransactionへ保存し、中間失敗時は全て戻す"
// oracle = { type = "contract", ref = "src-electron/session/session-storage-v6.ts: appendRunningTurnStart" }
// fault = "providerだけ最新snapshotを使ってDBには旧情報が残るか、message失敗時にsnapshotとrunning metadataだけがcommitされる"
// observable = "失敗後と成功後のstoredResultおよびhydrated Sessionのsnapshot、表示metadata、message、status、runState"
// observation_boundary = "component-behavior"
// scope = "SessionStorageV6.appendRunningTurnStart"
// lifecycle = "permanent"
// distinction = "通常Sessionのimmutable snapshotではなく、turnごとに再生成するcharacter-authoring例外をDB read-backで観測する"
// @end-test-value
/** 人格作成の最新定義と表示情報を開始メッセージと一緒に保存し、メッセージ書き込み失敗では両方を戻す。 */
it("character-authoringのrunning turn開始は最新snapshotと表示metadataをatomicに保存して失敗時は戻す", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-session-running-authoring-"),
  );
  const dbPath = path.join(tempDirectory, "withmate-v6.db");
  const storage = new SessionStorageV6(dbPath);

  try {
    const oldSnapshot = createCharacterRuntimeSnapshot("Old");
    const freshSnapshot = {
      ...createCharacterRuntimeSnapshot("Fresh"),
      iconFilePath: "C:/characters/char-a/fresh.png",
      theme: { main: "#334455", sub: "#ddeeff" },
      snapshotAt: "2026-08-30T00:01:00.000Z",
    };
    insertCharacter(dbPath, oldSnapshot);
    const initial = storage.insertSession({
      ...createSessionInput("running-authoring", [
        { role: "assistant", text: "existing" },
      ]),
      sessionKind: "character-authoring",
      character: oldSnapshot.name,
      characterIconPath: oldSnapshot.iconFilePath,
      characterThemeColors: oldSnapshot.theme,
      characterRuntimeSnapshot: oldSnapshot,
    });

    const failureDb = new DatabaseSync(dbPath);
    try {
      failureDb.exec(`
        CREATE TRIGGER fail_authoring_message
        BEFORE INSERT ON session_messages_v6
        WHEN NEW.session_id = 'running-authoring' AND NEW.seq = 1
        BEGIN SELECT RAISE(ABORT, 'authoring message failed'); END;
      `);
    } finally {
      failureDb.close();
    }
    assert.throws(
      () =>
        storage.appendRunningTurnStart({
          sessionId: initial.id,
          incarnationId: initial.incarnationId,
          expectedMessageCount: 1,
          userMessage: { role: "user", text: "new prompt" },
          updatedAt: "2026-08-30T00:01:00.000Z",
          characterRuntimeSnapshot: freshSnapshot,
        }),
      /authoring message failed/,
    );
    const rolledBack = storage.getSession(initial.id);
    assert.deepEqual(rolledBack?.characterRuntimeSnapshot, oldSnapshot);
    assert.equal(rolledBack?.character, "Old");
    assert.deepEqual(
      rolledBack?.messages.map((message) => message.text),
      ["existing"],
    );
    assert.equal(rolledBack?.status, "idle");
    assert.equal(rolledBack?.runState, "idle");
    const cleanupDb = new DatabaseSync(dbPath);
    try {
      cleanupDb.exec("DROP TRIGGER fail_authoring_message;");
    } finally {
      cleanupDb.close();
    }

    const storedResult = storage.appendRunningTurnStart({
      sessionId: initial.id,
      incarnationId: initial.incarnationId,
      expectedMessageCount: 1,
      userMessage: { role: "user", text: "new prompt" },
      updatedAt: "2026-08-30T00:01:00.000Z",
      characterRuntimeSnapshot: freshSnapshot,
    });

    assert.equal(storedResult.summary.character, "Fresh");
    assert.equal(
      storedResult.summary.characterIconPath,
      freshSnapshot.iconFilePath,
    );
    assert.deepEqual(
      storedResult.summary.characterThemeColors,
      freshSnapshot.theme,
    );
    assert.deepEqual(storedResult.characterRuntimeSnapshot, freshSnapshot);
    const hydrated = storage.getSession(initial.id);
    assert.deepEqual(hydrated?.characterRuntimeSnapshot, freshSnapshot);
    assert.equal(hydrated?.character, "Fresh");
    assert.equal(hydrated?.characterIconPath, freshSnapshot.iconFilePath);
    assert.deepEqual(hydrated?.characterThemeColors, freshSnapshot.theme);
    assert.deepEqual(
      hydrated?.messages.map((message) => message.text),
      ["existing", "new prompt"],
    );
    assert.equal(hydrated?.status, "running");
    assert.equal(hydrated?.runState, "running");
  } finally {
    storage.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "regression"
// claim = "character-authoringのsnapshot clear、provider thread clear、running metadata、user messageは同一transactionで成功またはrollbackする"
// oracle = { type = "contract", ref = "src-electron/session/session-storage-v6.ts: appendRunningTurnStart" }
// fault = "message append失敗時にsnapshotまたはthreadだけをclearするか、成功時に古いsnapshotとthreadを残す"
// observable = "失敗後と成功後のSession snapshot、thread、summary表示metadata、message、status、runState"
// observation_boundary = "component-behavior"
// scope = "SessionStorageV6.appendRunningTurnStart"
// lifecycle = "permanent"
// distinction = "snapshot値の更新ではなく、有効なsnapshotからnullへ遷移するtransactionのcommitとrollbackをDB read-backで観測する"
// @end-test-value
/** 人格ストレージ上のスナップショットとスレッドのクリアは、ユーザーメッセージの追加と実行開始の成否を共有する。 */
it("character-authoringのsnapshotとthreadをuser messageとatomicにclearして失敗時は戻す", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-session-running-clear-"),
  );
  const dbPath = path.join(tempDirectory, "withmate-v6.db");
  const storage = new SessionStorageV6(dbPath);

  try {
    const oldSnapshot = createCharacterRuntimeSnapshot("Old");
    insertCharacter(dbPath, oldSnapshot);
    const initial = storage.insertSession({
      ...createSessionInput("running-authoring-clear", [
        { role: "assistant", text: "existing" },
      ]),
      sessionKind: "character-authoring",
      character: oldSnapshot.name,
      characterIconPath: oldSnapshot.iconFilePath,
      characterThemeColors: oldSnapshot.theme,
      characterRuntimeSnapshot: oldSnapshot,
      threadId: "thread-old",
    });
    const failureDb = new DatabaseSync(dbPath);
    try {
      failureDb.exec(`
        CREATE TRIGGER fail_authoring_clear_message
        BEFORE INSERT ON session_messages_v6
        WHEN NEW.session_id = 'running-authoring-clear' AND NEW.seq = 1
        BEGIN SELECT RAISE(ABORT, 'authoring clear message failed'); END;
      `);
    } finally {
      failureDb.close();
    }

    assert.throws(
      () =>
        storage.appendRunningTurnStart({
          sessionId: initial.id,
          incarnationId: initial.incarnationId,
          expectedMessageCount: 1,
          userMessage: { role: "user", text: "new prompt" },
          updatedAt: "2026-08-30T00:01:00.000Z",
          characterRuntimeSnapshot: null,
        }),
      /authoring clear message failed/,
    );
    const rolledBack = storage.getSession(initial.id);
    assert.deepEqual(rolledBack?.characterRuntimeSnapshot, oldSnapshot);
    assert.equal(rolledBack?.threadId, "thread-old");
    assert.equal(rolledBack?.character, oldSnapshot.name);
    assert.equal(rolledBack?.characterIconPath, oldSnapshot.iconFilePath);
    assert.deepEqual(rolledBack?.characterThemeColors, oldSnapshot.theme);
    assert.deepEqual(
      rolledBack?.messages.map((message) => message.text),
      ["existing"],
    );
    assert.equal(rolledBack?.status, "idle");
    assert.equal(rolledBack?.runState, "idle");

    const cleanupDb = new DatabaseSync(dbPath);
    try {
      cleanupDb.exec("DROP TRIGGER fail_authoring_clear_message;");
    } finally {
      cleanupDb.close();
    }
    const storedResult = storage.appendRunningTurnStart({
      sessionId: initial.id,
      incarnationId: initial.incarnationId,
      expectedMessageCount: 1,
      userMessage: { role: "user", text: "new prompt" },
      updatedAt: "2026-08-30T00:01:00.000Z",
      characterRuntimeSnapshot: null,
    });

    assert.equal(storedResult.characterRuntimeSnapshot, null);
    assert.equal(storedResult.summary.threadId, "");
    assert.equal(storedResult.summary.character, oldSnapshot.name);
    assert.equal(
      storedResult.summary.characterIconPath,
      oldSnapshot.iconFilePath,
    );
    assert.deepEqual(
      storedResult.summary.characterThemeColors,
      oldSnapshot.theme,
    );
    const hydrated = storage.getSession(initial.id);
    assert.equal(hydrated?.characterRuntimeSnapshot, null);
    assert.equal(hydrated?.threadId, "");
    assert.equal(hydrated?.character, oldSnapshot.name);
    assert.deepEqual(
      hydrated?.messages.map((message) => message.text),
      ["existing", "new prompt"],
    );
    assert.equal(hydrated?.status, "running");
    assert.equal(hydrated?.runState, "running");
  } finally {
    storage.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "regression"
// claim = "snapshot clearを要求したrunning turn開始でmessage sequenceが不一致ならsnapshot、thread、messages、running metadataを変更しない"
// oracle = { type = "contract", ref = "src-electron/session/session-storage-v6.ts: appendRunningTurnStart" }
// fault = "競合検出より先にsnapshotまたはthreadをclearし、user messageなしのpartial stateを残す"
// observable = "sequence conflict後にread-backしたSession snapshot、thread、message、status、runState"
// observation_boundary = "component-behavior"
// scope = "SessionStorageV6.appendRunningTurnStart"
// lifecycle = "permanent"
// distinction = "message INSERT failureではなく、transaction内のsequence precondition failure timingを観測する"
// @end-test-value
/** メッセージの順序競合を返したとき、クリアを求められたスナップショット・スレッドや実行状態を変更しない。 */
it("snapshot clearを含むrunning turn開始のsequence conflictはsnapshotとthreadを変更しない", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-session-running-clear-conflict-"),
  );
  const dbPath = path.join(tempDirectory, "withmate-v6.db");
  const storage = new SessionStorageV6(dbPath);

  try {
    const oldSnapshot = createCharacterRuntimeSnapshot("Old");
    insertCharacter(dbPath, oldSnapshot);
    const initial = storage.insertSession({
      ...createSessionInput("running-authoring-clear-conflict", [
        { role: "assistant", text: "existing" },
      ]),
      sessionKind: "character-authoring",
      characterRuntimeSnapshot: oldSnapshot,
      threadId: "thread-old",
    });

    assert.throws(
      () =>
        storage.appendRunningTurnStart({
          sessionId: initial.id,
          incarnationId: initial.incarnationId,
          expectedMessageCount: 0,
          userMessage: { role: "user", text: "new prompt" },
          updatedAt: "2026-08-30T00:01:00.000Z",
          characterRuntimeSnapshot: null,
        }),
      SessionRunningTurnStartConflictError,
    );

    const afterConflict = storage.getSession(initial.id);
    assert.deepEqual(afterConflict?.characterRuntimeSnapshot, oldSnapshot);
    assert.equal(afterConflict?.threadId, "thread-old");
    assert.deepEqual(
      afterConflict?.messages.map((message) => message.text),
      ["existing"],
    );
    assert.equal(afterConflict?.status, "idle");
    assert.equal(afterConflict?.runState, "idle");
  } finally {
    storage.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "snapshot入力のundefinedは既存値を保持し、通常Sessionの開始保存は固定identityを守って定義だけ更新する"
// oracle = { type = "contract", ref = "src-electron/session/session-storage-v6.ts: appendRunningTurnStart" }
// fault = "undefinedをclearとして扱うか、通常Sessionの固定metadata変更を受け入れるか、定義更新を保存しない"
// observable = "authoringのsnapshot保持、通常Sessionの拒否後と定義更新後のsnapshot/thread/message/pin"
// observation_boundary = "component-behavior"
// scope = "SessionStorageV6.appendRunningTurnStart"
// lifecycle = "permanent"
// distinction = "authoringのvalue/null更新とは異なる通常Sessionの固定metadata検証と定義更新を実DBで観測する"
// @end-test-value
/** undefinedによる据え置きを明示クリアと区別し、通常Sessionでは固定の人格情報を守った定義更新のみ保存する。 */
it("snapshot入力のundefinedは保持し、通常Sessionは固定identityを守って定義だけ更新する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-session-running-snapshot-ownership-"),
  );
  const dbPath = path.join(tempDirectory, "withmate-v6.db");
  const storage = new SessionStorageV6(dbPath);

  try {
    const oldSnapshot = createCharacterRuntimeSnapshot("Old");
    const freshSnapshot = createCharacterRuntimeSnapshot("Fresh");
    insertCharacter(dbPath, oldSnapshot);
    const authoring = storage.insertSession({
      ...createSessionInput("running-authoring-undefined", [
        { role: "assistant", text: "existing" },
      ]),
      sessionKind: "character-authoring",
      characterRuntimeSnapshot: oldSnapshot,
      threadId: "thread-old",
    });
    storage.appendRunningTurnStart({
      sessionId: authoring.id,
      incarnationId: authoring.incarnationId,
      expectedMessageCount: 1,
      userMessage: { role: "user", text: "new prompt" },
      updatedAt: "2026-08-30T00:01:00.000Z",
    });
    const preserved = storage.getSession(authoring.id);
    assert.deepEqual(preserved?.characterRuntimeSnapshot, oldSnapshot);
    assert.equal(preserved?.threadId, "thread-old");

    const defaultSession = storage.insertSession({
      ...createSessionInput("running-default-snapshot", []),
      characterRuntimeSnapshot: oldSnapshot,
      threadId: "thread-default",
    });
    for (const snapshotInput of [freshSnapshot, null] as const) {
      assert.throws(
        () =>
          storage.appendRunningTurnStart({
            sessionId: defaultSession.id,
            incarnationId: defaultSession.incarnationId,
            expectedMessageCount: 0,
            userMessage: { role: "user", text: "must reject" },
            updatedAt: "2026-08-30T00:01:00.000Z",
            characterRuntimeSnapshot: snapshotInput,
          }),
        /Character definition update/,
      );
    }
    const rejected = storage.getSession(defaultSession.id);
    assert.deepEqual(rejected?.characterRuntimeSnapshot, oldSnapshot);
    assert.equal(rejected?.threadId, "thread-default");
    assert.deepEqual(rejected?.messages, []);
    assert.equal(rejected?.status, "idle");
    storage.setSessionPinned(defaultSession.id, true);
    const updatedSnapshot = {
      ...oldSnapshot,
      definitionMarkdown: "# Updated definition",
      definitionSha256: "updated",
      definitionByteSize: 20,
      snapshotAt: "later",
    };
    const updated = storage.appendRunningTurnStart({
      sessionId: defaultSession.id,
      incarnationId: defaultSession.incarnationId,
      expectedMessageCount: 0,
      userMessage: { role: "user", text: "allowed" },
      updatedAt: "2026-08-30T00:02:00.000Z",
      characterRuntimeSnapshot: updatedSnapshot,
    });
    assert.deepEqual(updated.characterRuntimeSnapshot, updatedSnapshot);
    assert.equal(updated.summary.isPinned, true);
    assert.equal(updated.summary.threadId, "thread-default");
    assert.deepEqual(
      storage
        .getSession(defaultSession.id)
        ?.messages.map((message) => message.text),
      ["allowed"],
    );
    assert.throws(
      () =>
        storage.appendRunningTurnStart({
          sessionId: defaultSession.id,
          incarnationId: defaultSession.incarnationId,
          expectedMessageCount: 0,
          userMessage: { role: "user", text: "conflict" },
          updatedAt: "later",
          characterRuntimeSnapshot: {
            ...updatedSnapshot,
            definitionMarkdown: "conflicting",
          },
        }),
      SessionRunningTurnStartConflictError,
    );
    assert.deepEqual(
      storage.getSession(defaultSession.id)?.characterRuntimeSnapshot,
      updatedSnapshot,
    );
    const withoutSnapshot = storage.insertSession(
      createSessionInput("running-no-snapshot", []),
    );
    const initialDefinitionSnapshot = {
      ...updatedSnapshot,
      name: withoutSnapshot.character,
      iconFilePath: withoutSnapshot.characterIconPath,
      theme: withoutSnapshot.characterThemeColors,
    };
    const firstSnapshot = storage.appendRunningTurnStart({
      sessionId: withoutSnapshot.id,
      incarnationId: withoutSnapshot.incarnationId,
      expectedMessageCount: 0,
      userMessage: { role: "user", text: "first definition" },
      updatedAt: "later",
      characterRuntimeSnapshot: initialDefinitionSnapshot,
    });
    assert.deepEqual(
      firstSnapshot.characterRuntimeSnapshot,
      initialDefinitionSnapshot,
    );
    assert.equal(firstSnapshot.summary.character, withoutSnapshot.character);
    assert.deepEqual(
      firstSnapshot.summary.characterThemeColors,
      withoutSnapshot.characterThemeColors,
    );
  } finally {
    storage.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "running metadata更新またはuser message追加が失敗するとtransaction全体がrollbackされる"
// oracle = { type = "contract", ref = "src-electron/session/session-storage-v6.ts: appendRunningTurnStart" }
// fault = "transaction中間の失敗でrunning metadataまたはuser messageの片方だけが永続化される"
// observable = "metadataまたはmessageの書き込み失敗後にread-backしたSession status、runState、updatedAt、messages"
// observation_boundary = "component-behavior"
// scope = "SessionStorageV6.appendRunningTurnStart"
// lifecycle = "permanent"
// distinction = "metadata failureとmessage append failureの両方でcommit前のDB postconditionを観測する"
// @end-test-value
/** 実行メタデータ更新と入力メッセージ追加のどちらで失敗しても、再読込結果に片方だけを残さない。 */
it("running turn開始はmetadataまたはmessage書き込み失敗時に全体をrollbackする", async () => {
  for (const failureTarget of ["metadata", "message"] as const) {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-session-running-" + failureTarget + "-"),
    );
    const dbPath = path.join(tempDirectory, "withmate-v6.db");
    const storage = new SessionStorageV6(dbPath);

    try {
      const sessionId = "running-start-" + failureTarget;
      const initial = storage.insertSession(
        createSessionInput(sessionId, [
          { role: "assistant", text: "existing" },
        ]),
      );
      const failureDb = new DatabaseSync(dbPath);
      try {
        const triggerSql =
          failureTarget === "metadata"
            ? [
                "CREATE TRIGGER fail_running_metadata",
                "BEFORE UPDATE ON sessions_v6",
                "WHEN NEW.id = '" + sessionId + "' AND NEW.state = 'active'",
                "BEGIN SELECT RAISE(ABORT, 'metadata failed'); END;",
              ].join("\n")
            : [
                "CREATE TRIGGER fail_running_message",
                "BEFORE INSERT ON session_messages_v6",
                "WHEN NEW.session_id = '" + sessionId + "' AND NEW.seq = 1",
                "BEGIN SELECT RAISE(ABORT, 'message failed'); END;",
              ].join("\n");
        failureDb.exec(triggerSql);
      } finally {
        failureDb.close();
      }

      assert.throws(
        () =>
          storage.appendRunningTurnStart({
            sessionId: initial.id,
            incarnationId: initial.incarnationId,
            expectedMessageCount: 1,
            userMessage: { role: "user", text: "must rollback" },
            updatedAt: "2026-08-30T00:01:00.000Z",
          }),
        new RegExp(failureTarget + " failed"),
      );

      const afterFailure = storage.getSession(initial.id);
      assert.equal(afterFailure?.status, initial.status);
      assert.equal(afterFailure?.runState, initial.runState);
      assert.equal(afterFailure?.updatedAt, initial.updatedAt);
      assert.deepEqual(afterFailure?.messages, initial.messages);
    } finally {
      storage.close();
      await removeDirectoryWithRetry(tempDirectory);
    }
  }
});

// @test-value v2
// kind = "regression"
// claim = "snapshot clearを含むrunning turn開始のmessage write量は既存履歴件数にかかわらずINSERT 1件、DELETE 0件、UPDATE 0件である"
// oracle = { type = "contract", ref = "src-electron/session/session-storage-v6.ts: appendRunningTurnStart" }
// fault = "snapshot clearでgeneric upsertへ戻り、長いSessionほど既存messageの削除、再挿入、更新が増える"
// observable = "短い履歴と長い履歴で取得したrunning_start_write_metricsのinsert、delete、update、session update件数"
// observation_boundary = "component-behavior"
// scope = "SessionStorageV6.appendRunningTurnStart"
// lifecycle = "permanent"
// distinction = "通常のundefined入力ではなく、問題になったauthoring snapshot clearをDB triggerでshort/long比較する"
// @end-test-value
/** スナップショットをクリアするときも、短い履歴と長い履歴のどちらも既存メッセージを再書き込みせず新規1件だけを挿入する。 */
it("snapshot clearを含むrunning turn開始のmessage write件数はshortとlongの履歴量に比例しない", async () => {
  const observations: Array<{
    historyMessageCount: number;
    insertedMessages: number;
    deletedMessages: number;
    updatedMessages: number;
    updatedSessions: number;
    durationMs: number;
  }> = [];

  for (const historyMessageCount of [4, 284]) {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-session-running-count-"),
    );
    const dbPath = path.join(tempDirectory, "withmate-v6.db");
    const storage = new SessionStorageV6(dbPath);

    try {
      const messages: Message[] = Array.from(
        { length: historyMessageCount },
        (_, index) => ({
          role: index % 2 === 0 ? "user" : "assistant",
          text: "message-" + index,
        }),
      );
      const oldSnapshot = createCharacterRuntimeSnapshot("Old");
      insertCharacter(dbPath, oldSnapshot);
      const session = storage.insertSession({
        ...createSessionInput("running-count", messages),
        sessionKind: "character-authoring",
        characterRuntimeSnapshot: oldSnapshot,
        threadId: "thread-old",
      });
      const metricsDb = new DatabaseSync(dbPath);
      try {
        metricsDb.exec(
          [
            "CREATE TABLE running_start_write_metrics (inserted_messages INTEGER NOT NULL, deleted_messages INTEGER NOT NULL, updated_messages INTEGER NOT NULL, updated_sessions INTEGER NOT NULL);",
            "INSERT INTO running_start_write_metrics VALUES (0, 0, 0, 0);",
            "CREATE TRIGGER count_running_message_insert AFTER INSERT ON session_messages_v6 BEGIN UPDATE running_start_write_metrics SET inserted_messages = inserted_messages + 1; END;",
            "CREATE TRIGGER count_running_message_delete AFTER DELETE ON session_messages_v6 BEGIN UPDATE running_start_write_metrics SET deleted_messages = deleted_messages + 1; END;",
            "CREATE TRIGGER count_running_message_update AFTER UPDATE ON session_messages_v6 BEGIN UPDATE running_start_write_metrics SET updated_messages = updated_messages + 1; END;",
            "CREATE TRIGGER count_running_session_update AFTER UPDATE ON sessions_v6 BEGIN UPDATE running_start_write_metrics SET updated_sessions = updated_sessions + 1; END;",
          ].join("\n"),
        );

        const startedAt = performance.now();
        storage.appendRunningTurnStart({
          sessionId: session.id,
          incarnationId: session.incarnationId,
          expectedMessageCount: historyMessageCount,
          userMessage: { role: "user", text: "new prompt" },
          updatedAt: "2026-08-30T00:01:00.000Z",
          characterRuntimeSnapshot: null,
        });
        const durationMs = performance.now() - startedAt;
        const counts = metricsDb
          .prepare("SELECT * FROM running_start_write_metrics")
          .get() as {
          inserted_messages: number;
          deleted_messages: number;
          updated_messages: number;
          updated_sessions: number;
        };
        observations.push({
          historyMessageCount,
          insertedMessages: counts.inserted_messages,
          deletedMessages: counts.deleted_messages,
          updatedMessages: counts.updated_messages,
          updatedSessions: counts.updated_sessions,
          durationMs,
        });
      } finally {
        metricsDb.close();
      }
    } finally {
      storage.close();
      await removeDirectoryWithRetry(tempDirectory);
    }
  }

  assert.deepEqual(
    observations.map(({ durationMs: _durationMs, ...work }) => work),
    [
      {
        historyMessageCount: 4,
        insertedMessages: 1,
        deletedMessages: 0,
        updatedMessages: 0,
        updatedSessions: 1,
      },
      {
        historyMessageCount: 284,
        insertedMessages: 1,
        deletedMessages: 0,
        updatedMessages: 0,
        updatedSessions: 1,
      },
    ],
  );
  console.info("running turn start fixture comparison", observations);
});
