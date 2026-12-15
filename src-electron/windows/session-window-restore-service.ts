import type { Awaitable } from "../storage/persistent-store-lifecycle-service.js";
import {
  normalizeSessionWindowRestoreIds,
  type SessionWindowRestoreResult,
} from "../../src-shared/window/session-window-restore.js";
import type { SessionWindowRestoreState } from "./session-window-bridge.js";

/** 次回起動で復元する Session ID の永続化境界。 */
type SessionWindowRestoreStorageLike = {
  /** 前回保存した復元対象の ID を読み込む。 */
  loadSnapshot(): Promise<string[]>;
  /** 復元対象の ID の集合を現在のスナップショットとして保存する。 */
  saveSnapshot(sessionIds: readonly string[]): Promise<void>;
};

/** 復元対象を保存・検証し、ウィンドウを作らず監視一覧へ戻すための接続口。 */
type SessionWindowRestoreServiceDeps = {
  storage: SessionWindowRestoreStorageLike;
  /** 復元前に対象 Session の要約が存在するか確認する。会話本文は読まず、未存在と読み取り失敗を区別する。 */
  getSessionSummary(sessionId: string): Awaitable<unknown | null>;
  /** 復元開始時に既存のウィンドウと監視保持の状態を区別する。 */
  getSessionWindowRestoreStates(): ReadonlyMap<
    string,
    SessionWindowRestoreState
  >;
  /** ウィンドウを生成せずに対象 Session を監視一覧へ復元する。 */
  restoreMonitorSession(sessionId: string): Awaitable<void>;
  /** 監視一覧へ復元した Session 群を Home と独立 Monitor へ通知する。 */
  onMonitorSessionsRestored?(sessionIds: readonly string[]): void;
  /** 現在の復元候補を購読側へ通知する。通知の失敗で復元結果を覆さない。 */
  onRestoreSetChanged?(sessionIds: readonly string[]): void;
  /** 消失候補の整理などで保存に失敗した場合の診断通知。 */
  onSnapshotPersistenceError?(error: unknown): void;
};

/** 前回からの復元候補と今回開いたウィンドウを別々に管理し、読込・除外・保存を一方向のキューで直列化する。 */
export class SessionWindowRestoreService {
  private pendingLoad: Promise<void> | null = null;
  private restoreSet: string[] = [];
  private restoreSetKnown = false;
  /** 前回スナップショットが未確定の間に確定した明示 Close・削除の除外対象。前回分の読込確定まで保持する。 */
  private readonly forgottenSessionIds = new Set<string>();
  private currentSessionIds: string[] = [];
  private operationTail: Promise<void> = Promise.resolve();

  /** 前回のスナップショットを単一キューの先頭で読み込み、後続の取得・保存・除外を順序立てて処理できるようにする。 */
  constructor(private readonly deps: SessionWindowRestoreServiceDeps) {
    this.pendingLoad = this.enqueueLoad(false);
  }

  /** 未復元の ID のコピーを返し、まだ読み取りが確定していないときだけ単一キュー上で再試行する。 */
  async getSnapshot(): Promise<string[]> {
    if (!this.restoreSetKnown) {
      const loading = (this.pendingLoad ??= this.enqueueLoad(true));
      try {
        await loading;
      } catch (error) {
        if (this.pendingLoad === loading) this.pendingLoad = null;
        throw error;
      }
    }
    return [...this.restoreSet];
  }

