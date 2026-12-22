import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AuxiliarySession } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import {
  sessionLogResultSchema,
  type SessionLogRequest,
} from "../../src-shared/session/session-log-read.js";
import {
  buildNewSession,
  getSessionIncarnationId,
  type Session,
} from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";

// @test-value v2
// kind = "contract"
// claim = "Crewのログを実Workerで範囲・種類・排他的な位置で読み、ローカル分精度とISO混在や後着の結果を保存済みの時刻で扱う"
// oracle = { type = "contract", ref = "src-shared/session/session-log-read.ts" }
// fault = "世代や親を照合しない、補助対象を閉窓や通常一覧で除外する、同刻で行を落とす、開始位置を書き換える、別種類や専用入力を混ぜる"
// observable = "実Workerの対象・時刻・IDの順と終端、同時刻の範囲、後着結果、拒否コード、返却された会話と操作の概要"
// observation_boundary = "public-boundary"
// scope = "隔離SQLiteからStorage WorkerのlistLogs"
// lifecycle = "permanent"
// impact = "他のCrewや世代の履歴を取得する、会話や実行結果が欠落する、または専用入力を開示する"
// distinction = "固定のメタデータ・数値カーソルだけのテストでは同時刻や異なる保存形式での取得漏れを検出できない"
// @end-test-value
/** 隔離 DB の保存履歴を、種類と時刻の混在、世代の境界、後から確定する結果を含めて読む。 */
test("saved Crew logs page across real owners, sources and timestamp formats", async () => {
  const directory = await mkdtemp(join(tmpdir(), "withmate-log-read-"));
  const dbPath = join(directory, "withmate.sqlite");
  const worker = createV6StorageWorkerBundle({
    dbPath,
    userDataPath: directory,
  });
  try {
    await worker.initialize();
    const local = "2026/12/14 20:21";
    const minute = new Date(2026, 11, 14, 20, 21).getTime();
    const from = new Date(minute).toISOString();
    const withOffset = new Date(minute + 9 * 60 * 60 * 1000)
      .toISOString()
      .replace("Z", "+09:00");
    const second = new Date(minute + 30_000).toISOString();
    const finished = new Date(minute + 90_000).toISOString();
    /** 同じローカル保存分の履歴を持つ Main を、通常の保存操作から作る。 */
    const main = (id: string, config: Partial<Session> = {}) =>
      worker.stores.session.insertSession({
        ...buildNewSession({
          id,
          taskTitle: id,
          workspaceLabel: "Workspace",
          workspacePath: directory,
          branch: "main",
          characterId: "tester",
          character: "Tester",
          characterIconPath: "",
          characterThemeColors: { main: "#112233", sub: "#223344" },
          approvalMode: "never",
        }),
        updatedAt: local,
        messages: [{ text: id, role: "user" }],
        ...config,
      });
    /** 保存された個体が返した incarnation で、その Main を指定する。 */
    const exact = (session: Session) => ({
      kind: "main" as const,
      sessionId: session.id,
      incarnationId: getSessionIncarnationId(session),
    });
    const root = await main("root", {
      sessionRole: "overall-coordinator",
      messages: [
        { role: "user", text: "Start" },
        {
          role: "assistant",
          text: "answer not requested by operation-only",
          artifact: {
            title: "Run",
            activitySummary: [],
            operationTimeline: [
              {
                id: "operation-1",
                type: "check",
                summary: "a".repeat(250),
                details: "private stdout",
              },
              {
                id: "operation-2",
                type: "edit",
                summary: "Updated one fixture",
              },
            ],
            changedFiles: [],
            runChecks: [],
          },
        },
      ],
    });
    const rootTarget = exact(root);
    const parent = await main("parent", {
      sessionRole: "task-coordinator",
      rootSessionId: root.id,
      parentSessionId: root.id,
      createdBySessionId: root.id,
    });
    const leaf = await main("leaf", {
      sessionRole: "executor",
      rootSessionId: root.id,
      parentSessionId: parent.id,
      createdBySessionId: parent.id,
      updatedAt: second,
      messages: [
        { role: "user", text: "dedicated command path" },
        { role: "user", text: "private check-in notice" },
        { role: "user", text: "private scheduled prompt" },
        { role: "user", text: "saved retry input A" },
        {
          role: "user",
          text: "saved retry input B",
          replyTo: { target: exact(parent), seq: 0 },
        },
      ],
    });
    const leafTarget = exact(leaf);
    const outside = exact(await main("outside"));
    /** Auxiliary の履歴時刻は個体の作成日時とは分け、保存された本文の時刻で比較する。 */
    const makeAux = async (id: string, createdAt: string, text: string) => {
      const session: AuxiliarySession = {
        ...root,
        id,
        parentSessionId: root.id,
        createdAt,
        updatedAt: local,
        title: id,
        runState: "idle",
        preview: "",
        composerDraft: "",
        displayAfterMessageIndex: null,
        messages: [{ role: "assistant", text }],
      };
      await worker.stores.auxiliary.upsertAuxiliarySession(session);
      return {
        kind: "auxiliary" as const,
        sessionId: id,
        incarnationId: createdAt,
        mainSessionId: root.id,
        mainIncarnationId: rootTarget.incarnationId,
      };
    };
    const aux = await makeAux(
      "aux",
      "2026-11-01T01:00:00.000Z",
      "Local minute Auxiliary",
    );
    const managed = await makeAux(
      "managed",
      "2026-11-01T02:00:00.000Z",
      "ISO minute Subagent",
    );
    const start = await worker.stores.turn.createSessionTurn({
      sessionId: root.id,
      createdAt: local,
      phase: "running",
      provider: root.provider,
      model: root.model,
      reasoningEffort: root.reasoningEffort,
      approvalMode: root.approvalMode,
      threadId: "",
      errorMessage: "",
      userMessageSeq: 0,
    });
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("INSERT INTO managed_subagent_callers VALUES (?, ?, ?)").run(
        managed.sessionId,
        JSON.stringify(aux),
        "child-request",
      );
      db.prepare(
        "UPDATE auxiliary_session_messages SET created_at=? WHERE auxiliary_session_id=?",
      ).run(withOffset, managed.sessionId);
      const addReceipt = db.prepare(`INSERT INTO session_turn_queue_v6
        (id, session_id, incarnation_id, request_id, state, captured_json, user_message_seq, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'failed', ?, ?, ?, ?)`);
      addReceipt.run(
        "finished-receipt",
        root.id,
        rootTarget.incarnationId,
        "receipt-1",
        "{}",
        null,
        withOffset,
        local,
      );
      addReceipt.run(
        "wrong-generation",
        root.id,
        "old-root",
        "receipt-2",
        "{}",
        null,
        withOffset,
        local,
      );
      for (const [seq, kind] of [
        "command",
        "command-check-in",
        "schedule",
        "command",
        "schedule",
      ].entries()) {
        const retry = seq > 2;
        addReceipt.run(
          `dedicated-${seq}`,
          leaf.id,
          leafTarget.incarnationId,
          `input-${seq}`,
          JSON.stringify(
            retry
              ? { origin: { kind: "gui" }, retrySource: { origin: { kind } } }
              : { origin: { kind } },
          ),
          seq,
          withOffset,
          local,
        );
      }
    } finally {
      db.close();
    }
    /** 成功値は公開契約で検証し、失敗なら結果を握りつぶさない。 */
    const logs = async (
      request: SessionLogRequest,
      actor: SessionTarget = aux,
    ) =>
      sessionLogResultSchema.parse(
        await worker.stores.execution.listLogs(actor, request),
      );
    const only = await logs({
      scope: "session",
      target: aux,
      includeAuxiliary: true,
    });
    assert.equal(only.items.length, 1);
    assert.deepEqual(only.items[0].target, aux);
    assert.equal(only.items[0].timestamp, from);
    assert.equal(only.items[0].turnId, null);
    const window = await logs({ scope: "window", sessionId: root.id });
    assert.deepEqual(
      new Set(window.items.map((item) => item.target.sessionId)),
      new Set([root.id, aux.sessionId, managed.sessionId]),
    );
    assert(window.items.every((item) => item.type === "conversation"));
    const subtree = await logs({ scope: "subtree", target: exact(parent) });
    assert.deepEqual(
      new Set(subtree.items.map((item) => item.target.sessionId)),
      new Set([parent.id, leaf.id]),
    );
    const noAux = await logs({ scope: "crew", includeAuxiliary: false });
    assert.deepEqual(
      new Set(noAux.items.map((item) => item.target.sessionId)),
      new Set([root.id, parent.id, leaf.id]),
    );
    assert.deepEqual(
      noAux.items.flatMap((item) =>
        item.type === "conversation" && item.target.sessionId === leaf.id
          ? [[item.source, item.preview, item.replyTo]]
          : [],
      ),
      [
        ["command", null, undefined],
        ["command-check-in", null, undefined],
        ["schedule", null, undefined],
        ["gui", null, undefined],
        ["gui", null, undefined],
      ],
    );
    const ownLog = await logs(
      { scope: "session", target: leafTarget },
      leafTarget,
    );
    const ownCheckIn = ownLog.items[1];
    assert(ownCheckIn?.type === "conversation");
    assert.equal(ownCheckIn.source, "command-check-in");
    assert.deepEqual(ownCheckIn.speaker, {
      kind: "unknown",
      participant: null,
    });
    assert.equal(ownCheckIn.preview?.text, "private check-in notice");
    const ownRetry = ownLog.items.at(-1);
    assert(ownRetry?.type === "conversation");
    assert.equal(ownRetry.preview?.text, "saved retry input B");
    assert.deepEqual(ownRetry.replyTo, { target: exact(parent), seq: 0 });

    const types = ["conversation", "execution", "operation"] as const;
    const range: SessionLogRequest = {
      scope: "crew",
      from: withOffset,
      to: from,
      types: [...types],
    };
    const all = await logs(range);
    assert.deepEqual(
      new Set(all.items.map((item) => item.type)),
      new Set(types),
    );
    assert(all.items.every((item) => item.timestamp === from));
    assert(all.items.every((item) => item.receiptId !== "wrong-generation"));
    assert.deepEqual(
      all.items.flatMap((item) =>
        item.type === "execution" && item.receiptId === "finished-receipt"
          ? [[item.event, item.timestampSource, item.state]]
          : [],
      ),
      [
        ["receipt_accepted", "receipt_created", undefined],
        ["receipt_state", "receipt_updated", "failed"],
      ],
    );
    const positions: string[] = [];
    for (;;) {
      const page = await logs({ ...range, after: positions.at(-1), limit: 1 });
      assert.equal(page.items.length, 1);
      positions.push(page.nextAfter!);
      assert(positions.length <= all.items.length);
      if (!page.hasMore) break;
    }
    assert.deepEqual(
      positions,
      all.items.map((item) => item.id),
    );
    assert.deepEqual(
      (
        await logs({ ...range, after: positions[0], before: positions[2] })
      ).items.map((item) => item.id),
      [positions[1]],
    );
    const operations = await logs({ scope: "crew", types: ["operation"] });
    assert.deepEqual(
      operations.items.map(
        (item) =>
          item.type === "operation" && [
            item.messageSeq,
            item.timestampSource,
            item.operation.index,
            item.operation.detailSaved,
          ],
      ),
      [
        [1, "message_saved", 0, true],
        [1, "message_saved", 1, false],
      ],
    );
    assert.match(JSON.stringify(operations), /"summaryTruncated":true/);
    assert.doesNotMatch(
      JSON.stringify(operations),
      /private stdout|answer not requested/,
    );

    const previous = await logs({ scope: "crew", types: [...types] });
    assert.equal(previous.items.at(-1)?.timestamp, second);
    const started = previous.items.find(
      (item) => item.type === "execution" && item.event === "turn_started",
    )!;
    await worker.stores.turn.updateSessionTurn(start.id, {
      ...start,
      phase: "failed",
      completedAt: finished,
      errorMessage: "internal failure text",
    });
    await main("joined", {
      parentSessionId: root.id,
      rootSessionId: root.id,
      createdBySessionId: root.id,
      sessionRole: "executor",
    });
    await makeAux(
      aux.sessionId,
      aux.incarnationId,
      "Revised in the same minute",
    );
    const continuation = await logs({
      scope: "crew",
      types: [...types],
      after: previous.nextAfter!,
    });
    assert.equal(continuation.items.length, 1);
    const [result] = continuation.items;
    assert(result.type === "execution");
    assert.deepEqual(
      [result.event, result.timestamp, result.turnId, result.state],
      ["turn_finished", finished, started.turnId, "failed"],
    );
    assert.notEqual(result.id, started.id);
    assert.doesNotMatch(JSON.stringify(result), /internal failure text/);
    const recheck = await logs({ scope: "crew", types: [...types], from });
    assert(recheck.items.some((item) => item.id === started.id));
    assert(
      recheck.items.some(
        (item) => item.target.sessionId === "joined" && item.timestamp === from,
      ),
    );
    const revised = recheck.items.find((item) => item.id === only.items[0].id);
    assert(revised?.type === "conversation");
    assert.equal(revised.preview?.text, "Revised in the same minute");

    for (const [actor, request, code] of [
      [
        aux,
        { scope: "session", target: outside },
        "SESSION_LOG_SCOPE_UNAVAILABLE",
      ],
      [
        aux,
        { scope: "session", target: { ...rootTarget, incarnationId: "old" } },
        "SESSION_LOG_SCOPE_UNAVAILABLE",
      ],
      [
        aux,
        { scope: "session", target: { ...aux, incarnationId: "old" } },
        "SESSION_LOG_SCOPE_UNAVAILABLE",
      ],
      [
        { ...aux, mainIncarnationId: "old" },
        { scope: "crew" },
        "SESSION_ACTOR_UNAVAILABLE",
      ],
      [
        aux,
        { scope: "crew", after: "not-a-position" },
        "SESSION_LOG_INVALID_POSITION",
      ],
      [
        outside,
        { scope: "crew", after: positions[0] },
        "SESSION_LOG_INVALID_POSITION",
      ],
    ] satisfies Array<[SessionTarget, SessionLogRequest, string]>) {
      const denied = await worker.stores.execution.listLogs(actor, request);
      assert(!denied.ok);
      assert.deepEqual([denied.code, denied.effect], [code, "none"]);
    }
    assert.deepEqual(
      (await logs(range)).items,
      recheck.items.filter((item) => item.timestamp === from),
    );
  } finally {
    await worker.client.close();
    await rm(directory, { recursive: true, force: true });
  }
});
