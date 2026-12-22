import assert from "node:assert/strict";
import { it } from "node:test";

import {
  buildNewSession,
  getSessionIncarnationId,
  type Session,
} from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import type { SessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { normalizeAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import type { ModelCatalogProvider } from "../../src-shared/settings/model-catalog.js";
import {
  SessionRuntimeFixture as SessionRuntimeService,
  type SessionRuntimeFixtureDeps as SessionRuntimeServiceDeps,
} from "./session-runtime-fixture.js";
import type { RunSessionTurnInput } from "../../src-electron/providers/provider-runtime.js";
import { createSessionPersistenceAssembly } from "../../src-electron/session/session-persistence-assembly.js";
import { CurrentExecutionSelections } from "../../src-electron/session/current-execution-selections.js";

const providerCatalog: ModelCatalogProvider = {
  id: "codex",
  label: "Codex",
  defaultModelId: "model-a",
  defaultReasoningEffort: "high",
  models: [
    { id: "model-a", label: "Model A", reasoningEfforts: ["high"] },
    { id: "model-b", label: "Model B", reasoningEfforts: ["medium"] },
  ],
};

/** 開始時に設定を捕捉する runtime を組み立て、保存・プロンプト・Provider 実行・turn 投影の各入力を独立に観測できるようにする。 */
function makeService(
  observe: {
    composed: RunSessionTurnInput[];
    executed: RunSessionTurnInput[];
    turn: Array<Parameters<SessionRuntimeServiceDeps["createSessionTurn"]>[0]>;
    persisted: Session[];
  },
  overrides: Partial<SessionRuntimeServiceDeps> = {},
) {
  const stored = buildNewSession({
    taskTitle: "Execution options",
    workspaceLabel: "workspace",
    workspacePath: "C:/workspace",
    branch: "main",
    provider: "codex",
    approvalMode: "untrusted",
    model: "model-a",
    reasoningEffort: "high",
    characterId: "character-1",
    character: "Character",
    characterIconPath: "",
    characterThemeColors: { main: "#111111", sub: "#222222" },
  });
  let current = stored;
  const adapter = {
    /** 合成段階へ渡る捕捉入力を記録し、実 Provider に依存しないプロンプトを返す。 */
    composePrompt(input: RunSessionTurnInput) {
      observe.composed.push(input);
      return {
        systemBodyText: "system",
        inputBodyText: "input",
        logicalPrompt: {
          systemText: "system",
          inputText: "input",
          composedText: "system\ninput",
        },
        imagePaths: [],
        additionalDirectories: [],
      };
    },
    /** Provider quota 情報をこのダブルでは取得しない。 */
    async getProviderQuotaTelemetry() {
      return null;
    },
    /** 個別スレッドの無効化では外部に接続しない。 */
    async invalidateSessionThread() {},
    /** 一括無効化にも実 Provider 状態を用意しない。 */
    async invalidateAllSessionThreads() {},
    /** 実行時の Provider 入力を記録し、固定の thread と応答を返す。 */
    async runSessionTurn(input: RunSessionTurnInput) {
      observe.executed.push(input);
      return {
        threadId: "thread-1",
        assistantText: "done",

        usage: null,
      };
    },
  };
  const service = new SessionRuntimeService({
    /** 開始・終了の後に reader が見る最新の永続 Session を返す。 */
    getSession: () => current,
    /** 保存済みの Model・深さ・承認が送信時の選択と異なる状況を保ち、その保存結果を記録する。 */
    upsertSession(next) {
      current = {
        ...next,
        model: stored.model,
        reasoningEffort: stored.reasoningEffort,
        approvalMode: stored.approvalMode,
      };
      observe.persisted.push(current);
      return current;
    },
    /** 添付の解決結果を空で確定させ、実行設定だけを比較できるようにする。 */
    resolveComposerPreview: async () => ({ attachments: [], errors: [] }),
    /** 特に差し替えないケースには無効化設定のない既定値を供給する。 */
    getAppSettings: () => normalizeAppSettings({}),
    /** 基準の二つの Model を持つ固定カタログを解決する。 */
    resolveProviderCatalog: () => ({
      snapshot: { providers: [providerCatalog] },
      provider: providerCatalog,
    }),
    /** Provider への実アクセスを記録用ダブルへ置き換える。 */
    getProviderCodingAdapter: () => adapter,
    /** 開始 turn の保存入力を記録し、更新で使う固定 ID を付ける。 */
    createSessionTurn(input) {
      observe.turn.push(input);
      return { id: 1, ...input };
    },
    /** 更新と終了に渡した最小 turn も開始と同じ観測列へ追加する。 */
    updateSessionTurn(_id, input) {
      observe.turn.push(input);
    },
    /** Live 表示の記録は turn 入力比較には不要なので保存しない。 */
    setLiveSessionRun() {},
    /** 外部の live 状態を用意せず、実行 fixture の内部進行を使う。 */
    getLiveSessionRun: () => null,
    /** 承認が必要になっても外部操作を待たず拒否する。 */
    waitForApprovalDecision: () => "deny",
    /** Elicitation が来ても応答 UI を開かず取消にする。 */
    waitForElicitationResponse: () => ({ action: "cancel" }),
    /** セッションコンテキストのテレメトリは保存しない。 */
    setSessionContextTelemetry() {},
    /** Provider のスレッドを実際には無効化しない。 */
    invalidateProviderSessionThread() {},
    /** Quota のバックグラウンド取得は予約しない。 */
    scheduleProviderQuotaTelemetryRefresh() {},
    /** Live run の変化を renderer には通知しない。 */
    broadcastLiveSessionRun() {},
    /** 実承認キューを持たないダブルで解決処理を省く。 */
    resolvePendingApprovalRequest() {},
    /** 実 Elicitation キューが存在しないため解決処理を省く。 */
    resolvePendingElicitationRequest() {},
    ...overrides,
  });
  return { service, stored, adapter };
}

/** 実設定保存 assembly と現在選択をつなぎ、DB へ送る checkpoint と親子の実行状態をメモリだけで観測する。 */
function makePersistence(
  runtime: SessionRuntimeService,
  stored: Session,
  auxiliaryOptions: Map<string, SessionExecutionOptions>,
  catalog = providerCatalog,
) {
  let cached = [stored];
  const selections = new CurrentExecutionSelections();
  const checkpoints: SessionExecutionOptions[] = [];
  const persistence = createSessionPersistenceAssembly({
    owner: {
      /** 固定 fixture の所有世代を有効として処理を通す。 */
      assertActive() {},
    },
    storage: {
      /** 設定保存の入力を保持し、受理した設定と同じ組が永続境界へ届くか比較できるようにする。 */
      setSessionExecutionOptions(
        _id: string,
        _owner: string,
        options: SessionExecutionOptions,
      ) {
        checkpoints.push(options);
      },
      /** 一覧再取得にはメモリ上の summary を流用する。 */
      listSessionSummaries: () => cached,
    } as never,
    pinStorage: {} as never,
    cache: {
      /** 現在の一覧キャッシュを assembly に公開する。 */
      getSessions: () => cached,
      /** 再投影した一覧を次の ID 解決に使う。 */
      setSessions: (next) => {
        cached = next;
      },
      /** キャッシュから指定 ID を探し、見つからない場合は null を返す。 */
      getSession: (id) => cached.find((entry) => entry.id === id) ?? null,
      /** 保存済み Session に会話別の次送信用選択を重ねる。 */
      overlayCurrentExecutionOptions: (session) => selections.apply(session),
      /** 受理された実行設定をその会話の次送信用選択として覚える。 */
      rememberExecutionOptions: (session, options) =>
        selections.remember(session, options),
    },
    runtime: {
      /** Main 実行に加え、子を含む確認のときだけ当該 Main に設定した Auxiliary の稼働を反映する。 */
      isSessionRunInFlight: (id, scope = "with-auxiliary") =>
        runtime.isRunInFlight(id) ||
        (id === stored.id &&
          scope === "with-auxiliary" &&
          auxiliaryOptions.size > 0),
    },
    auxiliary: {
      /** 実体のある Auxiliary を作らず、稼働判定は runtime 側の Map だけで制御する。 */
      listAuxiliarySessionRuntimeIdentities: () => [],
    },
    settings: {
      /** 選択保存に必要なアプリ設定として既定値を渡す。 */
      getAppSettings: () => normalizeAppSettings({}),
      /** テストが指定した Provider と Model 候補で設定を検証させる。 */
      getModelCatalogSnapshot: () => ({ providers: [catalog] }),
    },
    character: {
      /** 実行設定の変更に Character 定義の取得を持ち込まない。 */
      createCharacterRuntimeSnapshot: () => null,
    },
    effects: {
      /** 設定保存用のダブルには破棄するコンテキストテレメトリがない。 */
      clearSessionContextTelemetry() {},

      /** 設定の照合だけを行うため Provider の実スレッドには触れない。 */
      invalidateProviderSessionThread() {},
      /** 実 Agent runtime binding を作らず、副作用を発生させない。 */
      revokeSessionAgentRuntimeBindings() {},
      /** 親削除を拒む条件を調べるため実ウィンドウ制御を行わない。 */
      closeSessionWindow() {},
      /** ダブルには破棄する Session ウィンドウがない。 */
      discardSessionWindow() {},
      /** 一覧変更を renderer に送らず、キャッシュを直接比較する。 */
      broadcastSessions() {},
    },
  });
  return {
    persistence,
    selections,
    checkpoints,
    /** 次送信用設定をテストする唯一の Main の投影を読む。 */
    getCached: () => cached[0]!,
  };
}

/** Claude の自動走行から移る際は保持される Reviewer を含めて組合せを審査し、古い確認では保存せず、現在の承認モードに対する確認後だけ保存と選択を揃える。 */
it("ClaudeのReviewer保持後も組合せを検証して選択とcheckpointを一致させる", async () => {
  const observe = {
    composed: [] as RunSessionTurnInput[],
    executed: [] as RunSessionTurnInput[],
    turn: [] as Array<
      Parameters<SessionRuntimeServiceDeps["createSessionTurn"]>[0]
    >,
    persisted: [] as Session[],
  };
  const { service: runtime, stored } = makeService(observe);
  const session: Session = {
    ...stored,
    provider: "claude",
    approvalMode: "never",
    codexReviewer: "auto-review",
  };
  const { persistence, checkpoints, getCached } = makePersistence(
    runtime,
    session,
    new Map(),
    { ...providerCatalog, id: "claude" },
  );
  const captured = captureSessionExecutionOptions(session);
  await assert.rejects(
    persistence.setSessionExecutionOptions(
      session.id,
      getSessionIncarnationId(session),
      {
        ...captured,
        approvalMode: "plan",
        codexReviewer: "user",
      },
    ),
    /reviewer is not supported with this approval mode/,
  );
  assert.equal(checkpoints.length, 0);
  assert.deepEqual(captureSessionExecutionOptions(getCached()), captured);
  await assert.rejects(
    persistence.setSessionExecutionOptions(
      session.id,
      getSessionIncarnationId(session),
      {
        ...captured,
        approvalMode: "plan",
        codexReviewer: "user",
      },
      { previousApprovalMode: "on-request" },
    ),
    /no longer valid/,
  );
  assert.equal(checkpoints.length, 0);
  assert.deepEqual(
    await persistence.setSessionExecutionOptions(
      session.id,
      getSessionIncarnationId(session),
      {
        ...captured,
        approvalMode: "plan",
        codexReviewer: "user",
      },
      { previousApprovalMode: "never" },
    ),
    { status: "accepted", checkpointSaved: true },
  );
  assert.equal(checkpoints.at(-1)?.approvalMode, "plan");
  assert.equal(checkpoints.at(-1)?.codexReviewer, "user");
  assert.deepEqual(captureSessionExecutionOptions(getCached()), {
    ...captured,
    approvalMode: "plan",
    codexReviewer: "user",
  });
  await persistence.setSessionExecutionOptions(
    session.id,
    getSessionIncarnationId(session),
    {
      ...captured,
      approvalMode: "on-request",
      codexReviewer: "auto-review",
    },
  );
  await persistence.setSessionExecutionOptions(
    session.id,
    getSessionIncarnationId(session),
    captured,
  );
  await persistence.setSessionExecutionOptions(
    session.id,
    getSessionIncarnationId(session),
    {
      ...captured,
      approvalMode: "on-request",
      codexReviewer: "user",
    },
  );
  assert.equal(checkpoints.at(-1)?.codexReviewer, "auto-review");
  await persistence.setSessionExecutionOptions(
    session.id,
    getSessionIncarnationId(session),
    {
      ...captured,
      approvalMode: "on-request",
      codexReviewer: "user",
    },
  );
  await persistence.setSessionExecutionOptions(
    session.id,
    getSessionIncarnationId(session),
    {
      ...captured,
      approvalMode: "plan",
      codexReviewer: "user",
    },
  );
  assert.equal(checkpoints.at(-1)?.approvalMode, "plan");
  assert.equal(checkpoints.at(-1)?.codexReviewer, "user");
  await persistence.setSessionExecutionOptions(
    session.id,
    getSessionIncarnationId(session),
    captured,
  );
  await assert.rejects(
    persistence.setSessionExecutionOptions(
      session.id,
      getSessionIncarnationId(session),
      {
        ...captured,
        approvalMode: "on-request",
        codexReviewer: "auto-review",
      },
      undefined,
      "user",
    ),
    /Approval choice does not match/,
  );
  assert.deepEqual(
    await persistence.setSessionExecutionOptions(
      session.id,
      getSessionIncarnationId(session),
      {
        ...captured,
        approvalMode: "on-request",
        codexReviewer: "user",
      },
      undefined,
      "user",
    ),
    { status: "accepted", checkpointSaved: true },
  );
  assert.deepEqual(checkpoints.at(-1), {
    ...captured,
    approvalMode: "on-request",
    codexReviewer: "user",
  });
});

/** 稼働中の子が一つでも二つでも Main の次送信設定は保存され、その子の選択を変えずに親削除を拒否する。 */
it("Auxiliary実行中のMain選択を次turnへ渡し親削除を保護する", async () => {
  const observe = {
    composed: [] as RunSessionTurnInput[],
    executed: [] as RunSessionTurnInput[],
    turn: [] as Array<
      Parameters<SessionRuntimeServiceDeps["createSessionTurn"]>[0]
    >,
    persisted: [] as Session[],
  };
  const { service: runtime, stored } = makeService(observe);
  const auxiliaryOptions = new Map<string, SessionExecutionOptions>();
  const { persistence, selections, checkpoints, getCached } = makePersistence(
    runtime,
    stored,
    auxiliaryOptions,
  );
  const capturedAuxiliaryOptions = captureSessionExecutionOptions(stored);
  for (const count of [1, 2]) {
    auxiliaryOptions.set(`aux-${count}`, capturedAuxiliaryOptions);
    const otherConversation = { ...stored, id: `aux-${count}` };
    selections.remember(otherConversation, capturedAuxiliaryOptions);
    const chosen: SessionExecutionOptions = {
      ...captureSessionExecutionOptions(stored),
      approvalMode: "never",
      codexSandboxMode: count === 1 ? "read-only" : "danger-full-access",
      codexSpeed: "fast",
      codexReviewer: "auto-review",
      customAgentName: "reviewer",
    };
    assert.deepEqual(
      await persistence.setSessionExecutionOptions(
        stored.id,
        getSessionIncarnationId(stored),
        chosen,
      ),
      {
        status: "accepted",
        checkpointSaved: true,
      },
    );
    assert.deepEqual(checkpoints.at(-1), chosen);
    assert.deepEqual(captureSessionExecutionOptions(getCached()), chosen);
    await assert.rejects(
      persistence.deleteSession(stored.id),
      /running Crew cannot be deleted/,
    );
    await runtime.runSessionTurn(stored.id, {
      userMessage: `run with ${count} auxiliaries`,
      executionOptions: captureSessionExecutionOptions(
        selections.apply(stored),
      ),
    });
    assert.deepEqual(observe.executed.at(-1)?.executionOptions, chosen);
    const turn = observe.turn.findLast((entry) => entry.phase === "running");
    assert.equal(turn?.approvalMode, chosen.approvalMode);
    assert.equal(turn?.sandboxMode, chosen.codexSandboxMode);
    for (let index = 1; index <= count; index += 1) {
      assert.deepEqual(
        captureSessionExecutionOptions(
          selections.apply({ ...stored, id: `aux-${index}` }),
        ),
        capturedAuxiliaryOptions,
      );
    }
  }
});

/** 開始準備・Provider 実行・取消後の終了待ちで次送信用選択を受理しても、進行中 turn に保存・実行する捕捉値は変わらない。 */
it("Mainの各実行phaseで次送信用設定を選べるが、進行中turnの捕捉値は変わらない", async () => {
  const observe = {
    composed: [] as RunSessionTurnInput[],
    executed: [] as RunSessionTurnInput[],
    turn: [] as Array<
      Parameters<SessionRuntimeServiceDeps["createSessionTurn"]>[0]
    >,
    persisted: [] as Session[],
  };
  let releasePreview!: () => void;
  let previewEntered!: () => void;
  const previewGate = new Promise<void>((resolve) => {
    releasePreview = resolve;
  });
  const previewStarted = new Promise<void>((resolve) => {
    previewEntered = resolve;
  });
  let releaseProvider!: () => void;
  let providerEntered!: () => void;
  const providerGate = new Promise<void>((resolve) => {
    releaseProvider = resolve;
  });
  const providerStarted = new Promise<void>((resolve) => {
    providerEntered = resolve;
  });
  const {
    service: runtime,
    stored,
    adapter,
  } = makeService(observe, {
    providerCancelGraceMs: 1,
    /** プレビュー解決へ入ったことを通知し、開始準備が終わる時点をテストから制御する。 */
    resolveComposerPreview: async () => {
      previewEntered();
      await previewGate;
      return { attachments: [], errors: [] };
    },
  });
  const runProvider = adapter.runSessionTurn.bind(adapter);
  adapter.runSessionTurn = async (input) => {
    providerEntered();
    await providerGate;
    return runProvider(input);
  };
  const { persistence, selections, checkpoints } = makePersistence(
    runtime,
    stored,
    new Map(),
  );
  const original = captureSessionExecutionOptions(stored);
  const changes: SessionExecutionOptions[] = [
    { ...original, approvalMode: "never" },
    { ...original, codexSandboxMode: "read-only" },
    { ...original, codexSpeed: "fast" },
    { ...original, codexReviewer: "auto-review" },
    { ...original, customAgentName: "reviewer" },
  ];
  /** 稼働中の phase ごとにすべての設定変更を受理し、選択と追加 checkpoint が順に一致するか検査する。 */
  const assertNextSelectionAccepted = async () => {
    assert.equal(runtime.isRunInFlight(stored.id), true);
    const before = checkpoints.length;
    for (const changed of changes) {
      assert.deepEqual(
        await persistence.setSessionExecutionOptions(
          stored.id,
          getSessionIncarnationId(stored),
          changed,
        ),
        {
          status: "accepted",
          checkpointSaved: true,
        },
      );
      assert.deepEqual(
        captureSessionExecutionOptions(selections.apply(stored)),
        changed,
      );
    }
    assert.deepEqual(checkpoints.slice(before), changes);
  };
  const run = runtime.runSessionTurn(stored.id, {
    userMessage: "run",
    executionOptions: original,
  });
  try {
    await previewStarted;
    await assertNextSelectionAccepted();
    releasePreview();
    await providerStarted;
    await assertNextSelectionAccepted();
    runtime.cancelRun(stored.id);
    await run;
    await assertNextSelectionAccepted();
  } finally {
    releasePreview();
    releaseProvider();
    await run;
  }
  for (
    let attempt = 0;
    attempt < 100 && runtime.isRunInFlight(stored.id);
    attempt += 1
  ) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(runtime.isRunInFlight(stored.id), false);
  assert.equal(observe.executed.length, 1);
  assert.deepEqual(observe.executed[0]?.executionOptions, original);
  const capturedTurn = observe.turn.find((entry) => entry.phase === "running");
  assert.ok(capturedTurn);
  assert.equal(capturedTurn.approvalMode, original.approvalMode);
  assert.equal(capturedTurn.sandboxMode, original.codexSandboxMode);
  assert.deepEqual(
    await persistence.setSessionExecutionOptions(
      stored.id,
      getSessionIncarnationId(stored),
      changes[0]!,
    ),
    {
      status: "accepted",
      checkpointSaved: true,
    },
  );
});

/** 保存結果が元の Model を返しても、送信時の凍結済み設定が Provider と開始・完了 turn に渡る。 */
it("turn送信値を保存済み設定と独立にProviderと最小turnへ固定する", async () => {
  const observe = {
    composed: [] as RunSessionTurnInput[],
    executed: [] as RunSessionTurnInput[],
    turn: [] as Array<
      Parameters<SessionRuntimeServiceDeps["createSessionTurn"]>[0]
    >,
    persisted: [] as Session[],
  };
  const { service, stored } = makeService(observe);
  const selected = Object.freeze({
    ...captureSessionExecutionOptions(stored),
    model: "model-b",
    reasoningEffort: "medium" as const,
    approvalMode: "never" as const,
  });

  await service.runSessionTurn(stored.id, {
    userMessage: "run",
    executionOptions: selected,
  });
  for (
    let attempt = 0;
    attempt < 20 && !observe.turn.some((entry) => entry.phase === "completed");
    attempt += 1
  ) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  assert.equal(observe.persisted[0]?.model, "model-a");
  assert.deepEqual(observe.executed[0]?.executionOptions, selected);
  assert.equal(observe.executed[0]?.session.model, "model-a");
  assert.equal(Object.isFrozen(observe.executed[0]?.executionOptions), true);
  for (const phase of ["running", "completed"] as const) {
    const turn = observe.turn.find((entry) => entry.phase === phase);
    assert.equal(turn?.model, "model-b");
    assert.equal(turn?.reasoningEffort, "medium");
    assert.equal(turn?.approvalMode, "never");
  }
});

/** 空白だけの Model ではプロンプト合成・実行・Session 保存・turn 保存をどれも始めない。 */
it("空modelを保存とProvider起動前に拒否する", async () => {
  const observe = {
    composed: [] as RunSessionTurnInput[],
    executed: [] as RunSessionTurnInput[],
    turn: [] as Array<
      Parameters<SessionRuntimeServiceDeps["createSessionTurn"]>[0]
    >,
    persisted: [] as Session[],
  };
  const { service, stored } = makeService(observe);
  const selected = captureSessionExecutionOptions(stored);
  await assert.rejects(
    service.runSessionTurn(stored.id, {
      userMessage: "run",
      executionOptions: { ...selected, model: " " },
    }),
    /selected model is invalid/,
  );
  assert.equal(observe.persisted.length, 0);
  assert.equal(observe.composed.length, 0);
  assert.equal(observe.executed.length, 0);
  assert.equal(observe.turn.length, 0);
});

/** 現在選択の Model が無効なら開始前に止め、設定から無効化を解除すると同じ要求で別 Model にせず実行する。 */
it("現在選択の無効Modelを実行前に拒否し再有効化後に同Modelを実行する", async () => {
  const observe = {
    composed: [] as RunSessionTurnInput[],
    executed: [] as RunSessionTurnInput[],
    turn: [] as Array<
      Parameters<SessionRuntimeServiceDeps["createSessionTurn"]>[0]
    >,
    persisted: [] as Session[],
  };
  const settings = normalizeAppSettings({
    modelAvailability: {
      codex: { disabledServiceIds: [], disabledModelIds: ["model-a"] },
    },
  });
  const { service, stored } = makeService(observe, {
    /** 再有効化が次回実行で読めるよう、同じ可変設定を返す。 */
    getAppSettings: () => settings,
  });
  const request = {
    userMessage: "run",
    executionOptions: captureSessionExecutionOptions(stored),
  };
  await assert.rejects(service.runSessionTurn(stored.id, request), /disabled/);
  assert.equal(observe.persisted.length, 0);
  assert.equal(observe.executed.length, 0);
  assert.equal(observe.turn.length, 0);
  settings.modelAvailability = {};
  await service.runSessionTurn(stored.id, request);
  assert.equal(observe.executed[0]?.executionOptions.model, "model-a");
});

/** 候補一覧から失われた Model と SDK 固有の深さを既定値に置き換えず、Provider 入力と turn 保存に使う。 */
it("discoveryから消えたmodelとdepthもcaptured値を実行する", async () => {
  const observe = {
    composed: [] as RunSessionTurnInput[],
    executed: [] as RunSessionTurnInput[],
    turn: [] as Array<
      Parameters<SessionRuntimeServiceDeps["createSessionTurn"]>[0]
    >,
    persisted: [] as Session[],
  };
  const { service, stored } = makeService(observe);
  const selected = {
    ...captureSessionExecutionOptions(stored),
    model: "saved-model",
    reasoningEffort: "sdk-native-depth",
  };
  await service.runSessionTurn(stored.id, {
    userMessage: "run",
    executionOptions: selected,
  });
  assert.deepEqual(observe.executed[0]?.executionOptions, selected);
  assert.equal(observe.turn[0]?.model, "saved-model");
  assert.equal(observe.turn[0]?.reasoningEffort, "sdk-native-depth");
});