  /** 実際に開いたウィンドウを記録し、前回からの未処理候補と突き合わせて保存を直列化する。 */
  saveSnapshot(sessionIds: readonly string[]): Promise<void> {
    const normalized = normalizeSessionWindowRestoreIds(sessionIds);
    if (!normalized) {
      return Promise.reject(
        new TypeError("The Session Window restore snapshot is invalid."),
      );
    }
    const previousSessionIds = this.currentSessionIds;
    this.currentSessionIds = normalized;
    const closedSessionIds = new Set(
      previousSessionIds.filter((sessionId) => !normalized.includes(sessionId)),
    );
    if (closedSessionIds.size > 0) {
      if (this.restoreSetKnown) {
        // 既知候補への明示 Close 除外と通知は、ファイル保存 I/O を待たず即座にメモリへ反映する。
        this.removeFromKnownRestoreSet(closedSessionIds);
      } else {
        // 初回読込の未完了・失敗中も同期的に除外保留へ積み、読込公開や先行保存と一貫させる。
        for (const sessionId of closedSessionIds) {
          this.forgottenSessionIds.add(sessionId);
        }
      }
    }
    return this.enqueue(async () => {
      if (!this.restoreSetKnown && this.forgottenSessionIds.size > 0) {
        // 明示 Close・削除の除外保留がある間は既存候補を再読込し、前回分にだけ除外を適用して現在有効な集合を統合する。
        // 再読込も失敗する場合は既存ファイルを上書きせず、呼び出し元の診断・ベストエフォートに委ねる。
        const loaded = normalizeSessionWindowRestoreIds(
          await this.deps.storage.loadSnapshot(),
        );
        if (!loaded) {
          throw new Error("The Session Window restore snapshot is invalid.");
        }
        this.restoreSet = loaded.filter(
          (sessionId) => !this.forgottenSessionIds.has(sessionId),
        );
        this.forgottenSessionIds.clear();
        this.restoreSetKnown = true;
        this.pendingLoad = null;
        this.notifyRestoreSetChanged();
        await this.deps.storage.saveSnapshot(
          normalizeSessionWindowRestoreIds([
            ...this.restoreSet,
            ...normalized,
          ])!,
        );
        return;
      }
      if (this.restoreSetKnown) {
        if (closedSessionIds.size > 0) {
          this.removeFromKnownRestoreSet(closedSessionIds);
        }
        await this.deps.storage.saveSnapshot(
          normalizeSessionWindowRestoreIds([
            ...this.restoreSet,
            ...normalized,
          ])!,
        );
        return;
      }
      // 除外保留がない未読込状態では、既存の回復方針に従い現在集合で保存先を修復する。
      await this.deps.storage.saveSnapshot(normalized);
      if (!this.restoreSetKnown) {
        // 復旧の書き込みを待っている間に出された終了要求のほうが新しい意思を示す。
        this.forgottenSessionIds.clear();
        this.restoreSet = normalized.filter((sessionId) =>
          this.currentSessionIds.includes(sessionId),
        );
        this.restoreSetKnown = true;
        this.pendingLoad = null;
        this.notifyRestoreSetChanged();
      }
    });
  }

