import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import {
  mkdtemp,
  mkdir,
  rm,
  stat,
  writeFile,
  readFile,
  readdir,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import { SessionStorageV6 } from "../../src-electron/session/session-storage-v6.js";
import { AuxiliarySessionStorage } from "../../src-electron/auxiliary/auxiliary-session-storage.js";
import { AuxiliarySessionService } from "../../src-electron/auxiliary/auxiliary-session-service.js";
import {
  captureSessionLifecycleResource,
  cleanupSessionLifecycleResource,
  prepareSessionLifecycleFiles,
} from "../../src-electron/session/session-lifecycle-files.js";
import { SessionPersistenceService } from "../../src-electron/session/session-persistence-service.js";
import { MainSessionCommandFacade } from "../../src-electron/app/main-session-command-facade.js";
import { ProviderRuntimeOperationCoordinator } from "../../src-electron/providers/provider-runtime-operation-coordinator.js";
import {
  createDefaultAppSettings,
  DEFAULT_PROVIDER_APP_SETTINGS,
} from "../../src-shared/settings/provider-settings-state.js";
import type { Session } from "../../src-shared/session/session-state.js";
import type { ModelCatalogProvider } from "../../src-shared/settings/model-catalog.js";
import type { SessionLifecycleResource } from "../../src-electron/session/session-lifecycle-operation.js";

/** 指定IDに共通の初期設定とCharacterを付けた作成入力を用意する。 */
function input(id: string) {
  return {
    id,
    taskTitle: "Task",
    workspaceLabel: "Workspace",
    workspacePath: "C:/work",
    branch: "",
    characterId: "azki",
    character: "AZKi",
    characterIconPath: "",
    characterThemeColors: { main: "#fff", sub: "#000" },
    approvalMode: "on-request" as const,
  };
}

/** 実V6ストレージへ永続化しながら、公開用のSessionキャッシュを観測できるようにする。 */
function lifecyclePersistence(
  storage: SessionStorageV6,
  catalog: ModelCatalogProvider,
  getAppSettings = createDefaultAppSettings,
) {
  let cached = storage.listSessions();
  const persistence = new SessionPersistenceService({
    /** 現在のキャッシュ一覧を返す。 */
    getSessions: () => cached,
    /** 永続化サービスが公開キャッシュを差し替えた結果を保持する。 */
    setSessions: (next) => {
      cached = next;
    },
    /** 公開キャッシュから指定IDだけを解決する。 */
    getSession: (id) => cached.find((item) => item.id === id) ?? null,
    getStoredSession: storage.getSession.bind(storage),
    getStoredSessionSummary: storage.getSessionSummary.bind(storage),
    /** この共通fixtureでは実行中のSessionを持たない。 */
    isSessionRunInFlight: () => false,
    /** 新規IDはinsertとし、既存Sessionへの変更と区別する。 */
    upsertStoredSession: (session, operation) =>
      operation === "create"
        ? storage.insertSession(session)
        : storage.updateSession(session),
    /** サービスからの全件置換は実ストレージに委譲する。 */
    replaceStoredSessions: (sessions) => {
      storage.replaceSessions(sessions);
    },
    listStoredSessions: storage.listSessions.bind(storage),
    listStoredSessionSummaries: storage.listSessionSummaries.bind(storage),
    getSessionLifecycleOperation:
      storage.getSessionLifecycleOperation.bind(storage),
    listPendingSessionLifecycleOperations:
      storage.listPendingSessionLifecycleOperations.bind(storage),
    beginSessionLifecycleOperation:
      storage.beginSessionLifecycleOperation.bind(storage),
    prepareSessionLifecycleCreation:
      storage.prepareSessionLifecycleCreation.bind(storage),
    advanceSessionLifecycleOperation:
      storage.advanceSessionLifecycleOperation.bind(storage),
    deleteSessionCrewForLifecycle:
      storage.deleteSessionCrewForLifecycle.bind(storage),
    getAppSettings,
    promoteStoredSessionToOverallCoordinator:
      storage.promoteSessionToOverallCoordinator.bind(storage),
    /** 渡されたProvider一件をモデル検証に使用する。 */
    getModelCatalogSnapshot: () => ({ providers: [catalog] }),
    /** コンテキスト計測の破棄をテスト外へ伝えない。 */
    clearSessionContextTelemetry: () => {},
    /** 永続化の副作用で外部Providerへ接続しない。 */
    invalidateProviderSessionThread: () => {},
    /** 実ウィンドウは作らないため終了処理を省く。 */
    closeSessionWindow: () => {},
    /** 公開一覧の通知先は設けず、キャッシュを直接観測する。 */
    broadcastSessions: () => {},
  });
  return {
    persistence,
    /** 更新後のキャッシュをfixture利用側から読めるようにする。 */
    cached: () => cached,
  };
}

/** 実ストレージと共通Coordinatorをつなぎ、障害点をケースごとに差し替えられるfacadeを作る。 */
function lifecycleFacade(
  storage: SessionStorageV6,
  directory: string,
  harness: ReturnType<typeof lifecyclePersistence>,
  overrides: Partial<
    ConstructorParameters<typeof MainSessionCommandFacade>[0]
  > = {},
) {
  const coordinator = new ProviderRuntimeOperationCoordinator();
  return new MainSessionCommandFacade({
    getSessions: harness.cached,
    /** 公開キャッシュから他の層と同じ対象Sessionを参照する。 */
    getSession: (id) => harness.cached().find((item) => item.id === id) ?? null,
    getStoredSessionSummaries: storage.listSessionSummaries.bind(storage),
    /** 永続処理が同じストレージ実体に属することを判定できるようにする。 */
    getSessionStorageIdentity: () => storage,
    /** ライフサイクルとProvider操作を同じCoordinatorで直列化する。 */
    runProviderRuntimeOperationExclusive: (operation) =>
      coordinator.runExclusive(operation),
    /** GUI既定値の取得が不要なケースで呼ばれた場合は失敗させる。 */
    resolveSessionLaunchSelection: async () => {
      throw new Error("The test does not use GUI launch defaults.");
    },
    /** 同じV6データを使う永続化サービスを渡す。 */
    getSessionPersistenceService: () => harness.persistence,
    /** Turn実行を伴わないライフサイクル用のランタイム参照を置く。 */
    getSessionRuntimeService: () => ({}) as never,
    /** Provider使用量の既存値を設定しない。 */
    getProviderQuotaTelemetry: () => null,
    /** 使用量の再取得がライフサイクル検証へ割り込まないようにする。 */
    isProviderQuotaTelemetryStale: () => false,
    /** 外部Providerへのquota照会は行わない。 */
    refreshProviderQuotaTelemetry: async () => null,
    /** 初期Auxiliaryが必要なケースごとに初期化経路を差し替える。 */
    initializeCreatedSession: async () => {},
    /** 予約された子IDをストレージで追跡できる固定値にする。 */
    createSessionId: () => "reserved-child",
    /** fixtureの一時領域へ対象ID専用のFilesディレクトリを作る。 */
    createSessionFilesDirectory: async (id) => {
      const value = path.join(directory, id);
      await mkdir(value);
      return value;
    },
    /** ディレクトリを作らず、同じIDからFilesのパスを算出する。 */
    resolveSessionFilesDirectory: (id) => path.join(directory, id),
    /** 通常のworkspaceはSession Filesと独立している状態にする。 */
    isSessionFilesWorkspace: () => false,
    /** 作成・削除の検証からTurn通知の副作用を除く。 */
    dismissSessionTurnNotification: () => {},
    /** workspace検証を既定で通し、ライフサイクルに焦点を当てる。 */
    validateWorkspaceDirectory: async () => ({ valid: true }),
    /** 子を作成するケースでは実ストアの Crew 照会を指定する。 */
    listCrewCharacterUsage: () =>
      assert.fail("Unexpected child Character draw"),
    ...overrides,
  });
}

/** IDで区別できる選択可能なCharacter一覧の一行を作る。 */
function activeCharacter(id: string) {
  return {
    id,
    name: id,
    description: "",
    iconFilePath: "",
    theme: { main: "#fff", sub: "#000" },
    state: "active" as const,
    createdAt: "now",
    updatedAt: "now",
    archivedAt: null,
  };
}

/** 親・起点・既存メンバーをV6に作成し、使用中の候補と抽選値を独立に制御できるようにする。 */
async function childCharacterFixture(
  t: TestContext,
  activeIds: string[],
  crewCharacterIds: string[],
  random = 0,
  failFirstFilesPreparation = false,
) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-child-character-"),
  );
  const dbPath = path.join(directory, "app.db");
  const storage = new SessionStorageV6(dbPath);
  const auxiliary = new AuxiliarySessionStorage(dbPath);
  /** 両ストレージを閉じてから、ケース専用の一時ディレクトリを片付ける。 */
  t.after(async () => {
    auxiliary.close();
    storage.close();
    await rm(directory, { recursive: true, force: true });
  });
  const setup = new DatabaseSync(dbPath);
  try {
    for (const id of new Set(["azki", "sora", "miko", ...activeIds])) {
      setup
        .prepare(
          "INSERT INTO characters(id,name,created_at,updated_at) VALUES(?,?,'now','now')",
        )
        .run(id, id);
    }
  } finally {
    setup.close();
  }
  const root = storage.insertSession({
    ...buildNewSession(input("root")),
    sessionRole: "overall-coordinator",
    characterId: "sora",
  });
  const parent = storage.insertSession({
    ...buildNewSession(input("parent")),
    sessionRole: "task-coordinator",
    rootSessionId: root.id,
    parentSessionId: root.id,
    createdBySessionId: root.id,
  });
  crewCharacterIds.forEach((characterId, index) => {
    storage.insertSession({
      ...buildNewSession(input(`member-${index}`)),
      sessionRole: "executor",
      characterId,
      rootSessionId: root.id,
      parentSessionId: root.id,
      createdBySessionId: root.id,
    });
  });
  const catalog: ModelCatalogProvider = {
    id: "codex",
    label: "Codex",
    defaultModelId: "model",
    defaultReasoningEffort: "high",
    models: [{ id: "model", label: "Model", reasoningEfforts: ["high"] }],
  };
  const coordinator = new ProviderRuntimeOperationCoordinator();
  /** 子Mainとその初期Auxiliaryに共通のテスト用カタログを返す。 */
  const listActiveCharacters = async () => activeIds.map(activeCharacter);
  /** 選ばれたCharacter IDを実際の保存へ渡すスナップショットを返す。 */
  const createCharacterRuntimeSnapshot = async (id: string) => ({
    characterId: id,
    name: id,
    description: "",
    iconFilePath: "",
    theme: { main: "#fff", sub: "#000" },
    definitionMarkdown: "# Character\nCharacter",
    definitionSha256: "snapshot",
    definitionByteSize: 21,
    snapshotAt: "now",
  });
  const service = new AuxiliarySessionService({
    getParentSession: storage.getSession.bind(storage),
    /** 子Mainと同じV6のCrew割当を使う。 */
    getStorage: () => auxiliary,
    runProviderRuntimeOperationExclusive:
      coordinator.runExclusive.bind(coordinator),
    /** この検証では起動設定を固定し、初期AuxのCharacter選択を本番経路で行う。 */
    resolveSessionLaunchSelection: async () => ({
      provider: "codex",
      model: "model",
      reasoningEffort: "high",
      approvalMode: "on-request",
      codexSandboxMode: "workspace-write",
      codexSpeed: "standard",
      codexReviewer: "user",
      customAgentName: "",
    }),
    listActiveCharacters,
    createCharacterRuntimeSnapshot,
    /** それぞれの候補内で抽選結果を再現する。 */
    randomCharacter: () => random,
  });
  const facade = lifecycleFacade(
    storage,
    directory,
    lifecyclePersistence(storage, catalog),
    {
      runProviderRuntimeOperationExclusive:
        coordinator.runExclusive.bind(coordinator),
      listActiveCharacters,
      listCrewCharacterUsage: auxiliary.listCrewCharacterUsage.bind(auxiliary),
      createCharacterRuntimeSnapshot,
      /** Character 固定後から Main 保存前までのフォルダー準備を一度だけ失敗させる。 */
      prepareSessionLifecycleFiles: (config) => {
        if (failFirstFilesPreparation) {
          failFirstFilesPreparation = false;
          throw new Error("Files failed after Character was prepared");
        }
        return prepareSessionLifecycleFiles(config);
      },
      /** 保存後かつ公開前の子 Main に本番の初期 Auxiliary と同じ入力で作成する。 */
      initializeCreatedSession: async (session) => {
        await service.createAuxiliarySession({
          parentSessionId: session.id,
          provider: session.provider,
          runtimeSelection: "latest-session",
          clientRequestId: `default:${session.id}`,
          creationContext: await service.getAuxiliaryCreationContext(
            session.id,
          ),
        });
      },
      /** 同数候補の抽選が再現できるよう値を固定する。 */
      randomCharacter: () => random,
    },
  );
  return {
    storage,
    auxiliary,
    /** 子Mainを作成する親と同じ Crew に追加 Auxiliary を保存する。 */
    createAuxiliary: () =>
      service.createAuxiliarySession({
        parentSessionId: parent.id,
        provider: parent.provider,
        runtimeSelection: "latest-session",
      }),
    /** 同じ親と作成条件で子作成操作を呼ぶ。 */
    create: () =>
      facade.createChildSession(
        { id: parent.id, incarnationId: parent.incarnationId! },
        {
          requestId: "character-selection",
          role: "executor",
          provider: "codex",
          model: "model",
          reasoningEffort: "high",
          approvalMode: "on-request",
          codexSandboxMode: "workspace-write",
          workspacePath: "C:/prepared-worktree",
        },
        () => {},
        "codex",
      ),
  };
}

