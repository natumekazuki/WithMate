import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import {
  DEFAULT_APPROVAL_MODE,
  type ApprovalMode,
} from "../../src-shared/settings/approval-mode.js";
import type {
  AuxiliarySession,
  AuxiliarySessionSummary,
} from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { AuxiliaryDraftRecord } from "../../src-shared/auxiliary/auxiliary-draft-contract.js";
import {
  DEFAULT_CODEX_SANDBOX_MODE,
  type CodexSandboxMode,
} from "../../src-shared/settings/codex-sandbox-mode.js";
import type { ModelCatalogSnapshot } from "../../src-shared/settings/model-catalog.js";
import type {
  CharacterCatalogEntry,
  CharacterRuntimeSnapshot,
} from "../../src-shared/character/character-catalog.js";
import { resolveAuxiliaryParentSession } from "../../src-electron/auxiliary/auxiliary-parent-session.js";
import { AuxiliarySessionService as AuxiliarySessionServiceImpl } from "../../src-electron/auxiliary/auxiliary-session-service.js";
import { AuxiliarySessionStorage } from "../../src-electron/auxiliary/auxiliary-session-storage.js";
import { ensureV6Schema } from "../../src-electron/storage/database-schema-v6.js";
import {
  appendSessionFilesDirectoryForSessionId,
  resolveSessionFilesDirectory,
} from "../../src-electron/files/session-files.js";
import { SessionStorage } from "../../src-electron/session/session-storage.js";
import { SessionStorageV6 } from "../../src-electron/session/session-storage-v6.js";
import { SessionTurnStorageV6 } from "../../src-electron/session/session-turn-storage-v6.js";
import { CurrentExecutionSelections } from "../../src-electron/session/current-execution-selections.js";
import { AuxiliaryDraftPersistenceOwner } from "../../src/chat/auxiliary-draft-persistence-owner.js";
import { projectConversationBatch } from "../../src-electron/storage/conversation-projection-worker.js";
import type { Message } from "../../src-shared/session/session-state.js";

// @test-value v2
// kind = "contract"
// claim = "Main/Auxiliaryの履歴は本文と失敗理由を保存・再読し、通知入り保存データも同ownerのfailed turnに結び付く末尾だけを全件・page・queryで分離する"
// oracle = { type = "contract", ref = "docs/design/database-schema.md: assistant messageのtextとrunFailure" }
// fault = "理由が再読で消える、別ownerや成功本文から通知風の文を削る、page/queryと全件で本文が異なる、またはbookmarkを失う"
// observable = "再open後のmessages、page、query previewと元body・bookmark"
// observation_boundary = "public-boundary"
// scope = "Main and Auxiliary persisted run failures"
// lifecycle = "permanent"
// impact = "リリース済み会話と新しい失敗履歴の本文・理由・Bookmarkを保持する"
// distinction = "normalizerやUIのmockでは実SQLiteのowner/seq結合・全件/page/query経路を保証できない。共通fixtureで両ownerを確認する"
// @end-test-value
/** Main と Auxiliary の失敗履歴を開き直し、対応する失敗理由だけが本文から分離され、本文の検索プレビューと Bookmark が保たれることを確かめる。 */
test("MainとAuxiliaryは失敗理由を本文と分離して再読する", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-failure-history-"),
  );
  const dbPath = path.join(directory, "app.db");
  let main = new SessionStorageV6(dbPath);
  const auxiliary = new AuxiliarySessionStorage(dbPath);
  const reason = "Model capacity reached.";
  const notice = `The run failed.\n${reason}`;
  const messages: Message[] = [
    { role: "user", text: "request" },
    { role: "assistant", text: `partial\n\n${notice}`, isBookmarked: true },
    { role: "assistant", text: notice },
    { role: "assistant", text: reason },
    { role: "assistant", text: notice, runFailure: reason },
    { role: "assistant", text: notice },
    { role: "assistant", text: notice },
  ];
  try {
    main.insertSession({
      ...buildNewSession({
        id: "session-1",
        taskTitle: "failure",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: DEFAULT_APPROVAL_MODE,
      }),
      messages,
    });
    auxiliary.upsertAuxiliarySession(buildAuxiliarySession({ messages }));
    const db = new DatabaseSync(dbPath);
    try {
      for (const owner of ["session_id", "auxiliary_session_id"]) {
        const id = owner === "session_id" ? "session-1" : "auxiliary-session-1";
        for (const seq of [1, 2, 3, 5]) {
          // `seq` 5 は完了済み Turn に属し、`seq` 6 には終端状態を示す記録がない。
          db.prepare(
            `INSERT INTO session_turns_v6 (${owner}, phase, assistant_message_seq, error_summary, started_at, updated_at)
            VALUES (?, ?, ?, ?, 'now', 'now')`,
          ).run(id, seq === 5 ? "completed" : "failed", seq, reason);
        }
      }
      db.prepare(
        `INSERT INTO session_turns_v6 (session_id, phase, assistant_message_seq, error_summary, started_at, updated_at)
        VALUES ('session-1', 'failed', 6, ?, 'now', 'now')`,
      ).run(reason);
      main.close();
      main = new SessionStorageV6(dbPath);
      for (const [id, store, full] of [
        ["session-1", main, main.getSession("session-1")!],
        [
          "auxiliary-session-1",
          auxiliary,
          auxiliary.getAuxiliarySession("auxiliary-session-1")!,
        ],
      ] as const) {
        for (const loaded of [
          full.messages,
          store.getConversationPage(id)!.messages,
        ]) {
          assert.deepEqual(
            loaded.map(({ text, runFailure }) => ({ text, runFailure })),
            [
              { text: "request", runFailure: undefined },
              { text: "partial", runFailure: reason },
              { text: "", runFailure: reason },
              { text: "", runFailure: reason },
              { text: notice, runFailure: reason },
              { text: notice, runFailure: undefined },
              id === "session-1"
                ? { text: "", runFailure: reason }
                : { text: notice, runFailure: undefined },
            ],
          );
          assert.equal(loaded[1].isBookmarked, true);
        }
        const result = projectConversationBatch({
          cacheScope: id,
          provider: full.provider,
          rows: store.readConversationQueryBatch(id, -1),
          query: { kind: "navigator", filter: "bookmarks" },
          offset: 0,
          countBefore: 0,
        });
        assert.equal(result.count, 1);
        assert.equal(
          (result.items[0] as { preview: string }).preview,
          "partial",
        );
      }
      const stored = db
        .prepare(
          "SELECT body FROM session_messages_v6 WHERE session_id = 'session-1' AND seq = 1",
        )
        .get() as { body: string };
      assert.equal(JSON.parse(stored.body).text, messages[1].text);
    } finally {
      db.close();
    }
  } finally {
    auxiliary.close();
    main.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "旧通知付き失敗履歴の全文読取後に変更されたMain/AuxiliaryのBookmarkは、古いsnapshotの全文保存後も付与・解除の両方向で保持される"
// oracle = { type = "contract", ref = "docs/features/message-bookmark-filter.md: 実行結果保存時の最新Bookmark保持" }
// fault = "保存側が旧通知付きDB本文と通知分離後のsnapshotを異なるmessageと判定し、古いBookmarkを採用する"
// observable = "MainのupsertSessionとAuxiliaryのupdateAuxiliarySessionIfMatchesの返却値・再読込のBookmark、本文、失敗理由"
// observation_boundary = "public-boundary"
// scope = "Main/Auxiliary legacy failed message full-save bookmark preservation"
// lifecycle = "permanent"
// impact = "失敗履歴のBookmark付与が消える、または解除したBookmarkが復活してnavigatorの絞り込みを誤る"
// distinction = "既存の単独再読込や通常本文の競合testでは、failed turnによる旧本文投影と全文保存の組合せを通らない。使い捨てDBで両ownerを共有検証する"
// @end-test-value
/** 旧形式の失敗メッセージを読み込んだ後で Bookmark を変更し、古い全文の保存でも追加・解除の両方が巻き戻らないことを確かめる。 */
test("旧形式の失敗履歴は全文保存で最新Bookmarkを巻き戻さない", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-failure-bookmark-"),
  );
  const dbPath = path.join(directory, "app.db");
  const main = new SessionStorageV6(dbPath);
  const auxiliary = new AuxiliarySessionStorage(dbPath);
  const db = new DatabaseSync(dbPath);
  const reason = "Model capacity reached.";
  const observed: unknown[] = [];
  const expected: unknown[] = [];
  try {
    for (const initialBookmark of [false, true]) {
      const messages: Message[] = [
        {
          role: "assistant",
          text: `partial\n\nThe run failed.\n${reason}`,
          isBookmarked: initialBookmark ? true : undefined,
        },
      ];
      const parent = main.insertSession({
        ...buildNewSession({
          id: `bookmark-main-${initialBookmark}`,
          taskTitle: "failure",
          workspaceLabel: "workspace",
          workspacePath: "C:/workspace",
          branch: "main",
          characterId: "mate",
          character: "Mate",
          characterIconPath: "",
          characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
          approvalMode: DEFAULT_APPROVAL_MODE,
        }),
        messages,
      });
      const child = buildAuxiliarySession({
        id: `bookmark-auxiliary-${initialBookmark}`,
        parentSessionId: parent.id,
        messages,
      });
      auxiliary.upsertAuxiliarySession(child);
      for (const [owner, id] of [
        ["session_id", parent.id],
        ["auxiliary_session_id", child.id],
      ]) {
        db.prepare(
          `INSERT INTO session_turns_v6 (${owner}, phase, assistant_message_seq,
          error_summary, started_at, updated_at) VALUES (?, 'failed', 0, ?, 'now', 'now')`,
        ).run(id, reason);
      }
      const mainSnapshot = main.getSession(parent.id)!;
      const auxiliarySnapshot = auxiliary.getAuxiliarySession(child.id)!;
      for (const snapshot of [mainSnapshot, auxiliarySnapshot]) {
        assert.equal(snapshot.messages[0].text, "partial");
        assert.equal(snapshot.messages[0].runFailure, reason);
        assert.equal(
          snapshot.messages[0].isBookmarked === true,
          initialBookmark,
        );
      }

      main.setSessionMessageBookmark(
        parent.id,
        getSessionIncarnationId(parent),
        0,
        !initialBookmark,
      );
      assert.equal(
        auxiliary.updateAuxiliaryMessageBookmarkIfMatches({
          auxiliarySessionId: child.id,
          parentSessionId: parent.id,
          createdAt: child.createdAt,
          messageIndex: 0,
          isBookmarked: !initialBookmark,
          updatedAt: "2026-07-30T00:01:00.000Z",
        }),
        true,
      );
      const savedMain = main.upsertSession({
        ...mainSnapshot,
        taskTitle: "updated title",
      });
      const savedAuxiliary = auxiliary.updateAuxiliarySessionIfMatches({
        expectedSession: auxiliarySnapshot,
        session: {
          ...auxiliarySnapshot,
          title: "updated title",
          updatedAt: "2026-07-30T00:02:00.000Z",
        },
      });
      assert.ok(
        savedAuxiliary,
        "Bookmark-only changes must not reject the full-save CAS",
      );
      for (const session of [
        savedMain,
        savedAuxiliary,
        main.getSession(parent.id)!,
        auxiliary.getAuxiliarySession(child.id)!,
      ]) {
        const message = session.messages[0];
        observed.push({
          id: session.id,
          bookmark: message.isBookmarked === true,
          text: message.text,
          runFailure: message.runFailure,
        });
        expected.push({
          id: session.id,
          bookmark: !initialBookmark,
          text: "partial",
          runFailure: reason,
        });
      }
    }
    assert.deepEqual(observed, expected);
  } finally {
    db.close();
    auxiliary.close();
    main.close();
    await removeDirectoryWithRetry(directory);
  }
});

/** テスト用サービスが本番のコンストラクターから引き継ぐ依存の型。 */
type AuxiliarySessionServiceDeps = ConstructorParameters<
  typeof AuxiliarySessionServiceImpl
>[0];

/** 実サービスに固定のキャラクターや選択解決の代替を供給し、保存処理をテストできるようにする。 */
class AuxiliarySessionService extends AuxiliarySessionServiceImpl {
  constructor /** 共通フィクスチャを既定の依存として渡し、個別に検査する依存は差し替えられるようにする。 */(
    deps: Omit<
      AuxiliarySessionServiceDeps,
      | "runProviderRuntimeOperationExclusive"
      | "resolveSessionLaunchSelection"
      | "listActiveCharacters"
      | "createCharacterRuntimeSnapshot"
    > &
      Partial<
        Pick<
          AuxiliarySessionServiceDeps,
          | "runProviderRuntimeOperationExclusive"
          | "resolveSessionLaunchSelection"
          | "listActiveCharacters"
          | "createCharacterRuntimeSnapshot"
        >
      >,
  ) {
    super({
      /** 検査対象でなければ、排他制御を追加せず渡された処理をそのまま実行する。 */
      runProviderRuntimeOperationExclusive: async (operation) =>
        await operation(),
      /** 個別の解決処理を設定しない場合、latest-session の暗黙の利用を失敗させる。 */
      resolveSessionLaunchSelection: async () => {
        throw new Error("latest-session resolver is not configured");
      },
      /** 指定がなければ利用可能な補助キャラクターを一人返す。 */
      listActiveCharacters: (): readonly CharacterCatalogEntry[] => [
        {
          id: "aux-character",
          name: "Auxiliary Character",
          description: "",
          iconFilePath: "",
          theme: { main: "#6f8cff", sub: "#6fb8c7" },
          state: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          archivedAt: null,
        },
      ],
      /** 指定された ID で、固定の定義とテーマを持つ実行時スナップショットを作る。 */
      createCharacterRuntimeSnapshot: (
        characterId,
      ): CharacterRuntimeSnapshot => ({
        characterId,
        name: "Auxiliary Character",
        description: "",
        iconFilePath: "",
        theme: { main: "#6f8cff", sub: "#6fb8c7" },
        definitionMarkdown: "# Auxiliary Character",
        definitionSha256: "test",
        definitionByteSize: 20,
        snapshotAt: "2026-01-01T00:00:00.000Z",
      }),
      ...deps,
    });
  }
}

/** 旧スキーマの確認で読み取る SQLite の列名。 */
type SqliteColumnInfoRow = {
  name: string;
};

/** 旧索引の除去と現行索引の保持を確認するための SQLite の索引名。 */
type SqliteIndexListRow = {
  name: string;
};

/** プロバイダーごとのモデルと推論設定の既定値を検証するためのカタログを作る。 */
function buildTestModelCatalogSnapshot(): ModelCatalogSnapshot {
  return {
    providers: [
      {
        id: "codex",
        label: "Codex",
        defaultModelId: "gpt-5.4",
        defaultReasoningEffort: "high",
        models: [
          {
            id: "gpt-5.4",
            label: "GPT-5.4",
            reasoningEfforts: ["medium", "high"],
          },
          {
            id: "gpt-5.4-mini",
            label: "GPT-5.4 Mini",
            reasoningEfforts: ["medium"],
          },
        ],
      },
      {
        id: "copilot",
        label: "Copilot",
        defaultModelId: "claude-sonnet-4.5",
        defaultReasoningEffort: "medium",
        models: [
          {
            id: "claude-sonnet-4.5",
            label: "Claude Sonnet 4.5",
            reasoningEfforts: ["medium"],
          },
        ],
      },
    ],
  };
}

/** 必須の保存項目がそろった補助セッションを作り、各テストが必要な項目だけを変更できるようにする。 */
function buildAuxiliarySession(
  overrides: Partial<AuxiliarySession> = {},
): AuxiliarySession {
  return {
    id: "auxiliary-session-1",
    parentSessionId: "session-1",
    runState: "idle",
    title: "Auxiliary",
    provider: "codex",
    catalogRevision: 1,
    model: "gpt-5.4",
    reasoningEffort: "high",
    approvalMode: DEFAULT_APPROVAL_MODE,
    codexSandboxMode: "danger-full-access",
    codexSpeed: "standard",
    codexReviewer: "user",
    customAgentName: "",
    threadId: "",
    composerDraft: "",
    messages: [],
    displayAfterMessageIndex: null,
    createdAt: "2026-07-30T00:00:00.000Z",
    updatedAt: "2026-07-30T00:00:00.000Z",
    ...overrides,
  };
}

/** Copilot は親の Fast を受け継がず、旧 DB 値を無効として扱い、Copilot での明示選択だけを再読する。 */
test("Copilot Auxiliary distinguishes selected speed from an old inherited value", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-copilot-aux-speed-"),
  );
  const dbPath = path.join(directory, "test.db");
  const main = new SessionStorageV6(dbPath);
  const storage = new AuxiliarySessionStorage(dbPath);
  try {
    const parent = buildNewSession({
      id: "copilot-aux-parent",
      taskTitle: "Synthetic repo",
      workspacePath: "C:/synthetic",
      workspaceLabel: "Synthetic",
      branch: "",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
      codexSpeed: "fast",
      codexReviewer: "user",
    });
    main.upsertSession(parent);
    const service = new AuxiliarySessionService({
      /** 速度を継承すべきでない Codex の親を返す。 */
      getParentSession: () => parent,
      /** Auxiliary の更新と再読は本物の一時 SQLite を使う。 */
      getStorage: () => storage,
      /** Provider の候補は合成し、ネットワークへ接続しない。 */
      getModelCatalogSnapshot: () => buildTestModelCatalogSnapshot(),
    });
    const aux = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: "copilot",
    });
    assert.equal(aux.codexSpeed, "standard");
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        "UPDATE auxiliary_sessions SET codex_speed = 'fast' WHERE id = ?",
      ).run(aux.id);
    } finally {
      db.close();
    }
    assert.equal(storage.getAuxiliarySession(aux.id)?.codexSpeed, "standard");
    await service.setAuxiliaryExecutionOptions({
      auxiliarySessionId: aux.id,
      parentSessionId: parent.id,
      createdAt: aux.createdAt,
      executionOptions: {
        ...captureSessionExecutionOptions(aux),
        codexSpeed: "fast",
      },
    });
    assert.equal(storage.getAuxiliarySession(aux.id)?.codexSpeed, "fast");
    assert.equal(main.getSession(parent.id)?.codexSpeed, "fast");
  } finally {
    storage.close();
    main.close();
    await removeDirectoryWithRetry(directory);
  }
});

/** 一時 DB の片付けで EBUSY の場合だけ待って再試行し、ほかの失敗は呼び出し元へ返す。 */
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

