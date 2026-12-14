import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import type {
  LocalPrData,
  LocalPrDetail,
  LocalPrOperation,
  LocalPrResult,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  LOCAL_PR_EXECUTE,
  LOCAL_PR_OPEN,
} from "../../src-shared/local-pr/local-pr-ipc.js";

/** 同名でも表示中の登録先が古ければ、Main は承認の確認窓を開かず保存しない。 */
test("Local PR checks the renderer's location before opening approval", async () => {
  const hooks = registerHooks({
    /** ウィンドウ生成と送信元照会の Electron 境界だけを合成モジュールに替える。 */
    resolve(specifier, context, next) {
      return specifier === "electron"
        ? { url: "withmate:test-pr-window-electron", shortCircuit: true }
        : next(specifier, context);
    },
    /** 送信元はテストが登録した PR 窓に固定し、確認窓の配置までは模擬しない。 */
    load(url, context, next) {
      return url === "withmate:test-pr-window-electron"
        ? {
            format: "module",
            shortCircuit: true,
            source: `export const BrowserWindow = { fromWebContents: (contents) => contents.window };
              export const screen = {};`,
          }
        : next(url, context);
    },
  });
  const { LocalPrWindowService } =
    await import("../../src-electron/local-pr/local-pr-window.js").finally(() =>
      hooks.deregister(),
    );
  /** 確認窓の外にある、このテストで使わない依存は呼び出さない。 */
  const unused = () => assert.fail("Unexpected approval dependency");
  /** テスト中に送信元の窓と文書を閉じることはない。 */
  const isDestroyed = () => false;
  /** ネイティブウィンドウの表示やリンクの制御は行わない。 */
  const noop = () => {};
  const frame = { url: "file:///fixture/local-pr.html" };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    session: {},
    window: null as BrowserWindow | null,
    isDestroyed,
    setWindowOpenHandler: noop,
  });
  const window = Object.assign(new EventEmitter(), {
    id: 1,
    webContents: contents,
    isDestroyed,
    show: noop,
  }) as unknown as BrowserWindow;
  contents.window = window;
  const event = {
    sender: contents,
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
  const generation = {};
  const prId = "a2026af5-c12a-4e8d-ae7e-11bb3da2cc9a";
  const commit = "a".repeat(40);
  const path = process.platform === "win32" ? "C:/fixture" : "/fixture";
  const latestPath = `${path}/new/weather/.git`;
  const actor = { kind: "user" } as const;
  const detail: LocalPrDetail = {
    id: prId,
    repositoryId: "repo-id",
    repositoryPath: latestPath,
    title: "Weather",
    description: "",
    sourceBranch: "refs/heads/topic",
    targetBranch: "refs/heads/main",
    createdBy: actor,
    createdAt: "",
    updatedAt: "",
    state: "open",
    latestVersion: 1,
    mergedCommit: null,
    currentTargetCommit: commit,
    review: {
      state: "reviewable",
      approved: false,
      approvalTarget: {
        prId,
        version: 1,
        headCommit: commit,
        targetCommit: commit,
      },
    },
    approval: null,
    comments: [],
    versions: [
      {
        version: 1,
        headCommit: commit,
        targetCommit: commit,
        mergeBaseCommit: commit,
        submittedAt: "",
        submittedBy: actor,
      },
    ],
  };
  const reads: LocalPrOperation[] = [];
  let prompts = 0;
  const service = new LocalPrWindowService({
    /** 認可したウィンドウとストレージの世代は変えない。 */
    getGeneration: () => generation,
    /** 正規の PR 文書を持つ送信元として登録する。 */
    createWindow: () => window,
    /** 照合を通過した要求だけが、実際の GUI 確認の入口に達する。 */
    createApprovalWindow: () => {
      prompts++;
      throw new Error("Fixture doesn't open an approval window");
    },
    /** フレームには最初から PR 文書の URL がある。 */
    loadWindow: async () => {},
    application: {
      /** 版・コミットが変わらないまま台帳の場所が変わった読み取り結果を返す。 */
      async execute<T extends LocalPrOperation>(
        _repository: null,
        _actor: unknown,
        _origin: unknown,
        operation: T,
      ): Promise<LocalPrResult<T>> {
        reads.push(operation);
        assert.equal(operation, "pr_get");
        return { ok: true, data: detail as LocalPrData<T> };
      },
    },
    attachmentsUserData: "",
    readAttachmentText: unused,
    pickAttachment: unused,
    saveClipboardImage: unused,
    openAttachment: unused,
    imageReader: unused,
  });
  let execute: Parameters<IpcMain["handle"]>[1] | undefined;
  service.register({
    /** Main が登録した正規の renderer 操作用 IPC ハンドラーを呼び出す。 */
    handle(channel, listener) {
      if (channel === LOCAL_PR_EXECUTE) execute = listener;
    },
  });
  await service.openFromApp();
  assert.ok(execute);
  const approval = {
    prId,
    version: 1,
    headCommit: commit,
    targetCommit: commit,
  };
  assert.equal(
    (await execute(event, "approve", approval)).code,
    "PR_INVALID_REQUEST",
  );
  assert.deepEqual(reads, []);
  const stale = await execute(event, "approve", {
    ...approval,
    expectedRepositoryPath: `${path}/old/weather/.git`,
  });
  assert.equal(stale.code, "PR_APPROVAL_STALE");
  assert.equal(stale.effect, "none");
  assert.equal(prompts, 0);
  assert.deepEqual(reads, ["pr_get"]);
  await execute(event, "approve", {
    ...approval,
    expectedRepositoryPath:
      process.platform === "win32" ? latestPath.toUpperCase() : latestPath,
  });
  assert.equal(prompts, 1);
  assert.deepEqual(reads, ["pr_get", "pr_get"]);
});

