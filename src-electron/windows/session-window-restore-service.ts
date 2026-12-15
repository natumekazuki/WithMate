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

/** 前回からの復元候補と今回開いたウィンドウを別々に管理し、保存と復元に反映する。 */
export class SessionWindowRestoreService {
  private restoreSetLoaded: Promise<void> | null;
  private restoreSet: string[] = [];
  private restoreSetKnown = false;
  private readonly forgottenSessionIds = new Set<string>();
  private currentSessionIds: string[] = [];
  private writeTail: Promise<void>;

  /** 前回のスナップショットを先に読み、初回の読み込み結果にかかわらず後続保存を待ち行列に載せられるようにする。 */
  constructor(private readonly deps: SessionWindowRestoreServiceDeps) {
    this.restoreSetLoaded = this.loadRestoreSet(false);
    this.writeTail = this.restoreSetLoaded.then(
      () => undefined,
      () => undefined,
    );
  }

  /** 未復元の ID のコピーを返し、まだ読み取りが確定していないときだけ先行保存後に再試行する。 */
  async getSnapshot(): Promise<string[]> {
    // 復元対象の集合が不明な場合にだけ、先行する書き込みを待って読み取りを再試行する。
    // その間に保存が成功し、スナップショットが既に修復されている場合がある。
    const loading = (this.restoreSetLoaded ??= this.writeTail.then(() => {
      if (!this.restoreSetKnown) return this.loadRestoreSet(true);
    }));
    try {
      await loading;
    } catch (error) {
      if (this.restoreSetLoaded === loading) this.restoreSetLoaded = null;
      throw error;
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
    // 再度有効な開窓または明示復元の対象になった ID は、未反映の除外保留から外す。
    for (const sessionId of normalized) {
      this.forgottenSessionIds.delete(sessionId);
    }
    const write = this.writeTail.then(async () => {
      if (!this.restoreSetKnown && this.restoreSetLoaded) {
        try {
          await this.restoreSetLoaded;
        } catch {
          // 初期読込の失敗は除外保留の有無に応じて後続の回復方針を切り替える。
        }
      }
      if (!this.restoreSetKnown && this.forgottenSessionIds.size > 0) {
        for (const sessionId of closedSessionIds) {
          this.forgottenSessionIds.add(sessionId);
        }
        // 明示 Close・削除の除外保留がある間は既存候補を再読込して対象だけ除外する。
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
        this.restoreSetLoaded = Promise.resolve();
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
        const previousRestoreSetSize = this.restoreSet.length;
        this.restoreSet = this.restoreSet.filter(
          (sessionId) => !closedSessionIds.has(sessionId),
        );
        if (this.restoreSet.length !== previousRestoreSetSize) {
          this.notifyRestoreSetChanged();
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
        this.restoreSetLoaded = Promise.resolve();
        this.notifyRestoreSetChanged();
      }
    });
    this.writeTail = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
  }

  /** 削除された Session を未復元候補と保存済みスナップショットから除外する。 */
  forgetSessions(sessionIds: readonly string[]): Promise<void> {
    const removedIds = new Set(
      sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean),
    );
    if (removedIds.size === 0) return Promise.resolve();
    if (!this.restoreSetKnown) {
      // 未読込または一時読込失敗中は保存先を根拠なく上書きせず、読込回復時に除外を反映する。
      for (const sessionId of removedIds) {
        this.forgottenSessionIds.add(sessionId);
      }
      return (this.restoreSetLoaded ?? Promise.resolve()).then(
        () => undefined,
        () => undefined,
      );
    }
    const nextRestoreSet = this.restoreSet.filter(
      (sessionId) => !removedIds.has(sessionId),
    );
    if (nextRestoreSet.length === this.restoreSet.length) {
      return Promise.resolve();
    }
    this.restoreSet = nextRestoreSet;
    this.notifyRestoreSetChanged();
    const write = this.writeTail
      .then(async () => {
        await this.deps.storage.saveSnapshot(
          normalizeSessionWindowRestoreIds([
            ...this.restoreSet,
            ...this.currentSessionIds,
          ])!,
        );
      })
      .catch((error) => {
        this.deps.onSnapshotPersistenceError?.(error);
      });
    this.writeTail = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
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

  /** 保存済みの ID を検証して復元候補を確定し、未読込中に記録された削除も反映したうえで指定時だけ更新を通知する。 */
  private async loadRestoreSet(notify: boolean): Promise<void> {
    const normalized = normalizeSessionWindowRestoreIds(
      await this.deps.storage.loadSnapshot(),
    );
    if (!normalized)
      throw new Error("The Session Window restore snapshot is invalid.");
    let filtered = normalized;
    let removedWhileUnloaded = false;
    for (;;) {
      if (this.forgottenSessionIds.size > 0) {
        const next = filtered.filter(
          (sessionId) => !this.forgottenSessionIds.has(sessionId),
        );
        if (next.length !== filtered.length) removedWhileUnloaded = true;
        filtered = next;
        this.forgottenSessionIds.clear();
      }
      if (!removedWhileUnloaded) break;
      try {
        await this.deps.storage.saveSnapshot(
          normalizeSessionWindowRestoreIds([
            ...filtered,
            ...this.currentSessionIds,
          ])!,
        );
      } catch (error) {
        this.deps.onSnapshotPersistenceError?.(error);
      }
      if (this.forgottenSessionIds.size === 0) break;
      removedWhileUnloaded = false;
    }
    this.restoreSet = filtered;
    this.restoreSetKnown = true;
    if (notify) this.notifyRestoreSetChanged();
  }
}