  /** 削除または明示閉鎖された Session を未復元候補と保存済みスナップショットから除外する。 */
  forgetSessions(sessionIds: readonly string[]): Promise<void> {
    const removedIds = new Set(
      sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean),
    );
    if (removedIds.size === 0) return Promise.resolve();
    if (!this.restoreSetKnown) {
      // 未読込または一時読込失敗中は保存先を根拠なく上書きせず、読込回復時に前回分へ適用する。
      for (const sessionId of removedIds) {
        this.forgottenSessionIds.add(sessionId);
      }
      return this.enqueue(async () => {
        if (!this.restoreSetKnown) return;
        if (!this.removeFromKnownRestoreSet(removedIds)) return;
        await this.persistCurrentRestoreSnapshotBestEffort();
      });
    }
    if (!this.removeFromKnownRestoreSet(removedIds)) {
      return Promise.resolve();
    }
    return this.enqueue(() => this.persistCurrentRestoreSnapshotBestEffort());
  }

  /** 既存ウィンドウには触れず、未監視の候補だけを要約確認のうえで監視一覧へ復元する。対象別の失敗は後続を止めない。 */
  async restoreSnapshot(): Promise<SessionWindowRestoreResult> {
    const restoreSessionIds = await this.getSnapshot();
    const initialWindowStates = this.deps.getSessionWindowRestoreStates();
    /** 既に確定済みウィンドウまたは監視保持にある対象は再復元を要しない。 */
    const isAlreadyInMonitor = (sessionId: string) => {
      const kind = initialWindowStates.get(sessionId)?.kind;
      return kind === "settled-open" || kind === "monitor-only";
    };
    const candidates = restoreSessionIds.filter(
      (sessionId) => !isAlreadyInMonitor(sessionId),
    );
    this.restoreSet = this.restoreSet.filter(
      (sessionId) => !isAlreadyInMonitor(sessionId),
    );
    const requestedSessionIds: string[] = [];
    const openedSessionIds: string[] = [];
    const failures: SessionWindowRestoreResult["failures"] = [];
    let missingRemoved = false;

    for (const sessionId of candidates) {
      // 手動で開いてから閉じると、まだ復元処理していない対象が消費されることがある。
      if (!this.restoreSet.includes(sessionId)) continue;
      requestedSessionIds.push(sessionId);

      let session: unknown | null;
      try {
        session = await this.deps.getSessionSummary(sessionId);
      } catch {
        failures.push({ sessionId, reason: "unreadable" });
        continue;
      }
      if (!session) {
        failures.push({ sessionId, reason: "missing" });
        this.restoreSet = this.restoreSet.filter(
          (candidate) => candidate !== sessionId,
        );
        missingRemoved = true;
        continue;
      }
      const restoreIndex = this.restoreSet.indexOf(sessionId);
      if (restoreIndex === -1) {
        requestedSessionIds.pop();
        continue;
      }
      this.restoreSet = this.restoreSet.filter(
        (candidate) => candidate !== sessionId,
      );
      try {
        await this.deps.restoreMonitorSession(sessionId);
        openedSessionIds.push(sessionId);
      } catch {
        if (!this.restoreSet.includes(sessionId)) {
          this.restoreSet.splice(
            Math.min(restoreIndex, this.restoreSet.length),
            0,
            sessionId,
          );
        }
        failures.push({ sessionId, reason: "open-failed" });
      }
    }

    if (missingRemoved) {
      void this.saveSnapshot(this.currentSessionIds).catch((error) => {
        this.deps.onSnapshotPersistenceError?.(error);
      });
    }
    if (openedSessionIds.length > 0) {
      this.notifyMonitorSessionsRestored(openedSessionIds);
    }
    this.notifyRestoreSetChanged();

    return { requestedSessionIds, openedSessionIds, failures };
  }

  /** 監視一覧へ復元した Session 群を通知する。通知の例外は復元結果へ伝えない。 */
  private notifyMonitorSessionsRestored(sessionIds: readonly string[]): void {
    try {
      this.deps.onMonitorSessionsRestored?.(sessionIds);
    } catch {
      // renderer への通知に失敗しても、invoke の結果が正規の投影結果であることは変わらない。
    }
  }

  /** 更新後の復元候補を通知する。通知の例外は読み取りや復元の結果へ伝えない。 */
  private notifyRestoreSetChanged(): void {
    try {
      this.deps.onRestoreSetChanged?.(this.restoreSet);
    } catch {
      // renderer への通知に失敗しても、invoke の結果が正規の投影結果であることは変わらない。
    }
  }

  /** 読込・保存・除外のストレージ操作を一方向の単一キューへ直列化する。 */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.operationTail.then(operation);
    this.operationTail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** 未確定の候補読込を単一キューへ積む。失敗は呼び出し元が観測した時点で合流先を解放し、無操作で自動再試行しない。 */
  private enqueueLoad(notify: boolean): Promise<void> {
    const loading = this.enqueue(async () => {
      if (!this.restoreSetKnown) {
        await this.loadRestoreSet(notify);
      }
    });
    // コンストラクター直後の初回読込が未観測のまま reject しても未処理拒否にしない。
    void loading.catch(() => undefined);
    return loading;
  }

  /** 確定済みの未復元候補から指定 ID を除き、変化があった場合だけ通知して true を返す。 */
  private removeFromKnownRestoreSet(removedIds: ReadonlySet<string>): boolean {
    const nextRestoreSet = this.restoreSet.filter(
      (sessionId) => !removedIds.has(sessionId),
    );
    if (nextRestoreSet.length === this.restoreSet.length) {
      return false;
    }
    this.restoreSet = nextRestoreSet;
    this.notifyRestoreSetChanged();
    return true;
  }

  /** 現在の未復元候補と有効集合を合成して保存し、失敗時は診断通知へ渡す。 */
  private async persistCurrentRestoreSnapshotBestEffort(): Promise<void> {
    try {
      await this.deps.storage.saveSnapshot(
        normalizeSessionWindowRestoreIds([
          ...this.restoreSet,
          ...this.currentSessionIds,
        ])!,
      );
    } catch (error) {
      this.deps.onSnapshotPersistenceError?.(error);
    }
  }

  /** 保存済みの ID を検証して復元候補を確定し、未読込中の除外保留も反映して指定時だけ更新を通知する。 */
  private async loadRestoreSet(notify: boolean): Promise<void> {
    const normalized = normalizeSessionWindowRestoreIds(
      await this.deps.storage.loadSnapshot(),
    );
    if (!normalized)
      throw new Error("The Session Window restore snapshot is invalid.");
    const filtered =
      this.forgottenSessionIds.size > 0
        ? normalized.filter(
            (sessionId) => !this.forgottenSessionIds.has(sessionId),
          )
        : normalized;
    const removedWhileUnloaded = filtered.length !== normalized.length;
    this.forgottenSessionIds.clear();
    this.restoreSet = filtered;
    this.restoreSetKnown = true;
    this.pendingLoad = null;
    if (notify) this.notifyRestoreSetChanged();
    if (removedWhileUnloaded) {
      await this.persistCurrentRestoreSnapshotBestEffort();
    }
  }
}