/** 対象未指定の openFromApp は、既存 PR 窓があれば復帰・フォーカスし、新規作成や LOCAL_PR_OPEN 送信を行わない。 */
test("openFromApp without target focuses existing PR window without resetting view or duplicating", async () => {
  const hooks = registerHooks({
    /** Electron 境界だけを最小のテスト用実装に差し替える。 */
    resolve(specifier, context, next) {
      return specifier === "electron"
        ? { url: "withmate:test-pr-window-reuse-electron", shortCircuit: true }
        : next(specifier, context);
    },
    /** BrowserWindow の最小モックを返す。 */
    load(url, context, next) {
      return url === "withmate:test-pr-window-reuse-electron"
        ? {
            format: "module",
            shortCircuit: true,
            source: `export const BrowserWindow = { fromWebContents: () => null };
              export const screen = {};`,
          }
        : next(url, context);
    },
  });
  const { LocalPrWindowService } =
    await import("../../src-electron/local-pr/local-pr-window.js").finally(() =>
      hooks.deregister(),
    );

  /** ウィンドウ開閉の検証では呼び出されない依存を明示的に失敗させる。 */
  const unused = () => assert.fail("Unexpected dependency call");
  /** 外部リンク抑止登録など、副作用を確認しない設定用コールバック。 */
  const noop = () => {};
  const sent: Array<{ channel: string; payload: unknown }> = [];
  let created = 0;
  let restored = 0;
  let shown = 0;
  let focused = 0;
  let minimized = false;
  let releaseLoad!: () => void;
  const loadPromise = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });

  const window = Object.assign(new EventEmitter(), {
    id: 10,
    webContents: Object.assign(new EventEmitter(), {
      setWindowOpenHandler: noop,
      /** 送信された IPC を記録し、対象未指定時に LOCAL_PR_OPEN が飛ばないことを確かめる。 */
      send(channel: string, payload: unknown) {
        sent.push({ channel, payload });
      },
    }),
    /** テスト終了までウィンドウは破棄されない。 */
    isDestroyed: () => false,
    /** 最小化状態を切り替えて復帰動作を確かめる。 */
    isMinimized: () => minimized,
    /** 最小化復帰が呼ばれた回数を数える。 */
    restore() {
      minimized = false;
      restored += 1;
    },
    /** 表示要求が呼ばれた回数を数える。 */
    show() {
      shown += 1;
    },
    /** フォーカス要求が呼ばれた回数を数える。 */
    focus() {
      focused += 1;
    },
  }) as unknown as BrowserWindow;

  const generation = {};
  const service = new LocalPrWindowService({
    /** 常に同じ有効ストレージ世代を返す。 */
    getGeneration: () => generation,
    /** ウィンドウ生成回数を記録する。 */
    createWindow: () => {
      created += 1;
      return window;
    },
    createApprovalWindow: unused,
    /** 初回ロードの完了タイミングを制御し、並行呼び出しを模擬する。 */
    loadWindow: async (_win, _mode, prId) => {
      assert.equal(prId, undefined);
      await loadPromise;
    },
    application: { execute: unused },
    attachmentsUserData: "",
    readAttachmentText: unused,
    pickAttachment: unused,
    saveClipboardImage: unused,
    openAttachment: unused,
    imageReader: unused,
  });

  const first = service.openFromApp(undefined);
  const second = service.openFromApp(undefined);
  assert.equal(created, 1);

  releaseLoad();
  await Promise.all([first, second]);
  assert.equal(created, 1);
  assert.equal(focused, 1);
  assert.equal(sent.length, 0);

  minimized = true;
  await service.openFromApp(undefined);
  assert.equal(created, 1);
  assert.equal(restored, 1);
  assert.equal(shown, 3);
  assert.equal(focused, 2);
  assert.equal(sent.length, 0);

  await service.openFromApp({ prId: "a2026af5-c12a-4e8d-ae7e-11bb3da2cc9a" });
  assert.equal(created, 1);
  assert.deepEqual(sent, [
    {
      channel: LOCAL_PR_OPEN,
      payload: "a2026af5-c12a-4e8d-ae7e-11bb3da2cc9a",
    },
  ]);
});
