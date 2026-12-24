import assert from "node:assert/strict";
import test from "node:test";

import {
  applyAuxiliarySessionCodexSandboxModeChange,
  applyAuxiliarySessionPatch,
  applyAuxiliarySessionComposerDraftPatch,
  applyAuxiliarySessionCustomAgentPatch,
  applyAuxiliarySessionModelChange,
  applyAuxiliarySessionReasoningEffortChange,
  applyAuxiliarySessionModelSelectionPatch,
  applyAuxiliarySessionRuntimeOptionsPatch,
  buildAuxiliaryDraftSaveRequest,
  buildEditableActiveAuxiliarySessionPatch,
  buildAuxiliarySessionRunningTransition,
  buildAuxiliaryPreview,
  resolveAuxiliarySessionDisplayAfterMessageIndex,
  resolveAuxiliarySessionSendPreflight,
  resolveAuxiliarySessionSendTarget,
  resolveEditableActiveAuxiliarySession,
  resolveAuxiliaryPreview,
  normalizeAuxiliarySession,
  type AuxiliarySession,
} from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { ModelCatalogProvider } from "../../src-shared/settings/model-catalog.js";

const providerCatalog = {
  id: "codex",
  label: "Codex",
  defaultModelId: "gpt-5.4",
  defaultReasoningEffort: "medium",
  models: [
    {
      id: "gpt-5.4",
      label: "GPT-5.4",
      reasoningEfforts: ["low", "medium", "high"],
    },
    {
      id: "gpt-5.4-mini",
      label: "GPT-5.4 mini",
      defaultReasoningEffort: "minimal",
      reasoningEfforts: ["minimal", "low"],
    },
  ],
} satisfies ModelCatalogProvider;

