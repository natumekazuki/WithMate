import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSessionPersistenceAssembly } from "../../src-electron/session/session-persistence-assembly.js";
import { maintainSessionStorage } from "../../src-electron/session/session-storage-maintenance.js";
import { createOrVerifyV6FreshDatabase } from "../../src-electron/storage/app-database-v6-bootstrap.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { normalizeAuxiliarySession } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import { normalizeAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import {
  buildNewSession,
  getSessionIncarnationId,
  type Session,
} from "../../src-shared/session/session-state.js";

// @test-value v2
// kind = "contract"
// claim = "Storage Maintenance は管理内のリンクだけを消し、Delete は履歴削除直前まで Crew の開閉・稼働状態を考慮する"
// oracle = { type = "contract", ref = "docs/design/session-local-files.md#storage-maintenance" }
// fault = "リンクを残すかリンク先を消す、またはファイル掃除中に開いた・実行が始まった Crew の履歴を消す"
// observable = "実 Worker の SQLite にある Main・Auxiliary の会話と Turn、実ファイル、操作結果の Crew 件数"
// observation_boundary = "public-boundary"
// scope = "Storage Maintenance の主処理、永続化サービス、V6 Worker、実 filesystem"
// lifecycle = "permanent"
// impact = "会話や管理外のファイルを消す事故と、失敗の隠蔽を防ぐ"
// distinction = "共有選定から管理ファイルの掃除・履歴削除までを本番モジュールで通す"
// @end-test-value
/** 一時データだけで共通の Crew 選定、実ファイル境界、掃除と削除の違いを確認する。 */
test("Storage Maintenance は Crew 全体を選び、Delete だけが会話を消す", async (t) => {
  const userDataPath = await fs.mkdtemp(
    path.join(os.tmpdir(), "withmate-crew-maintenance-"),
  );
  /** Worker を閉じた後で今回作った一時データを片付ける。 */
  t.after(() => fs.rm(userDataPath, { recursive: true, force: true }));
  const { dbPath } = await createOrVerifyV6FreshDatabase(userDataPath);
  const bundle = createV6StorageWorkerBundle({
    dbPath,
    userDataPath,
    workerUrl: new URL(
      "../../src-electron/storage/storage-worker-entry.ts",
      import.meta.url,
    ),
    handlerModule: new URL(
      "../../src-electron/storage/storage-worker-bundle.ts",
      import.meta.url,
    ),
    workerOptions: { execArgv: ["--import", "tsx"] },
  });
  try {
    await bundle.initialize();
    const {
      session: storage,
      auxiliary: auxiliaryStorage,
      turn,
      queue,
    } = bundle.stores;
    const old = new Date(2026, 4, 20, 12).toISOString();
    const boundary = new Date(2026, 5, 1).toISOString();
    const external = path.join(userDataPath, "external");
    /** 履歴付きの Main を作り、子の場合はルートの Crew に所属させる。 */
    const main = async (id: string, parent?: Session, updatedAt = old) =>
      storage.insertSession({
        ...buildNewSession({
          id,
          taskTitle: id,
          workspaceLabel: "test",
          workspacePath: parent
            ? path.join(userDataPath, "session-files", id)
            : external,
          branch: "",
          characterId: "test",
          character: "Test",
          characterIconPath: "",
          characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
          approvalMode: "on-request",
          ...(parent
            ? {
                sessionRole: "executor",
                parentSessionId: parent.id,
                rootSessionId: parent.id,
                createdBySessionId: parent.id,
              }
            : { sessionRole: "overall-coordinator" }),
        }),
        updatedAt,
        messages: [{ role: "user", text: `Main history: ${id}` }],
      });
    /** 履歴付きで稼働状態と日付を指定できる Auxiliary を保存する。 */
    const auxiliary = (parent: Session, updatedAt = old, runState = "idle") =>
      auxiliaryStorage.upsertAuxiliarySession(
        normalizeAuxiliarySession({
          id: `${parent.id}-aux`,
          parentSessionId: parent.id,
          runState,
          createdAt: old,
          updatedAt,
          messages: [{ role: "assistant", text: "Auxiliary history" }],
        })!,
      );
    const failed = await main(
      "broken",
      undefined,
      new Date(2026, 4, 19, 12).toISOString(),
    );
    const root = await main("old");
    const child = await main("old-child", root);
    const aux = await auxiliary(child);
    const open = await main("open");
    const openChild = await main("open-child", open);
    const running = await main("running");
    await auxiliary(running, old, "running");
    const recent = await main("recent");
    await main("recent-child", recent, boundary);
    const recentAuxiliary = await main("recent-aux");
    await auxiliary(recentAuxiliary, boundary);
    await turn.createSessionTurn({
      sessionId: child.id,
      createdAt: old,
      phase: "completed",
      provider: child.provider,
      model: child.model,
      reasoningEffort: child.reasoningEffort,
      approvalMode: child.approvalMode,
      threadId: "",
      errorMessage: "",
    });
    const pending = await queue.enqueue(
      { sessionId: root.id, incarnationId: getSessionIncarnationId(root) },
      {
        request: {
          userMessage: "Pending, not running",
          clientRequestId: randomUUID(),
          submitSource: "composer",
          executionOptions: captureSessionExecutionOptions(root),
        },
        provider: root.provider,
        workspacePath: external,
        attachments: [],
      },
    );
    assert.equal(pending.state, "queued");

    /** 対象パスに使い捨てファイルを作る。 */
    const file = async (...segments: string[]) => {
      const target = path.join(userDataPath, ...segments);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, "fixture");
      return target;
    };
    const externalFile = await file("external", "keep.txt");
    const orphan = await file("session-files", "orphan", "keep.txt");
    const malformedFolder = await file("session-files", failed.id);
    const members = [root.id, child.id, aux.id];
    const protectedFiles = await Promise.all(
      [open, running, recent, recentAuxiliary].map(({ id }) =>
        file("crew-files", id, "keep.txt"),
      ),
    );
    const crewFolder = path.join(userDataPath, "crew-files", root.id);
    const link = path.join(crewFolder, "external-link");
    const linkType = process.platform === "win32" ? "junction" : "dir";

    const persistence = createSessionPersistenceAssembly({
      owner: {
        /** この試験では一つの Worker 世代だけを使う。 */
        assertActive() {},
      },
      storage,
      pinStorage: storage,
      cache: {
        /** 未読込の Session も含めて実ストアから処理する。 */
        getSessions: () => [],
        /** キャッシュではなく永続ストアの結果を観測する。 */
        setSessions() {},
        /** 対象 Session はキャッシュに読み込まない。 */
        getSession: () => null,
      },
      runtime: {
        /** Provider は起動せず、稼働中の Auxiliary は実ストアに保持する。 */
        isSessionRunInFlight: () => false,
      },
      auxiliary: {
        /** 同じ Worker の Auxiliary を保存済みの識別子で読む。 */
        listAuxiliarySessionRuntimeIdentities: (id) =>
          auxiliaryStorage.listAuxiliarySessions(id),
      },
      settings: {
        /** 保守操作とは独立した設定は既定値にする。 */
        getAppSettings: () => normalizeAppSettings({}),
        /** 外部へのモデル問い合わせを行わない。 */
        getModelCatalogSnapshot: () => ({ revision: 1, providers: [] }),
      },
      character: {
        /** 削除時には Character のスナップショットを作らない。 */
        createCharacterRuntimeSnapshot: () => null,
      },
      effects: {
        /** 検証中にテレメトリは収集しない。 */
        clearSessionContextTelemetry() {},
        /** Provider は起動していない。 */
        invalidateProviderSessionThread() {},
        /** この試験ではランタイムの接続を発行しない。 */
        revokeSessionAgentRuntimeBindings() {},
        /** 個別削除の閉じる処理に流れたら失敗させる。 */
        closeSessionWindow: () => assert.fail("must not close a Session"),
        /** 通常閉鎖と破棄のどちらも保守操作からは許さない。 */
        discardSessionWindow: () =>
          assert.fail("must not discard a Session Window"),
        /** 削除結果はウィンドウ通知ではなく実ストアで確認する。 */
        broadcastSessions() {},
      },
    });

    const openIds = [openChild.id];
    const liveRuns = new Set<string>();
    const deps: Parameters<typeof maintainSessionStorage>[1] = {
      userDataPath,
      fs,
      storage,
      auxiliaryStorage,
      /** Crew ルートではなく開いている子を返す。 */
      listOpenSessionIds: () => openIds,
      /** ファイル掃除中に稼働状態へ変わった対象を返す。 */
      isRunning: (id) => liveRuns.has(id),
      /** Main と同じ永続化サービスを通して実 Worker へ削除を依頼する。 */
      deleteCrew: async (mains, auxiliaries) => {
        await persistence.deleteMaintenanceCrew(mains, auxiliaries);
      },
    };
    await assert.rejects(
      maintainSessionStorage(
        { action: "delete", cutoffDate: "2026-02-30" },
        deps,
      ),
      /cutoff date could not be parsed/,
    );
    for (const action of ["clean", "delete"] as const) {
      const managedFiles = await Promise.all([
        ...members.map((id) =>
          file("session-files", id, "nested", "sample.asar"),
        ),
        file("crew-files", root.id, "shared.txt"),
      ]);
      await fs.symlink(external, link, linkType);
      const result = await maintainSessionStorage(
        { action, cutoffDate: "2026-06-01" },
        deps,
      );
      assert.equal(result.completedCrewCount, 1);
      assert.equal(result.skippedCrewCount, 2);
      assert.deepEqual(
        result.failures.map((failure) => failure.rootSessionId),
        [failed.id],
      );
      for (const target of managedFiles)
        await assert.rejects(fs.stat(target), { code: "ENOENT" });
      for (const id of members)
        assert.deepEqual(
          await fs.readdir(path.join(userDataPath, "session-files", id)),
          [],
        );
      assert.deepEqual(await fs.readdir(crewFolder), []);
      await assert.rejects(fs.lstat(link), { code: "ENOENT" });
      for (const target of [
        ...protectedFiles,
        orphan,
        externalFile,
        malformedFolder,
      ])
        assert.equal(await fs.readFile(target, "utf8"), "fixture");
      assert.ok(await storage.getSession(failed.id));
      if (action === "clean") {
        assert.equal(
          (await storage.getSession(child.id))?.messages[0]?.text,
          "Main history: old-child",
        );
        assert.equal(
          (await auxiliaryStorage.getAuxiliarySession(aux.id))?.messages[0]
            ?.text,
          "Auxiliary history",
        );
        assert.equal(
          (await turn.getLatestSessionTurn(child.id))?.phase,
          "completed",
        );
      } else {
        assert.equal(await storage.getSession(root.id), null);
        assert.equal(await storage.getSession(child.id), null);
        assert.equal(await auxiliaryStorage.getAuxiliarySession(aux.id), null);
        assert.equal(await turn.getLatestSessionTurn(child.id), null);
      }
    }

    const lateOpen = await main("late-open");
    const lateOpenChild = await main("late-open-child", lateOpen);
    const lateRun = await main("late-run");
    const lateOpenFile = await file("crew-files", lateOpen.id, "clean.txt");
    const lateRunFile = await file("crew-files", lateRun.id, "clean.txt");
    const lateResult = await maintainSessionStorage(
      { action: "delete", cutoffDate: "2026-06-01" },
      {
        ...deps,
        fs: {
          ...fs,
          /** 実ファイルを削除した時点で、別経路からの Window 作成と実行開始を再現する。 */
          async unlink(target) {
            await fs.unlink(target);
            if (target === lateOpenFile) openIds.push(lateOpenChild.id);
            if (target === lateRunFile) liveRuns.add(lateRun.id);
          },
        },
      },
    );
    assert.equal(lateResult.completedCrewCount, 0);
    assert.equal(lateResult.skippedCrewCount, 4);
    assert.deepEqual(
      lateResult.failures.map((failure) => failure.rootSessionId),
      [failed.id],
    );
    for (const target of [lateOpenFile, lateRunFile]) {
      await assert.rejects(fs.lstat(target), { code: "ENOENT" });
    }
    for (const { id } of [lateOpen, lateOpenChild, lateRun]) {
      assert.equal(
        (await storage.getSession(id))?.messages[0]?.text,
        `Main history: ${id}`,
      );
    }

    const linkedData = path.join(userDataPath, "linked-data");
    await fs.mkdir(linkedData);
    const linkedRoot = path.join(linkedData, "crew-files");
    const externalCrewFile = await file("external", failed.id, "keep.txt");
    await fs.symlink(external, linkedRoot, linkType);
    const linkedResult = await maintainSessionStorage(
      { action: "clean", cutoffDate: "2026-06-01" },
      { ...deps, userDataPath: linkedData },
    );
    assert.deepEqual(
      linkedResult.failures.map((failure) => failure.rootSessionId),
      [failed.id],
    );
    assert.equal((await fs.lstat(linkedRoot)).isSymbolicLink(), true);
    assert.equal(await fs.readFile(externalCrewFile, "utf8"), "fixture");
  } finally {
    await bundle.client.close();
  }
});