// @test-value v2
// kind = "contract"
// claim = "Auxiliaryの親Session解決はcached summaryより保存済みfull Sessionを優先する"
// oracle = { type = "contract", ref = "src-electron/auxiliary-parent-session.ts" }
// fault = "古いcached summaryを親Sessionとして採用し、保存済みruntime snapshotを失う"
// observable = "resolved parent session and character runtime snapshot"
// observation_boundary = "public-boundary"
// scope = "auxiliary parent session resolution"
// lifecycle = "permanent"
// @end-test-value
/** キャッシュに親の要約があっても、保存済みの完全なセッションを優先してキャラクターの定義を取得できることを確かめる。 */
test("resolveAuxiliaryParentSession は cached summary より stored full session を優先する", async () => {
  const storedSession = {
    ...buildNewSession({
      taskTitle: "main task",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      characterRuntimeSnapshot: {
        characterId: "mate",
        name: "Mate",
        description: "Stored snapshot",
        iconFilePath: "",
        theme: { main: "#6f8cff", sub: "#6fb8c7" },
        definitionMarkdown: "# Character\n\nStored snapshot prompt.",
        definitionSha256: "stored-character-sha",
        definitionByteSize: 36,
        snapshotAt: "2026-07-03T00:00:00.000Z",
      },
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
    id: "session-main",
  };
  const cachedSession = {
    ...storedSession,
    characterRuntimeSnapshot: null,
    messages: [],
  };

  const resolved = await resolveAuxiliaryParentSession({
    parentSessionId: storedSession.id,
    /** 親 ID が一致する場合に、実行時スナップショット付きの保存済みデータを返す。 */
    getStoredSession: (sessionId) =>
      sessionId === storedSession.id ? storedSession : null,
    /** 親 ID が一致する場合に、比較対象となるキャッシュ上のデータを返す。 */
    getCachedSession: (sessionId) =>
      sessionId === cachedSession.id ? cachedSession : null,
  });

  assert.equal(resolved, storedSession);
  assert.equal(
    resolved?.characterRuntimeSnapshot?.definitionMarkdown,
    "# Character\n\nStored snapshot prompt.",
  );
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliary draft は独立正本としてCAS保存・consumeされ、古いrevisionの操作は新しい本文を消さない"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md:1" }
// fault = "古いsave/consumeが最新draftを上書きまたは消去する"
// observable = "draft read/save/consume result and durable revision"
// observation_boundary = "public-boundary"
// scope = "auxiliary-draft-cas"
// lifecycle = "permanent"
// @end-test-value
/** 下書きの保存・送信による消去・復元がリビジョンを進め、古いリビジョンからの保存や復元では新しい本文を上書きできないことを確かめる。 */
test("Auxiliary draft storage はCAS保存と送信consumeを分離する", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-draft-cas-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorage(dbPath);
  parentStorage.upsertSession(
    buildNewSession({
      id: "session-1",
      taskTitle: "parent",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
  );
  const storage = new AuxiliarySessionStorage(dbPath);
  const session = buildAuxiliarySession({ composerDraft: "legacy" });
  try {
    storage.upsertAuxiliarySession(session);
    const initial = storage.getAuxiliaryDraft(session.id);
    assert.equal(initial?.text, "legacy");
    const saved = storage.saveAuxiliaryDraft({
      auxiliarySessionId: session.id,
      parentSessionId: session.parentSessionId,
      incarnation: initial?.incarnation ?? "",
      expectedDurableRevision: initial?.durableRevision ?? 0,
      text: "latest",
      updatedAt: "2026-07-30T00:01:00.000Z",
    });
    assert.equal(saved.outcome, "saved");
    assert.equal(saved.ack?.incarnation, initial?.incarnation);
    assert.equal(saved.ack?.durableRevision, 1);
    assert.equal("text" in (saved.ack ?? {}), false);
    const stale = storage.saveAuxiliaryDraft({
      auxiliarySessionId: session.id,
      parentSessionId: session.parentSessionId,
      incarnation: initial?.incarnation ?? "",
      expectedDurableRevision: 0,
      text: "old",
      updatedAt: "2026-07-30T00:02:00.000Z",
    });
    assert.equal(stale.outcome, "stale");
    assert.equal(storage.getAuxiliaryDraft(session.id)?.text, "latest");
    const consumed = storage.consumeAuxiliaryDraft({
      auxiliarySessionId: session.id,
      parentSessionId: session.parentSessionId,
      incarnation: initial?.incarnation ?? "",
      expectedDurableRevision: 1,
    });
    assert.equal(consumed.outcome, "consumed");
    assert.equal(consumed.ack?.incarnation, initial?.incarnation);
    assert.equal(consumed.ack?.durableRevision, 2);
    assert.equal(storage.getAuxiliaryDraft(session.id)?.text, "");
    const restored = storage.saveAuxiliaryDraft({
      auxiliarySessionId: session.id,
      parentSessionId: session.parentSessionId,
      incarnation: initial?.incarnation ?? "",
      expectedDurableRevision: 2,
      text: "latest",
      updatedAt: "2026-07-30T00:03:00.000Z",
    });
    assert.equal(restored.outcome, "saved");
    const staleRestore = storage.saveAuxiliaryDraft({
      auxiliarySessionId: session.id,
      parentSessionId: session.parentSessionId,
      incarnation: initial?.incarnation ?? "",
      expectedDurableRevision: 1,
      text: "old restore",
      updatedAt: "2026-07-30T00:04:00.000Z",
    });
    assert.equal(staleRestore.outcome, "stale");
    assert.equal(storage.getAuxiliaryDraft(session.id)?.text, "latest");
  } finally {
    storage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary draft の最終transactionは親のread-only境界とdraft rowのowner不一致を拒否する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "read-only親または不整合なdraft ownerをwritableとして扱い、本文やownerを更新する"
// observable = "save/consume outcome and persisted draft record"
// observation_boundary = "public-boundary"
// scope = "auxiliary-draft-parent-boundary"
// lifecycle = "permanent"
// @end-test-value
/** 親が読み取り専用の場合も、下書きの親 ID が一致しない場合も、更新と送信消去を拒否して保存済みの行を変えないことを確かめる。 */
test("Auxiliary draft はread-only親と不整合ownerを更新しない", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-draft-boundary-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorage(dbPath);
  const storage = new AuxiliarySessionStorage(dbPath);
  const parent = buildNewSession({
    id: "session-1",
    taskTitle: "parent",
    workspaceLabel: "workspace",
    workspacePath: "C:/workspace",
    branch: "main",
    characterId: "mate",
    character: "Mate",
    characterIconPath: "",
    characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    approvalMode: DEFAULT_APPROVAL_MODE,
  });
  parentStorage.upsertSession(parent);
  const session = storage.upsertAuxiliarySession(
    buildAuxiliarySession({ composerDraft: "kept" }),
  );
  const draft = storage.getAuxiliaryDraft(session.id)!;
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      "UPDATE sessions SET access_mode = 'legacy_readonly' WHERE id = ?",
    ).run(parent.id);
    assert.equal(
      storage.saveAuxiliaryDraft({
        auxiliarySessionId: session.id,
        parentSessionId: parent.id,
        incarnation: draft.incarnation,
        expectedDurableRevision: draft.durableRevision,
        text: "must not save",
        updatedAt: "2026-07-30T00:06:00.000Z",
      }).outcome,
      "rejected",
    );
    assert.equal(
      storage.consumeAuxiliaryDraft({
        auxiliarySessionId: session.id,
        parentSessionId: parent.id,
        incarnation: draft.incarnation,
        expectedDurableRevision: draft.durableRevision,
      }).outcome,
      "rejected",
    );
    db.prepare("UPDATE sessions SET access_mode = 'active' WHERE id = ?").run(
      parent.id,
    );
    db.prepare(
      "UPDATE auxiliary_session_drafts SET parent_session_id = 'other-parent' WHERE auxiliary_session_id = ?",
    ).run(session.id);
    assert.equal(
      storage.saveAuxiliaryDraft({
        auxiliarySessionId: session.id,
        parentSessionId: parent.id,
        incarnation: draft.incarnation,
        expectedDurableRevision: draft.durableRevision,
        text: "must not reassign",
        updatedAt: "2026-07-30T00:07:00.000Z",
      }).outcome,
      "not-found",
    );
    assert.equal(
      storage.consumeAuxiliaryDraft({
        auxiliarySessionId: session.id,
        parentSessionId: parent.id,
        incarnation: draft.incarnation,
        expectedDurableRevision: draft.durableRevision,
      }).outcome,
      "not-found",
    );
    assert.deepEqual(storage.getAuxiliaryDraft(session.id), {
      ...draft,
      parentSessionId: "other-parent",
    });
  } finally {
    db.close();
    storage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "draftの最終使用時刻は旧full session保存後も一覧summaryと最新会話選択のrecencyへ投影される"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "SQLの並び順だけdraft時刻を使い、rendererへ古いsummary.updatedAtを返して再ソートを逆転させる"
// observable = "list summary updatedAt/order and latest full session id"
// observation_boundary = "public-boundary"
// scope = "auxiliary-draft-recency-projection"
// lifecycle = "permanent"
// @end-test-value
/** 古いセッション全体を保存しても、独立した下書きの新しい時刻が一覧の順序・時刻と最新セッション選択に残ることを確かめる。 */
test("Auxiliary draft recency は旧full保存後も一覧と最新会話選択へ反映される", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-draft-recency-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorage(dbPath);
  const storage = new AuxiliarySessionStorage(dbPath);
  try {
    parentStorage.upsertSession(
      buildNewSession({
        id: "parent-recency",
        taskTitle: "parent",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: DEFAULT_APPROVAL_MODE,
      }),
    );
    const first = buildAuxiliarySession({
      id: "aux-recency-first",
      parentSessionId: "parent-recency",
      updatedAt: "2026-09-19T00:10:00.000Z",
    });
    const second = buildAuxiliarySession({
      id: "aux-recency-second",
      parentSessionId: "parent-recency",
      updatedAt: "2026-09-19T00:20:00.000Z",
    });
    storage.upsertAuxiliarySession(first);
    storage.upsertAuxiliarySession(second);
    const draft = storage.getAuxiliaryDraft(first.id)!;
    assert.equal(
      storage.saveAuxiliaryDraft({
        auxiliarySessionId: first.id,
        parentSessionId: first.parentSessionId,
        incarnation: draft.incarnation,
        expectedDurableRevision: draft.durableRevision,
        text: "recent draft",
        updatedAt: "2026-09-19T01:00:00.000Z",
      }).outcome,
      "saved",
    );
    storage.upsertAuxiliarySession({
      ...first,
      updatedAt: "2026-09-19T00:05:00.000Z",
      composerDraft: "stale full value",
    });
    const summaries = storage.listAuxiliarySessions(first.parentSessionId);
    assert.equal(summaries[0]?.id, first.id);
    assert.equal(summaries[0]?.updatedAt, "2026-09-19T01:00:00.000Z");
    assert.equal(
      storage.getLatestAuxiliarySession(first.parentSessionId)?.id,
      first.id,
    );
  } finally {
    storage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliary turn draft operation はconsume後の失敗だけをCAS復元し、後続saveを古い復元で上書きしない"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "consume後のadmission失敗でdraftを失う、または後続saveを古い復元で上書きする"
// observable = "runtime callback count, quit barrier result, and durable draft text/revision"
// observation_boundary = "public-boundary"
// scope = "auxiliary-turn-draft-operation"
// lifecycle = "permanent"
// @end-test-value
/** 送信が失敗したときは消去済みの下書きを復元し、その間に保存された新しい本文があれば復元で上書きしないことを確かめる。 */
test("Auxiliary turn draft operation は失敗時復元と後続save保全を行う", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-turn-draft-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorage(dbPath);
  const auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
  parentStorage.upsertSession(
    buildNewSession({
      id: "session-1",
      taskTitle: "parent",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
  );
  const session = auxiliaryStorage.upsertAuxiliarySession(
    buildAuxiliarySession({ composerDraft: "raw draft" }),
  );
  const draft = auxiliaryStorage.getAuxiliaryDraft(session.id)!;
  const service = new AuxiliarySessionService({
    /** 対象の親に限り、同じ DB に保存された親セッションを返す。 */
    getParentSession: (id) =>
      id === "session-1" ? parentStorage.getSession(id) : null,
    /** 下書きの復元を直接再読できる実 DB のストレージを返す。 */
    getStorage: () => auxiliaryStorage,
  });
  let runs = 0;
  try {
    await assert.rejects(
      service.runAuxiliaryTurnWithDraft({
        auxiliarySessionId: session.id,
        parentSessionId: session.parentSessionId,
        incarnation: draft.incarnation,
        expectedDurableRevision: draft.durableRevision,
        userMessage: "trimmed",
        /** 送信コールバックの到達を数え、受付が失敗する経路に進ませる。 */
        run: async () => {
          runs += 1;
          throw new Error("admission failed");
        },
      }),
      /admission failed/,
    );
    assert.equal(runs, 1);
    assert.equal(
      auxiliaryStorage.getAuxiliaryDraft(session.id)?.text,
      "raw draft",
    );
    assert.equal(
      auxiliaryStorage.getAuxiliaryDraft(session.id)?.durableRevision,
      draft.durableRevision + 2,
    );

    const next = auxiliaryStorage.getAuxiliaryDraft(session.id)!;
    await assert.rejects(
      service.runAuxiliaryTurnWithDraft({
        auxiliarySessionId: session.id,
        parentSessionId: session.parentSessionId,
        incarnation: next.incarnation,
        expectedDurableRevision: next.durableRevision,
        userMessage: "ignored",
        /** 送信処理の途中で新しい下書きを保存してから失敗させ、古い本文の復元と競合させる。 */
        run: async () => {
          const current = auxiliaryStorage.getAuxiliaryDraft(session.id)!;
          const saved = auxiliaryStorage.saveAuxiliaryDraft({
            auxiliarySessionId: session.id,
            parentSessionId: session.parentSessionId,
            incarnation: current.incarnation,
            expectedDurableRevision: current.durableRevision,
            text: "new pending",
            updatedAt: "2026-07-30T00:05:00.000Z",
          });
          assert.equal(saved.outcome, "saved");
          throw new Error("runtime failed");
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.match(error.message, /draft restore failed/);
        assert.equal(error.errors[0]?.message, "runtime failed");
        return true;
      },
    );
    assert.equal(await service.waitForPendingDraftSends(), true);
    assert.equal(
      auxiliaryStorage.getAuxiliaryDraft(session.id)?.text,
      "new pending",
    );
    assert.equal(
      auxiliaryStorage.getAuxiliaryDraft(session.id)?.durableRevision,
      next.durableRevision + 2,
    );
  } finally {
    auxiliaryStorage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliaryの開始・追加入力・終端の確定本文は保存後に親Sessionへ一度通知され、通知失敗でも保存済み結果を返す"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#送信受付の共通反映" }
// fault = "本文保存を通知せず履歴再取得が起きない、別ownerへ通知する、保存前に通知する、または通知例外を保存失敗として返す"
// observable = "通知時に再取得した親IDと保存本文、通知回数、serviceの成功結果と失敗保存後の通知回数"
// observation_boundary = "public-boundary"
// scope = "AuxiliarySessionService incremental runtime message commits"
// lifecycle = "permanent"
// impact = "連続turn中の確定本文が表示から失われることと、保存済み入力の誤再送を防ぐ"
// distinction = "storage testはrenderer通知を通らず、runtime mockは実SQLite保存前後と通知例外の境界を検証しない"
// @end-test-value
/** 開始・追加入力・終端の本文が保存された後で親へ通知され、通知で例外が出ても保存結果と終端状態が保たれることを確かめる。 */
test("Auxiliaryの確定本文は保存後に親へ通知し通知失敗でも保存結果を保持する", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-runtime-notify-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorageV6(dbPath);
  const storage = new AuxiliarySessionStorage(dbPath);
  const turns = new SessionTurnStorageV6(dbPath);
  const parent = buildNewSession({
    id: "session-1",
    taskTitle: "parent",
    workspaceLabel: "workspace",
    workspacePath: "C:/workspace",
    branch: "main",
    characterId: "mate",
    character: "Mate",
    characterIconPath: "",
    characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    approvalMode: DEFAULT_APPROVAL_MODE,
  });
  const notifications: { parentId: string; texts: string[] }[] = [];
  let failNotification = false;
  const service = new AuxiliarySessionService({
    /** 通知を受け取る親セッションを実 DB から探す。 */
    getParentSession: (id) => parentStorage.getSession(id),
    /** 通知処理から確定済み本文を再読できる保存先を返す。 */
    getStorage: () => storage,
    /** 通知時点の保存済み本文と親 ID を記録し、通知側だけを失敗させられるようにする。 */
    onRuntimeMessagesCommitted: (parentId) => {
      notifications.push({
        parentId,
        texts: storage
          .getAuxiliarySession("auxiliary-session-1")!
          .messages.map((message) => message.text),
      });
      if (failNotification) throw new Error("injected notification failure");
    },
  });
  try {
    parentStorage.upsertSession(parent);
    const auxiliary = storage.upsertAuxiliarySession(buildAuxiliarySession());
    const runtime = await service.getAuxiliaryRuntimeSession(auxiliary.id);
    assert.ok(runtime);
    const running = await service.persistRunningTurnStart(
      {
        ...runtime,
        status: "running",
        runState: "running",
        messages: [{ role: "user", text: "first" }],
      },
      0,
    );
    const turn = turns.createSessionTurn({
      sessionId: auxiliary.id,
      phase: "running",
      createdAt: auxiliary.createdAt,
      provider: auxiliary.provider,
      model: auxiliary.model,
      reasoningEffort: auxiliary.reasoningEffort,
      approvalMode: auxiliary.approvalMode,
      userMessageSeq: 0,
      threadId: "",
      errorMessage: "",
    });
    const steered = await service.appendRunningInput(
      running,
      "second",
      turn.id,
    );
    const terminal = {
      ...steered,
      status: "saved" as const,
      runState: "idle" as const,
      messages: [
        ...steered.messages,
        { role: "assistant" as const, text: "answer" },
      ],
    };
    const commit = {
      sessionId: auxiliary.id,
      turnId: turn.id,
      phase: "completed" as const,
      assistantMessageSeq: 2,
      threadId: "",
      errorMessage: "",
      completedAt: auxiliary.updatedAt,
    };
    await assert.rejects(
      service.appendTerminalSession(terminal, {
        ...commit,
        turnId: turn.id + 1,
      }),
      /target mismatch/,
    );
    assert.equal(notifications.length, 2);
    failNotification = true;
    const completed = await service.appendTerminalSession(terminal, commit);
    assert.equal(completed.runState, "idle");
    assert.equal(completed.messageCount, 3);
    assert.equal(turns.getLatestSessionTurn(auxiliary.id)?.phase, "completed");
    assert.deepEqual(notifications, [
      { parentId: parent.id, texts: ["first"] },
      { parentId: parent.id, texts: ["first", "second"] },
      { parentId: parent.id, texts: ["first", "second", "answer"] },
    ]);
  } finally {
    turns.close();
    storage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary terminal markerのSQLite更新失敗では本文とartifactもrollbackされ、送信draftは復元される。成功時は同じownerのmarkerと本文を確定しdraftをconsumeする"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "本文だけをcommitした後marker更新が失敗し、保存済み応答と復元draftが併存する"
// observable = "service送信結果、storageから再取得した本文・artifact詳細・draft、turn storageのphaseとassistant位置"
// observation_boundary = "public-boundary"
// scope = "auxiliary-terminal-storage-and-draft-send"
// lifecycle = "permanent"
// impact = "応答履歴とLatest Commandの最小turnが分裂し、復元promptの再送を誘発する"
// distinction = "通常のdraft CASとruntime例外testはSQLite terminal marker更新の実故障による本文rollbackを観測しない。小さい隔離DBで保存結果を確認する"
// @end-test-value
/** 終端マーカー更新が失敗すれば応答とアーティファクトがロールバックされ、送信下書きが復元されることを成功時の確定結果と対照して確かめる。 */
test("Auxiliary terminal保存はmarker故障で本文をrollbackし送信draftと整合する", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-terminal-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorageV6(dbPath);
  const auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
  const turnStorage = new SessionTurnStorageV6(dbPath);
  const faultDb = new DatabaseSync(dbPath);
  const parent = buildNewSession({
    id: "session-1",
    taskTitle: "parent",
    workspaceLabel: "workspace",
    workspacePath: "C:/workspace",
    branch: "main",
    characterId: "mate",
    character: "Mate",
    characterIconPath: "",
    characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    approvalMode: DEFAULT_APPROVAL_MODE,
  });
  parentStorage.upsertSession(parent);
  const service = new AuxiliarySessionService({
    /** 送信処理が検証する親セッションを保存先から取得する。 */
    getParentSession: (id) => parentStorage.getSession(id),
    /** 下書きとメッセージを再読できる保存先をサービスへ渡す。 */
    getStorage: () => auxiliaryStorage,
  });
  try {
    for (const injectFault of [true, false]) {
      const auxiliary = auxiliaryStorage.upsertAuxiliarySession(
        buildAuxiliarySession({
          id: injectFault ? "aux-failure" : "aux-success",
          composerDraft: "submitted prompt",
        }),
      );
      const draft = auxiliaryStorage.getAuxiliaryDraft(auxiliary.id)!;
      assert.equal(turnStorage.getLatestSessionTurn(auxiliary.id), null);
      assert.equal(
        auxiliaryStorage.getAuxiliarySession(auxiliary.id)?.messages.length,
        0,
      );
      if (injectFault)
        faultDb.exec(`CREATE TRIGGER reject_aux_terminal BEFORE UPDATE ON session_turns_v6
        WHEN NEW.phase <> 'running' AND NEW.auxiliary_session_id = 'aux-failure'
        BEGIN SELECT RAISE(ABORT, 'injected terminal marker failure'); END`);
      let terminalSaves = 0;
      const send = service.runAuxiliaryTurnWithDraft({
        auxiliarySessionId: auxiliary.id,
        parentSessionId: auxiliary.parentSessionId,
        incarnation: draft.incarnation,
        expectedDurableRevision: draft.durableRevision,
        userMessage: "submitted prompt",
        /** ターンを開始して下書きの消去を確認し、終端保存が成功する場合と失敗する場合を作る。 */
        run: async () => {
          const runtime = await service.getAuxiliaryRuntimeSession(
            auxiliary.id,
          );
          assert.ok(runtime);
          const running = await service.persistRunningTurnStart(
            {
              ...runtime,
              status: "running",
              runState: "running",
              messages: [{ role: "user", text: "submitted prompt" }],
            },
            0,
          );
          const turn = turnStorage.createSessionTurn({
            sessionId: auxiliary.id,
            phase: "running",
            createdAt: auxiliary.createdAt,
            provider: auxiliary.provider,
            model: auxiliary.model,
            reasoningEffort: auxiliary.reasoningEffort,
            approvalMode: auxiliary.approvalMode,
            userMessageSeq: 0,
            threadId: "",
            errorMessage: "",
          });
          assert.equal(
            auxiliaryStorage.getAuxiliaryDraft(auxiliary.id)?.text,
            "",
          );
          assert.equal(
            turnStorage.getLatestSessionTurn(auxiliary.id)?.phase,
            "running",
          );
          terminalSaves += 1;
          await service.upsertTerminalAuxiliaryRuntimeSession(
            {
              ...running,
              status: "saved",
              runState: "idle",
              messages: [
                ...running.messages,
                {
                  role: "assistant",
                  text: "completed response",
                  artifact: {
                    title: "terminal artifact",
                    activitySummary: ["done"],
                    changedFiles: [],
                    runChecks: [],
                  },
                },
              ],
            },
            {
              sessionId: auxiliary.id,
              turnId: turn.id,
              phase: "completed",
              assistantMessageSeq: 1,
              threadId: "completed-thread",
              completedAt: "2026-10-10T00:00:00.000Z",
              errorMessage: "",
            },
            { confirmedFinalAssistantText: "completed response" },
          );
        },
      });
      if (injectFault)
        await assert.rejects(send, /injected terminal marker failure/);
      else await send;
      assert.equal(terminalSaves, 1);
      const stored = await service.getAuxiliarySession(auxiliary.id);
      assert.ok(stored);
      assert.equal(stored.runState, injectFault ? "running" : "idle");
      assert.equal(stored.messages.length, injectFault ? 1 : 2);
      assert.equal(stored.composerDraft, injectFault ? "submitted prompt" : "");
      assert.equal(
        auxiliaryStorage.getAuxiliaryMessageArtifactDetail(auxiliary.id, 1)
          ?.title ?? null,
        injectFault ? null : "terminal artifact",
      );
      const marker = turnStorage.getLatestSessionTurn(auxiliary.id);
      assert.equal(marker?.phase, injectFault ? "running" : "completed");
      assert.equal(marker?.assistantMessageSeq ?? null, injectFault ? null : 1);
      if (!injectFault)
        assert.equal(stored.messages[1]?.text, "completed response");
    }
  } finally {
    faultDb.close();
    turnStorage.close();
    auxiliaryStorage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "実行中Auxiliaryのdraft保存は受付状態から独立し、consumeはMainの許可を検証してsteer失敗時の本文をCAS復元する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "受付停止中のdraft保存を拒否する、rendererフラグで実行中consumeを許可する、またはsteer失敗時に本文を失う"
// observable = "service save結果、steer callback回数、永続draft本文/revision"
// observation_boundary = "public-boundary"
// scope = "Auxiliary running input durable draft"
// lifecycle = "permanent"
// impact = "入力消失または権限を検証しない実行中送信"
// distinction = "通常idle consume testはrunning中の保存とMainによるconsume受付検証を通らない"
// @end-test-value
/** 実行中も下書きは保存できるが、送信は Main の入力許可を必要とし、許可された送信が失敗しても本文を復元することを確かめる。 */
test("Auxiliary実行中inputはMainの許可とdurable revisionを検証し失敗本文を保持する", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-steer-draft-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorage(dbPath);
  const storage = new AuxiliarySessionStorage(dbPath);
  const parent = parentStorage.upsertSession(
    buildNewSession({
      id: "session-1",
      taskTitle: "parent",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
  );
  const session = storage.upsertAuxiliarySession(
    buildAuxiliarySession({ runState: "running", composerDraft: "additional" }),
  );
  let available = false;
  const service = new AuxiliarySessionService({
    /** 入力許可を検査する対象の親を返す。 */
    getParentSession: () => parent,
    /** 下書きのリビジョンを再読できる保存先を渡す。 */
    getStorage: () => storage,
    /** Main 側の追加入力許可をテストから切り替える。 */
    canAcceptAuxiliaryInput: () => available,
  });
  try {
    const draft = storage.getAuxiliaryDraft(session.id)!;
    assert.equal(
      (
        await service.saveAuxiliaryDraft({
          auxiliarySessionId: session.id,
          parentSessionId: parent.id,
          incarnation: draft.incarnation,
          expectedDurableRevision: draft.durableRevision,
          text: "input",
          updatedAt: "2026-10-04T00:00:00Z",
        })
      ).outcome,
      "saved",
    );
    const saved = storage.getAuxiliaryDraft(session.id)!;
    let calls = 0;
    const input = {
      auxiliarySessionId: session.id,
      parentSessionId: parent.id,
      incarnation: saved.incarnation,
      expectedDurableRevision: saved.durableRevision,
      userMessage: "input",
      allowRunningInput: true,
      /** 入力処理に到達した回数を記録し、実行中ターンが終了した場合を再現する。 */
      run: async () => {
        calls += 1;
        throw new Error("turn ended");
      },
    };
    await assert.rejects(
      service.runAuxiliaryInputWithDraft(input),
      /draft changed/,
    );
    assert.equal(calls, 0);
    assert.deepEqual(storage.getAuxiliaryDraft(session.id), saved);
    available = true;
    await assert.rejects(
      service.runAuxiliaryInputWithDraft({
        ...input,
        expectedDurableRevision: saved.durableRevision - 1,
      }),
      /draft changed/,
    );
    await assert.rejects(
      service.runAuxiliaryInputWithDraft(input),
      /turn ended/,
    );
    assert.equal(calls, 1);
    const restored = storage.getAuxiliaryDraft(session.id)!;
    assert.equal(restored.text, "input");
    assert.equal(restored.durableRevision, saved.durableRevision + 2);
    assert.equal(await service.waitForPendingDraftSends(), true);
  } finally {
    storage.close();
    parentStorage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliary入力のACK待ち中の編集は受付停止後も成功・拒否後のdurable revisionへ通常CAS保存される"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "terminalまたはcancel後のrunning行を理由にqueued編集の保存や失敗復元を拒否する"
// observable = "owner flush完了、hasPending、永続draft本文/revision、stale保存結果"
// observation_boundary = "public-boundary"
// scope = "Auxiliary ACK and terminal draft persistence"
// lifecycle = "permanent"
// impact = "受付待ちの通常編集が未保存となり、終了時に失われたり不要なRetryを要求されたりする"
// distinction = "owner単体testとidle保存testでは実serviceとSQLiteのrunning状態・consume・ACK待ち・受付停止の競合を通らない。小さい二通りの順序確認で保存境界を維持する"
// @end-test-value
/** ACK を待つ間に編集した本文が、入力受付の停止後も成功・拒否それぞれの最新リビジョンへ保存されることを確かめる。 */
test("Auxiliary ACK待ち中の編集は受付停止後も成功・拒否の現在revisionへ保存する", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-ack-draft-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorage(dbPath);
  const storage = new AuxiliarySessionStorage(dbPath);
  const parent = parentStorage.upsertSession(
    buildNewSession({
      id: "session-1",
      taskTitle: "parent",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
  );
  let available = true;
  const service = new AuxiliarySessionService({
    /** ACK 待ちの入力を扱う補助セッションの親を返す。 */
    getParentSession: () => parent,
    /** ACK 後の最新リビジョンを確認する保存先を返す。 */
    getStorage: () => storage,
    /** 入力の受付状態だけを切り替え、通常の下書き保存への影響を検査できるようにする。 */
    canAcceptAuxiliaryInput: () => available,
  });
  try {
    for (const accepted of [true, false]) {
      available = true;
      const session = storage.upsertAuxiliarySession(
        buildAuxiliarySession({
          id: `aux-ack-${accepted}`,
          runState: "running",
          composerDraft: "sent input",
        }),
      );
      const owner = new AuxiliaryDraftPersistenceOwner({
        /** 保存所有者の初期状態をサービス経由で読み取る。 */
        load: () => service.getAuxiliaryDraft(session.id),
        /** 所有者のリビジョンで条件付き保存し、ACK で返されたリビジョンを次の編集に引き継ぐ。 */
        save: async (record) => {
          const result = await service.saveAuxiliaryDraft({
            ...record,
            expectedDurableRevision: record.durableRevision,
          });
          return result.outcome === "saved" && result.ack
            ? { outcome: "saved", record: { ...record, ...result.ack } }
            : {
                outcome:
                  result.outcome === "saved" ? "rejected" : result.outcome,
              };
        },
        /** 時刻のばらつきをなくし、保存順をリビジョンで比較できるようにする。 */
        now: () => "2026-10-04T00:00:00Z",
        debounceMs: 0,
      });
      const initial = (await owner.ensureLoaded())!;
      let dispatch!: () => void;
      const dispatched = new Promise<void>((resolve) => {
        dispatch = resolve;
      });
      let finish!: () => void;
      const ack = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const sending = owner.withDraftConsumption(() =>
        service.runAuxiliaryInputWithDraft({
          auxiliarySessionId: session.id,
          parentSessionId: parent.id,
          incarnation: initial.incarnation,
          expectedDurableRevision: initial.durableRevision,
          userMessage: initial.text,
          /** 入力が配送されたことを通知して ACK を待ち、拒否ケースだけ例外を返す。 */
          run: async () => {
            dispatch();
            await ack;
            if (!accepted) throw new Error("input rejected after dispatch");
          },
        }),
      );
      const sendResult = accepted
        ? sending
        : assert.rejects(sending, /input rejected after dispatch/);
      await dispatched;
      const queued = owner.enqueue("edited during ACK");
      const flushing = owner.flush();
      available = false;
      assert.equal(
        storage.getAuxiliarySessionStatus(session.id)?.runState,
        "running",
      );
      assert.equal(storage.getAuxiliaryDraft(session.id)?.text, "");
      finish();
      await sendResult;
      await queued;
      await flushing;
      assert.equal(owner.hasPending, false);
      const persisted = storage.getAuxiliaryDraft(session.id)!;
      assert.equal(persisted.text, "edited during ACK");
      assert.equal(persisted.incarnation, initial.incarnation);
      assert.equal(
        persisted.durableRevision,
        initial.durableRevision + (accepted ? 2 : 3),
      );
      assert.equal(
        (
          await service.saveAuxiliaryDraft({
            ...initial,
            expectedDurableRevision: initial.durableRevision,
            text: "stale edit",
          })
        ).outcome,
        "stale",
      );
      assert.deepEqual(storage.getAuxiliaryDraft(session.id), persisted);
    }
  } finally {
    storage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliary送信の終了待ちは先にsettleした復元失敗も再保存まで保持し、永続済の編集・削除・再作成を上書きせず解消する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "DB closeが送信runまたは失敗時復元より先に進み、再起動後にconsume済みdraftが空になる"
// observable = "pending barrier settlement, repeated quit failure after send settlement, restored SQLite draft after reopening, and unchanged later durable state"
// observation_boundary = "public-boundary"
// scope = "auxiliary-send-settlement-barrier"
// lifecycle = "permanent"
// @end-test-value
/** 終了待ちが送信と SQLite への下書き復元を待ち、再試行でも後続の保存・削除・再作成を巻き戻さないことを確かめる。 */
test("Auxiliary送信の終了待ちは実SQLiteのconsumeと復元保存まで待つ", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-send-settlement-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorage(dbPath);
  let auxiliaryStorage: AuxiliarySessionStorage | null =
    new AuxiliarySessionStorage(dbPath);
  const parent = buildNewSession({
    id: "session-send-settlement",
    taskTitle: "parent",
    workspaceLabel: "workspace",
    workspacePath: "C:/workspace",
    branch: "main",
    characterId: "mate",
    character: "Mate",
    characterIconPath: "",
    characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    approvalMode: DEFAULT_APPROVAL_MODE,
  });
  parentStorage.upsertSession(parent);
  let heldRestore: Promise<void> | null = null;
  let notifyRestoreStarted: (() => void) | undefined;
  let failRestore = false;
  const service = new AuxiliarySessionService({
    /** 対象の親だけを DB から読み込み、送信前提を検証できるようにする。 */
    getParentSession: (id) =>
      id === parent.id ? parentStorage.getSession(id) : null,
    /** 開いている実ストレージに、下書き復元の完了時点を制御する代理を重ねる。 */
    getStorage: () => {
      if (!auxiliaryStorage) throw new Error("storage closed");
      // 本番の Worker アダプターは非同期なので、保存境界だけを保留する。
      const storage = auxiliaryStorage;
      return new Proxy(storage, {
        /** 下書き保存だけに待機または失敗を挿入し、他の操作は元の SQLite ストレージに委ねる。 */
        get(target, key) {
          if (key === "saveAuxiliaryDraft")
            return async (
              input: Parameters<typeof storage.saveAuxiliaryDraft>[0],
            ) => {
              notifyRestoreStarted?.();
              if (heldRestore) await heldRestore;
              if (failRestore) throw new Error("injected restore failure");
              return storage.saveAuxiliaryDraft(input);
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  });
  let releaseRun!: () => void;
  let runStarted: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    runStarted = resolve;
  });
  const runGate = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });
  let releaseLookup!: () => void;
  const lookupGate = new Promise<void>((resolve) => {
    releaseLookup = resolve;
  });
  try {
    const session = auxiliaryStorage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-send-settlement",
        parentSessionId: parent.id,
        composerDraft: "deferred draft",
      }),
    );
    const initial = auxiliaryStorage.getAuxiliaryDraft(session.id)!;
    const operation = service.trackPendingDraftSend(async () => {
      await lookupGate;
      return await service.runAuxiliaryTurnWithDraft({
        auxiliarySessionId: session.id,
        parentSessionId: parent.id,
        incarnation: initial.incarnation,
        expectedDurableRevision: initial.durableRevision,
        userMessage: "deferred draft",
        /** 送信が開始したことを通知し、実行の保留を解いたときに失敗させる。 */
        run: async () => {
          runStarted?.();
          await runGate;
          throw new Error("runtime failed after admission");
        },
      });
    });
    let barrierSettled = false;
    const barrier = service.waitForPendingDraftSends().then((result) => {
      barrierSettled = true;
      return result;
    });
    releaseLookup();
    await started;
    assert.equal(
      barrierSettled,
      false,
      "quit must wait even if only the outer IPC lookup existed at the barrier",
    );
    assert.equal(auxiliaryStorage.getAuxiliaryDraft(session.id)?.text, "");
    let releaseRestore!: () => void;
    heldRestore = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const restoreStarted = new Promise<void>((resolve) => {
      notifyRestoreStarted = resolve;
    });
    releaseRun();
    await restoreStarted;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      barrierSettled,
      false,
      "a failed run is not settled until its restoration save finishes",
    );
    releaseRestore();
    await assert.rejects(operation, /runtime failed after admission/);
    assert.equal(await barrier, true);
    heldRestore = null;

    auxiliaryStorage.close();
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    assert.equal(
      auxiliaryStorage.getAuxiliaryDraft(session.id)?.text,
      "deferred draft",
    );

    const failedSession = auxiliaryStorage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-send-settlement-failed",
        parentSessionId: parent.id,
        composerDraft: "must restore",
      }),
    );
    const failedInitial = auxiliaryStorage.getAuxiliaryDraft(failedSession.id)!;
    let releaseFailedRun!: () => void;
    const failedRun = new Promise<void>((resolve) => {
      releaseFailedRun = resolve;
    });
    let failedStarted: (() => void) | null = null;
    const failedStartedPromise = new Promise<void>((resolve) => {
      failedStarted = resolve;
    });
    let releaseFailedLookup!: () => void;
    const failedLookup = new Promise<void>((resolve) => {
      releaseFailedLookup = resolve;
    });
    const failedOperation = service.trackPendingDraftSend(async () => {
      await failedLookup;
      return service.runAuxiliaryTurnWithDraft({
        auxiliarySessionId: failedSession.id,
        parentSessionId: parent.id,
        incarnation: failedInitial.incarnation,
        expectedDurableRevision: failedInitial.durableRevision,
        userMessage: "must restore",
        /** 実行の失敗時点を制御し、続く復元保存の失敗を終了待ちから観測できるようにする。 */
        run: async () => {
          failedStarted?.();
          await failedRun;
          throw new Error("runtime failed");
        },
      });
    });
    const failedBarrier = service.waitForPendingDraftSends();
    releaseFailedLookup();
    await failedStartedPromise;
    failRestore = true;
    releaseFailedRun();
    await assert.rejects(failedOperation, /draft restore failed/);
    assert.equal(await failedBarrier, false);
    assert.equal(
      auxiliaryStorage.getAuxiliaryDraft(failedSession.id)?.text,
      "",
    );
    // この送信が完了する時点で、別の Window がまだ ACK を待っている場合がある。
    // Main 側の待機を後から開始しても、復元の失敗を見失ってはならない。
    assert.equal(await service.waitForPendingDraftSends(), false);
    assert.equal(await service.waitForPendingDraftSends(), false);

    failRestore = false;
    let releaseRetry!: () => void;
    heldRestore = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    const retryStarted = new Promise<void>((resolve) => {
      notifyRestoreStarted = resolve;
    });
    let retrySettled = false;
    const retry = service.waitForPendingDraftSends().then((result) => {
      retrySettled = true;
      return result;
    });
    await retryStarted;
    assert.equal(retrySettled, false);
    releaseRetry();
    assert.equal(await retry, true);
    heldRestore = null;
    assert.equal(await service.waitForPendingDraftSends(), true);
    auxiliaryStorage.close();
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    assert.equal(
      auxiliaryStorage.getAuxiliaryDraft(failedSession.id)?.text,
      "must restore",
    );

    for (const resolution of ["saved", "deleted", "recreated"] as const) {
      const laterSession = auxiliaryStorage.upsertAuxiliarySession(
        buildAuxiliarySession({
          id: `aux-recovery-${resolution}`,
          parentSessionId: parent.id,
          composerDraft: "old failed draft",
        }),
      );
      const original = auxiliaryStorage.getAuxiliaryDraft(laterSession.id)!;
      failRestore = true;
      await assert.rejects(
        service.runAuxiliaryTurnWithDraft({
          auxiliarySessionId: laterSession.id,
          parentSessionId: parent.id,
          incarnation: original.incarnation,
          expectedDurableRevision: original.durableRevision,
          userMessage: original.text,
          /** 送信に失敗し、後続の永続変更があるケースの復元処理へ進ませる。 */
          run: async () => {
            throw new Error("runtime failed");
          },
        }),
        /draft restore failed/,
      );
      failRestore = false;
      if (resolution === "saved") {
        const consumed: AuxiliaryDraftRecord =
          auxiliaryStorage.getAuxiliaryDraft(laterSession.id)!;
        assert.equal(
          (
            await service.saveAuxiliaryDraft({
              auxiliarySessionId: laterSession.id,
              parentSessionId: parent.id,
              incarnation: consumed.incarnation,
              expectedDurableRevision: consumed.durableRevision,
              text: "",
              updatedAt: "2026-09-20T00:00:00.000Z",
            })
          ).outcome,
          "saved",
          "a deliberate empty edit also supersedes recovery",
        );
      } else {
        auxiliaryStorage.deleteAuxiliarySessionsForParent(parent.id);
        if (resolution === "recreated") {
          auxiliaryStorage.upsertAuxiliarySession({
            ...laterSession,
            composerDraft: "replacement",
          });
          assert.notEqual(
            auxiliaryStorage.getAuxiliaryDraft(laterSession.id)?.incarnation,
            original.incarnation,
          );
        }
      }
      const expected = auxiliaryStorage.getAuxiliaryDraft(laterSession.id);
      assert.equal(await service.waitForPendingDraftSends(), true);
      assert.deepEqual(
        auxiliaryStorage.getAuxiliaryDraft(laterSession.id),
        expected,
      );
    }
  } finally {
    auxiliaryStorage?.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "旧Auxiliary schemaの初期化はcreated_at列を補完し、現行の最終使用順indexだけを保持する"
// oracle = { type = "contract", ref = "docs/design/database-schema.md:5" }
// fault = "created_atなしの既存tableを初期化できないか、旧作成順indexを残して最終使用順indexを欠落させる"
// observable = "auxiliary_sessionsのcolumnsとindex names"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-schema-upgrade"
// lifecycle = "permanent"
// @end-test-value
/** created_at がない旧テーブルを開き、列の補完と最終使用順の索引への切替を確認する。 */
test("AuxiliarySessionStorage は created_at なしの旧 auxiliary_sessions を初期化できる", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-legacy-schema-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let legacyDb: DatabaseSync | null = null;
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;

  try {
    legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE auxiliary_sessions (
        id TEXT PRIMARY KEY,
        parent_session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);
    legacyDb.close();
    legacyDb = null;

    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    auxiliaryStorage.close();
    auxiliaryStorage = null;

    let db = new DatabaseSync(dbPath);
    try {
      const columns = (
        db
          .prepare("PRAGMA table_info(auxiliary_sessions)")
          .all() as SqliteColumnInfoRow[]
      ).map((column) => column.name);
      assert.equal(columns.includes("created_at"), true);

      const indexes = (
        db
          .prepare("PRAGMA index_list(auxiliary_sessions)")
          .all() as SqliteIndexListRow[]
      ).map((row) => row.name);
      assert.equal(
        indexes.includes("idx_auxiliary_sessions_parent_updated"),
        true,
      );
      db.exec(`
        CREATE INDEX idx_auxiliary_sessions_parent_created
          ON auxiliary_sessions(parent_session_id, created_at ASC)
      `);
    } finally {
      db.close();
    }

    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    auxiliaryStorage.close();
    auxiliaryStorage = null;

    db = new DatabaseSync(dbPath);
    try {
      const indexes = (
        db
          .prepare("PRAGMA index_list(auxiliary_sessions)")
          .all() as SqliteIndexListRow[]
      ).map((row) => row.name);
      assert.equal(
        indexes.includes("idx_auxiliary_sessions_parent_updated"),
        true,
      );
      assert.equal(
        indexes.includes("idx_auxiliary_sessions_parent_created"),
        false,
      );
    } finally {
      db.close();
    }
  } finally {
    legacyDb?.close();
    auxiliaryStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary一覧は保存済み軽量summaryからiconとpreviewを返し、transcriptとCharacter定義を返さない"
// oracle = { type = "contract", ref = "issue-710-lightweight-auxiliary-summary" }
// fault = "一覧取得のたびにpayload_jsonを再投影し、全文やsnapshot定義をsummaryへ混ぜる"
// observable = "listAuxiliarySessionsの返却summary"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-storage-summary"
// lifecycle = "permanent"
// @end-test-value
/** 保存した要約からアイコンと応答の冒頭を取得でき、一覧には本文・下書き・キャラクター定義を含めないことを確かめる。 */
test("AuxiliarySessionStorage は軽量summaryを保存して再読込する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-summary-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  const storage = new AuxiliarySessionStorage(dbPath);
  try {
    storage.upsertAuxiliarySession({
      id: "aux-summary",
      parentSessionId: "parent-summary",
      runState: "idle",
      title: "Auxiliary",
      provider: "codex",
      catalogRevision: 1,
      model: "gpt-5.4",
      reasoningEffort: "medium",
      approvalMode: DEFAULT_APPROVAL_MODE,
      codexSandboxMode: DEFAULT_CODEX_SANDBOX_MODE,
      codexSpeed: "standard",
      codexReviewer: "user",
      customAgentName: "",
      threadId: "thread-1",
      composerDraft: "draft must stay out of summary",
      messages: [
        { role: "assistant", text: "transcript must stay out of summary" },
      ],
      displayAfterMessageIndex: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      characterId: "char-1",
      characterRuntimeSnapshot: {
        characterId: "char-1",
        name: "Character 1",
        description: "",
        iconFilePath: "characters/char-1/icon.png",
        theme: { main: "#6f8cff", sub: "#6fb8c7" },
        definitionMarkdown: "# Character 1",
        definitionSha256: "char-1-sha",
        definitionByteSize: 14,
        snapshotAt: "2026-01-01T00:00:00.000Z",
      },
      characterIconPath: "characters/char-1/icon.png",
      preview: "確定応答の冒頭",
    });

    const summary = storage.listAuxiliarySessions("parent-summary")[0];
    assert.equal(summary?.preview, "確定応答の冒頭");
    assert.equal(summary?.characterIconPath, "characters/char-1/icon.png");
    assert.equal("messages" in (summary ?? {}), false);
    assert.equal("composerDraft" in (summary ?? {}), false);
    assert.equal("characterRuntimeSnapshot" in (summary ?? {}), false);
  } finally {
    storage.close();
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary session message は payload JSON と再起動後の読込で bookmark state を保持する"
// oracle = { type = "contract", ref = "docs/features/message-bookmark-filter.md: 永続化" }
// fault = "Auxiliary本文のbookmark stateをpayloadへ保存しない、または再読込時に落とす"
// observable = "upsertAuxiliarySessionとgetAuxiliarySessionが返すmessagesのisBookmarked"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-storage-message-bookmark"
// lifecycle = "permanent"
// impact = "右Paneのbookmark filterと本文の状態が再起動後に食い違う"
// distinction = "UIの表示やtypecheckでは確認できないAuxiliary payloadの永続化を実ストレージで確認する"
// @end-test-value
/** Bookmark 付きと未指定のメッセージを保存し、開き直してもそれぞれの状態が保持されることを確かめる。 */
test("Auxiliary message は bookmark state を再読込後も保持する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-message-bookmark-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let storage: AuxiliarySessionStorage | null = null;
  try {
    storage = new AuxiliarySessionStorage(dbPath);
    const session = storage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-message-bookmark",
        parentSessionId: "parent-message-bookmark",
        messages: [
          { role: "user", text: "bookmark me", isBookmarked: true },
          { role: "assistant", text: "ordinary message" },
        ],
      }),
    );

    assert.equal(session.messages[0]?.isBookmarked, true);
    storage.close();
    storage = new AuxiliarySessionStorage(dbPath);
    assert.equal(
      storage.getAuxiliarySession(session.id)?.messages[0]?.isBookmarked,
      true,
    );
    assert.equal(
      storage.getAuxiliarySession(session.id)?.messages[1]?.isBookmarked,
      undefined,
    );
  } finally {
    storage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary summaryは既存契約どおり最終使用順を維持する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md: per-session persistence and lifecycle" }
// fault = "保存時刻の比較または同時刻のID tie-breakを誤り、最終使用順の一覧を返さない"
// observable = "listAuxiliarySessionsの返却ID順"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-storage-order"
// lifecycle = "permanent"
// distinction = "bookmark state保存の変更とは別に、一覧の既存order contractを実ストレージで確認する"
// @end-test-value
/** 保存済みの補助セッションが最終使用順に並び、同時刻でも ID で順序が定まることを確かめる。 */
test("AuxiliarySessionStorage は最終使用順で一覧を返す", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-order-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  const storage = new AuxiliarySessionStorage(dbPath);
  try {
    storage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-created-later",
        parentSessionId: "parent-order",
        createdAt: "2026-01-03T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    storage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-last-used",
        parentSessionId: "parent-order",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-03T00:00:00.000Z",
      }),
    );
    storage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-same-time-a",
        parentSessionId: "parent-order",
        createdAt: "2026-01-04T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    );
    storage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-same-time-b",
        parentSessionId: "parent-order",
        createdAt: "2026-01-02T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
    );

    assert.deepEqual(
      storage
        .listAuxiliarySessions("parent-order")
        .map((summary) => summary.id),
      [
        "aux-last-used",
        "aux-same-time-b",
        "aux-same-time-a",
        "aux-created-later",
      ],
    );
  } finally {
    storage.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliaryの新規作成はtitleとpreviewを空にし、不正optionの再送を拒否する。作成・更新・再読込は各会話のruntime option、draft、thread、preview、親境界を保つ"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "既存clientRequestIdの再送で入力検証を迂回する、複数Auxiliaryやstale保存で別会話の状態を上書きする、初期titleやpreviewを誤表示する、または親境界を越えて残す"
// observable = "既存clientRequestId付き不正optionのreject、作成時のtitleとpreview、再読込・runtime upsert・stale update・parent filteringの公開結果、実行設定更新後の保存専用catalogRevision保持"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-service"
// lifecycle = "permanent"
// @end-test-value
/** 新規作成時の空の表示と起動設定を確認し、古い保存要求でも新しい下書きや実行設定が保たれ、別会話や親境界を越えて変更しないことを確かめる。 */
test("AuxiliarySessionService は親の作業 context と未指定 runtime option の既定値で Auxiliary session を復元する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-session-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let sessionStorage: SessionStorage | null = null;
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;

  try {
    sessionStorage = new SessionStorage(dbPath);
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    const parent = {
      ...buildNewSession({
        taskTitle: "main task",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: DEFAULT_APPROVAL_MODE,
        allowedAdditionalDirectories: ["C:/shared"],
      }),
      id: "session-main",
      provider: "codex",
      model: "gpt-5.4",
      reasoningEffort: "high" as const,
      codexSandboxMode: "workspace-write-network" as const,
    };
    sessionStorage.upsertSession(parent);
    let activeModelCatalog = buildTestModelCatalogSnapshot();

    const service = new AuxiliarySessionService({
      /** 親の作業コンテキストを保存されたセッションから取得する。 */
      getParentSession: (parentSessionId) =>
        sessionStorage?.getSession(parentSessionId) ?? null,
      /** 現在開いている補助セッションの保存先を返す。 */
      getStorage: () => auxiliaryStorage!,
      /** カタログ切替前後の設定を検査できるよう、現在のカタログを返す。 */
      getModelCatalogSnapshot: () => activeModelCatalog,
    });

    const auxiliary = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: parent.provider,
      clientRequestId: "create-1",
    });
    await assert.rejects(
      service.createAuxiliarySession({
        parentSessionId: parent.id,
        provider: "copilot",
        approvalMode: "invalid" as never,
        clientRequestId: "create-1",
      }),
      /approvalMode/,
    );
    assert.equal(auxiliary.parentSessionId, parent.id);
    assert.equal(auxiliary.runState, "idle");
    assert.equal(auxiliary.title, "");
    assert.equal(auxiliary.preview, "");
    assert.equal(auxiliary.provider, parent.provider);
    assert.equal(auxiliary.model, parent.model);
    assert.equal(auxiliary.reasoningEffort, parent.reasoningEffort);
    assert.equal(auxiliary.approvalMode, DEFAULT_APPROVAL_MODE);
    assert.equal(auxiliary.codexSandboxMode, DEFAULT_CODEX_SANDBOX_MODE);
    assert.equal(auxiliary.codexSpeed, "standard");
    assert.deepEqual(
      (await service.getAuxiliaryRuntimeSession(auxiliary.id))
        ?.allowedAdditionalDirectories,
      ["C:/shared"],
    );
    assert.equal(
      auxiliary.displayAfterMessageIndex,
      parent.messages.length - 1,
    );

    const sameActive = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: "copilot",
      clientRequestId: "create-2",
    });
    assert.notEqual(sameActive.id, auxiliary.id);
    assert.equal((await service.listAuxiliarySessions(parent.id)).length, 2);
    const untouchedSibling = await service.getAuxiliarySession(sameActive.id);
    assert.ok(untouchedSibling);

    const updated = await service.updateAuxiliarySession({
      ...auxiliary,
      composerDraft: "review this diff",
      messages: [{ role: "assistant", text: "finding" }],
    });
    const updatedDraft = await service.getAuxiliaryDraft(auxiliary.id);
    assert.ok(updatedDraft);
    assert.equal(
      (
        await service.saveAuxiliaryDraft({
          auxiliarySessionId: auxiliary.id,
          parentSessionId: auxiliary.parentSessionId,
          incarnation: updatedDraft.incarnation,
          expectedDurableRevision: updatedDraft.durableRevision,
          text: "review this diff",
          updatedAt: "2026-05-23T00:00:00.000Z",
        })
      ).outcome,
      "saved",
    );
    assert.equal(
      (await service.getAuxiliarySession(auxiliary.id))?.composerDraft,
      "review this diff",
    );
    assert.equal(
      (await service.listAuxiliarySessions(parent.id)).some(
        (entry) => entry.id === updated.id,
      ),
      true,
    );
    const siblingAfterUpdate = await service.getAuxiliarySession(sameActive.id);
    assert.equal(siblingAfterUpdate?.provider, untouchedSibling.provider);
    assert.equal(siblingAfterUpdate?.threadId, untouchedSibling.threadId);
    assert.equal(
      siblingAfterUpdate?.composerDraft,
      untouchedSibling.composerDraft,
    );
    assert.deepEqual(siblingAfterUpdate?.messages, untouchedSibling.messages);

    const movedDisplayAnchor = await service.updateAuxiliarySession({
      ...updated,
      displayAfterMessageIndex: 3,
    });
    assert.equal(movedDisplayAnchor.displayAfterMessageIndex, 3);
    const staleDraftWithOldDisplayAnchor = await service.updateAuxiliarySession(
      {
        ...movedDisplayAnchor,
        composerDraft: "stale draft with old anchor",
      },
    );
    assert.equal(staleDraftWithOldDisplayAnchor.displayAfterMessageIndex, 3);

    const runtimeSession = await service.getAuxiliaryRuntimeSession(
      movedDisplayAnchor.id,
    );
    assert.ok(runtimeSession);
    const persistedRuntime = await service.upsertAuxiliaryRuntimeSession(
      {
        ...runtimeSession,
        messages: [
          ...runtimeSession.messages,
          { role: "assistant", text: "done" },
        ],
        updatedAt: "2026-05-24T00:00:00.000Z",
      },
      { confirmedFinalAssistantText: "done" },
    );
    assert.equal(persistedRuntime.composerDraft, "review this diff");
    assert.equal(persistedRuntime.codexSandboxMode, DEFAULT_CODEX_SANDBOX_MODE);
    assert.equal(persistedRuntime.preview, "done");
    for (const runState of ["running", "error", "idle"] as const) {
      const preserved = await service.upsertAuxiliaryRuntimeSession({
        ...runtimeSession,
        runState,
        messages: [
          ...persistedRuntime.messages,
          { role: "assistant", text: "中間通知" },
        ],
        updatedAt: `2026-05-24T00:00:0${runState === "running" ? "1" : runState === "error" ? "2" : "3"}.000Z`,
      });
      assert.equal(preserved.preview, "done");
    }
    const staleDraftUpdate = await service.updateAuxiliarySession({
      ...updated,
      composerDraft: "review this diff",
    });
    assert.equal(staleDraftUpdate.composerDraft, "review this diff");
    assert.equal(
      staleDraftUpdate.messages.length,
      (await service.getAuxiliarySession(movedDisplayAnchor.id))?.messages
        .length,
    );

    const migratedAuxiliary = auxiliaryStorage.upsertAuxiliarySession({
      ...staleDraftUpdate,
      catalogRevision: staleDraftUpdate.catalogRevision + 1,
      model: "gpt-5.4-mini",
      reasoningEffort: "medium",
      threadId: "",
    });
    activeModelCatalog = buildTestModelCatalogSnapshot();
    const staleRendererSave = await service.updateAuxiliarySession({
      ...staleDraftUpdate,
      catalogRevision: auxiliary.catalogRevision,
      model: auxiliary.model,
      reasoningEffort: auxiliary.reasoningEffort,
      threadId: "",
      composerDraft: "draft after catalog reset",
    });
    const resetDraft = await service.getAuxiliaryDraft(staleRendererSave.id);
    assert.ok(resetDraft);
    await service.saveAuxiliaryDraft({
      auxiliarySessionId: staleRendererSave.id,
      parentSessionId: staleRendererSave.parentSessionId,
      incarnation: resetDraft.incarnation,
      expectedDurableRevision: resetDraft.durableRevision,
      text: "draft after catalog reset",
      updatedAt: "2026-05-23T00:01:00.000Z",
    });
    assert.equal(
      staleRendererSave.catalogRevision,
      migratedAuxiliary.catalogRevision,
    );
    assert.equal(staleRendererSave.model, "gpt-5.4-mini");
    assert.equal(staleRendererSave.reasoningEffort, "medium");
    assert.equal(staleRendererSave.threadId, "");
    assert.equal(
      (await service.getAuxiliarySession(staleRendererSave.id))?.composerDraft,
      "draft after catalog reset",
    );

    const sessionBeforeCredentialReset =
      auxiliaryStorage.upsertAuxiliarySession({
        ...staleRendererSave,
        threadId: "aux-thread-before-reset",
      });
    const sessionAfterCredentialReset = auxiliaryStorage.upsertAuxiliarySession(
      {
        ...sessionBeforeCredentialReset,
        threadId: "",
      },
    );
    const staleThreadRendererSave = await service.updateAuxiliarySession({
      ...sessionBeforeCredentialReset,
      composerDraft: "draft after credential reset",
    });
    assert.equal(
      staleThreadRendererSave.catalogRevision,
      sessionAfterCredentialReset.catalogRevision,
    );
    assert.equal(
      staleThreadRendererSave.model,
      sessionAfterCredentialReset.model,
    );
    assert.equal(staleThreadRendererSave.threadId, "");
    const credentialDraft = await service.getAuxiliaryDraft(
      staleThreadRendererSave.id,
    );
    assert.ok(credentialDraft);
    await service.saveAuxiliaryDraft({
      auxiliarySessionId: staleThreadRendererSave.id,
      parentSessionId: staleThreadRendererSave.parentSessionId,
      incarnation: credentialDraft.incarnation,
      expectedDurableRevision: credentialDraft.durableRevision,
      text: "draft after credential reset",
      updatedAt: "2026-05-23T00:02:00.000Z",
    });
    assert.equal(
      (await service.getAuxiliarySession(staleThreadRendererSave.id))
        ?.composerDraft,
      "draft after credential reset",
    );

    const olderCatalogAuxiliary = auxiliaryStorage.upsertAuxiliarySession({
      ...staleThreadRendererSave,
      catalogRevision: 1,
      model: "gpt-5.4",
      reasoningEffort: "high",
      threadId: "thread-before-model-change",
    });
    activeModelCatalog = buildTestModelCatalogSnapshot();
    const draftBeforeModelChange = await service.updateAuxiliarySession({
      ...olderCatalogAuxiliary,
      composerDraft: "draft saved before model change",
    });
    const modelDraft = await service.getAuxiliaryDraft(
      draftBeforeModelChange.id,
    );
    assert.ok(modelDraft);
    await service.saveAuxiliaryDraft({
      auxiliarySessionId: draftBeforeModelChange.id,
      parentSessionId: draftBeforeModelChange.parentSessionId,
      incarnation: modelDraft.incarnation,
      expectedDurableRevision: modelDraft.durableRevision,
      text: "draft saved before model change",
      updatedAt: "2026-05-23T00:03:00.000Z",
    });
    await service.setAuxiliaryExecutionOptions({
      auxiliarySessionId: draftBeforeModelChange.id,
      parentSessionId: draftBeforeModelChange.parentSessionId,
      createdAt: draftBeforeModelChange.createdAt,
      executionOptions: {
        ...captureSessionExecutionOptions(draftBeforeModelChange),
        model: "gpt-5.4-mini",
        reasoningEffort: "medium",
      },
    });
    const explicitModelChange = await service.getAuxiliarySession(
      draftBeforeModelChange.id,
    );
    assert.ok(explicitModelChange);
    assert.equal(
      explicitModelChange.catalogRevision,
      draftBeforeModelChange.catalogRevision,
    );
    assert.equal(explicitModelChange.model, "gpt-5.4-mini");
    assert.equal(explicitModelChange.reasoningEffort, "medium");
    assert.equal(explicitModelChange.threadId, "thread-before-model-change");
    assert.equal(
      (await service.getAuxiliarySession(explicitModelChange.id))
        ?.composerDraft,
      "draft saved before model change",
    );

    const userChangedModelWithDraft = auxiliaryStorage.upsertAuxiliarySession({
      ...explicitModelChange,
      composerDraft: "current draft with skill snippet",
    });
    const skillDraft = await service.getAuxiliaryDraft(
      userChangedModelWithDraft.id,
    );
    assert.ok(skillDraft);
    await service.saveAuxiliaryDraft({
      auxiliarySessionId: userChangedModelWithDraft.id,
      parentSessionId: userChangedModelWithDraft.parentSessionId,
      incarnation: skillDraft.incarnation,
      expectedDurableRevision: skillDraft.durableRevision,
      text: "current draft with skill snippet",
      updatedAt: "2026-05-23T00:04:00.000Z",
    });
    const staleDraftAfterModelChange = await service.updateAuxiliarySession({
      ...userChangedModelWithDraft,
      catalogRevision: userChangedModelWithDraft.catalogRevision,
      composerDraft: "stale draft before model change",
    });
    assert.equal(
      staleDraftAfterModelChange.catalogRevision,
      userChangedModelWithDraft.catalogRevision,
    );
    assert.equal(
      staleDraftAfterModelChange.model,
      userChangedModelWithDraft.model,
    );
    assert.equal(
      staleDraftAfterModelChange.reasoningEffort,
      userChangedModelWithDraft.reasoningEffort,
    );
    assert.equal(
      (await service.getAuxiliarySession(staleDraftAfterModelChange.id))
        ?.composerDraft,
      "current draft with skill snippet",
    );

    const resetMigratedAuxiliary = auxiliaryStorage.upsertAuxiliarySession({
      ...staleDraftAfterModelChange,
      catalogRevision: 2,
      model: "gpt-5.4",
      reasoningEffort: "high",
      threadId: "",
    });
    activeModelCatalog = buildTestModelCatalogSnapshot();
    const staleSaveAfterCatalogReset = await service.updateAuxiliarySession({
      ...explicitModelChange,
      catalogRevision: 5,
      model: "removed-model",
      reasoningEffort: "xhigh",
      composerDraft: "draft after catalog reset to lower revision",
    });
    assert.equal(
      staleSaveAfterCatalogReset.catalogRevision,
      resetMigratedAuxiliary.catalogRevision,
    );
    assert.equal(
      staleSaveAfterCatalogReset.model,
      resetMigratedAuxiliary.model,
    );
    assert.equal(
      staleSaveAfterCatalogReset.reasoningEffort,
      resetMigratedAuxiliary.reasoningEffort,
    );
    assert.equal(staleSaveAfterCatalogReset.threadId, "");
    assert.equal(
      (await service.getAuxiliarySession(staleSaveAfterCatalogReset.id))
        ?.composerDraft,
      "current draft with skill snippet",
    );

    const userConfiguredAuxiliary = auxiliaryStorage.upsertAuxiliarySession({
      ...staleSaveAfterCatalogReset,
      approvalMode: "on-request",
      codexSandboxMode: "workspace-write-network",
      customAgentName: "reviewer",
      composerDraft: "current visible draft",
    });
    const staleDraftAfterSettingsChange = await service.updateAuxiliarySession({
      ...userConfiguredAuxiliary,
      composerDraft: "draft saved after settings change",
    });
    assert.equal(
      staleDraftAfterSettingsChange.approvalMode,
      userConfiguredAuxiliary.approvalMode,
    );
    assert.equal(
      staleDraftAfterSettingsChange.codexSandboxMode,
      userConfiguredAuxiliary.codexSandboxMode,
    );
    assert.equal(
      staleDraftAfterSettingsChange.customAgentName,
      userConfiguredAuxiliary.customAgentName,
    );
    assert.equal(
      (await service.getAuxiliarySession(staleDraftAfterSettingsChange.id))
        ?.composerDraft,
      userConfiguredAuxiliary.composerDraft,
    );

    assert.equal((await service.listAuxiliarySessions(parent.id)).length, 2);

    sessionStorage.replaceSessions([
      { ...parent, taskTitle: "renamed main task" },
    ]);
    assert.equal((await service.listAuxiliarySessions(parent.id)).length, 2);

    const orphanedParent = {
      ...parent,
      id: "session-orphaned",
      taskTitle: "orphaned main task",
    };
    sessionStorage.upsertSession(orphanedParent);
    const orphanedAuxiliary = await service.createAuxiliarySession({
      parentSessionId: orphanedParent.id,
      provider: orphanedParent.provider,
    });
    assert.equal(
      (await service.listAuxiliarySessions(orphanedParent.id))[0]?.id,
      orphanedAuxiliary.id,
    );
    sessionStorage.deleteSession(parent.id);
    assert.deepEqual(await service.listAuxiliarySessions(parent.id), []);
  } finally {
    auxiliaryStorage?.close();
    sessionStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary Character選択はMainを除外し、snapshot生成失敗時に既存draft/threadを壊さない"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#character-identity" }
// fault = "Main Characterを再利用する、または新規作成失敗で既存Auxiliaryの会話状態を失う"
// observable = "作成結果のcharacterIdと既存Auxiliaryのdraft/thread/messages"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-service"
// lifecycle = "permanent"
// @end-test-value
/** 作成時の候補から Main のキャラクターを除くことと、定義の取得失敗でも既存の下書き・スレッド・本文が残ることを確かめる。 */
test("AuxiliarySessionService はMain除外とsnapshot失敗時の既存状態保持を保証する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-character-selection-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  const sessionStorage = new SessionStorage(dbPath);
  const auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
  try {
    const parent = {
      ...buildNewSession({
        taskTitle: "character selection",
        approvalMode: DEFAULT_APPROVAL_MODE,
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "main-character",
        character: "Main",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      }),
      id: "session-character-selection",
      provider: "codex",
    };
    sessionStorage.upsertSession(parent);
    let failSnapshot = false;
    const service = new AuxiliarySessionService({
      /** 選択元となる親だけを解決し、Main のキャラクター ID を提供する。 */
      getParentSession: (id) => (id === parent.id ? parent : null),
      /** 作成失敗の前後で既存の会話を再読する保存先を渡す。 */
      getStorage: () => auxiliaryStorage,
      /** キャラクター選択以外の起動設定に既定のカタログを使う。 */
      getModelCatalogSnapshot: () => buildTestModelCatalogSnapshot(),
      /** Main と複数の補助キャラクターを同じ候補一覧から返す。 */
      listActiveCharacters: () => [
        {
          id: "main-character",
          name: "Main",
          description: "",
          iconFilePath: "",
          theme: { main: "#6f8cff", sub: "#6fb8c7" },
          state: "active",
          createdAt: "",
          updatedAt: "",
          archivedAt: null,
        },
        {
          id: "aux-a",
          name: "Aux A",
          description: "",
          iconFilePath: "",
          theme: { main: "#6f8cff", sub: "#6fb8c7" },
          state: "active",
          createdAt: "",
          updatedAt: "",
          archivedAt: null,
        },
        {
          id: "aux-b",
          name: "Aux B",
          description: "",
          iconFilePath: "",
          theme: { main: "#6f8cff", sub: "#6fb8c7" },
          state: "active",
          createdAt: "",
          updatedAt: "",
          archivedAt: null,
        },
      ],
      /** 指定キャラクターの定義を返し、失敗ケースでは取得不能として扱う。 */
      createCharacterRuntimeSnapshot: (characterId) =>
        failSnapshot
          ? null
          : {
              characterId,
              name: characterId === "aux-a" ? "Aux A" : "Aux B",
              description: "",
              iconFilePath: "",
              theme: { main: "#6f8cff", sub: "#6fb8c7" },
              definitionMarkdown: "# Auxiliary",
              definitionSha256: "test",
              definitionByteSize: 11,
              snapshotAt: "2026-01-01T00:00:00.000Z",
            },
      /** 候補の順序で選ばれるキャラクターを固定する。 */
      randomCharacter: () => 0,
    });
    const first = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: parent.provider,
      clientRequestId: "selection-1",
    });
    assert.notEqual(first.characterId, parent.characterId);
    const firstDraft = await service.getAuxiliaryDraft(first.id);
    assert.ok(firstDraft);
    await service.saveAuxiliaryDraft({
      auxiliarySessionId: first.id,
      parentSessionId: first.parentSessionId,
      incarnation: firstDraft.incarnation,
      expectedDurableRevision: firstDraft.durableRevision,
      text: "keep me",
      updatedAt: "2026-05-23T00:00:00.000Z",
    });
    const preserved = auxiliaryStorage.upsertAuxiliarySession({
      ...first,
      composerDraft: "keep me",
      threadId: "thread-existing",
      messages: [{ role: "assistant", text: "keep messages" }],
    });
    failSnapshot = true;
    await assert.rejects(
      service.createAuxiliarySession({
        parentSessionId: parent.id,
        provider: parent.provider,
        clientRequestId: "selection-2",
      }),
      /The Auxiliary Session Character snapshot could not be created/,
    );
    const afterFailure = await service.getAuxiliarySession(preserved.id);
    assert.equal(afterFailure?.composerDraft, "keep me");
    assert.equal(afterFailure?.threadId, "thread-existing");
    assert.deepEqual(
      afterFailure?.messages.map(({ role, text }) => ({ role, text })),
      [{ role: "assistant", text: "keep messages" }],
    );
  } finally {
    auxiliaryStorage.close();
    sessionStorage.close();
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary準備待ち中も親削除は進み、commit時の親再検証でorphan作成を拒否する"
// oracle = { type = "adr", ref = "docs/adr/007-provider-runtime-selection-inheritance.md" }
// fault = "準備待ちが親削除を止める、または削除済み親のAuxiliaryを保存する"
// observable = "selection解放前の親削除完了、parent別Auxiliary一覧とcreateのreject"
// observation_boundary = "public-boundary"
// scope = "auxiliary-parent-lifecycle"
// lifecycle = "permanent"
// @end-test-value
/** 起動設定の解決を保留している間も親を削除でき、解決後に補助セッションの孤立行を作らないことを確かめる。 */
test("Auxiliary作成と親削除は同じcoordinatorでorphanを作らない", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-parent-race-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  const sessionStorage = new SessionStorage(dbPath);
  const auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
  try {
    const parent = {
      ...buildNewSession({
        taskTitle: "race",
        approvalMode: DEFAULT_APPROVAL_MODE,
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "main-character",
        character: "Main",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      }),
      id: "session-race",
      provider: "codex",
    };
    sessionStorage.upsertSession(parent);
    let releaseSelection!: () => void;
    const selectionReady = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    let selectionEntered!: () => void;
    const selectionStarted = new Promise<void>((resolve) => {
      selectionEntered = resolve;
    });
    let resolveSelectionCalls = 0;
    const service = new AuxiliarySessionService({
      /** 親が削除されたかを実 DB から取得し、古い親を返さない。 */
      getParentSession: (id) => sessionStorage.getSession(id),
      /** 作成と親削除が対象とする補助セッションの保存先を渡す。 */
      getStorage: () => auxiliaryStorage,
      /** 作成時の候補として既定のモデルカタログを返す。 */
      getModelCatalogSnapshot: () => buildTestModelCatalogSnapshot(),
      /** 起動設定の解決を保留し、親削除との実行順をテストから制御する。 */
      resolveSessionLaunchSelection: async () => {
        resolveSelectionCalls += 1;
        selectionEntered();
        await selectionReady;
        return {
          provider: "codex",
          catalogRevision: parent.catalogRevision,
          model: "gpt-5.4",
          reasoningEffort: "high",
          approvalMode: DEFAULT_APPROVAL_MODE,
          codexSandboxMode: DEFAULT_CODEX_SANDBOX_MODE,
          codexSpeed: "standard",
          codexReviewer: "user",
          customAgentName: "",
        };
      },
    });
    const create = service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: parent.provider,
      runtimeSelection: "latest-session",
      clientRequestId: "race-create",
    });
    await selectionStarted;
    const deleteParent = (async () => {
      sessionStorage.deleteSession(parent.id);
      auxiliaryStorage.deleteAuxiliarySessionsForParent(parent.id);
    })();
    await deleteParent;
    assert.equal(resolveSelectionCalls, 1);
    releaseSelection();
    await assert.rejects(create, /The parent session could not be found/);
    assert.deepEqual(auxiliaryStorage.listAuxiliarySessions(parent.id), []);

    const reverseParent = { ...parent, id: "session-race-reverse" };
    sessionStorage.upsertSession(reverseParent);
    await (async () => {
      sessionStorage.deleteSession(reverseParent.id);
      auxiliaryStorage.deleteAuxiliarySessionsForParent(reverseParent.id);
    })();
    await assert.rejects(
      service.createAuxiliarySession({
        parentSessionId: reverseParent.id,
        provider: reverseParent.provider,
        runtimeSelection: "latest-session",
        clientRequestId: "race-reverse",
      }),
      /The parent session could not be found/,
    );
    assert.deepEqual(
      auxiliaryStorage.listAuxiliarySessions(reverseParent.id),
      [],
    );
  } finally {
    auxiliaryStorage.close();
    sessionStorage.close();
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary Sessionは作成時に親のReviewerを引き継ぎ、その後の変更を自身だけへ永続化する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#context-boundary" }
// fault = "Auxiliaryが親のAuto-reviewを継承しない、再読込で消える、またはAuxiliary変更が親へ漏れる"
// observable = "作成直後と再読込後のReviewer、Auxiliary更新後も変化しない親Reviewer"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-service-storage"
// lifecycle = "permanent"
// @end-test-value
/** 親から継いだ Reviewer と速度を補助セッションだけで更新でき、再読込後も親の設定は変わらないことを確かめる。 */
test("Auxiliary Reviewerは親から継承した後に独立して保存する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-speed-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;
  let sessionStorage: SessionStorageV6 | null = null;

  try {
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    const parent = {
      ...buildNewSession({
        id: "speed-parent",
        taskTitle: "Speed parent",
        approvalMode: DEFAULT_APPROVAL_MODE,
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        codexSpeed: "fast",
        codexReviewer: "auto-review",
      }),
      provider: "codex",
    };
    sessionStorage = new SessionStorageV6(dbPath);
    sessionStorage.upsertSession(parent);
    const service = new AuxiliarySessionService({
      /** 継承元となる指定の親だけを返す。 */
      getParentSession: (parentSessionId) =>
        parentSessionId === parent.id ? parent : null,
      /** 補助セッションの設定を更新して再読する保存先を返す。 */
      getStorage: () => auxiliaryStorage!,
      /** 継承する設定以外の起動候補は既定のカタログから取得させる。 */
      getModelCatalogSnapshot: () => buildTestModelCatalogSnapshot(),
    });

    const auxiliary = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: parent.provider,
      codexSpeed: parent.codexSpeed,
    });
    assert.equal(auxiliary.codexSpeed, "fast");
    assert.equal(auxiliary.codexReviewer, "auto-review");

    await service.setAuxiliaryExecutionOptions({
      auxiliarySessionId: auxiliary.id,
      parentSessionId: auxiliary.parentSessionId,
      createdAt: auxiliary.createdAt,
      executionOptions: {
        ...captureSessionExecutionOptions(auxiliary),
        codexSpeed: "standard",
        codexReviewer: "user",
      },
    });
    const updated = await service.getAuxiliarySession(auxiliary.id);
    assert.ok(updated);
    assert.equal(updated.codexSpeed, "standard");
    assert.equal(
      (await service.getAuxiliarySession(auxiliary.id))?.codexSpeed,
      "standard",
    );
    assert.equal(parent.codexSpeed, "fast");
    assert.equal(updated.codexReviewer, "user");
    assert.equal(
      (await service.getAuxiliarySession(auxiliary.id))?.codexReviewer,
      "user",
    );
    assert.equal(parent.codexReviewer, "auto-review");
    assert.equal(
      sessionStorage.getSession(parent.id)?.codexReviewer,
      "auto-review",
    );
    assert.equal(sessionStorage.getSession(parent.id)?.codexSpeed, "fast");
  } finally {
    auxiliaryStorage?.close();
    sessionStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary Session更新は保存済みApprovalがneverの間、他項目を更新しても現在のReviewerを保持する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md: Approvalがneverの間のReviewer保持" }
// fault = "直接IPCまたはstale payloadがnever中のAuxiliary Reviewerを変更し、後のinteractive復帰で意図しない値が有効になる"
// observable = "never設定で他項目を更新した後のAuxiliaryと親のReviewer"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-service"
// lifecycle = "permanent"
// @end-test-value
/** 保存済みの Approval が never の間は、名前と一緒に別の Reviewer を送っても名前だけが更新されることを確かめる。 */
test("Auxiliary更新は保存済みApprovalがneverの間Reviewerを保持する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-reviewer-never-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;
  let sessionStorage: SessionStorageV6 | null = null;

  try {
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    const parent = {
      ...buildNewSession({
        id: "reviewer-never-parent",
        taskTitle: "Reviewer never parent",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: "never",
        codexReviewer: "auto-review",
      }),
      provider: "codex",
    };
    sessionStorage = new SessionStorageV6(dbPath);
    sessionStorage.upsertSession(parent);
    const service = new AuxiliarySessionService({
      /** 作成時の Reviewer の継承元として指定の親を返す。 */
      getParentSession: (parentSessionId) =>
        parentSessionId === parent.id ? parent : null,
      /** 更新後の Reviewer を再読するため実 DB の保存先を返す。 */
      getStorage: () => auxiliaryStorage!,
      /** Reviewer と独立した起動設定のために既定カタログを渡す。 */
      getModelCatalogSnapshot: () => buildTestModelCatalogSnapshot(),
    });
    const auxiliary = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: parent.provider,
      approvalMode: "never",
    });

    const updated = await service.updateAuxiliarySession({
      ...auxiliary,
      title: "Renamed Auxiliary",
      codexReviewer: "user",
    });

    assert.equal(updated.title, "Renamed Auxiliary");
    assert.equal(updated.codexReviewer, "auto-review");
    assert.equal(
      (await service.getAuxiliarySession(auxiliary.id))?.codexReviewer,
      "auto-review",
    );
    assert.equal(
      sessionStorage.getSession(parent.id)?.codexReviewer,
      "auto-review",
    );
    assert.equal(sessionStorage.getSession(parent.id)?.approvalMode, "never");
  } finally {
    auxiliaryStorage?.close();
    sessionStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "指定parent集合のAuxiliary一覧は全会話を軽量metadataから返し、正規化message本文をsummaryへ混ぜない"
// oracle = { type = "contract", ref = "issue-710-lightweight-summary-read-path" }
// fault = "保存会話を除外する、summaryへmessagesを混ぜる、または一覧取得のたびにmessage本文を投影する"
// observable = "listAuxiliarySessionSummariesの返却順・messages不在とJSON.parse入力"
// observation_boundary = "implementation"
// scope = "auxiliary-session-storage-summary"
// lifecycle = "permanent"
// @end-test-value
/** 親の集合を指定した一覧が対象の全補助会話を返し、本文や下書きを展開しないことを返却値と JSON の入力から確かめる。 */
test("AuxiliarySessionStorage は指定parent集合の全会話 summaryを返す", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-active-auxiliary-summary-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;

  try {
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    auxiliaryStorage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-first-session-1",
        parentSessionId: "session-1",
        createdAt: "2026-07-30T00:00:00.000Z",
        messages: [{ role: "assistant", text: "full payload" }],
      }),
    );
    auxiliaryStorage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-second-session-1",
        parentSessionId: "session-1",
        createdAt: "2026-07-30T00:01:00.000Z",
        messages: [{ role: "assistant", text: "second-payload-sentinel" }],
      }),
    );
    auxiliaryStorage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "aux-first-session-2",
        parentSessionId: "session-2",
        createdAt: "2026-07-30T00:00:00.000Z",
      }),
    );

    const parsedPayloads: string[] = [];
    const originalJsonParse = JSON.parse;
    JSON.parse = ((
      text: string,
      reviver?: (this: unknown, key: string, value: unknown) => unknown,
    ) => {
      parsedPayloads.push(text);
      return originalJsonParse(text, reviver);
    }) as typeof JSON.parse;
    let summaries: AuxiliarySessionSummary[];
    let allSummaries: AuxiliarySessionSummary[];
    try {
      summaries = auxiliaryStorage.listAuxiliarySessionSummaries([
        "session-1",
        "session-1",
        " ",
        "unknown-session",
      ]);
      allSummaries = auxiliaryStorage.listAuxiliarySessionSummaries([
        "session-2",
        "session-1",
        "session-1",
        " ",
        "unknown-session",
      ]);
    } finally {
      JSON.parse = originalJsonParse;
    }

    assert.deepEqual(
      summaries.map((session) => session.id),
      ["aux-first-session-1", "aux-second-session-1"],
    );
    assert.equal("messages" in summaries[0]!, false);
    assert.equal("composerDraft" in summaries[0]!, false);
    assert.equal(
      parsedPayloads.some((payload) => payload.includes("full payload")),
      false,
    );
    assert.equal(
      parsedPayloads.some((payload) =>
        payload.includes("second-payload-sentinel"),
      ),
      false,
    );
    assert.deepEqual(
      allSummaries.map((session) => session.id),
      ["aux-first-session-1", "aux-second-session-1", "aux-first-session-2"],
    );
    assert.equal("messages" in allSummaries[1]!, false);
    assert.deepEqual(auxiliaryStorage.listAuxiliarySessionSummaries([]), []);
  } finally {
    auxiliaryStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliaryのexplicit作成は指定したmodel/depth・approval・sandbox・custom agentを親の選択で上書きせず保存する"
// oracle = { type = "contract", ref = "src-electron/auxiliary/auxiliary-session-service.ts resolveExplicitLaunchSelection / commitAuxiliarySession" }
// fault = "作成要求の実行設定を親のmodel/depth・権限・custom agentまたはprovider既定値へ置換する"
// observable = "createAuxiliarySessionが返すprovider、model、reasoningEffort、approvalMode、codexSandboxMode、customAgentName"
// observation_boundary = "public-boundary"
// scope = "auxiliary-explicit-runtime-selection"
// lifecycle = "permanent"
// impact = "指定と異なるmodelや実行権限でAuxiliaryを開始する"
// distinction = "型検査やstorage CRUDでは作成serviceによる設定解決と親設定の混同を検出できず、短い実DB作成で確認する"
// @end-test-value
/** 明示指定したモデル・推論設定・権限・カスタムエージェントが親やプロバイダーの既定値で上書きされないことを確かめる。 */
test("AuxiliarySessionService は通常起動と同じ選択済み runtime option context で Auxiliary session を作成する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-model-selection-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let sessionStorage: SessionStorage | null = null;
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;

  try {
    sessionStorage = new SessionStorage(dbPath);
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    const parent = {
      ...buildNewSession({
        taskTitle: "main task",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: DEFAULT_APPROVAL_MODE,
      }),
      id: "session-main",
      provider: "codex",
      model: "gpt-5.4",
      reasoningEffort: "high" as const,
      customAgentName: "parent-agent",
    };
    sessionStorage.upsertSession(parent);
    const activeModelCatalog = buildTestModelCatalogSnapshot();

    const service = new AuxiliarySessionService({
      /** 比較対象となる親の実行設定を保存済みセッションから取得する。 */
      getParentSession: (parentSessionId) =>
        sessionStorage?.getSession(parentSessionId) ?? null,
      /** 明示指定した実行設定を保存する先を返す。 */
      getStorage: () => auxiliaryStorage!,
      /** 指定モデルと推論設定の妥当性を照合するカタログを返す。 */
      getModelCatalogSnapshot: () => activeModelCatalog,
    });

    const auxiliary = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: parent.provider,
      model: "gpt-5.4-mini",
      reasoningEffort: "medium",
      approvalMode: "never",
      codexSandboxMode: "read-only",
      customAgentName: "last-used-agent",
    });

    assert.equal(auxiliary.provider, parent.provider);
    assert.equal(auxiliary.model, "gpt-5.4-mini");
    assert.equal(auxiliary.reasoningEffort, "medium");
    assert.equal(auxiliary.approvalMode, "never");
    assert.equal(auxiliary.codexSandboxMode, "read-only");
    assert.equal(auxiliary.customAgentName, "last-used-agent");
  } finally {
    auxiliaryStorage?.close();
    sessionStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliaryのlatest-session作成は準備時のmodel/depthと権限設定を捕捉し、その後の現在選択変更で置換しない"
// oracle = { type = "contract", ref = "src-electron/auxiliary/auxiliary-session-service.ts prepareAuxiliarySession / commitAuxiliarySession" }
// fault = "resolverから受け取ったmodel・権限・custom agentを親または既定値で上書きして保存する"
// observable = "resolverに渡したprovider、commit前に変更した現在選択、保存したAuxiliaryの捕捉runtime選択"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-runtime-selection"
// lifecycle = "permanent"
// @end-test-value
/** latest-session の準備で取得したモデル・推論設定・権限が、確定前に現在の選択が変わっても保存されることを確かめる。 */
test("AuxiliarySessionService は latest-session 準備時のmodel/depthを現在選択変更後も保存する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-latest-selection-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let sessionStorage: SessionStorage | null = null;
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;

  try {
    sessionStorage = new SessionStorage(dbPath);
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    const parent = {
      ...buildNewSession({
        taskTitle: "main task",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: DEFAULT_APPROVAL_MODE,
      }),
      id: "session-main",
      provider: "codex",
    };
    sessionStorage.upsertSession(parent);
    const expectedSelection = {
      provider: "codex",
      model: "gpt-5.4-mini",
      reasoningEffort: "medium",
      approvalMode: "never",
      codexSandboxMode: "read-only",
      codexSpeed: "standard",
      codexReviewer: "user",
      customAgentName: "latest-agent",
    } as const;
    /** 親の再読時に選択が変わるサービスを、ケースごとに独立した観測状態で作る。 */
    const createService = () => {
      const resolvedProviderIds: Array<string | null | undefined> = [];
      let parentReads = 0;
      let currentSelection = {
        ...expectedSelection,
        model: String(expectedSelection.model),
        reasoningEffort: String(expectedSelection.reasoningEffort),
      };
      const service = new AuxiliarySessionService({
        /** 二度目の親取得で現在の選択を変え、準備と確定で異なる選択が見えるようにする。 */
        getParentSession: (requestedParentSessionId) => {
          parentReads += 1;
          if (parentReads === 2)
            currentSelection = {
              ...currentSelection,
              model: "changed-native-model",
              reasoningEffort: "changed-native-depth",
            };
          return sessionStorage?.getSession(requestedParentSessionId) ?? null;
        },
        /** 捕捉した実行設定を保存する実 DB を返す。 */
        getStorage: () => auxiliaryStorage!,
        /** 起動設定の解決処理とは独立に既定のカタログを渡す。 */
        getModelCatalogSnapshot: () => buildTestModelCatalogSnapshot(),
        /** 解決要求のプロバイダーを記録し、その時点で選ばれている設定を返す。 */
        resolveSessionLaunchSelection: async (providerId) => {
          resolvedProviderIds.push(providerId);
          return currentSelection;
        },
      });
      return {
        service,
        resolvedProviderIds,
        /** 親の再読によって実際に切り替わった選択を観測する。 */
        currentSelection: () => currentSelection,
      };
    };

    const successful = createService();
    const auxiliary = await successful.service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: "codex",
      runtimeSelection: "latest-session",
    });
    assert.deepEqual(successful.resolvedProviderIds, ["codex"]);
    assert.equal(successful.currentSelection().model, "changed-native-model");
    assert.equal(
      successful.currentSelection().reasoningEffort,
      "changed-native-depth",
    );
    assert.equal(auxiliary.provider, expectedSelection.provider);
    assert.equal(auxiliary.catalogRevision, 0);
    assert.equal(auxiliary.model, expectedSelection.model);
    assert.equal(auxiliary.reasoningEffort, expectedSelection.reasoningEffort);
    assert.equal(auxiliary.approvalMode, expectedSelection.approvalMode);
    assert.equal(
      auxiliary.codexSandboxMode,
      expectedSelection.codexSandboxMode,
    );
    assert.equal(auxiliary.codexSpeed, expectedSelection.codexSpeed);
    assert.equal(auxiliary.codexReviewer, expectedSelection.codexReviewer);
    assert.equal(auxiliary.customAgentName, expectedSelection.customAgentName);
  } finally {
    auxiliaryStorage?.close();
    sessionStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "latest-sessionの解決失敗または直接runtime optionの混在はAuxiliaryを保存せず拒否する"
// oracle = { type = "adr", ref = "docs/adr/007-provider-runtime-selection-inheritance.md#decision" }
// fault = "解決失敗を既定値で隠す、またはlatest-sessionへ直接optionを混ぜて不整合なruntimeを保存する"
// observable = "reject内容と親に紐づくAuxiliary保存件数"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-runtime-selection"
// lifecycle = "permanent"
// @end-test-value
/** latest-session を解決できない場合と直接指定が混在する場合を拒否し、どちらも補助セッションを残さないことを確かめる。 */
test("AuxiliarySessionService は latest-session の取得失敗と runtime option 混在を保存前に拒否する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-latest-failure-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let sessionStorage: SessionStorage | null = null;
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;

  try {
    sessionStorage = new SessionStorage(dbPath);
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    const parent = {
      ...buildNewSession({
        taskTitle: "main task",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: DEFAULT_APPROVAL_MODE,
      }),
      id: "session-main",
      provider: "codex",
    };
    sessionStorage.upsertSession(parent);
    const service = new AuxiliarySessionService({
      /** 正常な親を実 DB から取得し、拒否理由を起動設定に絞る。 */
      getParentSession: (parentSessionId) =>
        sessionStorage?.getSession(parentSessionId) ?? null,
      /** 拒否後に補助セッションの行が残らないことを調べる保存先を返す。 */
      getStorage: () => auxiliaryStorage!,
      /** 既定値にフォールバック可能なカタログを渡し、それでも作成されないことを切り分ける。 */
      getModelCatalogSnapshot: () => buildTestModelCatalogSnapshot(),
      /** セッションの作成前に現在の選択の変換が失敗する経路を再現する。 */
      resolveSessionLaunchSelection: async () => {
        throw new Error("latest selection conversion failed");
      },
    });

    await assert.rejects(
      service.createAuxiliarySession({
        parentSessionId: parent.id,
        provider: "codex",
        runtimeSelection: "latest-session",
      }),
      /latest selection conversion failed/,
    );
    assert.deepEqual(await service.listAuxiliarySessions(parent.id), []);

    await assert.rejects(
      service.createAuxiliarySession({
        parentSessionId: parent.id,
        provider: "codex",
        runtimeSelection: "latest-session",
        approvalMode: "never",
      }),
      /Runtime options cannot be specified when using latest-session selection/,
    );
    assert.deepEqual(await service.listAuxiliarySessions(parent.id), []);
  } finally {
    auxiliaryStorage?.close();
    sessionStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliary作成は定義済みenum外のruntime optionを拒否し、Auxiliary保存行を残さない"
// oracle = { type = "adr", ref = "docs/adr/007-provider-runtime-selection-inheritance.md#decision" }
// fault = "未知のruntime optionを既定値へ変換して保存し、後続turnの実行条件を変える"
// observable = "不正optionごとのrejectと保存件数0"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-runtime-validation"
// lifecycle = "permanent"
// @end-test-value
/** 定義済みの範囲外の実行オプションを項目ごとに送り、既定値への読み替えや保存が行われないことを確かめる。 */
test("AuxiliarySessionService は現行 enum 外の runtime option を拒否して保存しない", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-runtime-option-fallback-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let sessionStorage: SessionStorage | null = null;
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;

  try {
    sessionStorage = new SessionStorage(dbPath);
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    const parentTemplate = {
      ...buildNewSession({
        taskTitle: "main task",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: "on-request",
        codexSandboxMode: "workspace-write-network",
      }),
      provider: "codex",
    };
    const activeModelCatalog = buildTestModelCatalogSnapshot();

    const service = new AuxiliarySessionService({
      /** 親が存在する状態で不正な実行オプションだけを検査する。 */
      getParentSession: (parentSessionId) =>
        sessionStorage?.getSession(parentSessionId) ?? null,
      /** 不正なオプションが残らないことを確認できる実 DB を返す。 */
      getStorage: () => auxiliaryStorage!,
      /** 有効なモデルと推論設定が定義されたカタログを返す。 */
      getModelCatalogSnapshot: () => activeModelCatalog,
    });

    const malformedInputs: Array<{
      input: {
        approvalMode?: ApprovalMode;
        codexSandboxMode?: CodexSandboxMode;
        codexSpeed?: AuxiliarySession["codexSpeed"];
      };
      expectedError: RegExp;
    }> = [
      {
        input: {
          approvalMode: "allow-all" as ApprovalMode,
        },
        expectedError: /Could not parse the Auxiliary Session approvalMode/,
      },
      {
        input: {
          approvalMode: " never " as ApprovalMode,
        },
        expectedError: /Could not parse the Auxiliary Session approvalMode/,
      },
      {
        input: {
          codexSandboxMode: " danger-full-access " as CodexSandboxMode,
        },
        expectedError: /Could not parse the Auxiliary Session codexSandboxMode/,
      },
      {
        input: {
          codexSandboxMode: 1 as unknown as CodexSandboxMode,
        },
        expectedError: /Could not parse the Auxiliary Session codexSandboxMode/,
      },
      {
        input: {
          codexSpeed: "turbo" as AuxiliarySession["codexSpeed"],
        },
        expectedError: /Could not parse the Auxiliary Session codexSpeed/,
      },
    ];

    for (const [index, malformedInput] of malformedInputs.entries()) {
      const parent = {
        ...parentTemplate,
        id: `session-main-${index}`,
      };
      sessionStorage.upsertSession(parent);

      await assert.rejects(
        service.createAuxiliarySession({
          parentSessionId: parent.id,
          provider: parent.provider,
          ...malformedInput.input,
        }),
        malformedInput.expectedError,
      );
      assert.deepEqual(await service.listAuxiliarySessions(parent.id), []);
    }
  } finally {
    auxiliaryStorage?.close();
    sessionStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliary作成でruntime optionを省略した場合、指定Providerのcatalog既定値を一組で保存する"
// oracle = { type = "adr", ref = "docs/adr/007-provider-runtime-selection-inheritance.md#decision" }
// fault = "Providerの既定model/reasoningを欠落させる、または別Providerの既定値を混在させる"
// observable = "作成Auxiliaryのprovider、model、reasoningEffortと保存件数"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-provider-defaults"
// lifecycle = "permanent"
// @end-test-value
/** 実行設定を省略して親とは別のプロバイダーを指定し、そのプロバイダーの既定モデルと推論設定が対になって保存されることを確かめる。 */
test("AuxiliarySessionService は選択値なしなら指定 Provider と同じ既定 runtime context で Auxiliary session を作成する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-provider-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  let sessionStorage: SessionStorage | null = null;
  let auxiliaryStorage: AuxiliarySessionStorage | null = null;

  try {
    sessionStorage = new SessionStorage(dbPath);
    auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    const parent = {
      ...buildNewSession({
        taskTitle: "main task",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: "never",
      }),
      id: "session-main",
      provider: "codex",
      model: "gpt-5.4",
      reasoningEffort: "high" as const,
      codexSandboxMode: "danger-full-access" as const,
    };
    sessionStorage.upsertSession(parent);
    const activeModelCatalog = buildTestModelCatalogSnapshot();

    const service = new AuxiliarySessionService({
      /** 指定プロバイダーとの違いを比較できる親を保存先から取得する。 */
      getParentSession: (parentSessionId) =>
        sessionStorage?.getSession(parentSessionId) ?? null,
      /** 作成結果と件数を再読できる補助セッションの保存先を返す。 */
      getStorage: () => auxiliaryStorage!,
      /** プロバイダーごとの既定モデルと推論設定が載ったカタログを返す。 */
      getModelCatalogSnapshot: () => activeModelCatalog,
    });

    const auxiliary = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: "copilot",
    });

    assert.equal(auxiliary.parentSessionId, parent.id);
    assert.equal(auxiliary.provider, "copilot");
    assert.equal(auxiliary.model, "claude-sonnet-4.5");
    assert.equal(auxiliary.reasoningEffort, "medium");
    assert.equal(auxiliary.approvalMode, DEFAULT_APPROVAL_MODE);
    assert.equal(auxiliary.codexSandboxMode, DEFAULT_CODEX_SANDBOX_MODE);
    assert.equal(auxiliary.customAgentName, "");
    assert.equal(
      auxiliary.displayAfterMessageIndex,
      parent.messages.length - 1,
    );
    assert.equal((await service.listAuxiliarySessions(parent.id)).length, 1);
  } finally {
    auxiliaryStorage?.close();
    sessionStorage?.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliary runtime session は親Session files directoryを追加許可し、既存の許可directoryを保持する"
// oracle = { type = "contract", ref = "docs/design/session-local-files.md#access-contract" }
// fault = "親のSession filesへアクセスできない、または既存の許可directoryを上書きする"
// observable = "追加後のallowedAdditionalDirectoriesの順序と内容"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-files-boundary"
// lifecycle = "permanent"
// @end-test-value
/** 親の Session Files ディレクトリを追加しても、補助セッションの ID と既存の許可ディレクトリが保たれることを確かめる。 */
test("Auxiliary runtime session は parent の session files directory を追加許可できる", () => {
  const session = {
    id: "aux-1",
    allowedAdditionalDirectories: ["C:/shared"],
  };
  const withParentSessionFiles = appendSessionFilesDirectoryForSessionId(
    "C:/user-data",
    session,
    "session-main",
  );

  assert.equal(withParentSessionFiles.id, "aux-1");
  assert.deepEqual(withParentSessionFiles.allowedAdditionalDirectories, [
    "C:/shared",
    resolveSessionFilesDirectory("C:/user-data", "session-main"),
  ]);
});

// @test-value v2
// kind = "contract"
// claim = "既存リリースのAuxiliary payloadは不正行がある間atomicに留まり、修復後に会話とdraftを別保存単位へ移行する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "移行途中で一部の行やdraftを確定し、または旧会話・thread・request identityを失う"
// observable = "失敗時の旧payloadと行数、再試行後のsession/draft/messageとschema列"
// observation_boundary = "public-boundary"
// scope = "auxiliary-storage-migration"
// lifecycle = "permanent"
// impact = "既存利用者の会話や未送信入力が失われる"
// distinction = "通常の保存再読込テストでは旧schemaと失敗後の再試行を通らない"
// @end-test-value
/** 不正な旧データがある間は移行全体が巻き戻り、修復後は開閉済みの会話・メッセージ・下書きが分離して保存されることを確かめる。 */
test("Auxiliary draft migration はactive/closedを移行しmalformed payloadをrollbackする", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-draft-migration-"),
  );
  const dbPath = path.join(directory, "app.db");
  const active = buildAuxiliarySession({
    id: "aux-migrate-active",
    parentSessionId: "parent-migrate",
    composerDraft: "active draft",
    threadId: "thread-123",
    clientRequestId: "request-123",
    messages: [
      { role: "user", text: "question", isBookmarked: true },
      { role: "assistant", text: "answer" },
    ],
    updatedAt: "2026-09-19T01:00:00.000Z",
  });
  const closed = buildAuxiliarySession({
    id: "aux-migrate-closed",
    parentSessionId: "parent-migrate",
    composerDraft: "closed draft",
    updatedAt: "2026-09-19T02:00:00.000Z",
    threadId: "closed-thread",
    model: "gpt-5.4",
    customAgentName: "reviewer",
    messages: [
      { role: "user", text: "retained question", isBookmarked: true },
      { role: "assistant", text: "retained answer" },
    ],
  });
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec(`CREATE TABLE auxiliary_sessions (
      id TEXT PRIMARY KEY, parent_session_id TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL, summary_json TEXT NOT NULL DEFAULT ''
    )`);
    raw.exec(`CREATE TABLE session_turns_v6 (
      id INTEGER PRIMARY KEY, auxiliary_session_id TEXT,
      phase TEXT NOT NULL DEFAULT 'completed', assistant_message_seq INTEGER, error_summary TEXT NOT NULL DEFAULT '',
      FOREIGN KEY (auxiliary_session_id) REFERENCES auxiliary_sessions(id) ON DELETE CASCADE
    )`);
    const insert = raw.prepare(`INSERT INTO auxiliary_sessions
      (id, parent_session_id, status, created_at, updated_at, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)`);
    insert.run(
      active.id,
      active.parentSessionId,
      "active",
      active.createdAt,
      active.updatedAt,
      JSON.stringify(active),
    );
    insert.run(
      closed.id,
      closed.parentSessionId,
      "closed",
      closed.createdAt,
      closed.updatedAt,
      JSON.stringify({ ...closed, composerDraft: 42 }),
    );
    raw
      .prepare(
        "INSERT INTO session_turns_v6 (id, auxiliary_session_id) VALUES (1, ?)",
      )
      .run(active.id);
  } finally {
    raw.close();
  }
  try {
    assert.throws(
      () => new AuxiliarySessionStorage(dbPath),
      /Auxiliary draft migration payload is invalid/,
    );
    const rollback = new DatabaseSync(dbPath);
    try {
      assert.equal(
        (
          rollback
            .prepare("SELECT COUNT(*) AS count FROM auxiliary_sessions")
            .get() as { count: number }
        ).count,
        2,
      );
      assert.equal(
        (
          rollback
            .prepare("SELECT COUNT(*) AS count FROM auxiliary_session_drafts")
            .get() as { count: number }
        ).count,
        0,
      );
      const row = rollback
        .prepare("SELECT payload_json FROM auxiliary_sessions WHERE id = ?")
        .get(active.id) as { payload_json: string };
      assert.equal(JSON.parse(row.payload_json).composerDraft, "active draft");
      rollback
        .prepare("UPDATE auxiliary_sessions SET payload_json = ? WHERE id = ?")
        .run(JSON.stringify(closed), closed.id);
    } finally {
      rollback.close();
    }
    const storage = new AuxiliarySessionStorage(dbPath);
    try {
      const restored = storage.getAuxiliarySession(active.id);
      assert.equal(restored?.threadId, active.threadId);
      assert.equal(restored?.clientRequestId, active.clientRequestId);
      assert.equal(restored?.composerDraft, active.composerDraft);
      assert.deepEqual(
        restored?.messages.map(({ role, text, isBookmarked }) => ({
          role,
          text,
          isBookmarked,
        })),
        active.messages.map(({ role, text, isBookmarked }) => ({
          role,
          text,
          isBookmarked,
        })),
      );
      assert.equal(
        storage.getAuxiliarySession(closed.id)?.composerDraft,
        closed.composerDraft,
      );
      const savedConversations = [active.id, closed.id].map((id) =>
        storage.getAuxiliarySession(id),
      );
      const savedDrafts = [active.id, closed.id].map((id) =>
        storage.getAuxiliaryDraft(id),
      );
      const verify = new DatabaseSync(dbPath);
      try {
        const columns = (
          verify
            .prepare("PRAGMA table_info(auxiliary_sessions)")
            .all() as Array<{ name: string }>
        ).map(({ name }) => name);
        assert.equal(columns.includes("payload_json"), false);
        assert.equal(columns.includes("summary_json"), false);
        assert.equal(
          (
            verify
              .prepare(
                "SELECT COUNT(*) AS count FROM auxiliary_session_messages WHERE auxiliary_session_id = ?",
              )
              .get(active.id) as { count: number }
          ).count,
          2,
        );
        assert.equal(
          (
            verify
              .prepare(
                "SELECT auxiliary_session_id FROM session_turns_v6 WHERE id = 1",
              )
              .get() as { auxiliary_session_id: string }
          ).auxiliary_session_id,
          active.id,
        );
        // リリース済みの正規化スキーマでも、ライフサイクル用の列はペイロードと分けて保存する。
        verify.exec(`ALTER TABLE auxiliary_sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'closed'));
          ALTER TABLE auxiliary_sessions ADD COLUMN closed_at TEXT NOT NULL DEFAULT '';`);
        verify
          .prepare(
            "UPDATE auxiliary_sessions SET status = 'closed', closed_at = ? WHERE id = ?",
          )
          .run("2026-09-19T03:00:00.000Z", closed.id);
      } finally {
        verify.close();
      }
      const reopened = new AuxiliarySessionStorage(dbPath);
      try {
        assert.deepEqual(
          [active.id, closed.id].map((id) => reopened.getAuxiliarySession(id)),
          savedConversations,
        );
        assert.deepEqual(
          [active.id, closed.id].map((id) => reopened.getAuxiliaryDraft(id)),
          savedDrafts,
        );
        assert.equal(reopened.listRunningAuxiliarySessions().length, 0);
        const afterMigration = new DatabaseSync(dbPath);
        try {
          assert.equal(
            afterMigration
              .prepare("SELECT COUNT(*) AS count FROM session_turns_v6")
              .get()?.count,
            1,
          );
        } finally {
          afterMigration.close();
        }
      } finally {
        reopened.close();
      }
    } finally {
      storage.close();
    }
  } finally {
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "実行中Auxiliaryの次送信用設定は旧captureを変更せずcheckpoint失敗でも保持され、metadata保存は本文・threadを維持しread-only親の選択を拒否する"
// oracle = { type = "contract", ref = "docs/design/electron-session-store.md#実行設定と-send" }
// fault = "running選択を拒否するか旧captureを変えるかcheckpoint失敗で選択を戻すかmetadata保存でthread/本文を変えるかread-only親を受理する"
// observable = "旧capture、checkpoint失敗とmetadata保存後の選択/本文/runState、保存済みmodel/threadとread-only親の拒否"
// observation_boundary = "public-boundary"
// scope = "auxiliary-session-service"
// lifecycle = "permanent"
// impact = "現在選択やproviderの会話履歴再開に必要なthreadIdが失われる"
// distinction = "既存の一般更新testはcheckpoint失敗による現在選択と保存値の乖離を作らない"
// @end-test-value
/** 次回送信用の選択がチェックポイント保存失敗後も残り、メタデータ保存で実行中の本文やスレッドが変わらず、読み取り専用の親では選択を拒否することを確かめる。 */
test("AuxiliarySessionService はcheckpoint失敗後のmetadata保存でthreadを維持する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-checkpoint-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  const sessionStorage = new SessionStorage(dbPath);
  const auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
  try {
    const parent = {
      ...buildNewSession({
        id: "checkpoint-parent",
        taskTitle: "Checkpoint parent",
        approvalMode: DEFAULT_APPROVAL_MODE,
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      }),
      provider: "codex",
    };
    sessionStorage.upsertSession(parent);
    const selections = new CurrentExecutionSelections();
    let parentReadOnly = false;
    const service = new AuxiliarySessionService({
      /** 保存済みの親を返し、読み取り専用境界を調べる場合だけアクセスモードを上書きする。 */
      getParentSession: (parentSessionId) => {
        const saved = sessionStorage.getSession(parentSessionId);
        return saved && parentReadOnly
          ? { ...saved, accessMode: "legacy_readonly" as const }
          : saved;
      },
      /** チェックポイント失敗後の永続状態を確認する保存先を返す。 */
      getStorage: () => auxiliaryStorage,
      /** 選択できるモデルと推論設定を含む既定カタログを返す。 */
      getModelCatalogSnapshot: () => buildTestModelCatalogSnapshot(),
      /** 次ターン用の実行設定をセッションごとに記憶する。 */
      rememberExecutionOptions: (session, options) =>
        selections.remember(session, options),
      /** DB の状態とは別に、現在選択中の実行設定を合成して返す。 */
      overlayCurrentExecutionOptions: (session) => selections.apply(session),
    });
    const auxiliary = await service.createAuxiliarySession({
      parentSessionId: parent.id,
      provider: parent.provider,
    });
    const withThread = auxiliaryStorage.upsertAuxiliarySession({
      ...auxiliary,
      runState: "running",
      threadId: "existing-provider-thread",
    });
    const runningCapture = captureSessionExecutionOptions(withThread);
    const selectedOptions = {
      ...captureSessionExecutionOptions(withThread),
      model: "gpt-5.4-mini",
      reasoningEffort: "medium" as const,
      approvalMode: "on-request" as const,
      codexSandboxMode: "danger-full-access" as const,
      codexSpeed: "fast" as const,
      codexReviewer: "auto-review" as const,
    };
    auxiliaryStorage.updateAuxiliaryExecutionOptionsIfMatches = () => {
      throw new Error("checkpoint unavailable");
    };
    const checkpointResult = await service.setAuxiliaryExecutionOptions({
      auxiliarySessionId: withThread.id,
      parentSessionId: withThread.parentSessionId,
      createdAt: withThread.createdAt,
      executionOptions: selectedOptions,
    });
    assert.deepEqual(checkpointResult, {
      status: "accepted",
      checkpointSaved: false,
    });

    const currentSelection = await service.getAuxiliarySession(withThread.id);
    assert.ok(currentSelection);
    assert.deepEqual(
      captureSessionExecutionOptions(currentSelection),
      selectedOptions,
    );
    assert.deepEqual(
      captureSessionExecutionOptions(withThread),
      runningCapture,
    );
    assert.equal(
      auxiliaryStorage.getAuxiliarySession(withThread.id)?.model,
      withThread.model,
    );
    parentReadOnly = true;
    await assert.rejects(
      service.setAuxiliaryExecutionOptions({
        auxiliarySessionId: withThread.id,
        parentSessionId: withThread.parentSessionId,
        createdAt: withThread.createdAt,
        executionOptions: { ...selectedOptions, codexSpeed: "standard" },
      }),
      /read-only/,
    );
    assert.deepEqual(
      captureSessionExecutionOptions(selections.apply(withThread)),
      selectedOptions,
    );
    parentReadOnly = false;
    const updated = await service.updateAuxiliarySession(currentSelection);
    assert.deepEqual(captureSessionExecutionOptions(updated), selectedOptions);
    assert.equal(updated.threadId, "existing-provider-thread");
    assert.equal(updated.runState, "running");
    assert.deepEqual(updated.messages, withThread.messages);
    assert.equal(
      auxiliaryStorage.getAuxiliarySession(withThread.id)?.threadId,
      "existing-provider-thread",
    );
    assert.equal(
      auxiliaryStorage.getAuxiliarySession(withThread.id)?.model,
      withThread.model,
    );
  } finally {
    auxiliaryStorage.close();
    sessionStorage.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "実行中の確定Auxiliary messageに対するbookmark追加と解除は、古いruntime snapshotの実行中・終端保存後も維持される"
// oracle = { type = "contract", ref = "docs/features/message-bookmark-filter.md: 実行結果保存時の最新Bookmark保持" }
// fault = "runtimeの全文CASがbookmark操作を並行変更として拒否するか、古いsnapshotのbookmark値で保存済み状態を戻す"
// observable = "updateAuxiliarySessionIfMatchesの結果と実DB再読込のmessage bookmark値"
// observation_boundary = "public-boundary"
// scope = "auxiliary-running-message-bookmark"
// lifecycle = "permanent"
// impact = "実行中のBookmark操作がturn保存時に消える、またはturn保存自体が失敗する"
// distinction = "単独のBookmark再読込testと異なり、古いruntime snapshotによる後続の実DB保存を通す"
// @end-test-value
/** 実行中に追加した Bookmark と終端前に解除した Bookmark が、古い実行スナップショットの保存でそれぞれ巻き戻らないことを確かめる。 */
test("Auxiliary実行中Bookmarkは古いruntime snapshotの保存で巻き戻らない", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-running-bookmark-"),
  );
  const dbPath = path.join(directory, "app.db");
  const parentStorage = new SessionStorageV6(dbPath);
  const storage = new AuxiliarySessionStorage(dbPath);
  try {
    const parent = parentStorage.insertSession(
      buildNewSession({
        id: "running-bookmark-parent",
        taskTitle: "parent",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: DEFAULT_APPROVAL_MODE,
      }),
    );
    storage.upsertAuxiliarySession(
      buildAuxiliarySession({
        id: "running-bookmark-auxiliary",
        parentSessionId: parent.id,
        runState: "running",
        messages: [{ role: "user", text: "confirmed" }],
      }),
    );
    const identity = {
      auxiliarySessionId: "running-bookmark-auxiliary",
      parentSessionId: parent.id,
      createdAt: "2026-07-30T00:00:00.000Z",
    };
    const beforeAdd = storage.getAuxiliarySession(identity.auxiliarySessionId)!;
    assert.equal(
      storage.updateAuxiliaryMessageBookmarkIfMatches({
        ...identity,
        messageIndex: 0,
        isBookmarked: true,
        updatedAt: "2026-07-30T00:01:00.000Z",
      }),
      true,
    );
    assert.equal(
      storage.getAuxiliarySession(identity.auxiliarySessionId)?.messages[0]
        ?.isBookmarked,
      true,
    );
    const running = storage.updateAuxiliarySessionIfMatches({
      expectedSession: beforeAdd,
      session: {
        ...beforeAdd,
        updatedAt: "2026-07-30T00:02:00.000Z",
        messages: [
          ...beforeAdd.messages,
          { role: "assistant", text: "confirmed response" },
        ],
      },
    });
    assert.equal(running?.messages[0]?.isBookmarked, true);
    assert.equal(
      storage.getAuxiliarySession(identity.auxiliarySessionId)?.messages[0]
        ?.isBookmarked,
      true,
    );

    const beforeRemove = storage.getAuxiliarySession(
      identity.auxiliarySessionId,
    )!;
    assert.equal(
      storage.updateAuxiliaryMessageBookmarkIfMatches({
        ...identity,
        messageIndex: 0,
        isBookmarked: false,
        updatedAt: "2026-07-30T00:03:00.000Z",
      }),
      true,
    );
    const terminal = storage.updateAuxiliarySessionIfMatches({
      expectedSession: beforeRemove,
      session: {
        ...beforeRemove,
        runState: "idle",
        updatedAt: "2026-07-30T00:04:00.000Z",
        messages: [
          ...beforeRemove.messages,
          { role: "assistant", text: "final response" },
        ],
      },
    });
    assert.equal(terminal?.messages[0]?.isBookmarked, undefined);
    assert.equal(
      storage.getAuxiliarySession(identity.auxiliarySessionId)?.messages[0]
        ?.isBookmarked,
      undefined,
    );
  } finally {
    storage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary runtime metadata CAS は payload の本文と draft を保持し stale patch を拒否する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "catalog migration が auxiliary payload 全体を書き戻し、本文またはdraftを失う"
// observable = "listAllAuxiliarySessions の metadata、messages、composerDraft、CAS結果"
// observation_boundary = "public-boundary"
// scope = "auxiliary-storage-runtime-metadata-cas"
// lifecycle = "permanent"
// impact = "Auxiliaryの会話内容と入力中draftが失われる"
// distinction = "同一transactionのpayload再読込とmetadata CASを実DBで確認する"
// @end-test-value
/** 実行メタデータだけを条件付きで更新しても本文・下書きが変わらず、古い条件での再更新を拒否することを確かめる。 */
test("Auxiliary runtime metadata CAS は payload の本文と draft を保持し stale patch を拒否する", async () => {
  const tempDirectory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-runtime-metadata-cas-"),
  );
  const dbPath = path.join(tempDirectory, "withmate.db");
  const storage = new AuxiliarySessionStorage(dbPath);
  try {
    const session: AuxiliarySession = {
      id: "aux-runtime-cas",
      parentSessionId: "parent-runtime-cas",
      runState: "idle",
      title: "Auxiliary",
      provider: "codex",
      catalogRevision: 1,
      model: "gpt-5.4",
      reasoningEffort: "high",
      approvalMode: DEFAULT_APPROVAL_MODE,
      codexSandboxMode: DEFAULT_CODEX_SANDBOX_MODE,
      codexSpeed: "standard",
      codexReviewer: "user",
      customAgentName: "",
      threadId: "aux-thread",
      composerDraft: "draft to keep",
      messages: [{ role: "user", text: "message to keep" }],
      displayAfterMessageIndex: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      characterId: "char-1",
      characterRuntimeSnapshot: null,
      characterIconPath: "",
      preview: "",
    };
    storage.upsertAuxiliarySession(session);
    const expected = {
      provider: session.provider,
      catalogRevision: session.catalogRevision,
      model: session.model,
      reasoningEffort: session.reasoningEffort,
      threadId: session.threadId,
      updatedAt: session.updatedAt,
    };
    const next = {
      ...expected,
      catalogRevision: 2,
      threadId: "",
      updatedAt: "2026-08-01T00:00:00.000Z",
    };
    const updated = storage.updateAuxiliarySessionRuntimeMetadataIfMatches({
      auxiliarySessionId: session.id,
      parentSessionId: session.parentSessionId,
      createdAt: session.createdAt,
      expected,
      next,
    });
    assert.equal(updated?.catalogRevision, 2);
    const stored = storage.listAllAuxiliarySessions()[0];
    assert.equal(stored?.composerDraft, session.composerDraft);
    assert.deepEqual(
      stored?.messages.map(({ role, text }) => ({ role, text })),
      session.messages,
    );
    assert.equal(
      storage.updateAuxiliarySessionRuntimeMetadataIfMatches({
        auxiliarySessionId: session.id,
        parentSessionId: session.parentSessionId,
        createdAt: session.createdAt,
        expected,
        next: { ...next, catalogRevision: 3 },
      }),
      null,
    );
  } finally {
    storage.close();
    await removeDirectoryWithRetry(tempDirectory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "親Sessionのdeleteはlegacy/V6どちらの正規storage経路でもAuxiliaryと独立draftを同時に除去する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "親削除でAuxiliary本文だけを消し、独立draft rowを孤児として残す"
// observable = "親削除後のAuxiliary readとdraft read"
// observation_boundary = "public-boundary"
// scope = "auxiliary-draft-parent-delete"
// lifecycle = "permanent"
// @end-test-value
/** 旧・V6 いずれの親セッション削除でも補助セッション本体と独立した下書きの両方が消えることを確かめる。 */
test("legacy/V6親削除はAuxiliary draft rowも除去する", async () => {
  for (const kind of ["legacy", "v6"] as const) {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), `withmate-auxiliary-parent-delete-${kind}-`),
    );
    const dbPath = path.join(directory, "app.db");
    const parentStorage =
      kind === "legacy"
        ? new SessionStorage(dbPath)
        : new SessionStorageV6(dbPath);
    const auxiliaryStorage = new AuxiliarySessionStorage(dbPath);
    try {
      const parent = buildNewSession({
        id: `parent-delete-${kind}`,
        taskTitle: "parent",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: DEFAULT_APPROVAL_MODE,
      });
      parentStorage.upsertSession(parent);
      const auxiliary = auxiliaryStorage.upsertAuxiliarySession(
        buildAuxiliarySession({
          parentSessionId: parent.id,
          composerDraft: "orphan check",
        }),
      );
      assert.equal(
        auxiliaryStorage.getAuxiliaryDraft(auxiliary.id)?.text,
        "orphan check",
      );
      parentStorage.deleteSession(parent.id);
      assert.equal(auxiliaryStorage.getAuxiliarySession(auxiliary.id), null);
      assert.equal(auxiliaryStorage.getAuxiliaryDraft(auxiliary.id), null);
    } finally {
      auxiliaryStorage.close();
      parentStorage.close();
      await removeDirectoryWithRetry(directory);
    }
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliaryの非同期読取後更新は削除済み行を再作成せず、現存行のmetadata更新だけを成功させる"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "親削除後に保持済みpayloadを汎用UPSERTし、削除済みAuxiliaryを孤立行として復活させる"
// observable = "CAS更新結果、削除後のrow不在、現存rowの本文とmetadata"
// observation_boundary = "public-boundary"
// scope = "auxiliary-storage-existing-row-cas"
// lifecycle = "permanent"
// impact = "削除済み会話の本文・draftが永続化層へ再導入される"
// distinction = "実SQLiteのdelete→update順序とexisting-row-only transactionを観測し、単なる型・mock確認と区別する"
// @end-test-value
/** 削除後に古い読取結果で更新しても行が復活せず、現存する行には親と下書きの境界を保ってメタデータを更新できることを確かめる。 */
test("Auxiliaryの削除後更新は行を復活させず現存行のmetadata更新に成功する", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-existing-row-cas-"),
  );
  const dbPath = path.join(directory, "withmate.db");
  const storage = new AuxiliarySessionStorage(dbPath);
  const parentStorage = new SessionStorage(dbPath);
  try {
    const session = buildAuxiliarySession({
      id: "aux-existing-row-cas",
      parentSessionId: "parent-existing-row-cas",
    });
    parentStorage.upsertSession(
      buildNewSession({
        id: session.parentSessionId,
        taskTitle: "parent",
        approvalMode: DEFAULT_APPROVAL_MODE,
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      }),
    );
    storage.upsertAuxiliarySession(session);
    storage.deleteAuxiliarySessionsForParent(session.parentSessionId);
    assert.equal(
      storage.updateAuxiliarySessionIfMatches({
        session: { ...session, title: "must not return" },
        expectedSession: session,
      }),
      null,
    );
    assert.equal(storage.getAuxiliarySession(session.id), null);

    storage.upsertAuxiliarySession(session);
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare("DELETE FROM sessions WHERE id = ?")
        .run(session.parentSessionId);
    } finally {
      rawDb.close();
    }
    assert.equal(
      storage.updateAuxiliarySessionIfMatches({
        session: { ...session, title: "parent was deleted" },
        expectedSession: session,
      }),
      null,
    );
    assert.equal(storage.getAuxiliarySession(session.id)?.title, session.title);
    parentStorage.upsertSession(
      buildNewSession({
        id: session.parentSessionId,
        taskTitle: "parent",
        approvalMode: DEFAULT_APPROVAL_MODE,
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      }),
    );
    storage.upsertAuxiliarySession(session);
    const updated = storage.updateAuxiliarySessionIfMatches({
      session: {
        ...session,
        title: "updated",
        updatedAt: "2026-08-02T00:00:00.000Z",
      },
      expectedSession: session,
    });
    assert.equal(updated?.title, "updated");
    const draftBeforeRuntimeUpdate = storage.getAuxiliaryDraft(session.id)!;
    assert.equal(
      storage.saveAuxiliaryDraft({
        auxiliarySessionId: session.id,
        parentSessionId: session.parentSessionId,
        incarnation: draftBeforeRuntimeUpdate.incarnation,
        expectedDurableRevision: draftBeforeRuntimeUpdate.durableRevision,
        text: "draft-only change",
        updatedAt: "2026-08-02T00:00:30.000Z",
      }).outcome,
      "saved",
    );
    const runtimeAfterDraftChange = storage.getAuxiliarySession(session.id)!;
    const runtimeUpdated = storage.updateAuxiliarySessionIfMatches({
      session: {
        ...runtimeAfterDraftChange,
        title: "runtime after draft",
        updatedAt: "2026-08-02T00:00:45.000Z",
      },
      expectedSession: updated!,
    });
    assert.equal(runtimeUpdated?.title, "runtime after draft");
    assert.equal(
      storage.getAuxiliaryDraft(session.id)?.text,
      "draft-only change",
    );
    storage.upsertAuxiliarySession({
      ...updated!,
      title: "same-minute-current",
    });
    assert.equal(
      storage.updateAuxiliarySessionIfMatches({
        session: { ...updated!, title: "stale payload" },
        expectedSession: updated!,
      }),
      null,
    );
    storage.upsertAuxiliarySession(updated!);
    const metadataUpdated = storage.updateAuxiliarySessionIfMatches({
      session: { ...updated!, updatedAt: "2026-08-02T00:01:00.000Z" },
      expectedSession: updated!,
    });
    assert.equal(metadataUpdated?.updatedAt, "2026-08-02T00:01:00.000Z");
    const v6Db = new DatabaseSync(dbPath);
    try {
      ensureV6Schema(v6Db);
      assert.ok(
        v6Db
          .prepare("SELECT id FROM sessions WHERE id = ?")
          .get(session.parentSessionId),
      );
      assert.equal(
        v6Db
          .prepare("SELECT id FROM sessions_v6 WHERE id = ?")
          .get(session.parentSessionId),
        undefined,
      );
      assert.equal(
        storage.updateAuxiliarySessionIfMatches({
          session: {
            ...metadataUpdated!,
            title: "legacy parent must not authorize V6 update",
          },
          expectedSession: metadataUpdated!,
        }),
        null,
      );
      assert.equal(
        storage.getAuxiliarySession(session.id)?.title,
        metadataUpdated?.title,
      );
    } finally {
      v6Db.close();
    }
  } finally {
    storage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Auxiliary serviceはcaptured storage ownerへ更新し、親削除後はそのownerで更新を拒否する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "await中のstorage交換で更新を新storageへretargetする、または親削除後に旧rowを更新する"
// observable = "captured old storageの更新成功、新storageのsentinel不変、親削除後の更新拒否と旧row不在"
// observation_boundary = "public-boundary"
// scope = "auxiliary-service-read-write-owner-barrier"
// lifecycle = "permanent"
// impact = "削除済みAuxiliaryの本文がstorage交換後に復活する"
// distinction = "serviceの実read barrierとSQLite CASを組み合わせ、storage直呼出しだけの検証と区別する"
// @end-test-value
/** 読取中にストレージを交換しても更新先が移らず、元の保存先で親が削除された場合は更新を拒否することを確かめる。 */
test("Auxiliary serviceはcaptured ownerへ更新し親削除後の更新を拒否する", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-service-owner-barrier-"),
  );
  const dbPath = path.join(directory, "withmate.db");
  const storage = new AuxiliarySessionStorage(dbPath);
  const parentStorage = new SessionStorage(dbPath);
  try {
    const session = buildAuxiliarySession({
      id: "aux-service-owner-barrier",
      parentSessionId: "parent-service-owner-barrier",
    });
    parentStorage.upsertSession(
      buildNewSession({
        id: session.parentSessionId,
        taskTitle: "parent",
        approvalMode: DEFAULT_APPROVAL_MODE,
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "mate",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      }),
    );
    storage.upsertAuxiliarySession(session);
    let releaseRead!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const capturedStorage = {
      /** 元の保存先から取得したデータを保留し、更新の途中でストレージを差し替えられるようにする。 */
      getAuxiliarySession: async () => {
        const captured = storage.getAuxiliarySession(session.id);
        await readBarrier;
        return captured;
      },
      updateAuxiliarySessionIfMatches:
        storage.updateAuxiliarySessionIfMatches.bind(storage),
    } as unknown as AuxiliarySessionStorage;
    let activeStorage: AuxiliarySessionStorage = capturedStorage;
    let storageRequests = 0;
    const service = new AuxiliarySessionService({
      /** 元の保存先にある親を取得し、交換先の親は参照しない。 */
      getParentSession: () => parentStorage.getSession(session.parentSessionId),
      /** その時点の保存先を返し、途中で取り直されたか判定できるよう取得回数を数える。 */
      getStorage: () => {
        storageRequests += 1;
        return activeStorage;
      },
    });
    const update = service.updateAuxiliarySession({
      ...session,
      title: "must not return",
    });
    const replacementStorage = new AuxiliarySessionStorage(
      path.join(directory, "replacement.db"),
    );
    activeStorage = replacementStorage;
    const replacementParentStorage = new SessionStorage(
      path.join(directory, "replacement.db"),
    );
    try {
      replacementParentStorage.upsertSession(
        buildNewSession({
          id: session.parentSessionId,
          taskTitle: "replacement parent",
          approvalMode: DEFAULT_APPROVAL_MODE,
          workspaceLabel: "workspace",
          workspacePath: "C:/workspace",
          branch: "main",
          characterId: "mate",
          character: "Mate",
          characterIconPath: "",
          characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        }),
      );
      activeStorage.upsertAuxiliarySession({
        ...session,
        title: "replacement sentinel",
      });
      releaseRead();
      const updated = await update;
      assert.equal(updated.title, "must not return");
      assert.equal(
        storage.getAuxiliarySession(session.id)?.title,
        "must not return",
      );
      assert.equal(
        activeStorage.getAuxiliarySession(session.id)?.title,
        "replacement sentinel",
      );
      assert.equal(storageRequests, 1);

      let releaseDeletionRead!: () => void;
      const deletionReadBarrier = new Promise<void>((resolve) => {
        releaseDeletionRead = resolve;
      });
      const deletionCapturedStorage = {
        /** 削除前の行を取得したところで待機し、親削除後に古い読取結果を返す。 */
        getAuxiliarySession: async () => {
          const captured = storage.getAuxiliarySession(session.id);
          await deletionReadBarrier;
          return captured;
        },
        updateAuxiliarySessionIfMatches:
          storage.updateAuxiliarySessionIfMatches.bind(storage),
      } as unknown as AuxiliarySessionStorage;
      let deletionStorageRequests = 0;
      activeStorage = deletionCapturedStorage;
      const deletionService = new AuxiliarySessionService({
        /** 元の保存先から親を取得し、削除後の不在を反映する。 */
        getParentSession: () =>
          parentStorage.getSession(session.parentSessionId),
        /** 削除の競合中に保存先への参照を取り直したか判定できるよう取得回数を数える。 */
        getStorage: () => {
          deletionStorageRequests += 1;
          return activeStorage;
        },
      });
      const deletionUpdate = deletionService.updateAuxiliarySession({
        ...updated,
        title: "must reject",
      });
      storage.deleteAuxiliarySessionsForParent(session.parentSessionId);
      parentStorage.deleteSession(session.parentSessionId);
      releaseDeletionRead();
      await assert.rejects(
        deletionUpdate,
        /Saving was canceled because the Auxiliary Session was deleted or changed/,
      );
      assert.equal(storage.getAuxiliarySession(session.id), null);
      assert.equal(
        replacementStorage.getAuxiliarySession(session.id)?.title,
        "replacement sentinel",
      );
      assert.equal(deletionStorageRequests, 1);
    } finally {
      replacementParentStorage.close();
      replacementStorage.close();
    }
  } finally {
    storage.close();
    parentStorage.close();
    await removeDirectoryWithRetry(directory);
  }
});
// @test-value v2
// kind = "contract"
// claim = "Auxiliaryのmessage一覧はartifact詳細を展開せず、対象messageの詳細・正常未記録・破損を別取得で区別する"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "artifact詳細を軽量messageへ混入させる、詳細を失う、または不正JSON/nonobjectを正常な空artifactやnullへ変換する"
// observable = "再読込したmessage投影と対象indexのartifact detail・null・破損例外"
// observation_boundary = "public-boundary"
// scope = "auxiliary-storage-artifact"
// lifecycle = "permanent"
// impact = "会話表示の読込み負荷増大または実行詳細の消失"
// distinction = "通常のAuxiliary再読込testはartifact詳細の別取得を検証しない"
// @end-test-value
/** 本文一覧では展開しないアーティファクト詳細を個別取得でき、詳細なしと破損データを区別できることを確かめる。 */
test("Auxiliary artifact詳細はmessage投影と分離して再読込できる", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-artifact-storage-"),
  );
  const dbPath = path.join(directory, "app.db");
  const storage = new AuxiliarySessionStorage(dbPath);
  try {
    const artifact = {
      title: "Run result",
      activitySummary: ["Edited file"],
      operationTimeline: [
        {
          type: "command",
          summary: "Run command",
          details: "full command output",
        },
      ],
      changedFiles: [
        {
          kind: "edit" as const,
          path: "src/app.ts",
          summary: "Updated",
          diffRows: [],
        },
      ],
      runChecks: [],
    };
    const session = buildAuxiliarySession({
      id: "aux-artifact",
      messages: [
        { role: "user", text: "Please edit" },
        { role: "assistant", text: "Done", artifact },
      ],
    });
    storage.upsertAuxiliarySession(session);
    const messages = storage.getAuxiliarySession(session.id)?.messages;
    assert.equal(messages?.length, 2);
    assert.equal(
      messages?.[1]?.artifact?.operationTimeline?.[0]?.details,
      undefined,
    );
    const detail = storage.getAuxiliaryMessageArtifactDetail(session.id, 1);
    assert.equal(
      detail?.operationTimeline?.[0]?.details,
      "full command output",
    );
    assert.equal(detail?.changedFiles[0]?.path, "src/app.ts");
    assert.equal(
      storage.getAuxiliaryMessageArtifactDetail(session.id, 0),
      null,
    );
    const db = new DatabaseSync(dbPath);
    try {
      const update = db.prepare(
        "UPDATE auxiliary_session_messages SET artifact_body = ? WHERE auxiliary_session_id = ? AND seq = 1",
      );
      for (const value of ["broken-json", "null", "[]", "42", '"text"', ""]) {
        update.run(value, session.id);
        assert.throws(() =>
          storage.getAuxiliaryMessageArtifactDetail(session.id, 1),
        );
      }
      update.run(JSON.stringify(artifact), session.id);
      assert.equal(
        storage.getAuxiliaryMessageArtifactDetail(session.id, 1)
          ?.operationTimeline?.[0]?.details,
        "full command output",
      );
      update.run(null, session.id);
      assert.equal(
        storage.getAuxiliaryMessageArtifactDetail(session.id, 1),
        null,
      );
      assert.equal(
        storage.getAuxiliaryMessageArtifactDetail(session.id, 9),
        null,
      );
    } finally {
      db.close();
    }
  } finally {
    storage.close();
    await removeDirectoryWithRetry(directory);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliary metadataだけの保存では既存message行とartifact詳細を再作成しない"
// oracle = { type = "contract", ref = "docs/design/auxiliary-session.md#persistence" }
// fault = "titleやruntime更新のたびに会話message行を削除して再挿入する"
// observable = "同じmessageのSQLite rowid・created_at・body"
// observation_boundary = "implementation"
// scope = "auxiliary-storage-message-write"
// lifecycle = "permanent"
// impact = "長い会話の小さい更新が全message書込みとなり保存遅延とI/Oを増やす"
// distinction = "再読込後の同じ本文だけでは不要な全行書換えを検出できない"
// @end-test-value
/** 補助セッションのメタデータだけを変えても、既存メッセージの SQLite 行 ID・作成時刻・本文が同じであることを確かめる。 */
test("Auxiliary metadata更新は変更のないmessage行を保持する", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-auxiliary-message-stability-"),
  );
  const dbPath = path.join(directory, "app.db");
  const storage = new AuxiliarySessionStorage(dbPath);
  try {
    const session = buildAuxiliarySession({
      id: "aux-stable-message",
      messages: [{ role: "user", text: "unchanged" }],
    });
    storage.upsertAuxiliarySession(session);
    const beforeDb = new DatabaseSync(dbPath);
    const before = beforeDb
      .prepare(
        `SELECT rowid, created_at, body FROM auxiliary_session_messages
      WHERE auxiliary_session_id = ? AND seq = 0`,
      )
      .get(session.id);
    beforeDb.close();
    storage.upsertAuxiliarySession({
      ...session,
      title: "new title",
      updatedAt: "2026-09-27T00:00:00.000Z",
    });
    const afterDb = new DatabaseSync(dbPath);
    const after = afterDb
      .prepare(
        `SELECT rowid, created_at, body FROM auxiliary_session_messages
      WHERE auxiliary_session_id = ? AND seq = 0`,
      )
      .get(session.id);
    afterDb.close();
    assert.deepEqual(after, before);
  } finally {
    storage.close();
    await removeDirectoryWithRetry(directory);
  }
});
