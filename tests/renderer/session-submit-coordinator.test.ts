import assert from "node:assert/strict";
import test from "node:test";

import {
  LatestRequestRevision,
  SessionSubmitCoordinator,
  StateMutationRevision,
  mergeRefetchedSessionProjection,
} from "../../src/chat/runtime/session-submit-coordinator.js";
import {
  normalizeSessionTurnClientRequestId,
  normalizeSessionTurnCorrelation,
  normalizeSessionTurnSubmitSource,
} from "../../src-shared/session/runtime-state.js";
import type { Session } from "../../src-shared/session/session-state.js";

/** 再取得のマージに使う Session を作り、各ケースに必要なメッセージや実行状態だけ指定できるようにする。 */
function createSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "session-1",
    taskTitle: "test",
    status: "idle",
    updatedAt: "2026-08-13T01:00:00.000Z",
    isPinned: false,
    provider: "codex",
    catalogRevision: 1,
    workspaceLabel: "workspace",
    workspacePath: "C:\\workspace",
    branch: "main",
    sessionKind: "default",
    accessMode: "active",
    sourceSchemaVersion: 5,
    characterId: "character-1",
    character: "Character",
    characterIconPath: "",
    characterThemeColors: { main: "#000000", sub: "#000000" },
    characterRuntimeSnapshot: null,
    runState: "idle",
    approvalMode: "on-request",
    codexSandboxMode: "workspace-write",
    codexSpeed: "standard",
    codexReviewer: "user",
    model: "model",
    reasoningEffort: "medium",
    customAgentName: "",
    allowedAdditionalDirectories: [],
    threadId: "thread-1",
    messages: [],
    stream: [],
    ...overrides,
  };
}

/** 確定本文のブックマーク付与・解除を再取得前の状態から引き継ぎつつ、再取得で増えた本文は取り込む。 */
test("Mainの再取得はBookmark付与・解除を維持する", () => {
  const marked = {
    role: "assistant" as const,
    text: "before",
    isBookmarked: true,
  };
  const unmarked = { role: "assistant" as const, text: "before" };
  const current = createSession({ messages: [unmarked] });
  const stale = createSession({
    messages: [marked, { role: "assistant", text: "done" }],
  });
  const merged = mergeRefetchedSessionProjection(current, stale, true);
  assert.equal(merged.messages[0]?.isBookmarked, undefined);
  assert.equal(merged.messages[1]?.text, "done");
  assert.equal(
    mergeRefetchedSessionProjection(
      createSession({ messages: [marked] }),
      createSession({ messages: [unmarked] }),
      true,
    ).messages[0]?.isBookmarked,
    true,
  );
});

/** 送信のプレビュー待機中は同一 Session の二重送信を拒み、先行処理がリースを解放した後は再送信を受け付ける。 */
test("SessionSubmitCoordinator は preview 待機中の同一session rapid submitを一件だけ通す", async () => {
  const coordinator = new SessionSubmitCoordinator();
  /** 保留したプレビューを後から完了するための関数を、Promise の生成前に初期化する。 */
  let releasePreview: () => void = () => undefined;
  const preview = new Promise<void>((resolve) => {
    releasePreview = resolve;
  });
  let dispatchCount = 0;

  /** リースを取得した呼び出しだけがプレビューを待ち、送信を数えた後にリースを返却する。 */
  const submit = async () => {
    const lease = coordinator.tryAcquire("session-1");
    if (!lease) {
      return "blocked" as const;
    }
    try {
      await preview;
      dispatchCount += 1;
      return "dispatched" as const;
    } finally {
      lease.release();
    }
  };

  const first = submit();
  const second = await submit();
  assert.equal(second, "blocked");
  assert.equal(dispatchCount, 0);
  assert.equal(coordinator.isClaimed("session-1"), true);
  assert.ok(releasePreview);
  releasePreview();
  assert.equal(await first, "dispatched");
  assert.equal(dispatchCount, 1);
  assert.equal(coordinator.isClaimed("session-1"), false);
  assert.equal(await submit(), "dispatched");
  assert.equal(dispatchCount, 2);
  assert.equal(coordinator.isClaimed("session-1"), false);
});

