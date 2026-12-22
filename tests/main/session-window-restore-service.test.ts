import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { AppLifecycleService } from "../../src-electron/app/app-lifecycle-service.js";
import {
  SessionWindowBridge,
  type SessionWindowCloseEvent,
  type SessionWindowLike,
} from "../../src-electron/windows/session-window-bridge.js";
import { SessionWindowRestoreService } from "../../src-electron/windows/session-window-restore-service.js";
import { SessionWindowRestoreStorage } from "../../src-electron/windows/session-window-restore-storage.js";
import { SESSION_WINDOW_RESTORE_SET_MAX } from "../../src-shared/window/session-window-restore.js";

/** 実ウィンドウを起動せず、表示操作と終了イベントの順序を観測するスタブ。 */
class StubWindow implements SessionWindowLike {
  destroyed = false;
  readonly presentationOperations: string[] = [];
  private readonly readyListeners: Array<() => void> = [];
  private readonly closeListeners: Array<
    (event: SessionWindowCloseEvent) => void
  > = [];
  private readonly closedListeners: Array<() => void> = [];

  /** ブリッジが既に破棄されたウィンドウを再利用しないよう、現在の破棄状態を返す。 */
  isDestroyed() {
    return this.destroyed;
  }
  /** 既存の最小化状態を持たないフィクスチャとして扱う。 */
  isMinimized() {
    return false;
  }
  /** 本体を表示する代わりに、最小化の要求を順序付きで記録する。 */
  minimize() {
    this.presentationOperations.push("minimize");
  }
  /** このスタブでは最小化から戻す表示状態を持たないため、状態更新を行わない。 */
  restore() {}
  /** フォーカス要求を記録し、通常表示と最小化復元を比較する。 */
  focus() {
    this.presentationOperations.push("focus");
  }
  /** ウィンドウの表示要求を記録し、フォーカスとの順序を観測する。 */
  show() {
    this.presentationOperations.push("show");
  }
  /** 取消可能な閉じ要求を経ずに、ウィンドウの破棄を完了する。 */
  destroy() {
    this.finishClose();
  }
  /** 終了予告を発行し、リスナーが取り消さなかったときだけ閉じる。 */
  close() {
    let prevented = false;
    for (const listener of this.closeListeners) {
      listener({
        /** いずれかのリスナーによる閉じ要求の取消を記録する。 */ preventDefault:
          () => {
            prevented = true;
          },
      });
    }
    if (!prevented) {
      this.finishClose();
    }
  }
  /** 準備完了をテスト側から通知するまで、一度限りのリスナーを保留する。 */
  once(_event: "ready-to-show", listener: () => void) {
    this.readyListeners.push(listener);
  }
  /** 準備完了通知を発行し、登録されたリスナーを一度だけ実行する。 */
  emitReady() {
    for (const listener of this.readyListeners.splice(0)) listener();
  }
  /** 取消可能な閉じ要求のリスナーを登録する。 */
  on(event: "close", listener: (event: SessionWindowCloseEvent) => void): void;
  /** 破棄後に呼ばれるリスナーを登録する。 */
  on(event: "closed", listener: () => void): void;
  /** 閉じ要求と閉じ完了のリスナーを分けて保持する。 */
  on(
    event: "close" | "closed",
    listener: ((event: SessionWindowCloseEvent) => void) | (() => void),
  ) {
    if (event === "close") {
      this.closeListeners.push(
        listener as (event: SessionWindowCloseEvent) => void,
      );
    } else {
      this.closedListeners.push(listener as () => void);
    }
  }

  /** 破棄の状態変更と完了通知を一回だけ実施する。 */
  private finishClose() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const listener of this.closedListeners.splice(0)) {
      listener();
    }
  }
}

/** 追跡可能なウィンドウ生成と保存処理を、実ブリッジの入出力に接続する。 */
function createBridge(input: {
  /** 開いているセッションの集合を保存し、完了を通知する。 */
  persist(sessionIds: readonly string[]): Promise<void>;
  created: Map<string, StubWindow[]>;
  /** 指定セッションの画面読込を必要なケースだけ遅延または失敗させる。 */
  load?(sessionId: string): Promise<void>;
}) {
  return new SessionWindowBridge<StubWindow>({
    /** 会話IDごとの生成回数を検査できるよう、窓を作るたびに記録する。 */
    createWindow(sessionId) {
      const window = new StubWindow();
      input.created.set(sessionId, [
        ...(input.created.get(sessionId) ?? []),
        window,
      ]);
      return window;
    },
    /** 画面読込の成功・失敗を、注入された会話単位の処理に委ねる。 */
    async loadChatEntry(_window, mode) {
      await input.load?.(mode.sessionId);
    },
    /** ブリッジ側の終了判定では保存済み会話の詳細を使わない。 */
    getSession: () => null,
    /** 実行中ターンによる終了制約を除き、ウィンドウ管理だけを検証する。 */
    isRunInFlight: () => false,
    /** 実行中ウィンドウの終了確認を外部ダイアログへ渡さない。 */
    confirmCloseWhileRunning: () => false,
    /** 通知先を接続せず、開いている窓の保存経路を直接観測する。 */
    broadcastOpenSessionWindowIds() {},
    persistOpenSessionWindowIds: input.persist,
  });
}