// @test-value v2
// kind = "invariant"
// claim = "Crew全員が使用中の場合は、使用回数が多くても祖先や直属親より別枝Mainを再利用する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/657" }
// fault = "祖先や直属親を別枝Mainと同じ優先順位で抽選する、または利用数だけで祖先を優先する"
// observable = "子作成が返すCharacter ID"
// observation_boundary = "component-behavior"
// scope = "通常子Mainの新規Character選定と実SQLiteのCrew系譜"
// lifecycle = "permanent"
// impact = "別枝のCharacterが使えるのに親や祖先との区別がつかなくなる"
// @end-test-value
/** 祖先と直属親より別枝を優先し、使用回数の多さで優先順位が逆転しないことを確認する。 */
it("reuses a different branch before the ancestor or direct parent", async (t) => {
  const fixture = await childCharacterFixture(
    t,
    ["miko", "azki", "sora"],
    ["sora", "miko", "miko", "miko"],
  );
  const child = await fixture.create();
  assert.equal(child.characterId, "miko");
  assert.equal(
    fixture.auxiliary.listAuxiliarySessions(child.id)[0]?.characterId,
    "sora",
  );
});

// @test-value v2
// kind = "contract"
// claim = "2人のCharacterだけでもA→B→Aの子Main作成と初期Auxiliaryを完了できる"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/657" }
// fault = "候補の枯渇で作成を拒否する、または直属親を祖先より先に再利用する"
// observable = "公開済み子Mainと初期AuxiliaryのCharacter ID"
// observation_boundary = "public-boundary"
// scope = "child-session-crew-character-selection"
// lifecycle = "permanent"
// @end-test-value
/** 2人でも直属親だけを最後まで避け、Crewの子と初期補助を揃えて公開する。 */
it("creates and publishes the child and its initial Auxiliary with only two Crew Characters", async (t) => {
  const fixture = await childCharacterFixture(t, ["sora", "azki"], []);
  const child = await fixture.create();
  assert.equal(child.characterId, "sora");
  assert.deepEqual(
    fixture.auxiliary
      .listAuxiliarySessions(child.id)
      .map(({ characterId }) => characterId),
    ["azki"],
  );
  assert.ok(
    fixture.storage.listSessionSummaries().some(({ id }) => id === child.id),
  );
});

// @test-value v2
// kind = "contract"
// claim = "子Mainのフォルダー準備に失敗しても、固定済みのCharacterを後続Auxが先取せず、再送では元のCharacterを保存する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/657" }
// fault = "Session行がない準備中の割当を集計から漏らし、再送と後続AuxのCharacterを重複させる"
// observable = "子Main行の有無、後続Auxと再送後の子Mainの保存済みCharacter ID"
// observation_boundary = "public-boundary"
// scope = "crew-character-selection-retry"
// lifecycle = "permanent"
// @end-test-value
/** 保存直前に失敗した割当を後続の抽選から保護し、再送で初回の結果を確定する。 */
it("keeps a prepared child Character reserved across an Auxiliary creation and retry", async (t) => {
  const fixture = await childCharacterFixture(
    t,
    ["azki", "sora", "unused-1", "unused-2"],
    [],
    0,
    true,
  );
  await assert.rejects(
    fixture.create(),
    /Files failed after Character was prepared/,
  );
  assert.equal(fixture.storage.getSession("reserved-child"), null);
  const auxiliary = await fixture.createAuxiliary();
  assert.equal(auxiliary.characterId, "unused-2");
  const child = await fixture.create();
  assert.equal(child.characterId, "unused-1");
});