/** 状態差分だけを指定できる待機中のCodex Auxiliaryを作る。 */
function createAuxiliarySession(
  overrides: Partial<AuxiliarySession> = {},
): AuxiliarySession {
  return {
    id: "aux-1",
    parentSessionId: "session-1",
    runState: "idle",
    title: "Auxiliary",
    provider: "codex",
    catalogRevision: 1,
    model: "gpt-5.4",
    reasoningEffort: "medium",
    approvalMode: "untrusted",
    codexSandboxMode: "workspace-write",
    codexSpeed: "standard",
    codexReviewer: "user",
    customAgentName: "",
    threadId: "",
    composerDraft: "",
    messages: [],
    displayAfterMessageIndex: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** 確定応答のMarkdownをプレーンテキスト化し、絵文字を分割せずに240文字に収める。 */
test("buildAuxiliaryPreview は確定応答の冒頭をMarkdown平文化して使う", () => {
  assert.equal(
    buildAuxiliaryPreview(
      [
        { role: "user", text: "調べて" },
        { role: "assistant", text: "途中のログ", accent: true },
        { role: "assistant", text: "別の本文" },
      ],
      "**設定の問題**は `config_file.ts` です。\n続き。",
    ),
    "設定の問題は config_file.ts です。 続き。",
  );
  const longUnicode = `🌙${"猫屋敷美紅".repeat(80)}`;
  const limited = buildAuxiliaryPreview(
    [{ role: "assistant", text: longUnicode }],
    longUnicode,
  );
  assert.equal(Array.from(limited).length, 240);
  assert.equal(limited.startsWith("🌙猫屋敷美紅"), true);
  assert.equal(
    buildAuxiliaryPreview(
      [],
      "`__private_id__` と `a > b * 2`\n\n```ts\nconst _id = ~mask;\n```",
    ),
    "__private_id__ と a > b * 2 const _id = ~mask;",
  );
});

/** まだ送信されていない会話にはプレビュー本文を割り当てない。 */
test("buildAuxiliaryPreview は未送信Auxiliaryのpreviewを空文字列にする", () => {
  assert.equal(buildAuxiliaryPreview([]), "");
});

/** 確定応答がなければ途中のアシスタント文を連結せず、最新のユーザー本文を使う。 */
test("buildAuxiliaryPreview はconfirmed finalなしではuser previewへ戻す", () => {
  assert.equal(
    buildAuxiliaryPreview([
      { role: "user", text: "元の依頼" },
      { role: "assistant", text: "中間A" },
      { role: "assistant", text: "中間B" },
      { role: "user", text: "追加の依頼" },
    ]),
    "追加の依頼",
  );
});

/** 失敗時やストリーミング中に新しい確定応答がなければ、保存済みのプレビューを維持する。 */
test("resolveAuxiliaryPreview は応答なしの失敗やstreamingで前回値を保つ", () => {
  assert.equal(
    resolveAuxiliaryPreview(
      [
        { role: "user", text: "次の依頼" },
        { role: "assistant", text: "失敗しました", accent: true },
      ],
      "前回の確定応答",
    ),
    "前回の確定応答",
  );
});

/** 壊れた新形式のキャラクタースナップショットを、旧形式の項目欠落と区別する。 */
test("normalizeAuxiliarySession は不正な新形式snapshotを識別する", () => {
  const session = normalizeAuxiliarySession({
    id: "aux-invalid",
    parentSessionId: "session-1",
    characterRuntimeSnapshot: { characterId: "char-1", definitionMarkdown: 42 },
  });
  assert.equal(session?.characterRuntimeSnapshotInvalid, true);
});

/**
 * 新形式のIDとスナップショットの不一致・片方欠落を拒み、両方がない旧形式は区別する。
 * 新形式の不整合を旧形式とみなすと、別の Character の情報を親のもので置き換えてしまう。
 */
test("normalizeAuxiliarySession は新形式Character identityの不一致と片欠けを識別する", () => {
  const snapshot = {
    characterId: "char-snapshot",
    name: "Character",
    description: "",
    iconFilePath: "",
    theme: { main: "#6f8cff", sub: "#6fb8c7" },
    definitionMarkdown: "# Character",
    definitionSha256: "sha",
    definitionByteSize: 11,
    snapshotAt: "2026-08-01T00:00:00.000Z",
  };
  const mismatch = normalizeAuxiliarySession({
    id: "aux-mismatch",
    parentSessionId: "session-1",
    characterId: "char-other",
    characterRuntimeSnapshot: snapshot,
  });
  const missingId = normalizeAuxiliarySession({
    id: "aux-missing-id",
    parentSessionId: "session-1",
    characterRuntimeSnapshot: snapshot,
  });
  const missingSnapshot = normalizeAuxiliarySession({
    id: "aux-legacy",
    parentSessionId: "session-1",
    characterId: "char-legacy",
  });

  assert.equal(mismatch?.characterRuntimeSnapshotInvalid, true);
  assert.equal(missingId?.characterRuntimeSnapshotInvalid, true);
  assert.equal(missingSnapshot?.characterRuntimeSnapshotInvalid, true);
  assert.equal(
    normalizeAuxiliarySession({
      id: "aux-legacy",
      parentSessionId: "session-1",
    })?.characterRuntimeSnapshotInvalid,
    false,
  );
});

/** 指定した項目と更新日時以外のセッション状態を保持する。 */
test("applyAuxiliarySessionPatch は指定 field と updatedAt だけを更新する", () => {
  const session = createAuxiliarySession();

  assert.deepEqual(
    applyAuxiliarySessionPatch(
      session,
      {
        approvalMode: "on-request",
        codexSandboxMode: "read-only",
      },
      "2026-01-02T00:00:00.000Z",
    ),
    {
      ...session,
      approvalMode: "on-request",
      codexSandboxMode: "read-only",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
});

/** 実行設定更新で、対象外の会話状態を変更しない。 */
test("applyAuxiliarySessionRuntimeOptionsPatch は runtime option と updatedAt だけを更新する", () => {
  const session = createAuxiliarySession({
    approvalMode: "untrusted",
    codexSandboxMode: "workspace-write",
  });

  assert.deepEqual(
    applyAuxiliarySessionRuntimeOptionsPatch(
      session,
      {
        approvalMode: "on-request",
        codexSandboxMode: "read-only",
      },
      "2026-01-02T00:00:00.000Z",
    ),
    {
      ...session,
      approvalMode: "on-request",
      codexSandboxMode: "read-only",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
});

/** Codexのサンドボックスだけを切り替え、他の選択を維持する。 */
test("applyAuxiliarySessionCodexSandboxModeChange は sandbox mode と updatedAt だけを更新する", () => {
  const session = createAuxiliarySession({
    codexSandboxMode: "workspace-write",
  });

  assert.deepEqual(
    applyAuxiliarySessionCodexSandboxModeChange(
      session,
      "read-only",
      "2026-01-02T00:00:00.000Z",
    ),
    {
      ...session,
      codexSandboxMode: "read-only",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
});

/** モデルと推論深度を一組でパッチし、他の設定に触れない。 */
test("applyAuxiliarySessionModelSelectionPatch は model selection と updatedAt だけを更新する", () => {
  const session = createAuxiliarySession({
    catalogRevision: 1,
    model: "gpt-5.4",
    reasoningEffort: "medium",
  });

  assert.deepEqual(
    applyAuxiliarySessionModelSelectionPatch(
      session,
      {
        model: "gpt-5.4-mini",
        reasoningEffort: "low",
      },
      "2026-01-02T00:00:00.000Z",
    ),
    {
      ...session,
      model: "gpt-5.4-mini",
      reasoningEffort: "low",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
});

/** 下書きを変更しても、セッション本文や実行設定を保つ。 */
test("applyAuxiliarySessionComposerDraftPatch は draft と updatedAt だけを更新する", () => {
  const session = createAuxiliarySession({
    composerDraft: "before",
  });

  assert.deepEqual(
    applyAuxiliarySessionComposerDraftPatch(
      session,
      "after",
      "2026-01-02T00:00:00.000Z",
    ),
    {
      ...session,
      composerDraft: "after",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
});

/** カスタムエージェントの指定を他の実行設定から独立して更新する。 */
test("applyAuxiliarySessionCustomAgentPatch は custom agent と updatedAt だけを更新する", () => {
  const session = createAuxiliarySession({
    customAgentName: "reviewer",
  });

  assert.deepEqual(
    applyAuxiliarySessionCustomAgentPatch(
      session,
      "planner",
      "2026-01-02T00:00:00.000Z",
    ),
    {
      ...session,
      customAgentName: "planner",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
});

/** モデルを明示的に変更したとき、新モデルの既定の推論深度を採用する。 */
test("applyAuxiliarySessionModelChange は model selection と updatedAt だけを更新する", () => {
  const session = createAuxiliarySession({
    catalogRevision: 1,
    model: "gpt-5.4",
    reasoningEffort: "high",
  });

  assert.deepEqual(
    applyAuxiliarySessionModelChange(
      session,
      providerCatalog.models.find((model) => model.id === "gpt-5.4-mini")!,
      "2026-01-02T00:00:00.000Z",
    ),
    {
      ...session,
      model: "gpt-5.4-mini",
      reasoningEffort: "minimal",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
});

/** 現在モデルの推論深度だけを変更し、モデル本体や他の項目は保持する。 */
test("applyAuxiliarySessionReasoningEffortChange は reasoning effort と updatedAt だけを更新する", () => {
  const session = createAuxiliarySession({
    catalogRevision: 1,
    model: "gpt-5.4-mini",
    reasoningEffort: "low",
  });

  assert.deepEqual(
    applyAuxiliarySessionReasoningEffortChange(
      session,
      providerCatalog,
      "minimal",
      "2026-01-02T00:00:00.000Z",
    ),
    {
      ...session,
      model: "gpt-5.4-mini",
      reasoningEffort: "minimal",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
});

/** 表示した候補の既定深度を採用し、カタログにあるSDK固有の深度もそのまま確定する。 */
test("Auxiliaryの表示候補を確定しSDK固有Depthを保持する", () => {
  const session = createAuxiliarySession({
    model: "gpt-5.4-mini",
    reasoningEffort: "low",
  });

  assert.deepEqual(
    applyAuxiliarySessionModelChange(
      session,
      {
        id: "displayed-model",
        label: "Displayed",
        reasoningEfforts: ["sdk-default"],
        defaultReasoningEffort: "sdk-default",
      },
      "2026-01-02T00:00:00.000Z",
    ),
    {
      ...session,
      model: "displayed-model",
      reasoningEffort: "sdk-default",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
  assert.equal(
    applyAuxiliarySessionReasoningEffortChange(
      session,
      providerCatalog,
      "sdk-depth",
      "2026-01-02T00:00:00.000Z",
    ).reasoningEffort,
    "sdk-depth",
  );
});

/** 現在の下書きに一致する保存要求は、本文を維持したまま更新日時を付ける。 */
test("buildAuxiliaryDraftSaveRequest は保存すべき draft request を作る", () => {
  const currentSession = createAuxiliarySession({
    composerDraft: "draft text",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  assert.deepEqual(
    buildAuxiliaryDraftSaveRequest({
      currentSession,
      targetSessionId: currentSession.id,
      draft: "draft text",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }),
    {
      ...currentSession,
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  );
});

/** 本文が古い、対象が異なる、または現行セッションがない下書き保存は要求を発行しない。 */
test("buildAuxiliaryDraftSaveRequest は古い draft save を無視する", () => {
  const currentSession = createAuxiliarySession({
    composerDraft: "newer draft",
  });

  assert.equal(
    buildAuxiliaryDraftSaveRequest({
      currentSession,
      targetSessionId: currentSession.id,
      draft: "stale draft",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }),
    null,
  );
  assert.equal(
    buildAuxiliaryDraftSaveRequest({
      currentSession: createAuxiliarySession({
        id: "aux-other",
        composerDraft: "stale draft",
      }),
      targetSessionId: currentSession.id,
      draft: "stale draft",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }),
    null,
  );
  assert.equal(
    buildAuxiliaryDraftSaveRequest({
      currentSession: null,
      targetSessionId: currentSession.id,
      draft: "stale draft",
      updatedAt: "2026-01-02T00:00:00.000Z",
    }),
    null,
  );
});

/** 送信前に本文の前後の空白を除く。 */
test("resolveAuxiliarySessionSendPreflight は送信文を trim する", () => {
  assert.deepEqual(
    resolveAuxiliarySessionSendPreflight({
      activeSession: createAuxiliarySession(),
      messageText: "  hello  ",
    }),
    {
      blockedReason: null,
      blockedMessage: "",
      userMessage: "hello",
    },
  );
});

/** 入力なし、実行中、入力欄の送信制限を別の理由として通知する。 */
test("resolveAuxiliarySessionSendPreflight は送信前 block 理由を返す", () => {
  assert.deepEqual(
    resolveAuxiliarySessionSendPreflight({
      activeSession: createAuxiliarySession(),
      messageText: "   ",
    }),
    {
      blockedReason: "empty-message",
      blockedMessage: "Enter a message before sending.",
      userMessage: "",
    },
  );
  assert.deepEqual(
    resolveAuxiliarySessionSendPreflight({
      activeSession: createAuxiliarySession({ runState: "running" }),
      messageText: "hello",
    }),
    {
      blockedReason: "running",
      blockedMessage: "This Auxiliary Session is still running.",
      userMessage: "hello",
    },
  );
  assert.deepEqual(
    resolveAuxiliarySessionSendPreflight({
      activeSession: createAuxiliarySession(),
      composerBlockedReason: "blocked",
      messageText: "hello",
    }),
    {
      blockedReason: "composer-blocked",
      blockedMessage: "blocked",
      userMessage: "hello",
    },
  );
});

/** 同じセッションの最新値を優先し、現行値が得られない場合は元の選択を使う。 */
test("resolveAuxiliarySessionSendTarget は保存後の送信対象 session を返す", () => {
  const activeSession = createAuxiliarySession({ title: "active" });
  const currentSession = createAuxiliarySession({ title: "current" });

  assert.deepEqual(
    resolveAuxiliarySessionSendTarget({
      activeSession,
      currentSession: null,
    }),
    {
      blockedReason: null,
      session: activeSession,
    },
  );
  assert.deepEqual(
    resolveAuxiliarySessionSendTarget({
      activeSession,
      currentSession,
    }),
    {
      blockedReason: null,
      session: currentSession,
    },
  );
});

/** 別セッションへの切り替えと同じセッションでの実行中を、異なる送信不可理由として返す。 */
test("resolveAuxiliarySessionSendTarget は session 変更と running を区別する", () => {
  const activeSession = createAuxiliarySession();

  assert.deepEqual(
    resolveAuxiliarySessionSendTarget({
      activeSession,
      currentSession: createAuxiliarySession({ id: "aux-other" }),
    }),
    {
      blockedReason: "session-changed",
      session: null,
    },
  );
  assert.deepEqual(
    resolveAuxiliarySessionSendTarget({
      activeSession,
      currentSession: createAuxiliarySession({ runState: "running" }),
    }),
    {
      blockedReason: "running",
      session: null,
    },
  );
});

/** ID・親・世代が一致する編集対象は実行中でも返し、別の所有者は拒む。 */
test("resolveEditableActiveAuxiliarySession は保存対象の active session を返す", () => {
  const activeSession = createAuxiliarySession();
  const currentSession = createAuxiliarySession({ title: "current" });

  assert.equal(
    resolveEditableActiveAuxiliarySession({
      activeSession,
      currentSession: null,
    }),
    activeSession,
  );
  assert.equal(
    resolveEditableActiveAuxiliarySession({
      activeSession,
      currentSession,
    }),
    currentSession,
  );
  assert.equal(
    resolveEditableActiveAuxiliarySession({
      activeSession,
      currentSession: createAuxiliarySession({ id: "aux-other" }),
    }),
    null,
  );
  const running = createAuxiliarySession({ runState: "running" });
  assert.equal(
    resolveEditableActiveAuxiliarySession({
      activeSession,
      currentSession: running,
    }),
    running,
  );
  for (const changed of [
    createAuxiliarySession({ parentSessionId: "other-parent" }),
    createAuxiliarySession({ createdAt: "other-incarnation" }),
  ]) {
    assert.equal(
      resolveEditableActiveAuxiliarySession({
        activeSession,
        currentSession: changed,
      }),
      null,
    );
  }
});

/** 最新の対象へタイトル変更だけを適用し、実行状態や本文を保つ。 */
test("buildEditableActiveAuxiliarySessionPatch は保存対象 session に recipe を適用する", () => {
  const activeSession = createAuxiliarySession({ title: "active" });
  const currentSession = createAuxiliarySession({
    title: "current",
    messages: [{ role: "user", text: "current" }],
  });

  assert.deepEqual(
    buildEditableActiveAuxiliarySessionPatch({
      activeSession,
      currentSession,
      /** 現在値を継承し、タイトルだけを変更する。 */
      recipe: (current) => ({ ...current, title: "next" }),
    }),
    {
      ...currentSession,
      title: "next",
    },
  );
  assert.equal(
    buildEditableActiveAuxiliarySessionPatch({
      activeSession,
      currentSession: createAuxiliarySession({ id: "aux-other" }),
      /** 別セッションに誤適用された場合にもタイトル差分を観測できるようにする。 */
      recipe: (current) => ({ ...current, title: "next" }),
    }),
    null,
  );
});

/** 初回は親メッセージ末尾を基準にし、既存の表示アンカーや履歴不明時の値を保持する。 */
test("resolveAuxiliarySessionDisplayAfterMessageIndex は初回 Auxiliary anchor を解決する", () => {
  assert.equal(
    resolveAuxiliarySessionDisplayAfterMessageIndex({
      auxiliaryMessageCount: 0,
      currentDisplayAfterMessageIndex: null,
      parentMessageCount: 5,
    }),
    4,
  );
  assert.equal(
    resolveAuxiliarySessionDisplayAfterMessageIndex({
      auxiliaryMessageCount: 1,
      currentDisplayAfterMessageIndex: 2,
      parentMessageCount: 5,
    }),
    2,
  );
  assert.equal(
    resolveAuxiliarySessionDisplayAfterMessageIndex({
      auxiliaryMessageCount: 0,
      currentDisplayAfterMessageIndex: 3,
      parentMessageCount: null,
    }),
    3,
  );
});

/** 初回送信で親の末尾をアンカーにし、下書きの消去と本文追加を実行中状態に反映する。 */
test("buildAuxiliarySessionRunningTransition は初回 anchor と running state を組み立てる", () => {
  const session = createAuxiliarySession({
    composerDraft: "draft text",
    displayAfterMessageIndex: null,
    messages: [],
    updatedAt: "2026-05-30T00:00:00.000Z",
  });

  assert.deepEqual(
    buildAuxiliarySessionRunningTransition({
      session,
      userMessage: "next message",
      parentMessageCount: 4,
      updatedAt: "2026-05-31T00:00:00.000Z",
    }),
    {
      runningSession: {
        ...session,
        runState: "running",
        composerDraft: "",
        displayAfterMessageIndex: 3,
        updatedAt: "2026-05-31T00:00:00.000Z",
        messages: [{ role: "user", text: "next message" }],
      },
    },
  );
});

/** 既存アンカーを取り直さず、以前の本文に新しいユーザーメッセージを追加する。 */
test("buildAuxiliarySessionRunningTransition は既存 anchor を維持する", () => {
  const session = createAuxiliarySession({
    composerDraft: "draft text",
    displayAfterMessageIndex: 2,
    messages: [{ role: "user", text: "previous" }],
    updatedAt: "2026-05-30T00:00:00.000Z",
  });

  const result = buildAuxiliarySessionRunningTransition({
    session,
    userMessage: "next message",
    parentMessageCount: 4,
    updatedAt: "2026-05-31T00:00:00.000Z",
  });

  assert.deepEqual(result.runningSession, {
    ...session,
    runState: "running",
    composerDraft: "",
    displayAfterMessageIndex: 2,
    updatedAt: "2026-05-31T00:00:00.000Z",
    messages: [
      { role: "user", text: "previous" },
      { role: "user", text: "next message" },
    ],
  });
});