/** 起動時の復元候補と現在のウィンドウ集合が、障害・競合後にも区別されることを検証する。 */
describe("SessionWindowRestoreService", () => {
  // @test-value v2
  // kind = "contract"
  // claim = "初期読込失敗後の回復保存中に明示closeした対象は、先行保存成功でも候補へ復活せず、保存集合と復元対象が空へ収束する"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts; docs/features/session-window-restore.md#失敗時の扱い" }
  // fault = "回復保存開始後のcloseを古い保存成功で巻き戻し、diskから消えたWindowを同一instanceの復元操作で開き直す"
  // observable = "順序制御した保存先集合、serviceの候補・通知、復元結果とopen呼出し列"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore recovery save and explicit close race"
  // lifecycle = "permanent"
  // impact = "利用者が明示的に閉じたWindowがRestore Sessionsで意図せず再表示される"
  // distinction = "逐次保存の既存testや型検査では未知集合からの回復保存中に発生するcloseとの順序競合を検出できない"
  // @end-test-value
  /** 回復用の保存待ちに閉じた対象を古い保存結果で復活させず、復元候補も保存集合も空にする。 */
  it("回復保存の完了待ち中にcloseしたWindowを候補へ復活させない", async () => {
    let releaseFirstSave!: () => void;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    let firstSaveStarted!: () => void;
    const savingFirst = new Promise<void>((resolve) => {
      firstSaveStarted = resolve;
    });
    let saves = 0;
    let durable: readonly string[] = [];
    const notifications: string[][] = [];
    const opened: string[] = [];
    const service = new SessionWindowRestoreService({
      storage: {
        /** 初期集合が未知になるよう、読み込みを意図的に失敗させる。 */
        async loadSnapshot() {
          throw new Error("initial read failed");
        },
        /** 最初の保存だけを保留し、閉じた後の空集合の保存を途中に差し込めるようにする。 */
        async saveSnapshot(ids) {
          if (++saves === 1) {
            firstSaveStarted();
            await firstSaveGate;
          }
          durable = [...ids];
        },
      },
      /** 候補が復活した場合に、会話の欠落によって誤ったテスト成功にならないようにする。 */
      getSessionSummary: () => ({}),
      /** 実ウィンドウ一覧を使わず、保存と候補の更新順を単独で確認する。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 古い候補が残った場合に、再度監視へ戻そうとしたIDを記録する。 */
      async restoreMonitorSession(id) {
        opened.push(id);
      },
      /** 回復時に公開された候補一覧を変更ごとに記録する。 */
      onRestoreSetChanged(ids) {
        notifications.push([...ids]);
      },
    });
    await assert.rejects(service.getSnapshot(), /initial read failed/);
    const openingSave = service.saveSnapshot(["a"]);
    await savingFirst;
    const closingSave = service.saveSnapshot([]);
    await Promise.resolve();
    releaseFirstSave();
    await Promise.all([openingSave, closingSave]);
    assert.deepEqual(durable, []);
    assert.deepEqual(await service.getSnapshot(), []);
    assert.deepEqual(notifications, [[]]);
    assert.deepEqual(await service.restoreSnapshot(), {
      requestedSessionIds: [],
      openedSessionIds: [],
      failures: [],
    });
    assert.deepEqual(opened, []);
  });

  // @test-value v2
  // kind = "contract"
  // claim = "Restoreは新規Windowを作らず既存Windowに触れずにMonitor一覧へ復元し、必要な行からだけWindowを開ける"
  // oracle = { type = "contract", ref = "docs/features/session-window-restore.md#復元操作" }
  // fault = "Restoreで最小化Windowや会話読込を作るか、既存Windowを最小化するか、Monitor一覧や保存集合から復元対象を落とす"
  // observable = "Window生成数・loadChatEntry回数・既存Windowの表示操作列・Monitor一覧・保存集合・個別open結果"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore monitor-only bridge integration"
  // lifecycle = "permanent"
  // distinction = "Bridge単体ではRestoreのWindow非生成・既存Window維持・通知・保存service接続と個別open後の重複排除を検出できない"
  // @end-test-value
  /** 新規対象はWindowを作らず監視一覧へ復元し、既存Windowを保ったまま必要な行からだけWindowを開けることを確かめる。 */
  it("RestoreはWindowを作らずMonitorへ復元し、既存Windowを保って必要な行からだけ開ける", async () => {
    const created = new Map<string, StubWindow[]>();
    const loaded: string[] = [];
    const writes: Promise<void>[] = [];
    const restoredNotifications: string[][] = [];
    let saved: readonly string[] = [];
    let bridge!: SessionWindowBridge<StubWindow>;
    const service = new SessionWindowRestoreService({
      storage: {
        /** すでに開く対象と、監視一覧へ戻す二件を同じ候補に含める。 */
        async loadSnapshot() {
          return ["existing", "a", "b"];
        },
        /** ブリッジ経由の保存が最後に渡した集合を保持する。 */
        async saveSnapshot(ids) {
          saved = [...ids];
        },
      },
      /** 全候補の要約が存在する条件で、ウィンドウ非生成と監視復元を比較する。 */
      getSessionSummary: () => ({}),
      /** 復元側がすでに開いた窓を判定できるよう、実ブリッジの状態を返す。 */
      getSessionWindowRestoreStates: () =>
        bridge.getSessionWindowRestoreStates(),
      /** ウィンドウを作らず実ブリッジの監視保持へ復元する。 */
      restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
      /** 監視一覧への復元通知に新規対象だけが含まれるかを記録する。 */
      onMonitorSessionsRestored: (ids) => {
        restoredNotifications.push([...ids]);
      },
    });
    bridge = createBridge({
      created,
      /** 画面読込が発生した Session だけを記録し、復元時に呼ばれないことを確かめる。 */
      async load(sessionId) {
        loaded.push(sessionId);
      },
      /** 通常表示と復元が通った同じ保存の完了を、テストから待機できるよう記録する。 */
      persist(ids) {
        const write = service.saveSnapshot(ids);
        writes.push(write);
        return write;
      },
    });
    const existing = await bridge.openSessionWindow("existing");
    existing.emitReady();
    assert.deepEqual(await service.restoreSnapshot(), {
      requestedSessionIds: ["a", "b"],
      openedSessionIds: ["a", "b"],
      failures: [],
    });
    assert.equal(created.get("a"), undefined);
    assert.equal(created.get("b"), undefined);
    assert.deepEqual(loaded, ["existing"]);
    assert.deepEqual(existing.presentationOperations, ["show", "focus"]);
    assert.deepEqual(bridge.listOpenSessionWindowIds(), ["existing"]);
    assert.deepEqual(bridge.listMonitorSessionIds(), ["existing", "a", "b"]);
    assert.deepEqual(restoredNotifications, [["a", "b"]]);
    await Promise.all(writes);
    assert.deepEqual(new Set(saved), new Set(["existing", "a", "b"]));

    const openedA = await bridge.openSessionWindow("a");
    openedA.emitReady();
    assert.equal(created.get("a")?.length, 1);
    assert.equal(created.get("b"), undefined);
    assert.deepEqual(openedA.presentationOperations, ["show", "focus"]);
    assert.deepEqual(bridge.listOpenSessionWindowIds(), ["existing", "a"]);
    assert.deepEqual(bridge.listMonitorSessionIds(), ["existing", "a", "b"]);
  });

  // @test-value v2
  // kind = "contract"
  // claim = "初期snapshot読込失敗と保存失敗を報告し、Bridgeの後続保存成功から同じserviceの取得・復元と通知を回復する"
  // oracle = { type = "contract", ref = "docs/features/session-window-restore.md#失敗時の扱い" }
  // fault = "未知の集合を空の成功にするか、正常保存後も初期rejectを再利用するか、既存Windowを二重生成する"
  // observable = "取得・保存のreject、回復通知、同一instanceの候補と復元結果、実snapshotと生成Window数"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore recovery"
  // lifecycle = "permanent"
  // impact = "一時的な保存先障害で復元機能が再起動まで利用できなくなる"
  // distinction = "通常load成功やstorage単体の検証ではBridgeの保存成功後も残るserviceの失敗状態を検出できない"
  // @end-test-value
  /** 不正JSONと保存エラーから通常の窓保存で回復し、同じサービスで候補が読めて窓が重複しないことを確認する。 */
  it("不正JSONと保存失敗の後、通常Window保存で同一instanceの取得・復元を回復する", async () => {
    const root = await mkdtemp(join(tmpdir(), "withmate-restore-recovery-"));
    const writes: Promise<void>[] = [];
    try {
      await writeFile(
        join(root, "session-window-restore-set.json"),
        "invalid JSON",
        "utf8",
      );
      const storage = new SessionWindowRestoreStorage(root);
      const notifications: string[][] = [];
      let failSave = true;
      let bridge!: SessionWindowBridge<StubWindow>;
      const service = new SessionWindowRestoreService({
        storage: {
          /** 不正な内容も含め、一時領域にある実ストレージから読み込む。 */
          loadSnapshot: () => storage.loadSnapshot(),
          /** 障害中の書込だけを失敗させ、以後は実ファイルへの書込を再開する。 */
          async saveSnapshot(sessionIds) {
            if (failSave) throw new Error("save failed");
            await storage.saveSnapshot(sessionIds);
          },
        },
        /** 候補の復元に必要なセッション要約がすべて存在する状態にする。 */
        getSessionSummary: () => ({}),
        /** 起動済み対象を二重復元しないよう、実ブリッジの管理状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** サービスが選んだ復元対象を実ブリッジの監視保持へ戻す。 */
        restoreMonitorSession: (sessionId) =>
          bridge.restoreMonitorSession(sessionId),
        /** 候補を取得できなかった時には通知せず、回復した時の集合を観測する。 */
        onRestoreSetChanged: (sessionIds) => {
          notifications.push([...sessionIds]);
        },
      });
      const created = new Map<string, StubWindow[]>();
      bridge = createBridge({
        created,
        /** 実際の窓一覧の変更をサービスの保存経路に戻し、成功と失敗を待機対象にする。 */
        persist: (sessionIds) => {
          const write = service.saveSnapshot(sessionIds);
          writes.push(write);
          return write;
        },
      });
      await assert.rejects(service.getSnapshot(), SyntaxError);
      assert.deepEqual(notifications, []);
      await bridge.openSessionWindow("a");
      await assert.rejects(writes[0], /save failed/);
      await assert.rejects(service.getSnapshot(), SyntaxError);
      failSave = false;
      await bridge.openSessionWindow("b");
      await writes[1];
      assert.deepEqual(await storage.loadSnapshot(), ["a", "b"]);
      assert.deepEqual(await service.getSnapshot(), ["a", "b"]);
      assert.deepEqual(notifications, [["a", "b"]]);
      assert.deepEqual(await service.restoreSnapshot(), {
        requestedSessionIds: [],
        openedSessionIds: [],
        failures: [],
      });
      assert.equal(created.get("a")?.length, 1);
      assert.equal(created.get("b")?.length, 1);
      bridge.closeSessionWindow("a");
      await Promise.allSettled(writes);
      assert.deepEqual(await storage.loadSnapshot(), ["b"]);
    } finally {
      await Promise.allSettled(writes);
      await rm(root, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "一時読込障害後の明示再取得で同一serviceが回復し、並行する通常保存は読み直せた未処理候補を保持する"
  // oracle = { type = "contract", ref = "docs/features/session-window-restore.md#失敗時の扱い" }
  // fault = "初期失敗を固定するか無操作で再試行するか、再取得と保存の競合で未処理候補を上書きする"
  // observable = "取得errorと取得回数、再取得結果・通知、保存先のID集合"
  // observation_boundary = "component-behavior"
  // scope = "session-window-restore recovery"
  // lifecycle = "permanent"
  // @end-test-value
  /** 一時読込障害の後は明示再取得で回復し、並行した現在集合の保存にも読み直した候補を残す。 */
  it("次の取得で一時読込障害から回復し、並行保存でも未処理集合を残す", async () => {
    let loads = 0;
    let finishLoad!: (sessionIds: string[]) => void;
    const recovered = new Promise<string[]>((resolve) => {
      finishLoad = resolve;
    });
    let durable: readonly string[] = [];
    const notifications: string[][] = [];
    const service = new SessionWindowRestoreService({
      storage: {
        /** 最初だけ読み込みに失敗させ、再取得の結果は並行保存を開始するまで保留する。 */
        async loadSnapshot() {
          if (++loads === 1) throw new Error("temporarily unavailable");
          return recovered;
        },
        /** 再読結果と現在の窓が合成されて保存されるかを観測する。 */
        async saveSnapshot(sessionIds) {
          durable = [...sessionIds];
        },
      },
      /** 読込回復と保存を試すため、候補の保存済み要約は存在するものとする。 */
      getSessionSummary: () => ({}),
      /** 開いている窓による候補消費を発生させない。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 候補取得と保存だけの検証なので、監視一覧への復元には副作用を持たせない。 */
      restoreMonitorSession: () => undefined,
      /** 再取得に合流した複数の要求が、同じ候補を余分に通知しないかを記録する。 */
      onRestoreSetChanged: (sessionIds) => {
        notifications.push([...sessionIds]);
      },
    });
    await assert.rejects(service.getSnapshot(), /temporarily unavailable/);
    assert.equal(loads, 1);
    const retry = service.getSnapshot();
    const joined = service.getSnapshot();
    const saving = service.saveSnapshot(["current"]);
    finishLoad(["pending"]);
    assert.deepEqual(await retry, ["pending"]);
    assert.deepEqual(await joined, ["pending"]);
    await saving;
    assert.equal(loads, 2);
    assert.deepEqual(notifications, [["pending"]]);
    assert.deepEqual(durable, ["pending", "current"]);
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "復元途中の確定Window保存は未処理・失敗対象を永続化し、明示closeを巻き戻さず再試行後は現在集合へ収束する"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "先行Window保存で未処理対象を失うか、明示closeした対象を再生成するか、再試行成功後も閉じたWindowを保存する"
  // observable = "実storageから再生成したserviceの候補、復元結果、生成Window数、close後の保存集合"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore"
  // lifecycle = "permanent"
  // impact = "途中終了で利用者のWindow復元意図が失われる"
  // distinction = "型検査やservice単独のmockではBridgeのload成功時保存と実ファイルの合成結果を確認できない"
  // @end-test-value
  /** 実ファイルに復元途中の候補を保ち、手動で閉じた窓を復活させず、再試行後は現在集合へ収束させる。 */
  it("復元途中の実snapshotを再読でき、手動close・失敗再試行を現在Window集合へ反映する", async () => {
    const root = await mkdtemp(join(tmpdir(), "withmate-restore-pending-"));
    const writes: Promise<void>[] = [];
    let releaseB!: () => void;
    const waitingB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    let reachedB!: () => void;
    const atB = new Promise<void>((resolve) => {
      reachedB = resolve;
    });
    try {
      const storage = new SessionWindowRestoreStorage(root);
      await storage.saveSnapshot(["a", "b", "c", "failed"]);
      let bridge!: SessionWindowBridge<StubWindow>;
      let failOpen = true;
      const created = new Map<string, StubWindow[]>();
      const service = new SessionWindowRestoreService({
        storage,
        /** 二番目の候補の要約確認を保留し、復元途中の実スナップショットを読み直せるようにする。 */
        getSessionSummary: async (sessionId) => {
          if (sessionId === "b") {
            reachedB();
            await waitingB;
          }
          return { id: sessionId };
        },
        /** 手動で開いた窓も、実ブリッジの復元用状態に含める。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** 指定候補だけを最初の復元では失敗させ、後の再試行で実ブリッジへ復元する。 */
        restoreMonitorSession: (sessionId) => {
          if (sessionId === "failed" && failOpen)
            throw new Error("restore failed");
          bridge.restoreMonitorSession(sessionId);
        },
      });
      bridge = createBridge({
        created,
        /** 復元中に発生した書込の完了を、再起動相当の再読前に待てるようにする。 */
        persist: (sessionIds) => {
          const write = service.saveSnapshot(sessionIds);
          writes.push(write);
          return write;
        },
      });
      const restoring = service.restoreSnapshot();
      await atB;
      assert.equal(writes.length, 1);
      await Promise.all(writes);
      const restarted = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root),
        /** 再生成した観測側のサービスでは、候補IDを有効とみなす。 */
        getSessionSummary: () => ({}),
        /** 再生成したサービスには既存窓がない前提で、ディスクの候補を検査する。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 再生成したサービスは候補の再読専用で、監視一覧を更新しない。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(
        new Set(await restarted.getSnapshot()),
        new Set(["a", "b", "c", "failed"]),
      );

      await bridge.openSessionWindow("c");
      bridge.closeSessionWindow("c");
      // Close の保存完了を待たずに要約を解放しても、既知候補から即座に除外されているため c は復活しない。
      releaseB();
      assert.deepEqual(await restoring, {
        requestedSessionIds: ["a", "b", "failed"],
        openedSessionIds: ["a", "b"],
        failures: [{ sessionId: "failed", reason: "open-failed" }],
      });
      await Promise.all(writes);
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["a", "b", "failed"]),
      );
      assert.equal(created.get("a"), undefined);
      assert.equal(created.get("b"), undefined);
      assert.equal(created.get("c")?.length, 1);
      failOpen = false;
      assert.deepEqual((await service.restoreSnapshot()).openedSessionIds, [
        "failed",
      ]);
      assert.deepEqual(await service.getSnapshot(), []);
      assert.equal(await bridge.closeSessionFromMonitor("a"), "hidden");
      await Promise.all(writes);
      assert.deepEqual(await storage.loadSnapshot(), ["b", "failed"]);
    } finally {
      releaseB();
      await Promise.allSettled(writes);
      await rm(root, { recursive: true, force: true });
    }
  });
  // @test-value v2
  // kind = "invariant"
  // claim = "WindowなしでMonitorへ復元したSessionは再終了後も次回候補に残り、明示Closeと全件Closeは履歴を消さず候補から除外する"
  // oracle = { type = "contract", ref = "docs/features/session-window-restore.md#復元操作; AppLifecycleService#handleBeforeQuit" }
  // fault = "Window未生成の復元Sessionを再終了で失うか、Monitor Close後も候補へ残すか、全件Close後に空集合へ収束しない"
  // observable = "生成Window数・Monitor一覧・再終了後の実JSON・次起動の候補・履歴の保持"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore monitor-only quit and close lifecycle"
  // lifecycle = "permanent"
  // @end-test-value
  /** 再起動後にWindowを作らずMonitorへ復元し、再終了での候補維持・明示Closeの除外・全件Closeを実ファイルとQuit経由で確認する。 */
  it("Monitorのみ復元から再終了で次回候補を維持し、明示Closeと全件Closeで候補から除外する", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "withmate-session-window-restore-"),
    );
    const pendingWrites: Promise<void>[] = [];
    const savedHistory = new Set(["session-a", "session-b"]);
    /** 実行なし・通知なしの単純な終了用スタブ。 */
    const idle = () => false;
    /** テスト対象外の終了フックを無操作にする。 */
    const noAction = () => {};
    /** 実アプリ終了を伴わない起動・読込スタブ。 */
    const noopAsync = async () => {};
    try {
      const firstStorage = new SessionWindowRestoreStorage(root);
      const firstService = new SessionWindowRestoreService({
        storage: firstStorage,
        /** 初回は窓一覧の保存のみ行い、復元操作は呼ばない。 */
        getSessionSummary: (id) => (savedHistory.has(id) ? { id } : null),
        /** 初回起動時は既存ウィンドウがない状態から始める。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 初回は手動オープンだけで候補を作るため復元経路は使わない。 */
        restoreMonitorSession: () => undefined,
      });
      const firstCreated = new Map<string, StubWindow[]>();
      const firstBridge = createBridge({
        /** 起動中の通常操作で保存された集合を、再生成前に待機できるようにする。 */
        persist: (sessionIds) => {
          const write = firstService.saveSnapshot(sessionIds);
          pendingWrites.push(write);
          return write;
        },
        created: firstCreated,
      });

      await firstBridge.openSessionWindow("session-a");
      await firstBridge.openSessionWindow("session-b");
      await firstBridge.openSessionWindow("session-a");
      await Promise.all(pendingWrites);
      assert.deepEqual(await firstStorage.loadSnapshot(), [
        "session-a",
        "session-b",
      ]);

      // 2回目の起動: RestoreしてWindowを開かずに再終了しても両方が次回候補に残る。
      const secondCreated = new Map<string, StubWindow[]>();
      let secondBridge!: SessionWindowBridge<StubWindow>;
      const secondService = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root),
        /** 履歴に残っている対象だけを復元可能として返す。 */
        getSessionSummary: (id) => (savedHistory.has(id) ? { id } : null),
        /** 再生成後の重複判定には、新しいブリッジの管理状態を使う。 */
        getSessionWindowRestoreStates: () =>
          secondBridge.getSessionWindowRestoreStates(),
        /** Windowを作らず監視一覧へ復元する。 */
        restoreMonitorSession: (sessionId) =>
          secondBridge.restoreMonitorSession(sessionId),
      });
      secondBridge = createBridge({
        /** 復元と終了時の保存を同じファイルへ直列化する。 */
        persist: (sessionIds) => {
          const write = secondService.saveSnapshot(sessionIds);
          pendingWrites.push(write);
          return write;
        },
        created: secondCreated,
      });
      const secondLifecycle = new AppLifecycleService({
        hasInFlightSessionRuns: idle,
        getAllowQuitWithInFlightRuns: idle,
        setAllowQuitWithInFlightRuns: noAction,
        createHomeWindow: noopAsync,
        /** 再終了で開いている窓だけを閉じる。 */
        quitApp() {
          for (const window of secondBridge.listWindows()) window.close();
        },
        shouldQuitWhenAllWindowsClosed: idle,
        confirmQuitWhileRunning: idle,
        /** 下書き保存経路を通して終了処理を進める。 */
        flushSessionWindowDrafts: () => secondBridge.flushSessionWindowDrafts(),
        /** 終了時の最終スナップショット保存を待機する。 */
        prepareSessionWindowSnapshotForQuit: () =>
          secondBridge.prepareSnapshotForQuit(),
        closePersistentStores: noAction,
      });

      const restoreResult = await secondService.restoreSnapshot();
      assert.deepEqual(restoreResult, {
        requestedSessionIds: ["session-a", "session-b"],
        openedSessionIds: ["session-a", "session-b"],
        failures: [],
      });
      assert.equal(secondCreated.size, 0);
      assert.deepEqual(secondBridge.listOpenSessionWindowIds(), []);
      assert.deepEqual(secondBridge.listMonitorSessionIds(), [
        "session-a",
        "session-b",
      ]);
      assert.deepEqual(await secondService.getSnapshot(), []);

      await secondLifecycle.handleBeforeQuit({ preventDefault: noAction });
      await Promise.all(pendingWrites);
      assert.deepEqual(
        await new SessionWindowRestoreStorage(root).loadSnapshot(),
        ["session-a", "session-b"],
      );

      // 3回目の起動: 復元後に明示Closeした対象は履歴を残したまま候補から外れ、全件Closeで空になる。
      const thirdCreated = new Map<string, StubWindow[]>();
      let thirdBridge!: SessionWindowBridge<StubWindow>;
      const thirdService = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root),
        /** 履歴は明示Closeで削除されない前提を共有する。 */
        getSessionSummary: (id) => (savedHistory.has(id) ? { id } : null),
        /** 3回目のブリッジ状態を参照する。 */
        getSessionWindowRestoreStates: () =>
          thirdBridge.getSessionWindowRestoreStates(),
        /** 3回目の復元もWindowを作らず監視一覧へ戻す。 */
        restoreMonitorSession: (sessionId) =>
          thirdBridge.restoreMonitorSession(sessionId),
      });
      thirdBridge = createBridge({
        /** Closeごとの保存を実ファイルへ反映する。 */
        persist: (sessionIds) => {
          const write = thirdService.saveSnapshot(sessionIds);
          pendingWrites.push(write);
          return write;
        },
        created: thirdCreated,
      });
      assert.deepEqual(await thirdService.getSnapshot(), [
        "session-a",
        "session-b",
      ]);
      await thirdService.restoreSnapshot();
      assert.equal(thirdCreated.size, 0);

      assert.equal(
        await thirdBridge.closeSessionFromMonitor("session-a"),
        "hidden",
      );
      await Promise.all(pendingWrites);
      assert.equal(savedHistory.has("session-a"), true);
      assert.deepEqual(thirdBridge.listMonitorSessionIds(), ["session-b"]);
      assert.deepEqual(
        await new SessionWindowRestoreStorage(root).loadSnapshot(),
        ["session-b"],
      );

      assert.equal(
        await thirdBridge.closeSessionFromMonitor("session-b"),
        "hidden",
      );
      await Promise.all(pendingWrites);
      assert.deepEqual(thirdBridge.listMonitorSessionIds(), []);
      assert.deepEqual(
        await new SessionWindowRestoreStorage(root).loadSnapshot(),
        [],
      );
      assert.equal(savedHistory.has("session-b"), true);
    } finally {
      await Promise.allSettled(pendingWrites);
      await rm(root, { recursive: true, force: true });
    }
  });

  /** 欠落、要約の読込エラー、復元エラーを対象別に報告し、欠落候補だけを除去して残りを復元する。 */
  it("missing・読込不能・復元失敗を対象別にskipし、missingを除去して残りを復元する", async () => {
    const restored: string[] = [];
    let savedSnapshot: string[] | null = null;
    const service = new SessionWindowRestoreService({
      storage: {
        /** 段階別の失敗と正常完了を一回の復元で確認できる候補列を返す。 */
        async loadSnapshot() {
          return ["missing", "unreadable", "open-failed", "valid"];
        },
        /** 消失候補の整理時に保存されたスナップショットを記録する。 */
        async saveSnapshot(ids) {
          savedSnapshot = [...ids];
        },
      },
      /** 候補IDに応じて欠落・読込失敗・正常な要約を区別する。 */
      getSessionSummary(sessionId) {
        if (sessionId === "missing") {
          return null;
        }
        if (sessionId === "unreadable") {
          throw new Error("read failed");
        }
        return { id: sessionId };
      },
      /** 候補がすでに監視済みであることによる除外を発生させない。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 復元段階でだけ失敗するIDを用意し、正常に復元できた対象を記録する。 */
      restoreMonitorSession(sessionId) {
        if (sessionId === "open-failed") {
          throw new Error("restore failed");
        }
        restored.push(sessionId);
      },
    });

    const result = await service.restoreSnapshot();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(restored, ["valid"]);
    assert.deepEqual(result.failures, [
      { sessionId: "missing", reason: "missing" },
      { sessionId: "unreadable", reason: "unreadable" },
      { sessionId: "open-failed", reason: "open-failed" },
    ]);
    assert.deepEqual(result.openedSessionIds, ["valid"]);
    assert.deepEqual(await service.getSnapshot(), [
      "unreadable",
      "open-failed",
    ]);
    assert.deepEqual(savedSnapshot, ["unreadable", "open-failed"]);
  });

  /** 重複項目を初出順のまま除いてから上限を適用し、保存して読み直せることを確認する。 */
  it("snapshot保存時にopen順のduplicateを除去し、100件へ制限する", async () => {
    const root = await mkdtemp(
      join(tmpdir(), "withmate-session-window-limit-"),
    );
    try {
      const storage = new SessionWindowRestoreStorage(root);
      const sessionIds = [
        "session-0",
        "session-0",
        ...Array.from(
          { length: SESSION_WINDOW_RESTORE_SET_MAX + 5 },
          (_, index) => `session-${index + 1}`,
        ),
      ];

      await storage.saveSnapshot(sessionIds);
      const saved = await storage.loadSnapshot();

      assert.equal(saved.length, SESSION_WINDOW_RESTORE_SET_MAX);
      assert.deepEqual(saved.slice(0, 3), [
        "session-0",
        "session-1",
        "session-2",
      ]);
      assert.equal(saved.at(-1), "session-99");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "起動時復元集合を現在集合で上書きせず、現在集合の任意保存が未完了でも読み込んだ候補を復元できる"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "初期load前の保存で候補を失うか、現在集合の保存待ちを復元操作へ伝播させる"
  // observable = "保存未完了中の復元結果と、保存へ渡された現在集合"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore"
  // lifecycle = "permanent"
  // @end-test-value
  /** 起動時に保存されていた候補を先に読み、現在集合の書込完了が復元を止めないことを確認する。 */
  it("起動時復元集合は先に読み込み、現在集合の保存を待たず復元できる", async () => {
    const initialSnapshotControl = {
      resolve: undefined as ((sessionIds: string[]) => void) | undefined,
    };
    let finishSave!: () => void;
    const saving = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const durableSnapshots: string[][] = [];
    const opened: string[] = [];
    const service = new SessionWindowRestoreService({
      storage: {
        /** 読み込む候補をテストから渡すまで、起動時の取得結果を保留する。 */
        loadSnapshot: () =>
          new Promise<string[]>((resolve) => {
            initialSnapshotControl.resolve = resolve;
          }),
        /** 合成して保存する集合を先に記録し、書込の完了通知だけを保留する。 */
        async saveSnapshot(sessionIds) {
          durableSnapshots.push([...sessionIds]);
          await saving;
        },
      },
      /** 起動時に読み込んだ候補がすべて復元可能な要約に対応する。 */
      getSessionSummary: (sessionId) => ({ id: sessionId }),
      /** 初期状態ではすでに監視中の対象を持たず、候補をそのまま復元へ進める。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 書込未完了の間に監視一覧へ復元したIDを記録する。 */
      restoreMonitorSession(sessionId) {
        opened.push(sessionId);
      },
    });

    const saveCurrentSnapshot = service.saveSnapshot(["session-c"]);
    await Promise.resolve();
    assert.deepEqual(durableSnapshots, []);

    assert.ok(initialSnapshotControl.resolve);
    initialSnapshotControl.resolve(["session-a", "session-b"]);
    let restored = false;
    const restoring = service.restoreSnapshot().then((result) => {
      restored = true;
      return result;
    });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(restored, true);
      assert.deepEqual(durableSnapshots, [
        ["session-a", "session-b", "session-c"],
      ]);
      assert.deepEqual((await restoring).requestedSessionIds, [
        "session-a",
        "session-b",
      ]);
      assert.deepEqual(opened, ["session-a", "session-b"]);
    } finally {
      finishSave();
      await saveCurrentSnapshot;
      await restoring;
    }
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "保存失敗後も取得済み未処理候補を保持し、後続保存は現在open集合と未処理集合を保存できる"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "保存失敗が後続保存を拒否するか、未処理候補を失う"
  // observable = "保存結果、storageへ保存された集合、serviceから取得した候補"
  // observation_boundary = "component-behavior"
  // scope = "session-window-restore"
  // lifecycle = "permanent"
  // @end-test-value
  /** 保存に失敗しても既知の未処理候補を保ち、次の成功時に現在集合と一緒に保存できることを確かめる。 */
  it("保存失敗をsettleして復元集合のreadと後続保存を維持する", async () => {
    let shouldFailSave = true;
    let durableSnapshot = ["session-a", "session-b"];
    const service = new SessionWindowRestoreService({
      storage: {
        /** 読み込まれる初期候補を、書込用配列の参照から分離して返す。 */
        async loadSnapshot() {
          return [...durableSnapshot];
        },
        /** 障害が有効な間だけ失敗し、その後は渡された一覧で保存内容を更新する。 */
        async saveSnapshot(sessionIds) {
          if (shouldFailSave) {
            throw new Error("save failed");
          }
          durableSnapshot = [...sessionIds];
        },
      },
      /** 初期候補を失敗なしで照会できる前提で保存の失敗を切り分ける。 */
      getSessionSummary: () => ({}),
      /** 保存中に別ウィンドウの状態で候補を除外しないようにする。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 取得と再保存だけを試すため、監視復元には副作用を持たせない。 */
      restoreMonitorSession: () => undefined,
    });

    await assert.rejects(service.saveSnapshot(["session-c"]), /save failed/);
    assert.deepEqual(await service.getSnapshot(), ["session-a", "session-b"]);

    shouldFailSave = false;
    await service.saveSnapshot(["session-d"]);
    assert.deepEqual(durableSnapshot, ["session-a", "session-b", "session-d"]);
    assert.deepEqual(await service.getSnapshot(), ["session-a", "session-b"]);
  });

  /** 復元後の候補変更通知が失敗しても、正常に開いた結果と消費後の候補集合は維持する。 */
  it("復元後通知の失敗で復元結果と未復元集合を失敗させない", async () => {
    const service = new SessionWindowRestoreService({
      storage: {
        /** 通知の失敗を確認するため、一件の未復元候補を供給する。 */
        async loadSnapshot() {
          return ["session-a"];
        },
        /** 通知の失敗とは独立に、ストレージ側は保存を拒まない。 */
        async saveSnapshot() {},
      },
      /** 候補取得の成功条件を満たし、通知経路の失敗に焦点を当てる。 */
      getSessionSummary: () => ({}),
      /** 候補を未監視とし、復元操作を実行させる。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 監視一覧への復元は成功させ、後の通知でのみ失敗を注入する。 */
      restoreMonitorSession: () => undefined,
      /** 監視一覧の更新通知で例外が起きても結果へ波及しないことを確かめる。 */
      onMonitorSessionsRestored() {
        throw new Error("monitor broadcast failed");
      },
      /** 復元が終わった後の通知だけを例外にして、結果への波及を検査する。 */
      onRestoreSetChanged() {
        throw new Error("broadcast failed");
      },
    });

    const result = await service.restoreSnapshot();

    assert.deepEqual(result.openedSessionIds, ["session-a"]);
    assert.deepEqual(await service.getSnapshot(), []);
  });

  /** 既に開いた窓や監視保持済みの候補は再復元せず消費し、未監視の候補だけを復元結果へ含める。 */
  it("すでにopenまたは監視済みのSessionを消費し、未監視のSessionだけを復元結果へ含める", async () => {
    const opened: string[] = [];
    const restoreSetChanges: string[][] = [];
    const service = new SessionWindowRestoreService({
      storage: {
        /** 既に開いた対象、監視保持だけの対象、新規復元対象を初期保存集合に含める。 */
        async loadSnapshot() {
          return ["session-a", "session-m", "session-b"];
        },
        /** 結果と候補通知のみを確認するため、永続化は実行しない。 */
        async saveSnapshot() {},
      },
      /** 候補IDを読み込み可能な要約として返す。 */
      getSessionSummary: (sessionId) => ({ id: sessionId }),
      /** 既開ウィンドウと監視保持のみの状態を報告する。 */
      getSessionWindowRestoreStates: () =>
        new Map([
          ["session-a", { kind: "settled-open" as const }],
          ["session-m", { kind: "monitor-only" as const }],
        ]),
      /** 復元が実際に監視一覧へ追加しようとした対象だけを回収する。 */
      restoreMonitorSession(sessionId) {
        opened.push(sessionId);
      },
      /** 消費と復元後の候補が空になったことを通知の内容で調べる。 */
      onRestoreSetChanged(sessionIds) {
        restoreSetChanges.push([...sessionIds]);
      },
    });

    const result = await service.restoreSnapshot();

    assert.deepEqual(result, {
      requestedSessionIds: ["session-b"],
      openedSessionIds: ["session-b"],
      failures: [],
    });
    assert.deepEqual(opened, ["session-b"]);
    assert.deepEqual(restoreSetChanges, [[]]);
    assert.deepEqual(await service.getSnapshot(), []);
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "手動open中の対象があってもRestoreはWindowを二重生成せず監視一覧へ保持し、手動load失敗後もMonitorへ残す"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "手動open中の対象に対して二重Windowを作るか、手動load失敗時にMonitor一覧から対象を失う"
  // observable = "生成Window数・Monitor一覧・復元結果・通常close後の保存集合"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore opening-window coexistence"
  // lifecycle = "permanent"
  // @end-test-value
  /** 手動で開きかけた窓の成否によらずRestoreはWindowを二重生成せず監視一覧へ保持し、手動失敗後も対象を失わない。 */
  it("手動open中の対象へWindowを二重生成せずMonitorへ保持し、手動load失敗後も監視へ残す", async () => {
    const rejectSessionAControl = {
      reject: undefined as ((error: Error) => void) | undefined,
    };
    const created = new Map<string, StubWindow[]>();
    const restoreSetChanges: string[][] = [];
    let bridge!: SessionWindowBridge<StubWindow>;
    const service = new SessionWindowRestoreService({
      storage: {
        /** 手動オープン中の候補と未オープン候補を同じ復元集合に含める。 */
        async loadSnapshot() {
          return ["session-b", "session-a"];
        },
        /** 監視状態と候補消費の検証に絞り、実ファイルには書かない。 */
        async saveSnapshot() {},
      },
      /** 両候補とも保存済み要約が存在する状態にする。 */
      getSessionSummary: (sessionId) => ({ id: sessionId }),
      /** 手動オープンの進行状態を、復元側へ共有する。 */
      getSessionWindowRestoreStates: () =>
        bridge.getSessionWindowRestoreStates(),
      /** Windowを作らず実ブリッジの監視一覧へ復元する。 */
      restoreMonitorSession: (sessionId) =>
        bridge.restoreMonitorSession(sessionId),
      /** 復元後の候補一覧が空に収束することを記録する。 */
      onRestoreSetChanged(sessionIds) {
        restoreSetChanges.push([...sessionIds]);
      },
    });
    bridge = new SessionWindowBridge({
      /** 手動と復元が同じIDで窓を重複生成していないかを追跡する。 */
      createWindow(sessionId) {
        const window = new StubWindow();
        created.set(sessionId, [...(created.get(sessionId) ?? []), window]);
        return window;
      },
      /** 手動オープン側の画面読込をテストから失敗させ、監視保持への影響を確認する。 */
      loadChatEntry(_window, mode) {
        if (mode.sessionId === "session-a") {
          return new Promise<void>((_resolve, reject) => {
            rejectSessionAControl.reject = reject;
          });
        }
        return Promise.resolve();
      },
      /** ブリッジ内の終了処理には会話詳細を渡さない。 */
      getSession: () => null,
      /** 実行中ターンを扱わず、ロードの競合を切り分ける。 */
      isRunInFlight: () => false,
      /** 終了確認のダイアログを接続しない。 */
      confirmCloseWhileRunning: () => false,
      /** 窓一覧通知に外部リスナーを接続せず、復元候補の変更だけを観測する。 */
      broadcastOpenSessionWindowIds() {},
      /** ブリッジの監視・窓変更を同じ復元サービスへ保存させる。 */
      persistOpenSessionWindowIds: (sessionIds) =>
        service.saveSnapshot(sessionIds),
    });

    const manualOpen = bridge.openSessionWindow("session-a");
    const result = await service.restoreSnapshot();
    assert.deepEqual(result, {
      requestedSessionIds: ["session-b", "session-a"],
      openedSessionIds: ["session-b", "session-a"],
      failures: [],
    });
    assert.equal(created.get("session-a")?.length, 1);
    assert.equal(created.get("session-b"), undefined);
    assert.deepEqual(
      new Set(bridge.listMonitorSessionIds()),
      new Set(["session-a", "session-b"]),
    );

    assert.ok(rejectSessionAControl.reject);
    rejectSessionAControl.reject(new Error("load failed"));
    await assert.rejects(manualOpen, /load failed/);
    assert.deepEqual(bridge.listOpenSessionWindowIds(), []);
    assert.deepEqual(
      new Set(bridge.listMonitorSessionIds()),
      new Set(["session-a", "session-b"]),
    );
    assert.deepEqual(await service.getSnapshot(), []);
    assert.deepEqual(restoreSetChanges, [[]]);
  });

  /** 手動open中の対象が読込成功したあとに通常Closeすると、監視一覧と次回候補の両方から外れる。 */
  it("手動open中の対象が読込成功した後の通常closeでMonitorと保存集合から除外する", async () => {
    const sessionAControl = { resolve: undefined as (() => void) | undefined };
    const created = new Map<string, StubWindow[]>();
    const writes: Promise<void>[] = [];
    let saved: readonly string[] = [];
    let bridge!: SessionWindowBridge<StubWindow>;
    const service = new SessionWindowRestoreService({
      storage: {
        /** 手動オープン中の対象と未オープン候補を返す。 */
        async loadSnapshot() {
          return ["session-a", "session-b"];
        },
        /** 最後に保存された候補一覧を記録する。 */
        async saveSnapshot(ids) {
          saved = [...ids];
        },
      },
      /** 両候補の要約が存在する状態を作る。 */
      getSessionSummary: (sessionId) => ({ id: sessionId }),
      /** 手動オープンの進行状態を復元側へ渡す。 */
      getSessionWindowRestoreStates: () =>
        bridge.getSessionWindowRestoreStates(),
      /** Windowを作らず実ブリッジの監視一覧へ復元する。 */
      restoreMonitorSession: (sessionId) =>
        bridge.restoreMonitorSession(sessionId),
    });
    bridge = new SessionWindowBridge({
      /** 対象ごとの窓が重複生成されないことを生成履歴で検証する。 */
      createWindow(sessionId) {
        const window = new StubWindow();
        created.set(sessionId, [...(created.get(sessionId) ?? []), window]);
        return window;
      },
      /** 手動で開く対象の読込を復元完了後まで保留する。 */
      loadChatEntry(_window, mode) {
        if (mode.sessionId === "session-a") {
          return new Promise<void>((resolve) => {
            sessionAControl.resolve = resolve;
          });
        }
        return Promise.resolve();
      },
      /** 終了用の会話詳細は、この窓スタブでは必要としない。 */
      getSession: () => null,
      /** 会話の実行状態には依存せず、画面読込と候補消費を検証する。 */
      isRunInFlight: () => false,
      /** 画面読込の検証では実行中の終了確認を使わない。 */
      confirmCloseWhileRunning: () => false,
      /** 外部のウィンドウ一覧通知なしでブリッジの挙動を確認する。 */
      broadcastOpenSessionWindowIds() {},
      /** 手動と復元の両方で変更された集合を共通の復元サービスへ渡す。 */
      persistOpenSessionWindowIds: (sessionIds) => {
        const write = service.saveSnapshot(sessionIds);
        writes.push(write);
        return write;
      },
    });

    const manualOpen = bridge.openSessionWindow("session-a");
    const result = await service.restoreSnapshot();
    assert.deepEqual(result, {
      requestedSessionIds: ["session-a", "session-b"],
      openedSessionIds: ["session-a", "session-b"],
      failures: [],
    });
    assert.equal(created.get("session-a")?.length, 1);
    assert.equal(created.get("session-b"), undefined);
    assert.ok(sessionAControl.resolve);
    sessionAControl.resolve();
    await manualOpen;

    assert.deepEqual(bridge.listMonitorSessionIds(), [
      "session-a",
      "session-b",
    ]);
    assert.equal(await bridge.requestCloseSessionWindow("session-a"), true);
    await Promise.all(writes);
    assert.deepEqual(bridge.listMonitorSessionIds(), ["session-b"]);
    assert.deepEqual(saved, ["session-b"]);
  });

  // @test-value v2
  // kind = "contract"
  // claim = "実行中 Session の Close And Continue は監視表示を保ったまま次回復元候補から除外し、取消・開き直し・通常 Quit と区別する"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-bridge.ts" }
  // fault = "Close And Continue の監視保持が次回候補に残る、または開き直しや通常 Quit で復元対象が欠落する"
  // observable = "Monitor 一覧、実 storage のスナップショット、終了・再起動後の getSnapshot"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore close-and-continue"
  // lifecycle = "permanent"
  // impact = "明示 Close した実行中 Session が次回起動で意図せず復元候補に戻る"
  // distinction = "停止中 Close のテストだけでは実行継続による監視保持と復元候補の分離を検出できない"
  // @end-test-value
  /** Monitor と Window の両方からの Close And Continue、取消、開き直し、通常 Quit の違いを実スナップショットで確かめる。 */
  it("実行中の Close And Continue は監視を保ちつつ復元候補から外し、開き直しと通常 Quit を区別する", async () => {
    const root = await mkdtemp(join(tmpdir(), "withmate-restore-running-"));
    const writes: Promise<void>[] = [];
    const running = new Set<string>([
      "s-monitor-close",
      "s-window-close",
      "s-quit",
    ]);
    let approveClose = false;
    let bridge!: SessionWindowBridge<StubWindow>;
    try {
      const storage = new SessionWindowRestoreStorage(root);
      await storage.saveSnapshot([
        "s-monitor-close",
        "s-window-close",
        "s-quit",
      ]);
      const service = new SessionWindowRestoreService({
        storage,
        /** 全候補の要約が存在する前提で実行中 Close の影響を検証する。 */
        getSessionSummary: (sessionId) => ({ id: sessionId }),
        /** 実ブリッジの状態を復元側へ渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** ウィンドウを作らず実ブリッジの監視一覧へ復元する。 */
        restoreMonitorSession: (sessionId) =>
          bridge.restoreMonitorSession(sessionId),
      });
      bridge = new SessionWindowBridge({
        /** 開いた対象ごとにスタブ窓を作る。 */
        createWindow: () => new StubWindow(),
        /** 初回読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は必要としない。 */
        getSession: () => null,
        /** 試験対象の実行状態を返す。 */
        isRunInFlight: (sessionId) => running.has(sessionId),
        /** Close 確認の承認・取消をステップごとに切り替える。 */
        confirmCloseWhileRunning: async () => approveClose,
        /** 外部配信は不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存結果を実スナップショットへ反映し完了を待てるようにする。 */
        persistOpenSessionWindowIds: (sessionIds) => {
          const write = service.saveSnapshot(sessionIds);
          writes.push(write);
          return write;
        },
      });

      await service.restoreSnapshot();
      await bridge.openSessionWindow("s-monitor-close");
      await bridge.openSessionWindow("s-window-close");
      await bridge.openSessionWindow("s-quit");
      await Promise.all(writes);

      // 1. 確認キャンセル (Keep Open): 窓も復元候補も維持される。
      approveClose = false;
      assert.equal(
        await bridge.closeSessionFromMonitor("s-monitor-close"),
        "dismissed",
      );
      assert.ok(bridge.getWindow("s-monitor-close"));
      await Promise.all(writes);
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["s-monitor-close", "s-window-close", "s-quit"]),
      );

      // 2. Monitor 経由と Window 経由の Close And Continue: 監視表示は残るが次回候補から外れる。
      approveClose = true;
      assert.equal(
        await bridge.closeSessionFromMonitor("s-monitor-close"),
        "closed",
      );
      assert.equal(
        await bridge.requestCloseSessionWindow("s-window-close"),
        true,
      );
      await Promise.all(writes);
      assert.equal(bridge.getWindow("s-monitor-close"), null);
      assert.equal(bridge.getWindow("s-window-close"), null);
      assert.deepEqual(
        new Set(bridge.listMonitorSessionIds()),
        new Set(["s-monitor-close", "s-window-close", "s-quit"]),
      );
      // 閉鎖後に実行保持が再度通知されても復元候補へ戻らない。
      bridge.retainSessionForMonitor("s-monitor-close");
      await Promise.all(writes);
      assert.deepEqual(await storage.loadSnapshot(), ["s-quit"]);

      // 3. Monitor から開き直した Session だけは復元候補へ戻る。
      await bridge.openSessionWindow("s-window-close");
      await Promise.all(writes);
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["s-window-close", "s-quit"]),
      );

      // 4. 通常 Quit では開いている実行中窓が候補に残り、Close And Continue 済みは除外されたままになる。
      await bridge.prepareSnapshotForQuit();
      await Promise.all(writes);
      const restarted = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root),
        /** 再起動後の候補読取だけを確認する。 */
        getSessionSummary: () => ({}),
        /** 再起動直後は窓なしとする。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 候補確認のみのため復元は実行しない。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(
        new Set(await restarted.getSnapshot()),
        new Set(["s-window-close", "s-quit"]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "自動の実行監視は復元資格を新規付与せず、明示Close後の別Turn開始で候補復活させない一方、未復元候補・保持中Session・開き直しは維持する"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-bridge.ts; src-electron/windows/session-window-restore-service.ts" }
  // fault = "明示Close後の自動監視で復元候補へ戻す、または自動監視だけで前回の未復元候補を消費・喪失させる"
  // observable = "Monitor一覧の重複有無、getSessionWindowRestoreStates、実スナップショットとQuit・再起動後の候補集合"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore auto-monitor-run"
  // lifecycle = "permanent"
  // impact = "明示CloseしたSessionが予約実行で候補復活したり、逆に前回の有効候補が予約実行で失われる"
  // distinction = "Close直後のテストだけでは、明示CloseでMapから削除された後の別Turn開始や未復元候補に対する自動監視の副作用を検出できない"
  // @end-test-value
  /** 明示Close後の別Turn開始、未復元候補への自動監視、保持中Session、開き直しの差を実スナップショットで確かめる。 */
  it("自動の実行監視は復元資格を新規付与せず、未復元候補と保持中Session・開き直しを維持する", async () => {
    const root = await mkdtemp(join(tmpdir(), "withmate-restore-auto-run-"));
    const writes: Promise<void>[] = [];
    const running = new Set<string>(["s-continue-then-close"]);
    let bridge!: SessionWindowBridge<StubWindow>;
    try {
      const storage = new SessionWindowRestoreStorage(root);
      await storage.saveSnapshot([
        "s-windowless-close",
        "s-continue-then-close",
        "s-keep-retained",
      ]);
      const service = new SessionWindowRestoreService({
        storage,
        /** 全対象が存在するものとして監視と復元候補の遷移を確認する。 */
        getSessionSummary: (sessionId) => ({ id: sessionId }),
        /** 実ブリッジの復元状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** ウィンドウを作らず実ブリッジの監視一覧へ復元する。 */
        restoreMonitorSession: (sessionId) =>
          bridge.restoreMonitorSession(sessionId),
      });
      bridge = new SessionWindowBridge({
        /** 開いた対象ごとにスタブ窓を作る。 */
        createWindow: () => new StubWindow(),
        /** 読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 実行中対象だけを true とする。 */
        isRunInFlight: (sessionId) => running.has(sessionId),
        /** Close And Continue を承認する。 */
        confirmCloseWhileRunning: async () => true,
        /** 外部配信は不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存を実サービスへ繋ぎ完了を待てるようにする。 */
        persistOpenSessionWindowIds: (sessionIds) => {
          const write = service.saveSnapshot(sessionIds);
          writes.push(write);
          return write;
        },
      });

      // 1. まず 3 件を一覧復元し、2 件を明示 Close（windowless Close と Close And Continue 後の追加 Close）する。
      await service.restoreSnapshot();
      await bridge.openSessionWindow("s-continue-then-close");
      assert.equal(
        await bridge.closeSessionFromMonitor("s-windowless-close"),
        "hidden",
      );
      assert.equal(
        await bridge.closeSessionFromMonitor("s-continue-then-close"),
        "closed",
      );
      // Close And Continue で残った監視行をさらに Close して Map から除去する。
      running.delete("s-continue-then-close");
      assert.equal(
        await bridge.closeSessionFromMonitor("s-continue-then-close"),
        "hidden",
      );
      await Promise.all(writes);
      assert.deepEqual(bridge.listMonitorSessionIds(), ["s-keep-retained"]);
      assert.deepEqual(await storage.loadSnapshot(), ["s-keep-retained"]);

      // 2. 後から予約等で別 Turn が開始すると Monitor には再表示されるが、復元候補へは戻らない。
      bridge.updateSessionMonitorRun(
        "s-windowless-close",
        "s-windowless-close",
        true,
      );
      bridge.updateSessionMonitorRun(
        "s-continue-then-close",
        "s-continue-then-close",
        true,
      );
      bridge.updateSessionMonitorRun(
        "s-keep-retained",
        "s-keep-retained",
        true,
      );
      await Promise.all(writes);
      assert.deepEqual(
        new Set(bridge.listMonitorSessionIds()),
        new Set([
          "s-keep-retained",
          "s-windowless-close",
          "s-continue-then-close",
        ]),
      );
      assert.equal(bridge.listMonitorSessionIds().length, 3);
      assert.equal(
        bridge.getSessionWindowRestoreStates().get("s-windowless-close"),
        undefined,
      );
      assert.deepEqual(
        bridge.getSessionWindowRestoreStates().get("s-keep-retained"),
        { kind: "monitor-only" },
      );
      assert.deepEqual(await storage.loadSnapshot(), ["s-keep-retained"]);

      // 3. 明示 Close 後に自動監視で再表示された行を開き直せば、再び復元対象に入る。
      await bridge.openSessionWindow("s-windowless-close");
      await Promise.all(writes);
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["s-keep-retained", "s-windowless-close"]),
      );

      // 4. 再起動後、未復元候補に自動監視だけが始まっても候補を消費・喪失せず、Restore で昇格・重複なしになる。
      await bridge.prepareSnapshotForQuit();
      await Promise.all(writes);

      const writes2: Promise<void>[] = [];
      let bridge2!: SessionWindowBridge<StubWindow>;
      const service2 = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root),
        /** 再起動後の要約存在を返す。 */
        getSessionSummary: (sessionId) => ({ id: sessionId }),
        /** 再起動後の実ブリッジ状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge2.getSessionWindowRestoreStates(),
        /** ウィンドウを作らず実ブリッジの監視一覧へ復元する。 */
        restoreMonitorSession: (sessionId) =>
          bridge2.restoreMonitorSession(sessionId),
      });
      bridge2 = new SessionWindowBridge<StubWindow>({
        /** 再起動後はウィンドウを作らない。 */
        createWindow: () => assert.fail("must not create window"),
        /** 再起動後は読込を使わない。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 自動監視中とする。 */
        isRunInFlight: () => true,
        /** 確認は使わない。 */
        confirmCloseWhileRunning: async () => false,
        /** 外部配信は不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 再起動後の保存完了を待てるようにする。 */
        persistOpenSessionWindowIds: (sessionIds) => {
          const write = service2.saveSnapshot(sessionIds);
          writes2.push(write);
          return write;
        },
      });

      // 未復元候補 s-keep-retained に予約等で自動監視だけが始まる。
      bridge2.updateSessionMonitorRun(
        "s-keep-retained",
        "s-keep-retained",
        true,
      );
      assert.equal(
        bridge2.getSessionWindowRestoreStates().get("s-keep-retained"),
        undefined,
      );
      // Restore を押さずにそのまま Quit しても前回候補は失われない。
      await bridge2.prepareSnapshotForQuit();
      await Promise.all(writes2);
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["s-keep-retained", "s-windowless-close"]),
      );

      // 別インスタンスで自動監視中に Restore すると、重複なく両方が復元資格付きで Monitor に載る。
      const writes3: Promise<void>[] = [];
      let bridge3!: SessionWindowBridge<StubWindow>;
      const service3 = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root),
        /** 候補の要約存在を返す。 */
        getSessionSummary: (sessionId) => ({ id: sessionId }),
        /** 実ブリッジの復元状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge3.getSessionWindowRestoreStates(),
        /** ウィンドウを作らず実ブリッジの監視一覧へ復元する。 */
        restoreMonitorSession: (sessionId) =>
          bridge3.restoreMonitorSession(sessionId),
      });
      bridge3 = new SessionWindowBridge<StubWindow>({
        /** ウィンドウは作らない。 */
        createWindow: () => assert.fail("must not create window"),
        /** 読込は使わない。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 自動監視中とする。 */
        isRunInFlight: () => true,
        /** 確認は使わない。 */
        confirmCloseWhileRunning: async () => false,
        /** 外部配信は不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存完了を待てるようにする。 */
        persistOpenSessionWindowIds: (sessionIds) => {
          const write = service3.saveSnapshot(sessionIds);
          writes3.push(write);
          return write;
        },
      });
      bridge3.updateSessionMonitorRun(
        "s-keep-retained",
        "s-keep-retained",
        true,
      );
      const restored = await service3.restoreSnapshot();
      assert.deepEqual(restored.failures, []);
      assert.deepEqual(
        new Set(restored.openedSessionIds),
        new Set(["s-keep-retained", "s-windowless-close"]),
      );
      assert.equal(bridge3.listMonitorSessionIds().length, 2);
      await bridge3.prepareSnapshotForQuit();
      await Promise.all(writes3);
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["s-keep-retained", "s-windowless-close"]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "初回候補読込の一時失敗中に保守削除しても読込失敗中は保存先を上書きせず、読込回復時に削除済みIDだけを候補と保存先から除外して正常候補を保つ"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "restoreSetKnown=false で削除を捨てて回復後に削除済みIDを戻す、または読込失敗中に根拠なくスナップショットを上書きして正常候補を消す"
  // observable = "失敗中の保存回数、読込回復後の getSnapshot・onRestoreSetChanged・保存済みスナップショット、後続 restoreSnapshot 結果"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore forget-during-load-failure"
  // lifecycle = "permanent"
  // impact = "一時読込障害中に削除した古いSessionが回復後に復元候補へ復活するか、正常な候補が消える"
  // distinction = "正常読込後の削除テストでは restoreSetKnown=false 中の forgetSessions と loadRestoreSet 回復の合成を検証できない"
  // @end-test-value
  /** 一時読込失敗中の削除は上書きせず保持し、読込回復時に削除済みIDだけを除いて正常候補を残すことを確かめる。 */
  it("初回読込の一時失敗中に削除した候補は上書きせず、読込回復時に除外して正常候補を残す", async () => {
    let loadAttempts = 0;
    let durable: string[] = ["deleted-old", "valid-keep"];
    const savedHistory: string[][] = [];
    const notifications: string[][] = [];
    const restoredIds: string[] = [];

    const service = new SessionWindowRestoreService({
      storage: {
        /** 1回目だけ一時的な読込障害を起こし、2回目以降で現在の保存内容を返す。 */
        async loadSnapshot() {
          loadAttempts += 1;
          if (loadAttempts === 1) throw new Error("temporarily unavailable");
          return [...durable];
        },
        /** 失敗中に根拠なく上書きされないことと、回復後の保存結果を記録する。 */
        async saveSnapshot(sessionIds) {
          durable = [...sessionIds];
          savedHistory.push([...sessionIds]);
        },
      },
      /** 残っている正常候補だけが存在する状態にする。 */
      getSessionSummary: (sessionId) =>
        sessionId === "valid-keep" ? { id: sessionId } : null,
      /** 既存窓はない状態とする。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 復元された ID を記録する。 */
      restoreMonitorSession: (sessionId) => {
        restoredIds.push(sessionId);
      },
      /** 回復時の候補通知を記録する。 */
      onRestoreSetChanged: (sessionIds) => {
        notifications.push([...sessionIds]);
      },
    });

    await assert.rejects(service.getSnapshot(), /temporarily unavailable/);
    assert.equal(loadAttempts, 1);

    // 読込失敗中に保守削除が起きても、根拠なくスナップショットを上書きしない。
    await service.forgetSessions(["deleted-old"]);
    assert.deepEqual(savedHistory, []);
    assert.deepEqual(durable, ["deleted-old", "valid-keep"]);

    // 同一プロセスで読込が回復すると、削除済み ID だけが表示と保存の両方から外れる。
    assert.deepEqual(await service.getSnapshot(), ["valid-keep"]);
    assert.equal(loadAttempts, 2);
    assert.deepEqual(notifications, [["valid-keep"]]);
    assert.deepEqual(savedHistory, [["valid-keep"]]);
    assert.deepEqual(durable, ["valid-keep"]);

    // 続けて Restore しても削除済み ID が missing として戻らず、正常候補だけ復元される。
    const result = await service.restoreSnapshot();
    assert.deepEqual(result, {
      requestedSessionIds: ["valid-keep"],
      openedSessionIds: ["valid-keep"],
      failures: [],
    });
    assert.deepEqual(restoredIds, ["valid-keep"]);
  });

  // @test-value v2
  // kind = "contract"
  // claim = "自動監視で表示された未復元候補をRestore前に明示CloseするとHome通知と保存から除外され、Restore一時失敗候補・Close取消・再度開窓も一貫する"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-bridge.ts; src-electron/windows/session-window-restore-service.ts" }
  // fault = "自動監視行のwindowless Closeが表示だけ消して未復元候補を残す、または自動監視だけで候補を増減させる"
  // observable = "Home向け候補通知、実storageの再読込結果、新サービスでのgetSnapshot"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore auto-monitor-close-before-restore"
  // lifecycle = "permanent"
  // impact = "Monitorから明示Closeした前回候補がHomeのRestore候補や次回起動へ残り続ける"
  // distinction = "Close後の別Turn開始テストとは順序が逆の『自動監視→Restore前Close』経路と、Restore一時失敗残存・再度開窓の整合を実storageで検証する"
  // @end-test-value
  /** 自動監視→Restore前Closeで前回候補から除外され、Restore失敗残存・Close取消・再度開窓も新サービス再読込まで一貫することを確かめる。 */
  it("自動監視からRestore前の明示Closeで未復元候補と保存から除外し、再読込・再度開窓と区別する", async () => {
    const root = await mkdtemp(join(tmpdir(), "withmate-auto-close-before-"));
    const writes: Promise<void>[] = [];
    const notifications: string[][] = [];
    let failSummaryForB = true;
    let approveClose = false;
    let bridge!: SessionWindowBridge<StubWindow>;
    try {
      const storage = new SessionWindowRestoreStorage(root);
      await storage.saveSnapshot(["a", "b", "c"]);
      const service = new SessionWindowRestoreService({
        storage,
        /** b だけ最初は一時読込不能にし、Restore 失敗で未復元候補に残る状態を再現する。 */
        getSessionSummary: (sessionId) => {
          if (sessionId === "b" && failSummaryForB) {
            throw new Error("temporary summary error");
          }
          return { id: sessionId };
        },
        /** 実ブリッジの復元状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** ウィンドウを作らず監視一覧へ復元する。 */
        restoreMonitorSession: (sessionId) =>
          bridge.restoreMonitorSession(sessionId),
        /** Home 向け候補通知の推移を記録する。 */
        onRestoreSetChanged: (sessionIds) => {
          notifications.push([...sessionIds]);
        },
      });
      bridge = new SessionWindowBridge<StubWindow>({
        /** 再度開窓した対象ごとにスタブ窓を作る。 */
        createWindow: () => new StubWindow(),
        /** 読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 確認取消の検証のため c のみ実行中とする。 */
        isRunInFlight: (sessionId) => sessionId === "c",
        /** Close 確認の承認・取消を制御する。 */
        confirmCloseWhileRunning: async () => approveClose,
        /** 外部配信は不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 現在集合の保存完了を待機できるよう記録する。 */
        persistOpenSessionWindowIds: (sessionIds) => {
          const write = service.saveSnapshot(sessionIds);
          writes.push(write);
          return write;
        },
        /** 成功した明示 Close を未復元候補の除外経路へ流す。 */
        onSessionExplicitlyClosed: (sessionId) => {
          writes.push(service.forgetSessions([sessionId]));
        },
      });

      assert.deepEqual(await service.getSnapshot(), ["a", "b", "c"]);

      // 1. 自動監視だけでは前回候補を増減させない。
      bridge.updateSessionMonitorRun("a", "a", true);
      assert.deepEqual(await service.getSnapshot(), ["a", "b", "c"]);
      assert.deepEqual(await storage.loadSnapshot(), ["a", "b", "c"]);

      // 2. Restore 前に自動監視行 a を windowless で明示 Close → Monitor・未復元候補・Home 通知・保存から除外。
      assert.equal(await bridge.closeSessionFromMonitor("a"), "hidden");
      await Promise.all(writes);
      assert.deepEqual(bridge.listMonitorSessionIds(), []);
      assert.deepEqual(await service.getSnapshot(), ["b", "c"]);
      assert.deepEqual(notifications.at(-1), ["b", "c"]);
      assert.deepEqual(await storage.loadSnapshot(), ["b", "c"]);

      // 3. Restore で b が一時失敗して未復元候補に残った後、自動監視で出た b を明示 Close しても除外される。
      const restored = await service.restoreSnapshot();
      assert.deepEqual(restored.openedSessionIds, ["c"]);
      assert.deepEqual(restored.failures, [
        { sessionId: "b", reason: "unreadable" },
      ]);
      failSummaryForB = false;
      bridge.updateSessionMonitorRun("b", "b", true);
      assert.equal(await bridge.closeSessionFromMonitor("b"), "hidden");
      await Promise.all(writes);
      assert.deepEqual(await service.getSnapshot(), []);
      assert.deepEqual(await storage.loadSnapshot(), ["c"]);

      // 4. Close 取消 (Keep Open) では候補から外れず、除外済みの a を再度 Window で開けば復元対象へ戻る。
      await bridge.openSessionWindow("c");
      approveClose = false;
      assert.equal(await bridge.closeSessionFromMonitor("c"), "dismissed");
      await bridge.openSessionWindow("a");
      await Promise.all(writes);
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["c", "a"]),
      );

      // 5. 新しいサービスで読み直しても正しい候補 [c, a] だけが残る（b は除外済み）。
      const restarted = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root),
        /** 再読込確認のみ。 */
        getSessionSummary: () => ({}),
        /** 再起動直後は窓なしとする。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 再読込確認のみ。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(
        new Set(await restarted.getSnapshot()),
        new Set(["c", "a"]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "初回読込失敗中に除外保留がある状態でQuitが先に来た場合は再読込で対象だけ除外して保存し、Quit時も読めない場合は既存ファイルを上書きしない"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "除外保留中のQuit保存が現在集合だけで上書きして正常な前回候補を消す、または再読込不能時に既存ファイルを空で壊す"
  // observable = "Quit時の保存内容・診断通知・書込回数、および新しいサービスで読み直した候補集合"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore quit-with-pending-exclusions"
  // lifecycle = "permanent"
  // impact = "一時読込失敗中に保守削除や明示CloseをしてそのままQuitすると、削除していない前回候補まで失われる"
  // distinction = "読込回復が先に来るテストでは Quit が先に来る経路と Quit 時も読めない経路の上書き防止を検出できない"
  // @end-test-value
  /** 初回読込失敗中の削除・明示Closeの後にQuitが先に来た場合（読込回復可／不可）の2パターンを実ファイル再読込で確かめる。 */
  it("初回読込失敗中に除外保留があるQuitは再読込で対象だけ外し、Quit時も読めなければ上書きしない", async () => {
    // パターン1: Quit が先（Quit 時に再読込が回復できる）→ 保守削除 A と明示 Close D を外し、正常候補 B と現在開窓 C を保存。
    const rootRecover = await mkdtemp(join(tmpdir(), "withmate-quit-recover-"));
    try {
      const storage = new SessionWindowRestoreStorage(rootRecover);
      await storage.saveSnapshot(["a-deleted", "b-keep", "d-closed"]);
      let canRead = false;
      const writes: Promise<void>[] = [];
      const errors: unknown[] = [];
      let bridge!: SessionWindowBridge<StubWindow>;
      const service = new SessionWindowRestoreService({
        storage: {
          /** 初回読込と開窓中までは一時障害を起こし、Quit 時点で読込回復させる。 */
          async loadSnapshot() {
            if (!canRead) throw new Error("storage temporarily busy");
            return storage.loadSnapshot();
          },
          /** 実ファイルへ保存する。 */
          saveSnapshot: (ids) => storage.saveSnapshot(ids),
        },
        /** 候補存在を返す。 */
        getSessionSummary: (id) => ({ id }),
        /** 実ブリッジ状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** 監視一覧へ復元する。 */
        restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
        /** 保存失敗時の診断を記録する。 */
        onSnapshotPersistenceError: (error) => errors.push(error),
      });
      bridge = new SessionWindowBridge<StubWindow>({
        /** 現在開く C 用のスタブ窓を作る。 */
        createWindow: () => new StubWindow(),
        /** 読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 実行中なし。 */
        isRunInFlight: () => false,
        /** 確認なし。 */
        confirmCloseWhileRunning: () => false,
        /** 外部配信不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存完了を待てるようにする。 */
        persistOpenSessionWindowIds: (ids) => {
          const write = service.saveSnapshot(ids);
          writes.push(write);
          return write;
        },
        /** 明示 Close を除外保留へ流す。 */
        onSessionExplicitlyClosed: (id) => {
          writes.push(service.forgetSessions([id]));
        },
        /** 障害中の保存失敗を診断へ流す。 */
        onSnapshotPersistenceError: (error) => errors.push(error),
      });

      await assert.rejects(service.getSnapshot(), /storage temporarily busy/);
      // 初回読込失敗中に保守削除 A と自動監視→明示 Close D を実行。
      await service.forgetSessions(["a-deleted"]);
      bridge.updateSessionMonitorRun("d-closed", "d-closed", true);
      assert.equal(await bridge.closeSessionFromMonitor("d-closed"), "hidden");
      // まだ読めない状態で C を開いても既存ファイルを上書きしない。
      await bridge.openSessionWindow("c-current");
      await Promise.allSettled(writes);
      assert.deepEqual(await storage.loadSnapshot(), [
        "a-deleted",
        "b-keep",
        "d-closed",
      ]);

      // Home で再読込する前に Quit（この時点で読込回復可能）→ A・D だけ除外し B・C を保存。
      canRead = true;
      await bridge.prepareSnapshotForQuit();
      await Promise.allSettled(writes);
      const restarted = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(rootRecover),
        /** 新サービスでの再読込確認のみ。 */
        getSessionSummary: () => ({}),
        /** 再起動直後は窓なし。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 復元しない。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(
        new Set(await restarted.getSnapshot()),
        new Set(["b-keep", "c-current"]),
      );
      assert.ok(errors.length >= 1);
    } finally {
      await rm(rootRecover, { recursive: true, force: true });
    }

    // パターン2: Quit 時もまだ読めない → 既存ファイルを一度も上書きせず、診断通知のうえ終了する。
    const rootUnreadable = await mkdtemp(
      join(tmpdir(), "withmate-quit-unreadable-"),
    );
    try {
      const storage = new SessionWindowRestoreStorage(rootUnreadable);
      await storage.saveSnapshot(["a-deleted", "b-keep"]);
      let saveCalls = 0;
      const errors: unknown[] = [];
      let bridge!: SessionWindowBridge<StubWindow>;
      const service = new SessionWindowRestoreService({
        storage: {
          /** Quit 時まで一貫して読込障害を継続させる。 */
          async loadSnapshot() {
            throw new Error("disk still unavailable");
          },
          /** 読込不能中に上書きが起きないことを回数で検証する。 */
          async saveSnapshot(ids) {
            saveCalls += 1;
            await storage.saveSnapshot(ids);
          },
        },
        /** 候補存在を返す。 */
        getSessionSummary: (id) => ({ id }),
        /** 実ブリッジ状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** 監視一覧へ復元する。 */
        restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
      });
      bridge = new SessionWindowBridge<StubWindow>({
        /** 窓は作らない。 */
        createWindow: () => new StubWindow(),
        /** 読込は使わない。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 実行中なし。 */
        isRunInFlight: () => false,
        /** 確認なし。 */
        confirmCloseWhileRunning: () => false,
        /** 外部配信不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存を復元サービスへ委譲する。 */
        persistOpenSessionWindowIds: (ids) => service.saveSnapshot(ids),
        /** Quit 時の再読込失敗を診断として受け取る。 */
        onSnapshotPersistenceError: (error) => errors.push(error),
      });

      await assert.rejects(service.getSnapshot(), /disk still unavailable/);
      await service.forgetSessions(["a-deleted"]);
      await bridge.prepareSnapshotForQuit();

      assert.equal(saveCalls, 0);
      assert.equal(errors.length, 1);
      // 既存ファイルは上書きされず元の候補 [a-deleted, b-keep] が破壊されていない。
      assert.deepEqual(await storage.loadSnapshot(), ["a-deleted", "b-keep"]);
    } finally {
      await rm(rootUnreadable, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "読込・再読込・保存・Quit を一方向の単一キューで直列化し、先行保存 I/O 中に後続保存と getSnapshot が入っても自己循環せず失敗から回復して完了する"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "保存タスクが後からキューに積まれた再読込 Promise を待って自己循環し、getSnapshot・後続保存・Quit が永久停止する"
  // observable = "決定的ゲートで制御した save1(失敗)→save2→getSnapshot→Quit および save→get / get→save の実行順と完了値"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore single-queue serialization"
  // lifecycle = "permanent"
  // impact = "初回読込失敗後に Home フォーカスと保存が重なると候補取得やアプリ終了がハングする"
  // distinction = "逐次テストでは先行保存 I/O 中に次の保存と getSnapshot が重なる自己循環デッドロックを検出できない"
  // @end-test-value
  /** 先行保存の I/O 中に後続保存と getSnapshot が重なって最初が失敗しても、自己循環せず後続・getSnapshot・Quit まで完了することを決定的に確かめる。 */
  it("先行保存I/O中の後続保存とgetSnapshotが自己循環せず、失敗回復とQuitまで完了する", async () => {
    const events: string[] = [];
    let loadCount = 0;
    let saveCount = 0;
    let durable: string[] = ["from-disk"];
    let releaseSave1!: (fail: boolean) => void;
    let save1Started!: () => void;
    const onSave1Started = new Promise<void>((resolve) => {
      save1Started = resolve;
    });
    const save1Gate = new Promise<boolean>((resolve) => {
      releaseSave1 = resolve;
    });

    const service = new SessionWindowRestoreService({
      storage: {
        /** 1回目と2回目は読込失敗させ、3回目でディスク値を返す。 */
        async loadSnapshot() {
          loadCount += 1;
          events.push(`load:${loadCount}`);
          if (loadCount <= 2) throw new Error(`load failed ${loadCount}`);
          return [...durable];
        },
        /** 1回目の保存だけをゲートで保留して失敗させ、2回目以降は成功させる。 */
        async saveSnapshot(ids) {
          saveCount += 1;
          events.push(`save:${saveCount}:${ids.join(",")}`);
          if (saveCount === 1) {
            save1Started();
            const shouldFail = await save1Gate;
            if (shouldFail) throw new Error("save 1 failed");
          }
          durable = [...ids];
        },
      },
      /** 要約存在を返す。 */
      getSessionSummary: (id) => ({ id }),
      /** 既存窓なしとする。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 復元は行わない。 */
      restoreMonitorSession: () => undefined,
    });

    // 初回読込失敗を確認。
    await assert.rejects(service.getSnapshot(), /load failed 1/);

    // 1. 先行保存 I/O 中に後続保存 save2 と Home 再取得 getSnapshot が重なり、先行保存 save1 が失敗する。
    const save1 = service.saveSnapshot(["a"]);
    await onSave1Started;
    const save2 = service.saveSnapshot(["a", "b"]);
    const getAfterSaves = service.getSnapshot();
    const quitSave = service.saveSnapshot(["a", "b"]);

    releaseSave1(true);
    await assert.rejects(save1, /save 1 failed/);
    await save2;
    assert.deepEqual(await getAfterSaves, ["a", "b"]);
    await quitSave;
    assert.deepEqual(durable, ["a", "b"]);
    // save2 が修復を完了したため、後ろの getSnapshot は追加の loadSnapshot を呼ばず完了する。
    assert.equal(loadCount, 1);
    assert.deepEqual(events, [
      "load:1",
      "save:1:a",
      "save:2:a,b",
      "save:3:a,b",
    ]);

    // 2. 別インスタンスで save(失敗) → get(再読込失敗) → get(遅延回復) → save(合成保存) の順を決定的に検証する。
    let load2Count = 0;
    let releaseLoad3!: (ids: string[]) => void;
    const load3Gate = new Promise<string[]>((resolve) => {
      releaseLoad3 = resolve;
    });
    let durable2: string[] = [];
    let failSave2 = true;
    const service2 = new SessionWindowRestoreService({
      storage: {
        /** 1・2回目は失敗、3回目だけ遅延して前回候補を返す。 */
        async loadSnapshot() {
          load2Count += 1;
          if (load2Count <= 2) throw new Error(`read fail ${load2Count}`);
          return load3Gate;
        },
        /** 最初の保存だけ失敗させ、その後は保存結果を記録する。 */
        async saveSnapshot(ids) {
          if (failSave2) throw new Error("write fail 1");
          durable2 = [...ids];
        },
      },
      /** 要約存在を返す。 */
      getSessionSummary: (id) => ({ id }),
      /** 既存窓なしとする。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 復元は行わない。 */
      restoreMonitorSession: () => undefined,
    });
    await assert.rejects(service2.getSnapshot(), /read fail 1/);
    const failedSave = service2.saveSnapshot(["x"]);
    const failedGet = service2.getSnapshot();
    await assert.rejects(failedSave, /write fail 1/);
    await assert.rejects(failedGet, /read fail 2/);

    failSave2 = false;
    const recoveringGet = service2.getSnapshot();
    const joinedGet = service2.getSnapshot();
    const saveAfterGet = service2.saveSnapshot(["current"]);
    releaseLoad3(["pending"]);
    assert.deepEqual(await recoveringGet, ["pending"]);
    assert.deepEqual(await joinedGet, ["pending"]);
    await saveAfterGet;
    assert.deepEqual(durable2, ["pending", "current"]);
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "初回読込失敗中に自動監視Aを明示Closeしたあと回復前にAを開き直しても、前回分の除外保留を維持して既存を読み直し、読込回復時は[A,B]を保存し読込不能時は既存ファイルを温存する"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "Aの開き直しで除外保留が空になり既存ファイルを読まず[A]で上書きして前回候補Bを失う"
  // observable = "読込回復時の保存内容、読込不能時の保存回数と既存ファイル、再Close・別候補除外・Quit先行後の新サービス再読込結果"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore reopen-while-exclusion-pending"
  // lifecycle = "permanent"
  // impact = "一時読込障害中に1件Closeしてから開き直しただけで、未確認だった別の前回候補が消失する"
  // distinction = "Close後にQuitするだけのテストでは、開き直しによって除外保留が空になった瞬間の誤上書きを検出できない"
  // @end-test-value
  /** 初回読込失敗中に A を明示 Close してから回復前に A を開き直した場合の、読込回復・読込不能・再Close・別候補除外・Quit先行を実ファイル再読込で確かめる。 */
  it("初回読込失敗中に明示CloseしたAを回復前に開き直しても未確認候補Bを失わず、最後の意思を反映する", async () => {
    // 1. 読込回復できる場合: [a, b] → 初期読込失敗 → 自動監視 a 明示 Close → a 開き直し → [a, b] 両方保存 → a 再Close → [b] のみ。
    const root1 = await mkdtemp(join(tmpdir(), "withmate-reopen-recover-"));
    try {
      const storage = new SessionWindowRestoreStorage(root1);
      await storage.saveSnapshot(["a", "b"]);
      let canRead = false;
      const writes: Promise<void>[] = [];
      let bridge!: SessionWindowBridge<StubWindow>;
      const service = new SessionWindowRestoreService({
        storage: {
          /** 初回読込だけ失敗させ、開き直し時の再読込は成功させる。 */
          async loadSnapshot() {
            if (!canRead) throw new Error("initial read failed");
            return storage.loadSnapshot();
          },
          /** 実ファイルへ保存する。 */
          saveSnapshot: (ids) => storage.saveSnapshot(ids),
        },
        /** 全対象が存在するものとする。 */
        getSessionSummary: (id) => ({ id }),
        /** 実ブリッジ状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** 監視一覧へ復元する。 */
        restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
      });
      bridge = new SessionWindowBridge<StubWindow>({
        /** 開窓対象ごとにスタブ窓を作る。 */
        createWindow: () => new StubWindow(),
        /** 読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 実行中なし。 */
        isRunInFlight: () => false,
        /** 確認なし。 */
        confirmCloseWhileRunning: () => false,
        /** 外部配信不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存完了を待てるように記録する。 */
        persistOpenSessionWindowIds: (ids) => {
          const write = service.saveSnapshot(ids);
          writes.push(write);
          return write;
        },
        /** 明示 Close を除外保留経路へ流す。 */
        onSessionExplicitlyClosed: (id) => {
          writes.push(service.forgetSessions([id]));
        },
      });

      await assert.rejects(service.getSnapshot(), /initial read failed/);
      bridge.updateSessionMonitorRun("a", "a", true);
      assert.equal(await bridge.closeSessionFromMonitor("a"), "hidden");

      // Home が再取得する前に A を開き直す（この時点で読込回復可能）→ B を失わず [b, a] を保存。
      canRead = true;
      await bridge.openSessionWindow("a");
      await Promise.all(writes);
      assert.deepEqual(await service.getSnapshot(), ["b"]);
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["a", "b"]),
      );

      // 再度 A を閉じると最後の意思が反映され [b] のみになる。
      assert.equal(await bridge.requestCloseSessionWindow("a"), true);
      await Promise.all(writes);
      const restarted1 = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root1),
        /** 再読込確認のみ。 */
        getSessionSummary: () => ({}),
        /** 再起動直後は窓なし。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 復元は行わない。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(await restarted1.getSnapshot(), ["b"]);
    } finally {
      await rm(root1, { recursive: true, force: true });
    }

    // 2. 読込不能が続く間は既存ファイルを温存し、再Close・別候補除外・Quit先行で最後の意思だけを反映する。
    const root2 = await mkdtemp(join(tmpdir(), "withmate-reopen-unreadable-"));
    try {
      const storage = new SessionWindowRestoreStorage(root2);
      await storage.saveSnapshot(["a", "b", "c"]);
      let canRead = false;
      let saveCalls = 0;
      const writes: Promise<void>[] = [];
      const errors: unknown[] = [];
      let bridge!: SessionWindowBridge<StubWindow>;
      const service = new SessionWindowRestoreService({
        storage: {
          /** Quit 時点まで読込不能を継続し、Quit 時に回復させる。 */
          async loadSnapshot() {
            if (!canRead) throw new Error("still unreadable");
            return storage.loadSnapshot();
          },
          /** 読込不能中に上書きされないことを回数で監視する。 */
          async saveSnapshot(ids) {
            saveCalls += 1;
            await storage.saveSnapshot(ids);
          },
        },
        /** 対象存在を返す。 */
        getSessionSummary: (id) => ({ id }),
        /** 実ブリッジ状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** 監視一覧へ復元する。 */
        restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
      });
      bridge = new SessionWindowBridge<StubWindow>({
        /** スタブ窓を作る。 */
        createWindow: () => new StubWindow(),
        /** 読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 実行中なし。 */
        isRunInFlight: () => false,
        /** 確認なし。 */
        confirmCloseWhileRunning: () => false,
        /** 外部配信不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存完了を待てるように記録する。 */
        persistOpenSessionWindowIds: (ids) => {
          const write = service.saveSnapshot(ids);
          writes.push(write);
          return write;
        },
        /** 明示 Close を除外保留経路へ流す。 */
        onSessionExplicitlyClosed: (id) => {
          writes.push(service.forgetSessions([id]));
        },
        /** 障害中の保存失敗を診断として記録する。 */
        onSnapshotPersistenceError: (error) => errors.push(error),
      });

      await assert.rejects(service.getSnapshot(), /still unreadable/);
      // 自動監視 A を明示 Close → 読込不能なまま A を開き直す → 既存ファイルは一度も上書きされない。
      bridge.updateSessionMonitorRun("a", "a", true);
      assert.equal(await bridge.closeSessionFromMonitor("a"), "hidden");
      await bridge.openSessionWindow("a");
      await Promise.allSettled(writes);
      assert.equal(saveCalls, 0);
      assert.deepEqual(await storage.loadSnapshot(), ["a", "b", "c"]);

      // さらに読込不能なまま A を再度閉じ、別候補 B も保守削除して、Home 再取得前に Quit（Quit 時に読込回復）。
      assert.equal(await bridge.requestCloseSessionWindow("a"), true);
      await service.forgetSessions(["b"]);
      await Promise.allSettled(writes);
      assert.equal(saveCalls, 0);

      canRead = true;
      await bridge.prepareSnapshotForQuit();
      await Promise.allSettled(writes);
      assert.equal(saveCalls, 1);

      const restarted2 = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root2),
        /** 再読込確認のみ。 */
        getSessionSummary: () => ({}),
        /** 再起動直後は窓なし。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 復元は行わない。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(await restarted2.getSnapshot(), ["c"]);
      assert.ok(errors.length >= 1);
    } finally {
      await rm(root2, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "Restoreの要約待ち中に手動open・明示Closeが起きても、先行保存I/Oを待たずメモリ上の既知候補から除外しAをMonitorや次回候補へ復活させない"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "既知候補のClose除外が保存キューI/O完了まで遅れ、要約完了後にAをMonitorへ再復元してQuit後も候補に残す"
  // observable = "保存I/O保留中の復元結果、Monitor対象ID、両Monitor通知、最終保存、新サービス再読込、Close取消対象の保持"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore in-flight summary and pending save close race"
  // lifecycle = "permanent"
  // impact = "利用者が明示CloseしたSessionが直後の要約応答でMonitorと次回復元候補へ復活する"
  // distinction = "Close後の保存完了を待ってから要約を解放するテストでは、保存I/O保留中に要約が返る競合でのA復活を検出できない"
  // @end-test-value
  /** 先行保存I/Oを保留したまま要約を返しても明示Close済みAは復活せず、Close取消対象と別候補Bは維持されることを確かめる。 */
  it("Restoreの要約待ち中に手動openと明示Closeしても保存I/O完了前にAを除外し復活させない", async () => {
    const root = await mkdtemp(join(tmpdir(), "withmate-restore-io-race-"));
    const writes: Promise<void>[] = [];
    const monitorNotifications: string[][] = [];
    let releaseSummaryA!: () => void;
    const summaryAGate = new Promise<void>((resolve) => {
      releaseSummaryA = resolve;
    });
    let reachedSummaryA!: () => void;
    const onSummaryA = new Promise<void>((resolve) => {
      reachedSummaryA = resolve;
    });
    let releaseOpenASave!: () => void;
    const openASaveGate = new Promise<void>((resolve) => {
      releaseOpenASave = resolve;
    });
    let openASaveStarted!: () => void;
    const onOpenASaveStarted = new Promise<void>((resolve) => {
      openASaveStarted = resolve;
    });
    let interceptOpenASave = false;
    let bridge!: SessionWindowBridge<StubWindow>;

    try {
      const storage = new SessionWindowRestoreStorage(root);
      await storage.saveSnapshot(["a", "b", "c"]);
      const service = new SessionWindowRestoreService({
        storage: {
          /** 実ファイルから前回候補を読み込む。 */
          loadSnapshot: () => storage.loadSnapshot(),
          /** A の手動 open 保存だけ I/O 待機で止め、その間に Close と要約完了を割り込ませる。 */
          async saveSnapshot(ids) {
            if (interceptOpenASave) {
              interceptOpenASave = false;
              openASaveStarted();
              await openASaveGate;
            }
            await storage.saveSnapshot(ids);
          },
        },
        /** A の要約取得だけを保留し、手動 open と明示 Close を割り込ませる。 */
        getSessionSummary: async (sessionId) => {
          if (sessionId === "a") {
            reachedSummaryA();
            await summaryAGate;
          }
          return { id: sessionId };
        },
        /** 実ブリッジの開窓・監視状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** ウィンドウを作らず実ブリッジの監視一覧へ復元する。 */
        restoreMonitorSession: (sessionId) =>
          bridge.restoreMonitorSession(sessionId),
        /** Home 向けの復元通知を記録する。 */
        onMonitorSessionsRestored: (ids) => {
          monitorNotifications.push([...ids]);
        },
      });
      bridge = new SessionWindowBridge<StubWindow>({
        /** 開いた対象ごとにスタブ窓を作る。 */
        createWindow: () => new StubWindow(),
        /** 読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** Close 取消の検証のため c だけ実行中とする。 */
        isRunInFlight: (sessionId) => sessionId === "c",
        /** c の Close 確認を取り消す (Keep Open)。 */
        confirmCloseWhileRunning: async () => false,
        /** 外部配信は不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存を実サービスへ繋ぎ完了を待てるようにする。 */
        persistOpenSessionWindowIds: (ids) => {
          const write = service.saveSnapshot(ids);
          writes.push(write);
          return write;
        },
        /** 明示 Close の除外経路を接続する。 */
        onSessionExplicitlyClosed: (id) => {
          writes.push(service.forgetSessions([id]));
        },
      });

      // c は事前に開いておき、後で Close 取消しても候補から外れないことも確認する。
      await bridge.openSessionWindow("c");
      await Promise.all(writes);
      interceptOpenASave = true;

      // 1. Restore 開始 → A の要約待ちで停止。
      const restoring = service.restoreSnapshot();
      await onSummaryA;

      // 2. A を手動で開く（スナップショット保存 I/O がゲートで停止したまま）。
      await bridge.openSessionWindow("a");
      await onOpenASaveStarted;

      // 3. c の Close は取消（Keep Open）なので外れず、A は明示 Close。
      assert.equal(await bridge.closeSessionFromMonitor("c"), "dismissed");
      assert.equal(await bridge.requestCloseSessionWindow("a"), true);

      // 4. 先行保存 I/O を止めたまま A の要約を解放 → A は復活せず B だけ復元される。
      releaseSummaryA();
      const result = await restoring;
      assert.deepEqual(result, {
        requestedSessionIds: ["b"],
        openedSessionIds: ["b"],
        failures: [],
      });
      assert.deepEqual(monitorNotifications, [["b"]]);
      assert.deepEqual(
        new Set(bridge.listMonitorSessionIds()),
        new Set(["b", "c"]),
      );

      // 5. 先行保存 I/O を解放し Quit → 最終保存と新サービス再読込でも A は復活せず [b, c] のみ残る。
      releaseOpenASave();
      await bridge.prepareSnapshotForQuit();
      await Promise.all(writes);
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["b", "c"]),
      );
      const restarted = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root),
        /** 新サービスでの再読込確認のみ。 */
        getSessionSummary: () => ({}),
        /** 再起動直後は窓なし。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 復元は行わない。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(
        new Set(await restarted.getSnapshot()),
        new Set(["b", "c"]),
      );
    } finally {
      releaseSummaryA();
      releaseOpenASave();
      await Promise.allSettled(writes);
      await rm(root, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "初回読込が未確定の間に開窓確定・明示Closeしても同期的に除外保留へ入り、読込成功時の先行保存未完了中もAを復活させず、読込失敗時も再読込でBを守り読込不能なら上書きしない"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "初回読込未確定中の開窓Closeがキュー内まで保留されず、読込成功後にAがRestoreで復活するか、読込失敗時に先行開窓保存が[A]で上書きしてBを失う"
  // observable = "初回読込ゲート解放後のgetSnapshot・restoreSnapshot・Monitor対象ID、および読込失敗時の再読込回復/非上書きと新サービス再読込結果"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore initial-load-in-flight open-close race"
  // lifecycle = "permanent"
  // impact = "起動直後に開いて閉じたSessionが復活したり、初回読込障害時に別の前回候補まで消失する"
  // distinction = "候補確定後の競合テストでは restoreSetKnown=false の初回読込進行中における開窓→明示Closeの同期保留を検証できない"
  // @end-test-value
  /** 初回読込をゲートにし、開窓確定→明示Close後の読込成功・先行保存未完了でのA非復活と、読込失敗時のB保護・非上書きを決定的に確かめる。 */
  it("初回読込進行中の開窓と明示Closeは同期保留され、読込成功・失敗の両方でA復活とB喪失を防ぐ", async () => {
    // 1. 初回読込成功 + 先行 open 保存が I/O 待ちのまま Home 取得・Restore → A は出ず B だけ残る。
    const rootSuccess = await mkdtemp(
      join(tmpdir(), "withmate-init-load-success-"),
    );
    const writes1: Promise<void>[] = [];
    let releaseInitLoad1!: () => void;
    const initLoadGate1 = new Promise<void>((resolve) => {
      releaseInitLoad1 = resolve;
    });
    let releaseOpenASave1!: () => void;
    const openASaveGate1 = new Promise<void>((resolve) => {
      releaseOpenASave1 = resolve;
    });
    let openASaveStarted1!: () => void;
    const onOpenASaveStarted1 = new Promise<void>((resolve) => {
      openASaveStarted1 = resolve;
    });
    try {
      const storage = new SessionWindowRestoreStorage(rootSuccess);
      await storage.saveSnapshot(["a", "b"]);
      let saveCall = 0;
      let bridge!: SessionWindowBridge<StubWindow>;
      const service = new SessionWindowRestoreService({
        storage: {
          /** 初回読込だけをゲートで止め、開窓→明示 Close の後に解放する。 */
          async loadSnapshot() {
            await initLoadGate1;
            return storage.loadSnapshot();
          },
          /** 1回目（初回読込内の除外保存）は通し、2回目（先行 open A 保存）をゲートで止める。 */
          async saveSnapshot(ids) {
            saveCall += 1;
            if (saveCall === 2) {
              openASaveStarted1();
              await openASaveGate1;
            }
            await storage.saveSnapshot(ids);
          },
        },
        /** 候補存在を返す。 */
        getSessionSummary: (id) => ({ id }),
        /** 実ブリッジの状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** 監視一覧へ復元する。 */
        restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
      });
      bridge = new SessionWindowBridge<StubWindow>({
        /** スタブ窓を作る。 */
        createWindow: () => new StubWindow(),
        /** 読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 実行中なし。 */
        isRunInFlight: () => false,
        /** 確認なし。 */
        confirmCloseWhileRunning: () => false,
        /** 外部配信不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存完了を待てるように記録する。 */
        persistOpenSessionWindowIds: (ids) => {
          const write = service.saveSnapshot(ids);
          writes1.push(write);
          return write;
        },
      });

      // 初回読込が未完了のまま、Recent から A を開いて読込確定 → 明示 Close。
      await bridge.openSessionWindow("a");
      assert.equal(await bridge.requestCloseSessionWindow("a"), true);

      // 初回読込を解放し、先行の open A 保存が I/O 待ちで止まった状態で Home 取得・Restore を行う。
      releaseInitLoad1();
      await onOpenASaveStarted1;
      assert.deepEqual(await service.getSnapshot(), ["b"]);
      const restored = await service.restoreSnapshot();
      assert.deepEqual(restored, {
        requestedSessionIds: ["b"],
        openedSessionIds: ["b"],
        failures: [],
      });
      assert.deepEqual(bridge.listMonitorSessionIds(), ["b"]);

      // 先行保存を解放して Quit → 最終保存・新サービス再読込でも B のみ残る。
      releaseOpenASave1();
      await bridge.prepareSnapshotForQuit();
      await Promise.all(writes1);
      const restarted1 = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(rootSuccess),
        /** 新サービス再読込のみ。 */
        getSessionSummary: () => ({}),
        /** 再起動直後は窓なし。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 復元しない。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(await restarted1.getSnapshot(), ["b"]);
    } finally {
      releaseInitLoad1();
      releaseOpenASave1();
      await Promise.allSettled(writes1);
      await rm(rootSuccess, { recursive: true, force: true });
    }

    // 2. 初回読込が失敗した場合: 再読込可能なら B を守って A を除外、再読込不能なら既存ファイルを上書きしない。
    for (const recoverOnRetry of [true, false]) {
      const rootFail = await mkdtemp(
        join(tmpdir(), `withmate-init-load-fail-${String(recoverOnRetry)}-`),
      );
      const writes2: Promise<void>[] = [];
      let releaseInitLoad2!: () => void;
      const initLoadGate2 = new Promise<void>((resolve) => {
        releaseInitLoad2 = resolve;
      });
      try {
        const storage = new SessionWindowRestoreStorage(rootFail);
        await storage.saveSnapshot(["a", "b"]);
        let loadCalls = 0;
        let saveCalls = 0;
        let bridge!: SessionWindowBridge<StubWindow>;
        const service = new SessionWindowRestoreService({
          storage: {
            /** 1回目は必ず失敗させ、2回目以降は試験条件に応じて回復または失敗継続させる。 */
            async loadSnapshot() {
              loadCalls += 1;
              if (loadCalls === 1) {
                await initLoadGate2;
                throw new Error("initial load failed");
              }
              if (!recoverOnRetry) throw new Error("still unreadable");
              return storage.loadSnapshot();
            },
            /** 書込回数を観測しつつ実ファイルへ保存する。 */
            async saveSnapshot(ids) {
              saveCalls += 1;
              await storage.saveSnapshot(ids);
            },
          },
          /** 候補存在を返す。 */
          getSessionSummary: (id) => ({ id }),
          /** 実ブリッジ状態を渡す。 */
          getSessionWindowRestoreStates: () =>
            bridge.getSessionWindowRestoreStates(),
          /** 監視一覧へ復元する。 */
          restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
        });
        bridge = new SessionWindowBridge<StubWindow>({
          /** スタブ窓を作る。 */
          createWindow: () => new StubWindow(),
          /** 読込は即時完了させる。 */
          loadChatEntry: async () => undefined,
          /** 会話詳細は不要。 */
          getSession: () => null,
          /** 実行中なし。 */
          isRunInFlight: () => false,
          /** 確認なし。 */
          confirmCloseWhileRunning: () => false,
          /** 外部配信不要。 */
          broadcastOpenSessionWindowIds() {},
          /** 保存完了を待てるように記録する。 */
          persistOpenSessionWindowIds: (ids) => {
            const write = service.saveSnapshot(ids);
            writes2.push(write);
            return write;
          },
        });

        await bridge.openSessionWindow("a");
        assert.equal(await bridge.requestCloseSessionWindow("a"), true);
        releaseInitLoad2();
        await bridge.prepareSnapshotForQuit();
        await Promise.allSettled(writes2);

        if (recoverOnRetry) {
          assert.deepEqual(await storage.loadSnapshot(), ["b"]);
          const restarted = new SessionWindowRestoreService({
            storage: new SessionWindowRestoreStorage(rootFail),
            /** 新サービス再読込のみ。 */
            getSessionSummary: () => ({}),
            /** 再起動直後は窓なし。 */
            getSessionWindowRestoreStates: () => new Map(),
            /** 復元しない。 */
            restoreMonitorSession: () => undefined,
          });
          assert.deepEqual(await restarted.getSnapshot(), ["b"]);
        } else {
          assert.equal(saveCalls, 0);
          assert.deepEqual(await storage.loadSnapshot(), ["a", "b"]);
        }
      } finally {
        releaseInitLoad2();
        await Promise.allSettled(writes2);
        await rm(rootFail, { recursive: true, force: true });
      }
    }
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "Quit の下書きフラッシュ中および最終スナップショット保存開始後は Monitor の Close を dismissed とし一覧・保存結果を変えず、終了前と Quit 取消後は通常どおり Close できる"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-bridge.ts; src-electron/app/app-lifecycle-service.ts" }
  // fault = "Quit 最終保存の開始後に windowless の Monitor Close が hidden を返して一覧だけ消し、保存済み候補へ次回復活する"
  // observable = "終了前・flush失敗取消中/後・最終保存I/O停止中の closeSessionFromMonitor 戻り値、Monitor一覧、最終保存と新サービス再読込"
  // observation_boundary = "public-boundary"
  // scope = "session-window-bridge quit-boundary monitor close"
  // lifecycle = "permanent"
  // impact = "終了直前に閉じたはずの Session が次回起動時に復元候補として戻ってしまう"
  // distinction = "通常時の Close テストでは draftFlushGateActive・snapshotUpdatesSuspended 成立後の Monitor Close 競合を検出できない"
  // @end-test-value
  /** 終了前・Quit下書き保存失敗による取消後・最終保存I/O停止中それぞれでの Monitor Close 挙動と再起動候補の一致を確かめる。 */
  it("Quitの終了処理中はMonitor Closeをdismissedにして状態を変えず、終了前とQuit取消後は通常Closeできる", async () => {
    const root = await mkdtemp(join(tmpdir(), "withmate-quit-monitor-close-"));
    const writes: Promise<void>[] = [];
    const flushRequests: Array<{ window: StubWindow; requestId: string }> = [];
    let interceptFinalSave = false;
    let releaseFinalSave!: () => void;
    const finalSaveGate = new Promise<void>((resolve) => {
      releaseFinalSave = resolve;
    });
    let finalSaveStarted!: () => void;
    const onFinalSaveStarted = new Promise<void>((resolve) => {
      finalSaveStarted = resolve;
    });
    let bridge!: SessionWindowBridge<StubWindow>;

    try {
      const storage = new SessionWindowRestoreStorage(root);
      await storage.saveSnapshot(["a", "b", "c", "d"]);
      const service = new SessionWindowRestoreService({
        storage: {
          /** 実ファイルから候補を読み込む。 */
          loadSnapshot: () => storage.loadSnapshot(),
          /** Quit の最終保存だけをゲートで止め、その最中の Monitor Close を検証する。 */
          async saveSnapshot(ids) {
            if (interceptFinalSave) {
              interceptFinalSave = false;
              finalSaveStarted();
              await finalSaveGate;
            }
            await storage.saveSnapshot(ids);
          },
        },
        /** 候補存在を返す。 */
        getSessionSummary: (id) => ({ id }),
        /** 実ブリッジ状態を渡す。 */
        getSessionWindowRestoreStates: () =>
          bridge.getSessionWindowRestoreStates(),
        /** 監視一覧へ復元する。 */
        restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
      });
      bridge = new SessionWindowBridge<StubWindow>({
        /** スタブ窓を作る。 */
        createWindow: () => new StubWindow(),
        /** 読込は即時完了させる。 */
        loadChatEntry: async () => undefined,
        /** 会話詳細は不要。 */
        getSession: () => null,
        /** 実行中なし。 */
        isRunInFlight: () => false,
        /** 確認なし。 */
        confirmCloseWhileRunning: () => false,
        /** 外部配信不要。 */
        broadcastOpenSessionWindowIds() {},
        /** 保存完了を待てるように記録する。 */
        persistOpenSessionWindowIds: (ids) => {
          const write = service.saveSnapshot(ids);
          writes.push(write);
          return write;
        },
        /** 明示 Close の除外経路を接続する。 */
        onSessionExplicitlyClosed: (id) => {
          writes.push(service.forgetSessions([id]));
        },
        /** 下書き保存要求を記録し、失敗取消と成功完了をテスト側から制御する。 */
        sendDraftFlushRequest: (window, request) => {
          flushRequests.push({ window, requestId: request.requestId });
        },
        /** 窓自体を送信元識別子として返す。 */
        getWindowSender: (window) => window,
      });

      await service.restoreSnapshot();
      const windowC = await bridge.openSessionWindow("c");
      await Promise.all(writes);

      // 1. 終了以前の通常 Close は従来どおり成功し候補から外れる。
      assert.equal(await bridge.closeSessionFromMonitor("a"), "hidden");
      await Promise.all(writes);
      assert.deepEqual(
        new Set(bridge.listMonitorSessionIds()),
        new Set(["b", "c", "d"]),
      );
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["b", "c", "d"]),
      );

      // 2. Quit 下書きフラッシュ中（draftFlushGateActive）は Monitor Close を dismissed とし一覧も保存も変えない。
      const failedQuitFlush = bridge.flushSessionWindowDrafts();
      assert.equal(flushRequests.length, 1);
      assert.equal(await bridge.closeSessionFromMonitor("b"), "dismissed");
      assert.equal(await bridge.closeSessionFromMonitor("c"), "dismissed");
      assert.deepEqual(
        new Set(bridge.listMonitorSessionIds()),
        new Set(["b", "c", "d"]),
      );

      // 3. 下書きフラッシュ失敗で Quit が取り消された後は通常どおり Close できる。
      bridge.acknowledgeDraftFlush(flushRequests[0].requestId, windowC, false);
      assert.equal(await failedQuitFlush, false);
      assert.equal(await bridge.closeSessionFromMonitor("b"), "hidden");
      await Promise.all(writes);
      assert.deepEqual(
        new Set(bridge.listMonitorSessionIds()),
        new Set(["c", "d"]),
      );
      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["c", "d"]),
      );

      // 4. Quit がコミットし最終スナップショット保存が進行中の間は Monitor Close を dismissed にし、一覧・保存結果を変えない。
      const committedQuitFlush = bridge.flushSessionWindowDrafts();
      assert.equal(flushRequests.length, 2);
      bridge.acknowledgeDraftFlush(flushRequests[1].requestId, windowC, true);
      assert.equal(await committedQuitFlush, true);

      interceptFinalSave = true;
      const finalSave = bridge.prepareSnapshotForQuit();
      await onFinalSaveStarted;
      assert.equal(await bridge.closeSessionFromMonitor("d"), "dismissed");
      assert.equal(await bridge.closeSessionFromMonitor("c"), "dismissed");
      assert.deepEqual(
        new Set(bridge.listMonitorSessionIds()),
        new Set(["c", "d"]),
      );

      releaseFinalSave();
      await finalSave;
      await Promise.all(writes);

      assert.deepEqual(
        new Set(await storage.loadSnapshot()),
        new Set(["c", "d"]),
      );
      const restarted = new SessionWindowRestoreService({
        storage: new SessionWindowRestoreStorage(root),
        /** 再読込確認のみ。 */
        getSessionSummary: () => ({}),
        /** 再起動直後は窓なし。 */
        getSessionWindowRestoreStates: () => new Map(),
        /** 復元は行わない。 */
        restoreMonitorSession: () => undefined,
      });
      assert.deepEqual(
        new Set(await restarted.getSnapshot()),
        new Set(["c", "d"]),
      );
    } finally {
      releaseFinalSave();
      await Promise.allSettled(writes);
      await rm(root, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "missing 除去の保存は投入時点の現在集合を使い、先行保存待ち中に続いた Close・Open の書込順を逆転させない"
  // oracle = { type = "contract", ref = "src-electron/windows/session-window-restore-service.ts" }
  // fault = "missing 除去の保存がキュー実行時点の currentSessionIds を先読みし、後続の空保存で新しい状態を一度上書きする"
  // observable = "先行保存解放後に storage.saveSnapshot へ渡された集合列"
  // observation_boundary = "public-boundary"
  // scope = "session-window-restore missing-removal write ordering"
  // lifecycle = "permanent"
  // @end-test-value
  /** 先行保存の待機中に missing 除去・Close・Open が並んでも、投入順の集合列で保存する。 */
  it("missing除去の保存は投入時点の現在集合を保ち後続の開閉順を逆転させない", async () => {
    let releaseFirstSave!: () => void;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    let firstSaveStarted!: () => void;
    const onFirstSaveStarted = new Promise<void>((resolve) => {
      firstSaveStarted = resolve;
    });
    const savedHistory: string[][] = [];
    const service = new SessionWindowRestoreService({
      storage: {
        /** missing になる候補を1件だけ供給する。 */
        async loadSnapshot() {
          return ["missing-id"];
        },
        /** 最初の保存だけ保留し、後続の missing 除去・Close・Open の保存順を記録する。 */
        async saveSnapshot(ids) {
          savedHistory.push([...ids]);
          if (savedHistory.length === 1) {
            firstSaveStarted();
            await firstSaveGate;
          }
        },
      },
      /** missing 除去経路だけを走らせる。 */
      getSessionSummary: () => null,
      /** 既存窓による除外は発生させない。 */
      getSessionWindowRestoreStates: () => new Map(),
      /** 復元対象がないため呼ばれない。 */
      restoreMonitorSession: () => undefined,
    });

    await service.getSnapshot();
    const openA = service.saveSnapshot(["a"]);
    await onFirstSaveStarted;

    const restored = await service.restoreSnapshot();
    assert.deepEqual(restored.failures, [
      { sessionId: "missing-id", reason: "missing" },
    ]);
    const closeA = service.saveSnapshot([]);
    const openB = service.saveSnapshot(["b"]);

    releaseFirstSave();
    await Promise.all([openA, closeA, openB]);
    assert.deepEqual(savedHistory, [["missing-id", "a"], ["a"], [], ["b"]]);
  });
});