// @test-value v2
// kind = "invariant"
// claim = "Crew未使用候補が複数あるときに、抽選値に応じて異なる候補を割り当てる"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/657" }
// fault = "最上位の複数候補から抽選値を無視して固定のCharacterを選ぶ"
// observable = "抽選値0と0.99のそれぞれで子作成が返すCharacter ID"
// observation_boundary = "component-behavior"
// scope = "未使用Character同士の抽選"
// lifecycle = "permanent"
// @end-test-value
/** どちらも未使用の候補なら、抽選値に従って別の候補が選ばれることを確認する。 */
it("draws among equally preferred unused Crew Characters", async (t) => {
  const first = await childCharacterFixture(
    t,
    ["azki", "unused-1", "sora", "unused-2"],
    [],
    0,
  );
  const last = await childCharacterFixture(
    t,
    ["azki", "unused-1", "sora", "unused-2"],
    [],
    0.99,
  );
  const selected = [
    (await first.create()).characterId,
    (await last.create()).characterId,
  ];
  assert.deepEqual(new Set(selected), new Set(["unused-1", "unused-2"]));
});

// @test-value v2
// kind = "invariant"
// claim = "直接の親がactive候補外でも、Crew未使用のactive Characterを割り当てる"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/657" }
// fault = "親が候補にいないと作成を拒否するか、未使用の候補を選定から外す"
// observable = "子作成が返すCharacter ID"
// observation_boundary = "component-behavior"
// scope = "親がactive候補外での通常子Main新規作成"
// lifecycle = "permanent"
// @end-test-value
/** 親が候補外でも、使用済みの祖先よりCrew未使用の候補を優先する。 */
it("uses all active Characters when the direct parent is outside the catalog", async (t) => {
  const fixture = await childCharacterFixture(t, ["sora", "miko"], []);
  assert.equal((await fixture.create()).characterId, "miko");
});

// @test-value v2
// kind = "invariant"
// claim = "active候補が0件のときに親などで補完せず、専用の失敗理由を返して子Mainを保存しない"
// oracle = { type = "contract", ref = "docs/design/electron-session-store.md: Crewの作成・削除（Agentの子作成のCharacter選定）" }
// fault = "active候補が空でも親で作成するか、候補不足であることを呼出元に返さない"
// observable = "子作成の拒否理由と予約IDに対応するSQLiteの子Mainの不在"
// observation_boundary = "component-behavior"
// scope = "active候補0件での通常子Main新規作成"
// lifecycle = "permanent"
// @end-test-value
/** active候補がない要求を専用理由で拒否し、予約IDに子Mainを保存しない。 */
it("rejects creation without saving a child when there is no active Character", async (t) => {
  const fixture = await childCharacterFixture(t, [], []);
  await assert.rejects(
    fixture.create(),
    /No active Character is available for the child Session\./,
  );
  assert.equal(fixture.storage.getSession("reserved-child"), null);
});

