import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSessionPersistenceAssembly } from "../../src-electron/session/session-persistence-assembly.js";
import { CrewMaintenanceCoordinator } from "../../src-electron/session/crew-maintenance-coordinator.js";
import {
  deleteOrphanedSessionFolders,
  maintainSessionStorage,
} from "../../src-electron/session/session-storage-maintenance.js";
import { createOrVerifyV6FreshDatabase } from "../../src-electron/storage/app-database-v6-bootstrap.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import {
  SessionWindowBridge,
  type SessionWindowCloseEvent,
  type SessionWindowLike,
} from "../../src-electron/windows/session-window-bridge.js";
import { SessionWindowRestoreService } from "../../src-electron/windows/session-window-restore-service.js";
import { SessionWindowRestoreStorage } from "../../src-electron/windows/session-window-restore-storage.js";
import {
  normalizeAuxiliarySession,
  projectAuxiliarySessionSummary,
} from "../../src-shared/auxiliary/auxiliary-session-state.js";
import { normalizeAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import {
  buildNewSession,
  getSessionIncarnationId,
  type Session,
} from "../../src-shared/session/session-state.js";

// @test-value v2
// kind = "contract"
// claim = "Storage Maintenance は管理内のリンクだけを消し、Delete は履歴削除直前まで Crew の開閉・稼働状態を考慮し、孤立削除は管理下の子も所有者として扱う"
// oracle = { type = "contract", ref = "src-electron/session/session-storage-maintenance.ts: maintainSessionStorage / deleteOrphanedSessionFolders" }
// fault = "リンク先、稼働中の Crew の履歴、または管理下の子の添付を消す"
// observable = "実 Worker の SQLite にある会話と Turn、通常一覧に載らない管理下の子を含む作業ファイル、操作結果の Crew 件数"
// observation_boundary = "public-boundary"
// scope = "Storage Maintenance の主処理、永続化サービス、V6 Worker、実 filesystem"
// lifecycle = "permanent"
// impact = "会話や管理外のファイルを消す事故と、失敗の隠蔽を防ぐ"
// distinction = "共有選定から管理ファイルの掃除・履歴削除までを本番モジュールで通す"
// @end-test-value
/** 一時データだけで共通の Crew 選定、実ファイル境界、掃除と削除の違いを確認する。 */
test("Crew の掃除と削除", { timeout: 20000 }, async (t) => {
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
    const localBeforeBoundary = "2026/05/31 23:59";
    const localBoundary = "2026/06/01 00:00";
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
    const root = await main("old", undefined, "2026/05/20 12:00");
    const child = await main("old-child", root, localBeforeBoundary);
    const aux = await auxiliary(child, localBeforeBoundary);
    const open = await main("open");
    const openChild = await main("open-child", open);
    const running = await main("running");
    await auxiliary(running, old, "running");
    const recent = await main("recent");
    await main("recent-child", recent, localBoundary);
    const recentAuxiliary = await main("recent-aux");
    const unrelatedAux = await auxiliary(recentAuxiliary, boundary);
    const recentDraft = await main("recent-draft");
    const draftAux = await auxiliary(recentDraft);
    for (const [session, updatedAt] of [
      [aux, localBeforeBoundary],
      [draftAux, localBoundary],
    ] as const) {
      const draft = (await auxiliaryStorage.getAuxiliaryDraft(session.id))!;
      assert.equal(
        (
          await auxiliaryStorage.saveAuxiliaryDraft({
            auxiliarySessionId: session.id,
            parentSessionId: session.parentSessionId,
            incarnation: draft.incarnation,
            expectedDurableRevision: draft.durableRevision,
            text: "draft",
            updatedAt,
          })
        ).outcome,
        "saved",
      );
    }
    const sameIdMain = await main(aux.id, undefined, boundary);
    await storage.beginSessionLifecycleOperation({
      operationId: "incomplete",
      kind: "create",
      input: {},
      targets: [{ id: "incomplete", rootSessionId: "incomplete" }],
    });
    const incomplete = await main("incomplete");
    const reused = await main("used-after-selection");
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
    const members = [root.id, child.id];
    const protectedFiles = await Promise.all(
      [
        open,
        running,
        recent,
        recentAuxiliary,
        recentDraft,
        incomplete,
        reused,
      ].map(({ id }) => file("crew-files", id, "keep.txt")),
    );
    protectedFiles.push(await file("session-files", sameIdMain.id, "keep.txt"));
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
    const coordinator = new CrewMaintenanceCoordinator();
    const deps: Parameters<typeof maintainSessionStorage>[1] = {
      coordinator,
      userDataPath,
      fs,
      storage,
      auxiliaryStorage,
      /** Crew ルートではなく開いている子を返す。 */
      listOpenSessionIds: () => openIds,
      /** ファイル掃除中に稼働状態へ変わった対象を返す。 */
      isRunning: ({ id }) => liveRuns.has(id),
      /** Main と同じ永続化サービスを通して実 Worker へ削除を依頼する。 */
      deleteCrew: async (...args) =>
        Boolean(await persistence.deleteMaintenanceCrew(...args)),
    };
    await assert.rejects(
      maintainSessionStorage(
        { action: "delete", cutoffDate: "2026-02-30" },
        deps,
      ),
      /cutoff date could not be parsed/,
    );
    for (const action of ["clean", "delete"] as const) {
      await storage.updateSession({ ...reused, updatedAt: old });
      const managedFiles = await Promise.all([
        ...members.map((id) =>
          file("session-files", id, "nested", "sample.asar"),
        ),
        file("crew-files", root.id, "shared.txt"),
      ]);
      await fs.symlink(external, link, linkType);
      const result = await maintainSessionStorage(
        { action, cutoffDate: "2026-06-01" },
        {
          ...deps,
          fs: {
            ...fs,
            /** 実ファイル操作を保ったまま非ディレクトリの特殊項目を再現する。 */
            async lstat(target) {
              const stat = await fs.lstat(target);
              if (target === managedFiles[0]) {
                stat.isFile = () => false;
              }
              return stat;
            },
            /** 先に掃除した Crew の実ファイルを消す間に、次の Crew の利用時刻を更新する。 */
            async unlink(target) {
              await fs.unlink(target);
              if (target === managedFiles.at(-1))
                await storage.updateSession({
                  ...reused,
                  updatedAt: boundary,
                });
            },
          },
        },
      );
      for (const target of managedFiles)
        await assert.rejects(fs.stat(target), { code: "ENOENT" });
      assert.equal(result.completedCrewCount, 1);
      assert.equal(result.skippedCrewCount, 3);
      assert.deepEqual(
        result.failures.map((failure) => failure.rootSessionId),
        [failed.id],
      );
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
    const lateActivity = await main("late-activity");
    const lateOpenFile = await file("crew-files", lateOpen.id, "clean.txt");
    const lateRunFile = await file("crew-files", lateRun.id, "clean.txt");
    const lateResult = await maintainSessionStorage(
      { action: "delete", cutoffDate: "2026-06-01" },
      {
        ...deps,
        /** 候補を選んだ後、履歴削除の直前に別の保存処理から Crew を更新する。 */
        deleteCrew: async (...args) => {
          if (args[0] === lateActivity.id)
            await storage.updateSession({
              ...lateActivity,
              updatedAt: localBoundary,
            });
          return deps.deleteCrew(...args);
        },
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
    assert.equal(lateResult.skippedCrewCount, 5);
    assert.deepEqual(
      lateResult.failures.map((failure) => failure.rootSessionId),
      [failed.id],
    );
    for (const target of [lateOpenFile, lateRunFile]) {
      await assert.rejects(fs.lstat(target), { code: "ENOENT" });
    }
    for (const { id } of [lateOpen, lateOpenChild, lateRun, lateActivity]) {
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

    const swapped = await main("swapped");
    const swappedFile = await file(
      "crew-files",
      swapped.id,
      "nested",
      "keep.txt",
    );
    const nested = path.dirname(swappedFile);
    const displaced = path.join(userDataPath, "displaced");
    const swapResult = await maintainSessionStorage(
      { action: "delete", cutoffDate: "2026-06-01" },
      {
        ...deps,
        fs: {
          ...fs,
          /** ファイルを調べた直後に祖先を junction に差し替える。 */
          async lstat(target) {
            const stat = await fs.lstat(target);
            if (target === swappedFile) {
              await fs.rename(nested, displaced);
              await fs.symlink(external, nested, linkType);
            }
            return stat;
          },
        },
      },
    );
    assert.ok(
      swapResult.failures.some(
        ({ rootSessionId }) => rootSessionId === swapped.id,
      ),
    );
    assert.equal(await fs.readFile(externalFile, "utf8"), "fixture");
    assert.equal(
      await fs.readFile(path.join(displaced, "keep.txt"), "utf8"),
      "fixture",
    );
    assert.ok(await storage.getSession(swapped.id));

    const gateDate = new Date(2026, 3, 1, 12).toISOString();
    const gateOpen = await main("gate-open", undefined, gateDate);
    const gateRun = await main("gate-run", undefined, gateDate);
    const gateDelete = await main("gate-delete", undefined, gateDate);
    const gateRunAux = await auxiliary(gateRun, gateDate);
    const gateDeleteAux = await auxiliary(gateDelete, gateDate);
    const pendingFiles = await Promise.all(
      [gateOpen, gateRun, gateDelete].map(({ id }) =>
        file("crew-files", id, "clean.txt"),
      ),
    );
    /** 到達と再開をテスト側で制御する。 */
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const firstUse = deferred();
    const sweeping = deferred();
    const sweepRelease = deferred();
    /** 同じ調停役を使い、Window 登録または Turn 開始の前に SQLite の現行対象を読み直す。 */
    const use = (
      id: string,
      kind: "main" | "auxiliary",
      wait?: Promise<void>,
    ) => {
      /** 対象が存在する間だけ所属 Crew を返す。 */
      const readRoot = async () => {
        const mainId =
          kind === "main"
            ? id
            : (await auxiliaryStorage.getAuxiliarySessionMetadata(id))
                ?.parentSessionId;
        const session = mainId && (await storage.getSessionSummary(mainId));
        if (!session) throw new Error("Session no longer exists");
        return session.rootSessionId ?? session.id;
      };
      return coordinator.use(readRoot, async () => {
        await wait;
        await readRoot();
        return id;
      });
    };
    const first = [
      use(gateOpen.id, "main", firstUse.promise),
      use(gateRunAux.id, "auxiliary", firstUse.promise),
    ];
    const deletion = maintainSessionStorage(
      { action: "delete", cutoffDate: "2026-05-01" },
      {
        ...deps,
        fs: {
          ...fs,
          /** 対象 Crew のファイル掃除を一時停止して他の Crew の進行を観測する。 */
          async unlink(target) {
            if (target === pendingFiles[2]) {
              sweeping.resolve();
              await sweepRelease.promise;
            }
            await fs.unlink(target);
          },
        },
      },
    );
    try {
      await sweeping.promise;
      const opening = assert.rejects(
        use(gateDelete.id, "main"),
        /no longer exists/,
      );
      const turning = assert.rejects(
        use(gateDeleteAux.id, "auxiliary"),
        /no longer exists/,
      );
      assert.equal(await use(recent.id, "main"), recent.id);
      assert.equal(await use(unrelatedAux.id, "auxiliary"), unrelatedAux.id);
      for (const target of pendingFiles)
        assert.equal(await fs.readFile(target, "utf8"), "fixture");
      sweepRelease.resolve();
      assert.deepEqual(await deletion, {
        completedCrewCount: 1,
        skippedCrewCount: 2,
        failures: [],
      });
      await Promise.all([opening, turning]);
      assert.equal(await storage.getSession(gateDelete.id), null);
    } finally {
      sweepRelease.resolve();
      firstUse.resolve();
      await Promise.allSettled([deletion, ...first]);
    }

    const { child: managed } = await auxiliaryStorage.startManagedSubagent(
      {
        kind: "main",
        sessionId: recentAuxiliary.id,
        incarnationId: getSessionIncarnationId(recentAuxiliary),
      },
      normalizeAuxiliarySession({
        id: "managed",
        title: "Managed",
        parentSessionId: recentAuxiliary.id,
        createdAt: boundary,
        updatedAt: boundary,
      })!,
      {
        provider: recentAuxiliary.provider,
        workspacePath: recentAuxiliary.workspacePath,
        attachments: [],
        request: {
          clientRequestId: randomUUID(),
          userMessage: "First task",
          executionOptions: captureSessionExecutionOptions(recentAuxiliary),
        },
      },
    );
    const normalList = await auxiliaryStorage.listAuxiliarySessionSummaries([
      recentAuxiliary.id,
    ]);
    assert.deepEqual(
      normalList.map(({ id }) => id),
      [unrelatedAux.id],
    );
    const attachments = await Promise.all(
      [recentAuxiliary, unrelatedAux, managed].map(({ id }) =>
        file("session-files", id, "attachment.txt"),
      ),
    );
    const orphanResult = await deleteOrphanedSessionFolders({
      ...deps,
      /** この試験ではメモリ上で作成中の Session はない。 */
      listCreatingSessionIds: () => [],
      listPendingOperations:
        persistence.listPendingSessionLifecycleOperations.bind(persistence),
    });
    assert.deepEqual(orphanResult.failures, []);
    for (const attachment of attachments)
      assert.equal(await fs.readFile(attachment, "utf8"), "fixture");
    await assert.rejects(fs.lstat(path.dirname(orphan)), { code: "ENOENT" });
  } finally {
    await bundle.client.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "孤立フォルダーの削除は、所有者のいない実ディレクトリだけを対象にする"
// oracle = { type = "contract", ref = "src-electron/session/session-storage-maintenance.ts: deleteOrphanedSessionFolders" }
// fault = "保存済み・作成中のフォルダーや管理外ファイルを消す、または孤立フォルダーの本体を残す"
// observable = "実ファイルシステムに残った管理フォルダー、リンク先、操作結果の削除件数"
// observation_boundary = "public-boundary"
// scope = "孤立フォルダーの所有判定と実ファイル操作"
// lifecycle = "permanent"
// impact = "Session の作業ファイルや管理外ファイルを誤って消す事故を防ぐ"
// distinction = "同じ管理ルートに孤立・保存済み・作成中のフォルダーとリンクが混在する"
// @end-test-value
/** Session の保存と作成中の所有情報を照合し、孤立した実フォルダーだけを消す。 */
test("孤立フォルダーだけを本体ごと削除する", async (t) => {
  const userDataPath = await fs.mkdtemp(
    path.join(os.tmpdir(), "withmate-orphan-folders-"),
  );
  /** この試験が使ったフォルダーだけを片付ける。 */
  t.after(() => fs.rm(userDataPath, { recursive: true, force: true }));
  const saved = buildNewSession({
    id: "saved",
    taskTitle: "Saved",
    workspaceLabel: "External",
    workspacePath: path.join(userDataPath, "external"),
    branch: "",
    characterId: "test",
    character: "Test",
    characterIconPath: "",
    characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    approvalMode: "on-request",
  });
  /** 検証用データ内のパスへ解決する。 */
  const inside = (name: string) => path.join(userDataPath, name);
  const auxiliary = projectAuxiliarySessionSummary(
    normalizeAuxiliarySession({
      id: "saved-auxiliary",
      parentSessionId: saved.id,
      updatedAt: saved.updatedAt,
    })!,
  );
  const owned = [
    "session-files/SAVED",
    "session-files/saved-auxiliary",
    "session-files/pending",
    "session-files/.withmate-create-pending-abcdef",
    "session-files/creating",
    "crew-files/saved",
    "crew-files/pending-crew",
    "external",
  ];
  const orphans = [
    "session-files/orphan",
    "crew-files/orphan",
    "crew-files/CREATING",
  ];
  for (const name of [...owned, ...orphans]) {
    await fs.mkdir(inside(name), { recursive: true });
    await fs.writeFile(inside(`${name}/content.txt`), name);
  }
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await fs.symlink(
    inside("external"),
    inside("session-files/orphan/external-link"),
    linkType,
  );
  await fs.symlink(
    inside("external"),
    inside("crew-files/external-link"),
    linkType,
  );
  await fs.writeFile(inside("session-files/root-file.txt"), "root");

  const result = await deleteOrphanedSessionFolders({
    userDataPath,
    fs: {
      ...fs,
      /** 同じ表記違いを、同じ実体へ解決する場合と別の実体へ解決する場合で再現する。 */
      lstat: (target) =>
        fs.lstat(
          target === inside("session-files/saved")
            ? inside("session-files/SAVED")
            : target === inside("crew-files/creating")
              ? inside("external")
              : target,
        ),
    },
    storage: {
      /** 通常の一覧には公開済み Session だけが載る。 */
      listSessionSummaries: () => [saved],
    },
    auxiliaryStorage: {
      /** 保存済みの親に属する Auxiliary の要約だけを返す。 */
      listAuxiliarySessionSummaries: (parents) =>
        parents.includes(saved.id) ? [auxiliary] : [],
    },
    /** ライフサイクル記録を持たない作成処理を再現する。 */
    listCreatingSessionIds: () => ["creating"],
    /** 別の Crew に所属する、まだ公開されていない Session の予約を返す。 */
    listPendingOperations: async () => [
      {
        operationId: "create-pending",
        kind: "create",
        input: {},
        targets: [{ id: "pending", rootSessionId: "pending-crew" }],
        resources: [],
        phase: "preparing",
        createdAt: saved.updatedAt,
        updatedAt: saved.updatedAt,
      },
    ],
  });
  assert.deepEqual(result, { deletedFolderCount: 3, failures: [] });
  for (const name of owned)
    assert.equal(
      await fs.readFile(inside(`${name}/content.txt`), "utf8"),
      name,
    );
  for (const name of orphans)
    await assert.rejects(fs.lstat(inside(name)), { code: "ENOENT" });
  assert.ok(
    (await fs.lstat(inside("crew-files/external-link"))).isSymbolicLink(),
  );
  assert.equal(
    await fs.readFile(inside("session-files/root-file.txt"), "utf8"),
    "root",
  );
});

// @test-value v2
// kind = "contract"
// claim = "Storage Maintenance の Delete Old Sessions は窓を閉じない契約を保ったまま、一覧のみ復元済みと未復元の削除 ID を監視保持と次回復元候補から除外する"
// oracle = { type = "contract", ref = "src-electron/session/session-persistence-service.ts; src-electron/windows/session-window-restore-service.ts" }
// fault = "closeWindows=false の削除経路で監視保持や未復元候補が取り残され、Quit や再起動の候補に削除済み ID が書き戻される"
// observable = "削除後の Monitor 一覧、Quit 後の実スナップショットと再起動後の getSnapshot、閉窓処理の未呼び出し"
// observation_boundary = "public-boundary"
// scope = "Storage Maintenance delete + Monitor retention + restore snapshot"
// lifecycle = "permanent"
// impact = "削除済みの古い Session が Monitor と次回起動時の復元候補に亡霊として残る"
// distinction = "個別削除の closeWindows=true 経路では再現しない closeWindows=false の取り残しを、実 SQLite・永続化サービス・Bridge・RestoreService の結合で検出する"
// @end-test-value
/** Delete Old Sessions で一覧復元済み・未復元の削除済み ID が監視と再起動候補から消え、開窓中 Session は閉じずに保護されることを確かめる。 */
test(
  "Delete Old Sessions は閉窓せず削除済み ID を監視保持と再起動候補から外す",
  { timeout: 20000 },
  async (t) => {
    const userDataPath = await fs.mkdtemp(
      path.join(os.tmpdir(), "withmate-maintenance-restore-"),
    );
    /** Worker を閉じた後で一時ディレクトリを片付ける。 */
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

    /** 開いている Window の保護と閉窓されない契約を検証する最小スタブ窓。 */
    class StubMaintenanceWindow implements SessionWindowLike {
      private destroyed = false;
      private readonly closedListeners: Array<() => void> = [];
      /** 破棄状態を返す。 */
      isDestroyed(): boolean {
        return this.destroyed;
      }
      /** この試験では最小化を使わない。 */
      isMinimized(): boolean {
        return false;
      }
      /** 最小化要求は検証対象外のため何もしない。 */
      minimize(): void {}
      /** 復元要求は検証対象外のため何もしない。 */
      restore(): void {}
      /** フォーカス要求は検証対象外のため何もしない。 */
      focus(): void {}
      /** 表示要求は検証対象外のため何もしない。 */
      show(): void {}
      /** 削除経路から窓が閉じられた場合は直ちに失敗させる。 */
      close(): void {
        assert.fail("Delete Old Sessions must not close windows");
      }
      /** 破棄して終了リスナーを呼ぶ。 */
      destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const listener of this.closedListeners) listener();
      }
      /** 初回表示の購読はこの試験では使わない。 */
      once(_event: "ready-to-show", _listener: () => void): void {}
      /** 閉鎖イベントの購読を登録する。 */
      on(
        event: "close" | "closed",
        listener: (() => void) | ((event: SessionWindowCloseEvent) => void),
      ): void {
        if (event === "closed")
          this.closedListeners.push(listener as () => void);
      }
    }

    try {
      await bundle.initialize();
      const { session: storage, auxiliary: auxiliaryStorage } = bundle.stores;
      const old = new Date(2026, 4, 20, 12).toISOString();
      /** 指定 ID で古い Main Session を保存する。 */
      const insertOldMain = async (id: string) =>
        storage.insertSession({
          ...buildNewSession({
            id,
            taskTitle: id,
            workspaceLabel: "repo",
            workspacePath: path.join(userDataPath, "repo"),
            branch: "",
            characterId: "char-a",
            character: "A",
            characterIconPath: "",
            characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
            approvalMode: "on-request",
            sessionRole: "standalone",
          }),
          updatedAt: old,
        });

      const restoredOnlyOld = await insertOldMain("old-restored-only");
      const unrestoredOld = await insertOldMain("old-unrestored");
      const openProtectedOld = await insertOldMain("old-open-window");
      let cache: Session[] = [restoredOnlyOld, unrestoredOld, openProtectedOld];

      const restoreStorage = new SessionWindowRestoreStorage(userDataPath);
      await restoreStorage.saveSnapshot([
        restoredOnlyOld.id,
        unrestoredOld.id,
        openProtectedOld.id,
      ]);

      const writes: Promise<void>[] = [];
      let bridge!: SessionWindowBridge<StubMaintenanceWindow>;
      const restoreService = new SessionWindowRestoreService({
        storage: restoreStorage,
        /** 保存済み要約の存在確認に実ストアを使う。 */
        getSessionSummary: (sessionId) =>
          storage.getReadySessionSummary(sessionId),
        /** 実ブリッジの開窓・監視保持状態を返す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** ウィンドウを作らず監視一覧へ復元する。 */
        restoreMonitorSession: (sessionId) =>
          bridge.restoreMonitorSession(sessionId),
      });
      bridge = new SessionWindowBridge({
        /** 保護対象の開窓を再現する最小スタブ窓を作る。 */
        createWindow: () => new StubMaintenanceWindow(),
        /** 読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 現行キャッシュから対象 Session を返す。 */
        getSession: (id) => cache.find((entry) => entry.id === id) ?? null,
        /** 実行中 Session はない前提とする。 */
        isRunInFlight: () => false,
        /** 確認ダイアログは使わない。 */
        confirmCloseWhileRunning: () => false,
        /** 外部配信は不要。 */
        broadcastOpenSessionWindowIds() {},
        /** ブリッジの保存を実復元サービスへ繋ぎ完了を待てるようにする。 */
        persistOpenSessionWindowIds: (sessionIds) => {
          const write = restoreService.saveSnapshot(sessionIds);
          writes.push(write);
          return write;
        },
      });

      // old-open-window は開窓中、old-restored-only は一覧のみ復元済み、old-unrestored は未復元候補のままにする。
      await bridge.openSessionWindow(openProtectedOld.id);
      bridge.restoreMonitorSession(restoredOnlyOld.id);
      await Promise.all(writes);
      assert.deepEqual(
        new Set(bridge.listMonitorSessionIds()),
        new Set([openProtectedOld.id, restoredOnlyOld.id]),
      );

      const persistence = createSessionPersistenceAssembly({
        owner: {
          /** 現行世代のまま操作を通す。 */
          assertActive() {},
        },
        storage,
        pinStorage: storage,
        cache: {
          /** 現在のキャッシュ一覧を返す。 */
          getSessions: () => cache,
          /** 削除反映後のキャッシュを保持する。 */
          setSessions: (next) => {
            cache = next;
          },
          /** 指定 ID のキャッシュを返す。 */
          getSession: (id) => cache.find((entry) => entry.id === id) ?? null,
        },
        runtime: {
          /** テスト中は排他ロックなしでそのまま実行する。 */
          runProviderRuntimeOperationExclusive: async (operation) =>
            operation(),
          /** 実行中 Session はない前提とする。 */
          isSessionRunInFlight: () => false,
        },
        auxiliary: {
          /** 同じ Worker の Auxiliary を保存済みの識別子で読む。 */
          listAuxiliarySessionRuntimeIdentities: (id) =>
            auxiliaryStorage.listAuxiliarySessions(id),
        },
        settings: {
          /** 既定設定を返す。 */
          getAppSettings: () => normalizeAppSettings({}),
          /** モデル照会は使わない。 */
          getModelCatalogSnapshot: () => ({ revision: 1, providers: [] }),
        },
        character: {
          /** 削除試験では Character スナップショットを作らない。 */
          createCharacterRuntimeSnapshot: () => null,
        },
        effects: {
          /** テレメトリは使わない。 */
          clearSessionContextTelemetry() {},
          /** Provider は起動していない。 */
          invalidateProviderSessionThread() {},
          /** ランタイム接続は使わない。 */
          revokeSessionAgentRuntimeBindings() {},
          /** Delete Old Sessions は閉窓しない契約を強制する。 */
          closeSessionWindow: () => assert.fail("must not close windows"),
          /** Delete Old Sessions は破棄閉窓も呼ばない契約を強制する。 */
          discardSessionWindow: () => assert.fail("must not discard windows"),
          /** 本番と同じ投影経路で削除済み ID の監視保持と未復元候補を外す。 */
          forgetDeletedSessions: (sessionIds) => {
            bridge.forgetSessionsForMonitor(sessionIds);
            writes.push(restoreService.forgetSessions(sessionIds));
          },
          /** 通知は結果確認に使わない。 */
          broadcastSessions() {},
        },
      });

      const result = await maintainSessionStorage(
        { action: "delete", cutoffDate: "2026-06-01" },
        {
          coordinator: new CrewMaintenanceCoordinator(),
          userDataPath,
          fs,
          storage,
          auxiliaryStorage,
          /** 開いている Window だけを保護対象とする（一覧のみ復元済みは削除対象のまま）。 */
          listOpenSessionIds: () => bridge.listOpenSessionWindowIds(),
          /** 実行中 Session はない。 */
          isRunning: () => false,
          /** 実永続化サービスの保守削除経路を通す。 */
          deleteCrew: async (...args) =>
            Boolean(await persistence.deleteMaintenanceCrew(...args)),
        },
      );

      assert.equal(result.completedCrewCount, 2);
      assert.equal(result.skippedCrewCount, 1);
      assert.deepEqual(result.failures, []);
      assert.deepEqual(bridge.listMonitorSessionIds(), [openProtectedOld.id]);
      assert.deepEqual(bridge.listOpenSessionWindowIds(), [
        openProtectedOld.id,
      ]);

      await Promise.all(writes);
      await bridge.prepareSnapshotForQuit();
      await Promise.all(writes);

      const restarted = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(userDataPath),
        /** 再起動後の候補読取だけを確認する。 */
        getSessionSummary: (sessionId) =>
          storage.getReadySessionSummary(sessionId),
        /** 再起動直後は窓なしとする。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 候補確認のみのため復元は実行しない。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(await restarted.getSnapshot(), [openProtectedOld.id]);
      assert.deepEqual(await restoreStorage.loadSnapshot(), [
        openProtectedOld.id,
      ]);
    } finally {
      await bundle.client.close();
    }
  },
);