/** 新しい再取得を開始した時点で、先に開始した再取得のリビジョンを適用対象から外す。 */
test("LatestRequestRevision は逆順で完了した古いsession refetchを失効させる", () => {
  const revisions = new LatestRequestRevision();
  const older = revisions.start();
  const newer = revisions.start();

  assert.equal(revisions.isCurrent(newer), true);
  assert.equal(revisions.isCurrent(older), false);
});

/** 取得中に状態が変更されると、開始時に捕捉したリビジョンを現在のものとして認めない。 */
test("StateMutationRevision はrefetch待機中の楽観またはsubscription更新を検知する", () => {
  const revisions = new StateMutationRevision();
  const refetchStartedAt = revisions.capture();
  assert.equal(revisions.isCurrent(refetchStartedAt), true);

  revisions.advance();
  assert.equal(revisions.isCurrent(refetchStartedAt), false);
});

/**
 * ローカルのピン保持を指定した場合でも本体は再取得結果に更新し、保持指定がなければ取得した Session をそのまま返す。
 * 再取得の応答を待つ間に変更したピンを、古い状態に戻さないための指定である。
 */
test("session refetch は局所的なpin projectionを維持して権威ある本体状態を反映する", () => {
  const current = createSession({
    isPinned: true,
    runState: "running",
    messages: [{ role: "user", text: "optimistic" }],
  });
  const refreshed = createSession({
    isPinned: false,
    runState: "idle",
    messages: [
      { role: "user", text: "accepted" },
      { role: "assistant", text: "done" },
    ],
  });

  assert.deepEqual(mergeRefetchedSessionProjection(current, refreshed, true), {
    ...refreshed,
    isPinned: true,
  });
  assert.equal(
    mergeRefetchedSessionProjection(current, refreshed, false),
    refreshed,
  );
});

/** 診断用の相関情報は UUID と既知の送信元に絞り、自由入力だけでなく、本文に含まれる UUID も相関 ID から除外する。 */
test("normalizeSessionTurnClientRequestId はログへ安全に渡せる相関IDだけを受理する", () => {
  assert.equal(
    normalizeSessionTurnClientRequestId("7c26d875-9117-4ad5-97b5-e9af775b94bc"),
    "7c26d875-9117-4ad5-97b5-e9af775b94bc",
  );
  assert.equal(
    normalizeSessionTurnClientRequestId("session-turn-mewz2-k4j8n"),
    null,
  );
  assert.equal(normalizeSessionTurnClientRequestId("turn-123:abc"), null);
  assert.equal(normalizeSessionTurnClientRequestId(""), null);
  assert.equal(normalizeSessionTurnClientRequestId("本文 を含む"), null);
  assert.equal(normalizeSessionTurnClientRequestId("x".repeat(129)), null);
  assert.equal(normalizeSessionTurnSubmitSource("composer"), "composer");
  assert.equal(normalizeSessionTurnSubmitSource("本文"), null);
  assert.deepEqual(
    normalizeSessionTurnCorrelation({
      userMessage: "secretprompt",
      clientRequestId: "session-turn-secretprompt-abc",
      submitSource: "本文" as "composer",
    }),
    {
      clientRequestId: null,
      submitSource: null,
    },
  );
  assert.deepEqual(
    normalizeSessionTurnCorrelation({
      userMessage: "please use 7c26d875-9117-4ad5-97b5-e9af775b94bc",
      clientRequestId: "7c26d875-9117-4ad5-97b5-e9af775b94bc",
      submitSource: "composer",
    }),
    {
      clientRequestId: null,
      submitSource: "composer",
    },
  );
});