// @test-value v2
// kind = "invariant"
// claim = "作成要求のidentityと選択済みCharacterは再open・再試行でも変わらず、初期AuxがないMainは公開一覧へ現れない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/833" }
// fault = "同じ要求を重複予約するか、保存途中のMainを作成成功として公開する"
// observable = "保存された操作のtargets/preparedSession、一覧ID、初期Auxなしの完了拒否と再open後一覧"
// observation_boundary = "component-behavior"
// scope = "Session lifecycle creation persistence"
// lifecycle = "permanent"
// @end-test-value
/** 途中状態をDB再オープンから再利用し、Mainと初期Auxiliaryが揃うまで一覧へ公開しないことを確認する。 */
it("recovers the same prepared creation and publishes only the complete pair", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-lifecycle-"),
  );
  const dbPath = path.join(directory, "app.db");
  let storage = new SessionStorageV6(dbPath);
  const auxiliary = new AuxiliarySessionStorage(dbPath);
  try {
    storage.beginSessionLifecycleOperation({
      operationId: "create-1",
      kind: "create",
      input: { title: "Task", requestId: "same" },
      targets: [{ id: "root", rootSessionId: "root" }],
    });
    storage.prepareSessionLifecycleCreation("create-1", input("root"));
    storage.insertSession(buildNewSession(input("root")));
    assert.deepEqual(storage.listSessionSummaries(), []);
    assert.throws(() =>
      storage.advanceSessionLifecycleOperation("create-1", "complete"),
    );
    storage.close();
    storage = new SessionStorageV6(dbPath);
    const operation = storage.beginSessionLifecycleOperation({
      operationId: "create-1",
      kind: "create",
      input: { requestId: "same", title: "Task" },
      targets: [{ id: "another" }],
    });
    assert.equal(operation.targets[0].id, "root");
    assert.equal(
      storage.prepareSessionLifecycleCreation("create-1", {
        ...input("root"),
        characterId: "replacement",
      }).preparedSession?.characterId,
      "azki",
    );
    assert.throws(() =>
      storage.beginSessionLifecycleOperation({
        operationId: "create-1",
        kind: "create",
        input: { requestId: "same", title: "Changed" },
        targets: [{ id: "root" }],
      }),
    );
    const root = storage.getSession("root")!;
    auxiliary.upsertAuxiliarySession({
      ...root,
      id: "aux",
      parentSessionId: root.id,
      title: "Aux",
      createdAt: root.updatedAt,
      runState: "idle",
      composerDraft: "draft",
      displayAfterMessageIndex: null,
      creationContext: {
        generationId: "test",
        parentIncarnationId: root.incarnationId!,
      },
    });
    storage.advanceSessionLifecycleOperation("create-1", "complete");
    assert.deepEqual(
      storage.listSessionSummaries().map((item) => item.id),
      ["root"],
    );
    assert.equal(auxiliary.getAuxiliarySession("aux")?.composerDraft, "draft");
  } finally {
    auxiliary.close();
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Crew削除は全Mainを一括適用し、実行中の子を保護し、DB適用後のFiles cleanupは起動時ではなく明示削除で再開できる"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/833" }
// fault = "起点だけ削除する、実行中の子を巻き込む、またはDB削除後にcleanup対象を失う"
// observable = "削除拒否後のMain件数、起動復旧後のapplied状態と元folder、明示削除後のcleanup完了状態"
// observation_boundary = "component-behavior"
// scope = "Crew atomic deletion and owned Files recovery"
// lifecycle = "permanent"
// @end-test-value
/** CrewのDB適用後に残ったFilesは、起動復旧で保持し、明示削除で片付ける。 */
it("deletes a whole idle Crew and resumes only its fixed owned Files cleanup", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-delete-lifecycle-"),
  );
  const storage = new SessionStorageV6(path.join(directory, "app.db"));
  const owned = path.join(directory, "owned");
  await mkdir(owned);
  try {
    const root = storage.insertSession({
      ...buildNewSession(input("root")),
      sessionRole: "overall-coordinator",
    });
    const child = storage.insertSession({
      ...buildNewSession(input("child")),
      sessionRole: "executor",
      rootSessionId: root.id,
      parentSessionId: root.id,
      createdBySessionId: root.id,
      status: "running",
      runState: "running",
    });
    assert.throws(() => storage.deleteSession(root.id));
    assert.throws(() => storage.deleteSessions([root.id, child.id]));
    assert.equal(storage.listSessionSummaries().length, 2);
    storage.updateSession({ ...child, status: "idle", runState: "idle" });
    const resource = await captureSessionLifecycleResource(owned);
    storage.beginSessionLifecycleOperation({
      operationId: "delete-1",
      kind: "delete",
      input: { root: root.id },
      targets: [root, child].map((item) => ({
        id: item.id,
        incarnationId: item.incarnationId,
      })),
      resources: [resource],
    });
    const operation = storage.deleteSessionCrewForLifecycle("delete-1");
    assert.equal(operation.phase, "applied");
    assert.deepEqual(
      storage.beginSessionLifecycleOperation({
        operationId: "delete-1",
        kind: "delete",
        input: { root: root.id },
        targets: [{ id: "replacement" }],
        resources: [],
      }),
      operation,
    );
    assert.equal(storage.getSession(root.id), null);
    assert.equal(storage.getSession(child.id), null);
    await assert.rejects(
      cleanupSessionLifecycleResource({
        ...resource,
        inode: (BigInt(resource.inode) + 1n).toString(),
      }),
      /identity changed/,
    );
    assert.equal((await stat(owned)).isDirectory(), true);
    const facade = lifecycleFacade(
      storage,
      directory,
      lifecyclePersistence(storage, {
        id: "codex",
        label: "Codex",
        defaultModelId: "",
        defaultReasoningEffort: "high",
        models: [],
      }),
    );
    const db = new DatabaseSync(path.join(directory, "app.db"));
    try {
      const updateInput = db.prepare(
        "UPDATE session_lifecycle_operations_v6 SET input_json = ? WHERE operation_id = ?",
      );
      // 削除レコードを復元した場合だけ失敗する入力で、起動が作成だけを読むことを確かめる。
      updateInput.run("not json", operation.operationId);
      await facade.recoverPendingSessionLifecycleOperations();
      updateInput.run(JSON.stringify(operation.input), operation.operationId);
    } finally {
      db.close();
    }
    assert.equal((await stat(owned)).isDirectory(), true);
    assert.equal(
      storage.getSessionLifecycleOperation(operation.operationId)?.phase,
      "applied",
    );
    await facade.deleteSession(root.id);
    await assert.rejects(stat(owned), { code: "ENOENT" });
    assert.equal(
      storage.getSessionLifecycleOperation(operation.operationId)?.phase,
      "complete",
    );
    assert.equal(
      storage.deleteSessionCrewForLifecycle(operation.operationId).phase,
      "complete",
    );
  } finally {
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "invariant"
// claim = "DB未適用のCrew削除拒否後は、子追加を含む現在のCrew全体と所有Filesを次の明示削除で削除でき、別CrewのデータとFilesを保持する"
// oracle = { type = "contract", ref = "src-electron/session/session-persistence-service.ts#SessionPersistenceService" }
// fault = "拒否時のtargetsやFilesを再利用して再削除を拒否し続けるか、新しい子のFilesを残すか、別Crewを削除する"
// observable = "拒否後と回復後の保存Main一覧、Files本文、再削除完了後の操作targetsとresourcesとfolder不存在"
// observation_boundary = "component-behavior"
// scope = "Crew explicit deletion retry through facade, persistence, real SQLite and isolated Files"
// lifecycle = "permanent"
// impact = "通常のCrew削除が拒否から回復できなくなるか、対象外データを失う"
// distinction = "型検査やstorage単体testではfacadeによる旧操作再利用と所有Files再収集を通らないため、小さい隔離Crewを実DBで削除する"
// @end-test-value
/** 削除拒否後に子が増えたら現在のCrewと所有Filesを取り直し、別Crewを維持することを確認する。 */
it("reprepares a rejected Crew deletion for the current children and owned Files", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-delete-retry-"),
  );
  const storage = new SessionStorageV6(path.join(directory, "app.db"));
  const catalog: ModelCatalogProvider = {
    id: "codex",
    label: "Codex",
    defaultModelId: "model",
    defaultReasoningEffort: "high",
    models: [{ id: "model", label: "Model", reasoningEfforts: ["high"] }],
  };
  try {
    const root = storage.insertSession({
      ...buildNewSession(input("root")),
      sessionRole: "overall-coordinator",
    });
    const child = storage.insertSession({
      ...buildNewSession(input("child")),
      sessionRole: "executor",
      rootSessionId: root.id,
      parentSessionId: root.id,
      createdBySessionId: root.id,
      status: "running",
      runState: "running",
    });
    const other = storage.insertSession(buildNewSession(input("other")));
    const crewFiles = path.join(directory, "crew-files");
    for (const folder of [
      path.join(directory, root.id),
      path.join(directory, child.id),
      path.join(directory, other.id),
      crewFiles,
    ]) {
      await mkdir(folder);
      await writeFile(path.join(folder, "content.txt"), path.basename(folder));
    }
    /** 再試行ごとに最新のストレージとCrew Filesを参照するfacadeを組み直す。 */
    const makeFacade = () =>
      lifecycleFacade(
        storage,
        directory,
        lifecyclePersistence(storage, catalog),
        {
          /** 削除対象CrewのFiles位置を固定する。 */
          resolveCrewFilesDirectory: () => crewFiles,
        },
      );
    await assert.rejects(makeFacade().deleteSession(root.id));
    const pending = storage.listPendingSessionLifecycleOperations()[0];
    assert.equal(pending.phase, "preparing");
    assert.deepEqual(
      new Set(pending.targets.map((target) => target.id)),
      new Set([root.id, child.id]),
    );
    assert.equal(storage.listSessionSummaries().length, 3);
    for (const resource of pending.resources)
      assert.equal(
        await readFile(path.join(resource.path, "content.txt"), "utf8"),
        path.basename(resource.path),
      );

    storage.updateSession({ ...child, status: "idle", runState: "idle" });
    const added = storage.insertSession({
      ...buildNewSession(input("added")),
      sessionRole: "executor",
      rootSessionId: root.id,
      parentSessionId: root.id,
      createdBySessionId: root.id,
    });
    await mkdir(path.join(directory, added.id));
    await writeFile(path.join(directory, added.id, "content.txt"), "added");
    await makeFacade().recoverPendingSessionLifecycleOperations();
    assert.equal(storage.listSessionSummaries().length, 4);
    assert.equal(
      await readFile(path.join(directory, added.id, "content.txt"), "utf8"),
      "added",
    );

    await makeFacade().deleteSession(root.id);
    assert.deepEqual(
      storage.listSessionSummaries().map((session) => session.id),
      [other.id],
    );
    const complete = storage.getSessionLifecycleOperation(pending.operationId)!;
    assert.equal(complete.phase, "complete");
    assert.deepEqual(
      new Set(complete.targets.map((target) => target.id)),
      new Set([root.id, child.id, added.id]),
    );
    assert.deepEqual(
      new Set(complete.resources.map((resource) => resource.path)),
      new Set(
        [root.id, child.id, added.id]
          .map((id) => path.join(directory, id))
          .concat(crewFiles),
      ),
    );
    for (const resource of complete.resources) {
      assert.equal(resource.cleaned, true);
      await assert.rejects(stat(resource.path), { code: "ENOENT" });
    }
    assert.equal(
      await readFile(path.join(directory, other.id, "content.txt"), "utf8"),
      other.id,
    );
  } finally {
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "invariant"
// claim = "同一子作成要求のFiles失敗・初期Aux失敗後の再試行はCharacterとidentityを再利用し、指定されたモデル・深度と権限を保持して完成後だけ公開する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/833; docs/features/parent-child-session-rules.md: 親として依頼するとき" }
// fault = "途中失敗の再試行で再抽選・重複Sessionを作成するか、受付済みの実行設定をGUI defaultsで置換する"
// observable = "実DBの子Session件数・Character・実行設定、初期Aux、公開一覧、抽選snapshot作成回数"
// observation_boundary = "component-behavior"
// scope = "common child Session application with real SQLite and Files"
// lifecycle = "permanent"
// @end-test-value
/** Filesと初期Auxiliaryの失敗を越えて、同じ子・Character・実行設定を保持する。 */
it("retries child creation without redrawing its Character or replacing requested execution settings", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-create-child-"),
  );
  const storage = new SessionStorageV6(path.join(directory, "app.db"));
  const auxiliary = new AuxiliarySessionStorage(path.join(directory, "app.db"));
  const setup = new DatabaseSync(path.join(directory, "app.db"));
  for (const id of ["azki", "sora"])
    setup
      .prepare(
        "INSERT INTO characters(id,name,created_at,updated_at) VALUES(?,?,'now','now')",
      )
      .run(id, id);
  setup.close();
  const root = storage.insertSession({
    ...buildNewSession(input("root")),
    sessionRole: "overall-coordinator",
  });
  storage.insertSession({
    ...buildNewSession(input("other-crew")),
    characterId: "sora",
  });
  let cached = storage.listSessions();
  let snapshotCount = 0;
  let filesFail = true;
  let auxiliaryFail = true;
  let issued = 0;
  const coordinator = new ProviderRuntimeOperationCoordinator();
  const catalog = {
    id: "codex",
    label: "Codex",
    defaultModelId: "model",
    defaultReasoningEffort: "high" as const,
    models: [
      { id: "model", label: "Model", reasoningEfforts: ["high" as const] },
    ],
  };
  const persistence = new SessionPersistenceService({
    /** 子の作成途中に公開キャッシュが何を含むかを観測する。 */
    getSessions: () => cached,
    /** 公開一覧の差し替えを保持する。 */
    setSessions: (next) => {
      cached = next;
    },
    /** キャッシュに反映された対象Sessionだけを返す。 */
    getSession: (id) => cached.find((item) => item.id === id) ?? null,
    getStoredSession: storage.getSession.bind(storage),
    /** 作成再試行を既存実行によって拒否しない設定にする。 */
    isSessionRunInFlight: () => false,
    /** 子の初回insertと後続更新を実V6にそのまま伝える。 */
    upsertStoredSession: (session, operation) =>
      operation === "create"
        ? storage.insertSession(session)
        : storage.updateSession(session),
    /** 全件置換の依存を実ストレージへ接続する。 */
    replaceStoredSessions: (sessions) => {
      storage.replaceSessions(sessions);
    },
    listStoredSessions: storage.listSessions.bind(storage),
    listStoredSessionSummaries: storage.listSessionSummaries.bind(storage),
    getSessionLifecycleOperation:
      storage.getSessionLifecycleOperation.bind(storage),
    listPendingSessionLifecycleOperations:
      storage.listPendingSessionLifecycleOperations.bind(storage),
    beginSessionLifecycleOperation:
      storage.beginSessionLifecycleOperation.bind(storage),
    prepareSessionLifecycleCreation:
      storage.prepareSessionLifecycleCreation.bind(storage),
    advanceSessionLifecycleOperation:
      storage.advanceSessionLifecycleOperation.bind(storage),
    getAppSettings: createDefaultAppSettings,
    /** 受付時のモデルと推論レベルを許可するカタログを渡す。 */
    getModelCatalogSnapshot: () => ({ providers: [catalog] }),
    /** 子作成ではコンテキストの外部通知を行わない。 */
    clearSessionContextTelemetry: () => {},
    /** 実Providerのスレッドを作らない。 */
    invalidateProviderSessionThread: () => {},
    /** 子作成確認ではウィンドウを使わない。 */
    closeSessionWindow: () => {},
    /** 通知を配信せず、公開一覧を直接確認する。 */
    broadcastSessions: () => {},
  });
  const facade = new MainSessionCommandFacade({
    /** facadeにも永続化サービスと同じ公開キャッシュを見せる。 */
    getSessions: () => cached,
    /** 親の参照をキャッシュ上のIDで解決する。 */
    getSession: (id) => cached.find((item) => item.id === id) ?? null,
    getStoredSessionSummaries: storage.listSessionSummaries.bind(storage),
    /** 再試行を同じV6ストレージへ結び付ける。 */
    getSessionStorageIdentity: () => storage,
    /** 子の作成手順を実Coordinatorの排他に通す。 */
    runProviderRuntimeOperationExclusive: (operation) =>
      coordinator.runExclusive(operation),
    /** 子作成で起動設定をGUI既定値から取り直した場合に失敗させる。 */
    resolveSessionLaunchSelection: async () => {
      throw new Error("Child creation must not read GUI launch defaults.");
    },
    /** 失敗と再試行で同一の永続化サービスを使う。 */
    getSessionPersistenceService: () => persistence,
    /** 子の準備だけを検証し、実Providerは起動しない。 */
    getSessionRuntimeService: () => ({}) as never,
    /** 使用量の初期キャッシュを持たない。 */
    getProviderQuotaTelemetry: () => null,
    /** 作成中にquota更新を要求しない。 */
    isProviderQuotaTelemetryStale: () => false,
    /** 再試行中の外部quota通信を行わない。 */
    refreshProviderQuotaTelemetry: async () => null,
    /** 初回の初期Auxiliary保存だけ失敗させ、後の再試行で子の実体を完成する。 */
    initializeCreatedSession: async (session) => {
      if (auxiliaryFail) {
        auxiliaryFail = false;
        throw new Error("initial Auxiliary failed");
      }
      auxiliary.upsertAuxiliarySession({
        ...session,
        id: `${session.id}-aux`,
        parentSessionId: session.id,
        title: "Aux",
        runState: "idle",
        createdAt: session.updatedAt,
        composerDraft: "",
        displayAfterMessageIndex: null,
        creationContext: {
          generationId: "test",
          parentIncarnationId: session.incarnationId!,
        },
      });
    },
    /** IDを発行した回数が新規予約の有無を示すようにする。 */
    createSessionId: () => `child-${++issued}`,
    /** 発行済みIDの一時Filesディレクトリを作る。 */
    createSessionFilesDirectory: async (id) => {
      const value = path.join(directory, id);
      await mkdir(value);
      return value;
    },
    /** 再試行でも同じIDを同じFilesパスへ解決する。 */
    resolveSessionFilesDirectory: (id) => path.join(directory, id),
    /** 最初のFiles準備だけ失敗させ、以降は本番の準備処理を通す。 */
    prepareSessionLifecycleFiles: async (input) => {
      if (filesFail) {
        filesFail = false;
        throw new Error("Files failed");
      }
      return prepareSessionLifecycleFiles(input);
    },
    /** 既定のworkspaceとSession Filesを別物として扱う。 */
    isSessionFilesWorkspace: () => false,
    /** 再試行中のシステム通知は省く。 */
    dismissSessionTurnNotification: () => {},
    /** 指定workspaceを有効にし、FilesとAuxiliaryの障害だけを起こす。 */
    validateWorkspaceDirectory: async () => ({ valid: true }),
    /** 親と選択される別候補を含む固定Character一覧を返す。 */
    listActiveCharacters: async () =>
      ["azki", "sora"].map((id) => ({
        id,
        name: id,
        description: "",
        iconFilePath: "",
        theme: { main: "#fff", sub: "#000" },
        state: "active",
        createdAt: "now",
        updatedAt: "now",
        archivedAt: null,
      })),
    listCrewCharacterUsage: auxiliary.listCrewCharacterUsage.bind(auxiliary),
    /** Characterの解決回数を記録し、失敗後に再抽選しないことを確かめる。 */
    createCharacterRuntimeSnapshot: async (id) => {
      snapshotCount += 1;
      return {
        characterId: id,
        name: id,
        description: "",
        iconFilePath: "",
        theme: { main: "#fff", sub: "#000" },
        definitionMarkdown: "# Character\nCharacter",
        definitionSha256: "snapshot",
        definitionByteSize: 21,
        snapshotAt: "2026-11-07T00:00:00Z",
      };
    },
    /** 初回予約の抽選を再現可能にする。 */
    randomCharacter: () => 0,
  });
  const request = {
    requestId: "same-request",
    role: "executor" as const,
    provider: "codex",
    model: "model",
    reasoningEffort: "high" as const,
    approvalMode: "on-request" as const,
    codexSandboxMode: "read-only" as const,
    codexReviewer: "auto-review" as const,
    workspacePath: "C:/prepared-worktree",
    title: "Child",
  };
  try {
    const actor = { id: root.id, incarnationId: root.incarnationId! };
    await assert.rejects(
      facade.createChildSession(actor, request, () => {}, "codex"),
      /Files failed/,
    );
    assert.equal(
      storage.listPendingSessionLifecycleOperations()[0].preparedSession
        ?.characterId,
      "sora",
    );
    assert.equal(
      storage.listPendingSessionLifecycleOperations()[0].preparedSession
        ?.codexReviewer,
      "auto-review",
    );
    await assert.rejects(
      facade.createChildSession(actor, request, () => {}),
      /initial Auxiliary failed/,
    );
    assert.equal(
      storage
        .listSessionSummaries()
        .some((item) => item.parentSessionId === root.id),
      false,
    );
    const child = await facade.createChildSession(actor, request, () => {});
    assert.equal(child.characterId, "sora");
    assert.equal(child.codexReviewer, "auto-review");
    assert.equal(storage.getSession(child.id)?.codexReviewer, "auto-review");
    assert.deepEqual(
      auxiliary
        .listAuxiliarySessionSummaries([child.id])
        .map((entry) => entry.id),
      [`${child.id}-aux`],
    );
    assert.equal(snapshotCount, 1);
    assert.equal(issued, 1);
    assert.deepEqual(
      [
        child.provider,
        child.model,
        child.reasoningEffort,
        child.approvalMode,
        child.codexSandboxMode,
        child.workspacePath,
      ],
      [
        "codex",
        "model",
        "high",
        "on-request",
        "read-only",
        request.workspacePath,
      ],
    );
    assert.equal(
      (await facade.createChildSession(actor, request, () => {})).id,
      child.id,
    );
    assert.equal(
      storage
        .listSessionSummaries()
        .filter((item) => item.parentSessionId === root.id).length,
      1,
    );
    await assert.rejects(
      facade.createChildSession(
        actor,
        { ...request, title: "Different" },
        () => {},
      ),
      /different input/,
    );
  } finally {
    auxiliary.close();
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "invariant"
// claim = "期限削除はCrew内Auxの新しい活動を保護し、Coordinationの現在owner種別を照合し、候補抽出後の活動更新も削除transactionで保護する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/833" }
// fault = "古いMainだけでCrewを期限対象にする、別Crew同名Auxの相談を誤判定する、または候補抽出後の新しい活動を削除する"
// observable = "期限候補ID、Coordination blocker IDとallowed、削除拒否後のMain行"
// observation_boundary = "component-behavior"
// scope = "Crew expiry and Coordination deletion guards"
// lifecycle = "permanent"
// @end-test-value
/** Crew内のAuxiliary活動と相談のownerを照合し、期限候補確定後の活動更新も削除時に保護する。 */
it("guards expiry and unresolved Coordination by the actual Crew conversation identity", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-crew-guards-"),
  );
  const dbPath = path.join(directory, "app.db");
  const storage = new SessionStorageV6(dbPath);
  const auxiliary = new AuxiliarySessionStorage(dbPath);
  const db = new DatabaseSync(dbPath);
  const old = "2026-01-01T00:00:00.000Z";
  const recent = "2026-11-01T00:00:00.000Z";
  const cutoff = {
    cutoffDate: "2026-07-01",
    cutoffIso: "2026-07-01T00:00:00.000Z",
    cutoffTimestampMs: Date.parse("2026-07-01T00:00:00.000Z"),
  };
  try {
    const root = storage.insertSession({
      ...buildNewSession(input("root")),
      sessionRole: "overall-coordinator",
      updatedAt: old,
    });
    const child = storage.insertSession({
      ...buildNewSession(input("shared-id")),
      sessionRole: "executor",
      rootSessionId: root.id,
      parentSessionId: root.id,
      createdBySessionId: root.id,
      updatedAt: old,
    });
    const other = storage.insertSession({
      ...buildNewSession(input("other")),
      updatedAt: old,
    });
    for (const [id, parent, updatedAt] of [
      ["recent-aux", root, recent],
      [child.id, other, old],
    ] as const) {
      auxiliary.upsertAuxiliarySession({
        ...parent,
        id,
        parentSessionId: parent.id,
        title: "Aux",
        createdAt: old,
        updatedAt,
        runState: "idle",
        composerDraft: "",
        displayAfterMessageIndex: null,
      });
    }
    assert.deepEqual(storage.listSessionIdsLastActiveBefore(cutoff), [
      other.id,
    ]);
    db.prepare(
      "UPDATE auxiliary_sessions SET updated_at = ? WHERE id = 'recent-aux'",
    ).run(old);
    db.prepare(
      "UPDATE auxiliary_session_drafts SET updated_at = ? WHERE auxiliary_session_id = 'recent-aux'",
    ).run(old);
    assert.deepEqual(
      new Set(storage.listSessionIdsLastActiveBefore(cutoff)),
      new Set([root.id, other.id]),
    );
    db.prepare(
      `INSERT INTO coordination_records_v7(id,crew_root_session_id,initiator_session_id,initiator_kind,initiator_incarnation_id,respondent_kind,state,payload_json)
      VALUES('foreign-aux',?,'shared-id','auxiliary',?,'user','open','{}')`,
    ).run(other.id, old);
    assert.equal(
      storage.getCrewDeletionStatus(root.id, root.incarnationId!).allowed,
      true,
    );
    db.prepare(
      `INSERT INTO coordination_records_v7(id,crew_root_session_id,initiator_session_id,initiator_kind,initiator_incarnation_id,respondent_session_id,respondent_kind,state,payload_json)
      VALUES('needs-reply',?,?,'main',?,'shared-id','main','open','{}')`,
    ).run(other.id, other.id, other.incarnationId!);
    assert.deepEqual(
      storage
        .getCrewDeletionStatus(root.id, root.incarnationId!)
        .blockers.map((item) => item.id),
      ["needs-reply"],
    );
    assert.throws(() => storage.deleteSessions([root.id, child.id]));
    db.prepare(
      "UPDATE coordination_records_v7 SET state='resolved' WHERE id='needs-reply'",
    ).run();
    assert.equal(
      storage.getCrewDeletionStatus(root.id, root.incarnationId!).allowed,
      true,
    );
    storage.updateSession({ ...child, updatedAt: recent });
    assert.equal(
      storage.deleteSessionsForMaintenance(
        root.id,
        [root.id, child.id],
        cutoff,
      ),
      false,
    );
    assert.notEqual(storage.getSession(root.id), null);
    assert.notEqual(storage.getSession(child.id), null);
  } finally {
    db.close();
    auxiliary.close();
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "invariant"
// claim = "Crew Files削除と適用済みcleanupの再試行は、非公開Mainと未保存の予約済みWorkspaceを保護する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/833" }
// fault = "公開一覧に出ない作成途中SessionのWorkspaceを所有Filesとして再帰削除する"
// observable = "公開一覧の非公開維持、削除対象Mainの不在、Workspace内file本文、再cleanup拒否とapplied状態"
// observation_boundary = "component-behavior"
// scope = "Crew Files deletion with pending saved and prepared Session workspaces"
// lifecycle = "permanent"
// risk_tags = ["irreversible-data-loss"]
// @end-test-value
/** 作成途中の非公開・予約済みworkspaceを、Crew削除と適用済みcleanupの再試行から保護する。 */
it("protects unpublished saved and reserved Workspaces before deletion and cleanup recovery", async () => {
  for (const stage of [
    "before-delete",
    "after-apply",
    "before-prepare",
  ] as const) {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "withmate-pending-workspace-"),
    );
    const storage = new SessionStorageV6(path.join(directory, "app.db"));
    const folder = path.join(directory, "deleting-root");
    const workspace = path.join(folder, "project");
    await mkdir(workspace, { recursive: true });
    await writeFile(
      path.join(workspace, "work.txt"),
      "keep pending work",
      "utf8",
    );
    try {
      const root = storage.insertSession(
        buildNewSession(input("deleting-root")),
      );
      const parent = storage.insertSession({
        ...buildNewSession(input("other-crew")),
        sessionRole: "overall-coordinator",
      });
      const catalog: ModelCatalogProvider = {
        id: "codex",
        label: "Codex",
        defaultModelId: "model",
        defaultReasoningEffort: "high",
        models: [{ id: "model", label: "Model", reasoningEfforts: ["high"] }],
      };
      const harness = lifecyclePersistence(storage, catalog);
      const facade = lifecycleFacade(storage, directory, harness);
      if (stage !== "before-delete") {
        storage.beginSessionLifecycleOperation({
          operationId: "cleanup-after-delete",
          kind: "delete",
          input: { sessionId: root.id },
          targets: [{ id: root.id, incarnationId: root.incarnationId }],
          resources: [await captureSessionLifecycleResource(folder)],
        });
        storage.deleteSessionCrewForLifecycle("cleanup-after-delete");
      }
      const prepared = {
        ...input("pending-child"),
        workspacePath: workspace,
        sessionRole: "executor" as const,
        rootSessionId: parent.id,
        parentSessionId: parent.id,
        createdBySessionId: parent.id,
      };
      storage.beginSessionLifecycleOperation({
        operationId: "pending-create",
        kind: "create",
        input: {
          requestId: "pending",
          role: "executor",
          provider: "codex",
          model: "model",
          reasoningEffort: "high",
          approvalMode: "on-request",
          codexSandboxMode: "read-only",
          workspacePath: workspace,
        },
        targets: [
          {
            id: prepared.id,
            rootSessionId: parent.id,
            parentSessionId: parent.id,
            parentIncarnationId: parent.incarnationId,
          },
        ],
      });
      if (stage === "before-delete")
        storage.insertSession(buildNewSession(prepared));
      else if (stage === "after-apply")
        storage.prepareSessionLifecycleCreation("pending-create", prepared);
      assert.equal(
        storage
          .listSessionSummaries()
          .some((session) => session.id === prepared.id),
        false,
      );
      if (stage === "before-delete") await facade.deleteSession(root.id);
      else {
        await assert.rejects(
          facade.deleteSession(root.id),
          /overlaps a current Workspace/,
        );
        assert.equal(
          storage.getSessionLifecycleOperation("cleanup-after-delete")?.phase,
          "applied",
        );
      }
      assert.equal(storage.getSession(root.id), null);
      assert.equal(
        await readFile(path.join(workspace, "work.txt"), "utf8"),
        "keep pending work",
      );
      assert.equal(
        storage
          .listSessionSummaries()
          .some((session) => session.id === prepared.id),
        false,
      );
    } finally {
      storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

// @test-value v2
// kind = "invariant"
// claim = "親だけがactiveなら親を予約し、別候補が増えても同じ要求は予約したidentityとCharacterを保持する。未保存の再試行では現在のModelとDepth対応を再検証し、完成済み再照会には再検証を課さない"
// oracle = { type = "contract", ref = "docs/design/electron-session-store.md: Crewの作成・削除（Agentの子作成のCharacter選定）; https://github.com/natumekazuki/WithMate/issues/833（作成再試行）" }
// fault = "親のみの選定を拒否する、別候補が現れた後に予約を再抽選する、または現在非対応のModelやDepthで子Sessionを新規保存する"
// observable = "拒否理由、未保存Main、同じprepared Sessionとsnapshot作成回数、完成した子のID・Characterと再照会のincarnation ID"
// observation_boundary = "component-behavior"
// scope = "pending child creation retry execution-setting validation"
// lifecycle = "permanent"
// @end-test-value
/** 親のみで取った予約を候補追加後も保持し、未保存の場合だけモデル対応を再検証する。 */
it("revalidates pending child execution support without redrawing its prepared Character", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-child-revalidation-"),
  );
  const dbPath = path.join(directory, "app.db");
  const storage = new SessionStorageV6(dbPath);
  const auxiliary = new AuxiliarySessionStorage(dbPath);
  try {
    const setup = new DatabaseSync(dbPath);
    setup
      .prepare(
        "INSERT INTO characters(id,name,created_at,updated_at) VALUES('azki','AZKi','now','now'),('sora','Sora','now','now')",
      )
      .run();
    setup.close();
    const parent = storage.insertSession({
      ...buildNewSession(input("parent")),
      sessionRole: "overall-coordinator",
    });
    const catalog: ModelCatalogProvider = {
      id: "codex",
      label: "Codex",
      defaultModelId: "model",
      defaultReasoningEffort: "high",
      models: [{ id: "model", label: "Model", reasoningEfforts: ["high"] }],
    };
    const harness = lifecyclePersistence(storage, catalog);
    let filesFail = true;
    let snapshots = 0;
    const activeIds = ["azki"];
    const facade = lifecycleFacade(storage, directory, harness, {
      /** 準備レコードを残して再試行できるように、最初のFiles処理で失敗させる。 */
      prepareSessionLifecycleFiles: async (input) => {
        if (filesFail) {
          filesFail = false;
          throw new Error("Files failed");
        }
        return prepareSessionLifecycleFiles(input);
      },
      /** 予約後に変わり得る現在のactive候補を返す。 */
      listActiveCharacters: async () => activeIds.map(activeCharacter),
      listCrewCharacterUsage: auxiliary.listCrewCharacterUsage.bind(auxiliary),
      /** snapshot作成回数で、予約済みCharacterが引き継がれたことを確認する。 */
      createCharacterRuntimeSnapshot: async (id) => {
        snapshots += 1;
        return {
          characterId: id,
          name: id,
          description: "",
          iconFilePath: "",
          theme: { main: "#fff", sub: "#000" },
          definitionMarkdown: "# Character",
          definitionSha256: "snapshot",
          definitionByteSize: 11,
          snapshotAt: "now",
        };
      },
      /** 作成完了に必要な初期Auxiliaryを実ストレージへ登録する。 */
      initializeCreatedSession: async (session) => {
        auxiliary.upsertAuxiliarySession({
          ...session,
          id: `${session.id}-aux`,
          parentSessionId: session.id,
          title: "Aux",
          runState: "idle",
          createdAt: session.updatedAt,
          composerDraft: "",
          displayAfterMessageIndex: null,
          creationContext: {
            generationId: "test",
            parentIncarnationId: session.incarnationId!,
          },
        });
      },
    });
    const actor = { id: parent.id, incarnationId: parent.incarnationId! };
    const request = {
      requestId: "same",
      role: "executor" as const,
      provider: "codex",
      model: "model",
      reasoningEffort: "high" as const,
      approvalMode: "on-request" as const,
      codexSandboxMode: "workspace-write" as const,
      workspacePath: "C:/prepared-worktree",
    };
    await assert.rejects(
      facade.createChildSession(actor, request, () => {}, "codex"),
      /Files failed/,
    );
    const prepared =
      storage.listPendingSessionLifecycleOperations()[0].preparedSession!;
    assert.equal(prepared.characterId, "azki");
    activeIds.push("sora");
    catalog.models = [];
    await assert.rejects(
      facade.createChildSession(actor, request, () => {}),
      /not in the discovered model list/,
    );
    catalog.models = [
      { id: "model", label: "Model", reasoningEfforts: ["low"] },
    ];
    await assert.rejects(
      facade.createChildSession(actor, request, () => {}),
      /depth is not supported/,
    );
    assert.equal(storage.getSession(prepared.id!), null);
    assert.deepEqual(
      storage.listPendingSessionLifecycleOperations()[0].preparedSession,
      prepared,
    );
    assert.equal(snapshots, 1);
    catalog.models = [
      { id: "model", label: "Model", reasoningEfforts: ["high"] },
    ];
    const child = await facade.createChildSession(actor, request, () => {});
    assert.equal(child.id, prepared.id);
    assert.equal(child.characterId, "azki");
    catalog.models = [];
    assert.equal(
      (await facade.createChildSession(actor, request, () => {})).incarnationId,
      child.incarnationId,
    );
    assert.equal(snapshots, 1);
  } finally {
    auxiliary.close();
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "invariant"
// claim = "GUIとAgent子の同一作成要求はstaging記録前・記録後publish前・publish後DB前の中断から固定final pathとidentityへ収束する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/833" }
// fault = "mkdir中断をEEXISTとして永久に止める、記録済みdirectoryを再確保する、または同要求から重複Sessionを作る"
// observable = "再open後receipt、staging/finalのdev/ino、Main/Aux件数、未記録empty staging、公開された固定Session ID"
// observation_boundary = "component-behavior"
// scope = "GUI and child lifecycle crash recovery through real SQLite and native no-replace filesystem publication"
// lifecycle = "permanent"
// impact = "途中失敗した作成の重複・所有不明directoryの削除を防ぎ、同じ要求を再開可能にする"
// distinction = "mock Filesや完了後retryだけでは実directory publishとDB保存の中断順序を検証できない"
// @end-test-value
/** GUIとAgentの子作成で、staging記録・公開・DB保存の各中断から同じSessionとFilesへ収束することを確認する。 */
it("converges GUI and child creation across each staging publication crash boundary", async () => {
  for (const mode of ["gui", "child"] as const) {
    for (const boundary of [
      "before-receipt",
      "before-publish",
      "before-db",
    ] as const) {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), "withmate-publication-recovery-"),
      );
      const dbPath = path.join(directory, "app.db");
      let storage = new SessionStorageV6(dbPath);
      const auxiliary = new AuxiliarySessionStorage(dbPath);
      try {
        const setup = new DatabaseSync(dbPath);
        setup
          .prepare(
            "INSERT INTO characters(id,name,created_at,updated_at) VALUES('azki','AZKi','now','now')",
          )
          .run();
        setup.close();
        const parent =
          mode === "child"
            ? storage.insertSession({
                ...buildNewSession(input("parent")),
                sessionRole: "overall-coordinator",
              })
            : null;
        const catalog: ModelCatalogProvider = {
          id: "codex",
          label: "Codex",
          defaultModelId: "model",
          defaultReasoningEffort: "high",
          models: [{ id: "model", label: "Model", reasoningEfforts: ["high"] }],
        };
        let crashed = false;
        let firstResource: SessionLifecycleResource | undefined;
        let issued = 0;
        let snapshots = 0;
        /** ストレージを開き直した後も、同一の要求を新しいfacadeから再送できるようにする。 */
        const makeFacade = () =>
          lifecycleFacade(
            storage,
            directory,
            lifecyclePersistence(storage, catalog),
            {
              /** 固定される予約IDと再発行回数を同時に観測する。 */
              createSessionId: () => `reserved-${++issued}`,
              /** GUI経路の起動条件を同じカタログ設定へ固定する。 */
              resolveSessionLaunchSelection: async () => ({
                provider: "codex",
                model: "model",
                reasoningEffort: "high",
                approvalMode: "on-request",
                codexSandboxMode: "read-only",
                codexSpeed: "standard",
                codexReviewer: "user",
                customAgentName: "",
              }),
              /** 最初のFiles処理を指定された境界で中断し、以降は実処理へ委ねる。 */
              prepareSessionLifecycleFiles: async (config) => {
                if (crashed) return prepareSessionLifecycleFiles(config);
                crashed = true;
                const finalPath = await prepareSessionLifecycleFiles({
                  ...config,
                  /** 最初のstaging記録を捕捉し、保存の前後に中断できるようにする。 */
                  persistResource: async (resource) => {
                    firstResource = resource;
                    if (boundary === "before-receipt")
                      throw new Error("simulated crash before receipt");
                    await config.persistResource(resource);
                    if (boundary === "before-publish")
                      throw new Error("simulated crash before publish");
                  },
                });
                assert.equal(finalPath, firstResource?.path);
                throw new Error("simulated crash before DB");
              },
              /** 起点と子の準備に利用できるCharacterを一件だけにする。 */
              listActiveCharacters: async () => [
                {
                  id: "azki",
                  name: "AZKi",
                  description: "",
                  iconFilePath: "",
                  theme: { main: "#fff", sub: "#000" },
                  state: "active",
                  createdAt: "now",
                  updatedAt: "now",
                  archivedAt: null,
                },
              ],
              listCrewCharacterUsage:
                auxiliary.listCrewCharacterUsage.bind(auxiliary),
              /** Account環境から定義を読まず、選定が行われた回数と内容を記録する。 */
              createCharacterRuntimeSnapshot: async (id) => {
                snapshots += 1;
                return {
                  characterId: id,
                  name: id,
                  description: "",
                  iconFilePath: "",
                  theme: { main: "#fff", sub: "#000" },
                  definitionMarkdown: "# Character",
                  definitionSha256: "snapshot",
                  definitionByteSize: 11,
                  snapshotAt: "now",
                };
              },
              /** 再開時に完成したMainの初期Auxiliaryを永続化する。 */
              initializeCreatedSession: async (session) => {
                auxiliary.upsertAuxiliarySession({
                  ...session,
                  id: `${session.id}-aux`,
                  parentSessionId: session.id,
                  title: "Aux",
                  runState: "idle",
                  createdAt: session.updatedAt,
                  composerDraft: "",
                  displayAfterMessageIndex: null,
                  creationContext: {
                    generationId: "test",
                    parentIncarnationId: session.incarnationId!,
                  },
                });
              },
            },
          );
        const guiRequest = {
          provider: "codex",
          taskTitle: "Root",
          characterId: "azki",
          character: "AZKi",
          characterIconPath: "",
          characterThemeColors: { main: "#fff", sub: "#000" },
          workspace: { kind: "session-folder" as const },
          clientRequestId: `gui-${boundary}`,
        };
        const childRequest = {
          requestId: `child-${boundary}`,
          role: "executor" as const,
          provider: "codex",
          model: "model",
          reasoningEffort: "high" as const,
          approvalMode: "on-request" as const,
          codexSandboxMode: "workspace-write" as const,
          workspacePath: "C:/prepared-worktree",
        };
        /** 入口をGUIかAgentに切り替えつつ、再試行の要求と受付キーは変えない。 */
        const invoke = (facade: MainSessionCommandFacade) =>
          mode === "gui"
            ? facade.createSessionFromRequest(guiRequest)
            : facade.createChildSession(
                { id: parent!.id, incarnationId: parent!.incarnationId! },
                childRequest,
                () => {},
                "codex",
              );
        await assert.rejects(invoke(makeFacade()), /simulated crash/);
        const pending = storage.listPendingSessionLifecycleOperations()[0];
        const target = pending.targets[0].id;
        assert.equal(storage.getSession(target), null);
        assert.ok(firstResource?.stagingPath);
        if (boundary === "before-receipt") {
          assert.equal(pending.resources.length, 0);
          assert.deepEqual(await readdir(firstResource.stagingPath), []);
        } else {
          assert.equal(
            pending.resources[0].stagingPath,
            firstResource.stagingPath,
          );
        }
        storage.close();
        storage = new SessionStorageV6(dbPath);
        const recovered = await invoke(makeFacade());
        assert.equal(recovered.id, target);
        const complete = storage.getSessionLifecycleOperation(
          pending.operationId,
        )!;
        assert.equal(complete.phase, "complete");
        assert.equal(complete.resources[0].path, firstResource.path);
        const actual = await captureSessionLifecycleResource(
          complete.resources[0].path,
        );
        assert.deepEqual(
          [actual.device, actual.inode],
          [complete.resources[0].device, complete.resources[0].inode],
        );
        if (boundary !== "before-receipt")
          assert.equal(actual.inode, firstResource.inode);
        else {
          assert.notEqual(
            complete.resources[0].stagingPath,
            firstResource.stagingPath,
          );
          assert.deepEqual(await readdir(firstResource.stagingPath), []);
        }
        assert.equal(
          auxiliary.listAuxiliarySessionSummaries([target]).length,
          1,
        );
        assert.equal(
          storage
            .listSessionSummaries()
            .filter((session) => session.id === target).length,
          1,
        );
        assert.equal(
          (await invoke(makeFacade())).incarnationId,
          recovered.incarnationId,
        );
        if (mode === "child") assert.equal(snapshots, 1);
      } finally {
        auxiliary.close();
        storage.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "GUI統括作成は本体が未保存の場合だけ解決済みProviderの参加許可を照合する。拒否後の再許可で保留復旧しない"
// oracle = { type = "contract", ref = "GitHub Issue #988: GUI creation and recovery participation" }
// fault = "受理済み操作記録を許可済み本体とみなす、設定変更で既存本体を失う、または拒否済みを起動復旧で自動作成する"
// observable = "SQLiteのSession・操作phase、解決済みProvider別の許可照合回数、再取得したincarnationとRole"
// observation_boundary = "public-boundary"
// scope = "MainSessionCommandFacade + SessionPersistenceService + V6 storage"
// lifecycle = "permanent"
// impact = "設定OFFの新規委譲と、既存Sessionの再取得不能を防ぐ"
// distinction = "純粋な設定検査では操作記録のみ・実体保存済み・拒否済みの復旧差を観測できない"
// @end-test-value
/** GUI再試行と起動復旧の両方を、記録だけの場合と実体が保存済みの場合で照合する。 */
it("gates unresolved coordinator creation on the resolved provider without gating a saved Session", async (t) => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "withmate-orchestration-creation-"),
  );
  const dbPath = path.join(directory, "app.db");
  const storage = new SessionStorageV6(dbPath);
  const auxiliary = new AuxiliarySessionStorage(dbPath);
  try {
    const setup = new DatabaseSync(dbPath);
    setup
      .prepare(
        "INSERT INTO characters(id,name,created_at,updated_at) VALUES('azki','AZKi','now','now')",
      )
      .run();
    setup.close();
    const catalog: ModelCatalogProvider = {
      id: "claude",
      label: "Claude",
      defaultModelId: "model",
      defaultReasoningEffort: "high",
      models: [{ id: "model", label: "Model", reasoningEfforts: ["high"] }],
    };
    const settings = createDefaultAppSettings();
    settings.codingProviderSettings.claude = {
      ...DEFAULT_PROVIDER_APP_SETTINGS,
      enabled: true,
    };
    const harness = lifecyclePersistence(storage, catalog, () => settings);
    const gate = t.mock.method(
      harness.persistence,
      "assertCoordinatorCreationAllowed",
    );
    let issued = 0;
    let beforeSave = false;
    let afterSave = false;
    const facade = lifecycleFacade(storage, directory, harness, {
      /** 拒否した予約IDと新しい作成のIDを区別する。 */
      createSessionId: () => `launch-orchestration-${++issued}`,
      /** 本体保存前で中断でき、要求と異なるProviderへ解決できるようにする。 */
      resolveSessionLaunchSelection: async () => {
        if (beforeSave) throw new Error("crash before save");
        return {
          provider: "claude",
          model: "model",
          reasoningEffort: "high",
          approvalMode: "on-request",
          codexSandboxMode: "read-only",
          codexSpeed: "standard",
          codexReviewer: "user",
          customAgentName: "",
        };
      },
      /** 本体保存後の中断を再現し、復旧時は正しい初期Auxiliaryを保存する。 */
      initializeCreatedSession: async (session) => {
        if (afterSave) throw new Error("crash after save");
        auxiliary.upsertAuxiliarySession({
          ...session,
          id: `${session.id}-aux`,
          parentSessionId: session.id,
          title: "Aux",
          runState: "idle",
          createdAt: session.updatedAt,
          composerDraft: "",
          displayAfterMessageIndex: null,
          creationContext: {
            generationId: "test",
            parentIncarnationId: session.incarnationId!,
          },
        });
      },
    });
    const request = {
      ...input("ignored"),
      provider: "codex",
      sessionRole: "overall-coordinator" as const,
      workspace: { kind: "session-folder" as const },
      clientRequestId: "fixture",
    };
    for (const mode of ["retry", "recover"] as const) {
      const attempt = { ...request, clientRequestId: mode };
      beforeSave = true;
      await assert.rejects(
        facade.createSessionFromRequest(attempt),
        /crash before save/,
      );
      beforeSave = false;
      const [pending] = storage.listPendingSessionLifecycleOperations();
      assert.ok(pending);
      assert.equal(storage.getSession(pending.targets[0].id), null);
      settings.codingProviderSettings.claude.orchestrationAllowed = false;
      if (mode === "retry") {
        await assert.rejects(
          facade.createSessionFromRequest(attempt),
          /Orchestration is off for claude/,
        );
      } else {
        await assert.rejects(
          facade.recoverPendingSessionLifecycleOperations(),
          (error: AggregateError) => {
            assert.match(
              String(error.errors[0]),
              /Orchestration is off for claude/,
            );
            return true;
          },
        );
      }
      assert.equal(storage.getSession(pending.targets[0].id), null);
      assert.deepEqual(storage.listPendingSessionLifecycleOperations(), []);
      settings.codingProviderSettings.claude.orchestrationAllowed = true;
      await facade.recoverPendingSessionLifecycleOperations();
      await assert.rejects(
        facade.createSessionFromRequest(attempt),
        /creation request was rejected/,
      );
      assert.equal(storage.getSession(pending.targets[0].id), null);
    }
    afterSave = true;
    await assert.rejects(
      facade.createSessionFromRequest(request),
      /crash after save/,
    );
    afterSave = false;
    const [saved] = storage.listPendingSessionLifecycleOperations();
    assert.equal(saved.phase, "applied");
    settings.codingProviderSettings.claude.orchestrationAllowed = false;
    const resumed = await facade.createSessionFromRequest(request);
    assert.equal(resumed.incarnationId, saved.targets[0].incarnationId);
    assert.equal(
      (await facade.createSessionFromRequest(request)).incarnationId,
      resumed.incarnationId,
    );
    assert.deepEqual(
      gate.mock.calls.map(({ arguments: args }) => args),
      [["claude"], ["claude"], ["claude"]],
    );

    const standalone = await facade.createSessionFromRequest({
      ...request,
      clientRequestId: "standalone",
      sessionRole: "standalone",
    });
    await assert.rejects(
      facade.promoteSessionToOverallCoordinator(
        standalone.id,
        standalone.incarnationId!,
      ),
      /Orchestration is off for claude/,
    );
    assert.equal(storage.getSession(standalone.id)?.sessionRole, "standalone");
    settings.codingProviderSettings.claude.orchestrationAllowed = true;
    const promoted = await facade.promoteSessionToOverallCoordinator(
      standalone.id,
      standalone.incarnationId!,
    );
    assert.equal(promoted.sessionRole, "overall-coordinator");
  } finally {
    auxiliary.close();
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});
