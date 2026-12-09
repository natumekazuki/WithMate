import type {
  LiveSessionRunState,
  ProviderQuotaTelemetry,
  SessionContextTelemetry,
} from "../../src-shared/session/runtime-state.js";
import type {
  ProviderQuotaObservation,
  ProviderQuotaObservationResult,
} from "../provider-usage/provider-quota-observation.js";

/** 利用枠の定期取得と、失敗後の再取得を抑える基準間隔（ミリ秒）。 */
export const PROVIDER_QUOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const PROVIDER_QUOTA_MIN_REFRESH_INTERVAL_MS = 60 * 1000;

/** 利用枠の取得処理が返す単一の成功観測結果。未対応や枠なしは null。 */
export type ProviderQuotaRefreshCallback = (
  signal: AbortSignal,
) => Promise<ProviderQuotaObservationResult | null>;

/** 利用枠、コンテキスト使用量、ライブ実行の変化をそれぞれ配信するための通知先。 */
type SessionObservabilityServiceOptions = {
  onProviderQuotaTelemetryChanged: (
    providerId: string,
    telemetry: ProviderQuotaTelemetry | null,
  ) => void;
  /** 実測として成功した利用枠観測だけを通知する。loading・error・unsupported・clear では呼ばれない。 */
  onProviderQuotaObserved?: (
    observation: ProviderQuotaObservation,
  ) => void | Promise<void>;
  onSessionContextTelemetryChanged: (
    sessionId: string,
    telemetry: SessionContextTelemetry | null,
  ) => void;
  onLiveSessionRunChanged: (
    sessionId: string,
    state: LiveSessionRunState | null,
  ) => void;
};

/** プロバイダー別の利用枠と Session 別の実行表示をメモリで管理し、利用枠の取得を調整する。 */
export class SessionObservabilityService {
  private readonly liveSessionRuns = new Map<string, LiveSessionRunState>();
  private readonly providerQuotaTelemetryByProvider = new Map<
    string,
    ProviderQuotaTelemetry
  >();
  private readonly sessionContextTelemetryBySessionId = new Map<
    string,
    SessionContextTelemetry
  >();
  private readonly providerQuotaRefreshPromises = new Map<
    string,
    {
      promise: Promise<ProviderQuotaTelemetry | null>;
      controller: AbortController;
    }
  >();
  private readonly providerQuotaRefreshTimers = new Map<
    string,
    NodeJS.Timeout[]
  >();
  private readonly providerQuotaPollingTimers = new Map<
    string,
    NodeJS.Timeout
  >();
  private readonly providerQuotaRetryNotBefore = new Map<string, number>();
  private readonly providerQuotaSuccessNotBefore = new Map<string, number>();
  private readonly providerQuotaFullSnapshotUpdatedAt = new Map<
    string,
    number
  >();
  private readonly providerQuotaSnapshotUpdatedAt = new Map<
    string,
    Map<string, number>
  >();
  private readonly providerQuotaTrailingTimers = new Map<
    string,
    NodeJS.Timeout
  >();
  private readonly providerQuotaOperations = new Set<
    Promise<ProviderQuotaTelemetry | null>
  >();
  private readonly providerQuotaObservationWrites = new Set<Promise<void>>();
  private disposed = false;

  /** 取得した状態を表示側へ伝える各通知先を設定する。 */
  public constructor(
    private readonly options: SessionObservabilityServiceOptions,
  ) {}

  /** 利用枠の取得と予約を中断し、キャッシュと実行表示を破棄する。破棄後の利用枠更新は公開しない。 */
  public dispose(): void {
    this.disposed = true;
    this.clearAllProviderQuotaTelemetry();
    this.providerQuotaTelemetryByProvider.clear();
    this.providerQuotaFullSnapshotUpdatedAt.clear();
    this.providerQuotaSnapshotUpdatedAt.clear();
    this.sessionContextTelemetryBySessionId.clear();
    this.liveSessionRuns.clear();
  }

  /** 現在キャッシュしているプロバイダーの利用枠を返す。未取得なら null。 */
  public getProviderQuotaTelemetry(
    providerId: string,
  ): ProviderQuotaTelemetry | null {
    return this.providerQuotaTelemetryByProvider.get(providerId) ?? null;
  }

  /** 現在追跡する利用枠取得と、その成功観測の永続化がすべて確定するまで待つ。 */
  public async waitForProviderQuotaRefreshes(): Promise<void> {
    while (
      this.providerQuotaOperations.size > 0 ||
      this.providerQuotaObservationWrites.size > 0
    ) {
      await Promise.allSettled([
        ...this.providerQuotaOperations,
        ...this.providerQuotaObservationWrites,
      ]);
    }
  }

  /** キャッシュと表示向けの現在値通知だけを更新し、履歴向けの成功観測は発行しない。 */
  private setProviderQuotaTelemetryState(
    providerId: string,
    telemetry: ProviderQuotaTelemetry | null,
  ): void {
    if (this.disposed) return;
    if (telemetry) {
      this.providerQuotaTelemetryByProvider.set(providerId, telemetry);
    } else {
      this.providerQuotaTelemetryByProvider.delete(providerId);
    }

    this.options.onProviderQuotaTelemetryChanged(providerId, telemetry);
  }

  /** ISO 時刻文字列をエポックミリ秒へ変換し、欠損・不正値は null とする。 */
  private parseTimestampMs(value: string | null | undefined): number | null {
    if (!value) return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /** 単発枠 push の snapshot だけを既存キャッシュへ反映し、遅着による巻き戻し・別枠消失・重複を防ぐ。 */
  private mergeProviderQuotaTelemetry(
    providerId: string,
    current: ProviderQuotaTelemetry | null,
    incoming: ProviderQuotaTelemetry,
  ): ProviderQuotaTelemetry | null {
    const incomingUpdatedAtMs = this.parseTimestampMs(incoming.updatedAt);
    const fullUpdatedAtMs =
      this.providerQuotaFullSnapshotUpdatedAt.get(providerId) ?? null;
    const existingKeyTimestamps =
      this.providerQuotaSnapshotUpdatedAt.get(providerId);
    const nextKeyTimestamps = new Map(existingKeyTimestamps);
    const snapshotsByKey = new Map(
      (current?.snapshots ?? []).map((snapshot) => [
        snapshot.quotaKey,
        snapshot,
      ]),
    );

    let applied = false;
    for (const snapshot of incoming.snapshots) {
      const existingKeyMs = existingKeyTimestamps?.get(snapshot.quotaKey);
      let baselineMs: number | null = fullUpdatedAtMs;
      if (
        existingKeyMs !== undefined &&
        (baselineMs === null || existingKeyMs > baselineMs)
      ) {
        baselineMs = existingKeyMs;
      }
      if (
        baselineMs !== null &&
        (incomingUpdatedAtMs === null || incomingUpdatedAtMs < baselineMs)
      ) {
        continue;
      }
      snapshotsByKey.set(snapshot.quotaKey, snapshot);
      if (incomingUpdatedAtMs !== null) {
        nextKeyTimestamps.set(snapshot.quotaKey, incomingUpdatedAtMs);
      }
      applied = true;
    }

    if (!applied) return null;
    this.providerQuotaSnapshotUpdatedAt.set(providerId, nextKeyTimestamps);

    const currentUpdatedAtMs = this.parseTimestampMs(current?.updatedAt);
    const updatedAt =
      incomingUpdatedAtMs !== null &&
      (currentUpdatedAtMs === null || incomingUpdatedAtMs >= currentUpdatedAtMs)
        ? incoming.updatedAt
        : (current?.updatedAt ?? incoming.updatedAt);

    if (!current) {
      return {
        ...incoming,
        updatedAt,
        snapshots: [...snapshotsByKey.values()].sort((left, right) =>
          left.quotaKey.localeCompare(right.quotaKey),
        ),
      };
    }

    return {
      ...current,
      provider: incoming.provider,
      updatedAt,
      snapshots: [...snapshotsByKey.values()].sort((left, right) =>
        left.quotaKey.localeCompare(right.quotaKey),
      ),
    };
  }

  /** 成功した実測の現在値を反映し、有効な枠があれば履歴向けの成功観測を一度だけ通知する。 */
  private recordObservedProviderQuota(
    providerId: string,
    result: ProviderQuotaObservationResult,
  ): void {
    if (this.disposed) return;
    if (result.telemetryUpdateMode === "merge") {
      if (result.telemetry) {
        // 部分 push は対象キーだけを反映し、完全 pull の更新時刻は進めない。
        const merged = this.mergeProviderQuotaTelemetry(
          providerId,
          this.getProviderQuotaTelemetry(providerId),
          result.telemetry,
        );
        if (merged) {
          this.setProviderQuotaTelemetryState(providerId, merged);
        }
      }
    } else if (result.telemetry) {
      this.setProviderQuotaTelemetryState(providerId, result.telemetry);
      const parsedUpdatedAt = this.parseTimestampMs(
        result.telemetry.updatedAt ?? result.telemetryObservedAt,
      );
      if (parsedUpdatedAt !== null) {
        this.providerQuotaFullSnapshotUpdatedAt.set(
          providerId,
          parsedUpdatedAt,
        );
        this.providerQuotaSnapshotUpdatedAt.set(
          providerId,
          new Map(
            result.telemetry.snapshots.map((snapshot) => [
              snapshot.quotaKey,
              parsedUpdatedAt,
            ]),
          ),
        );
      } else {
        this.providerQuotaFullSnapshotUpdatedAt.delete(providerId);
        this.providerQuotaSnapshotUpdatedAt.delete(providerId);
      }
    } else {
      // 成功した完全取得で表示可能な枠が 0 件になった場合、現在値は空にしつつ完全取得時刻を保持して遅着 push の復活を防ぐ。
      this.setProviderQuotaTelemetryState(providerId, null);
      this.providerQuotaSnapshotUpdatedAt.delete(providerId);
      const parsedObservedAt = this.parseTimestampMs(
        result.telemetryObservedAt ?? result.observation?.observedAt,
      );
      if (parsedObservedAt !== null) {
        this.providerQuotaFullSnapshotUpdatedAt.set(
          providerId,
          parsedObservedAt,
        );
      } else {
        this.providerQuotaFullSnapshotUpdatedAt.delete(providerId);
      }
    }
    const status = result.telemetry?.status;
    if (
      status === "loading" ||
      status === "error" ||
      status === "unsupported"
    ) {
      return;
    }
    const listener = this.options.onProviderQuotaObserved;
    const observation = result.observation;
    if (!listener || !observation || observation.entries.length === 0) return;
    const write = Promise.resolve()
      .then(() => listener(observation))
      .catch(() => undefined)
      .finally(() => {
        this.providerQuotaObservationWrites.delete(write);
      });
    this.providerQuotaObservationWrites.add(write);
  }

  /** 有効なサービスで利用枠を差し替える。null はキャッシュ消去のみ行い、成功観測は現在値と履歴の両方へ流す。 */
  public setProviderQuotaTelemetry(
    providerId: string,
    result: ProviderQuotaObservationResult | null,
  ): void {
    if (this.disposed) return;
    if (!result) {
      this.providerQuotaFullSnapshotUpdatedAt.delete(providerId);
      this.providerQuotaSnapshotUpdatedAt.delete(providerId);
      this.setProviderQuotaTelemetryState(providerId, null);
      return;
    }
    this.recordObservedProviderQuota(providerId, result);
  }

  /** 指定プロバイダーの取得を中断し、再試行制限・予約・定期監視・キャッシュをまとめて取り除く。 */
  public clearProviderQuotaTelemetry(providerId: string): void {
    this.providerQuotaRefreshPromises.get(providerId)?.controller.abort();
    this.providerQuotaRefreshPromises.delete(providerId);
    this.providerQuotaRetryNotBefore.delete(providerId);
    this.providerQuotaSuccessNotBefore.delete(providerId);
    this.providerQuotaFullSnapshotUpdatedAt.delete(providerId);
    this.providerQuotaSnapshotUpdatedAt.delete(providerId);
    clearTimeout(this.providerQuotaTrailingTimers.get(providerId));
    this.providerQuotaTrailingTimers.delete(providerId);
    clearInterval(this.providerQuotaPollingTimers.get(providerId));
    this.providerQuotaPollingTimers.delete(providerId);
    const scheduledTimers =
      this.providerQuotaRefreshTimers.get(providerId) ?? [];
    for (const timer of scheduledTimers) {
      clearTimeout(timer);
    }
    this.providerQuotaRefreshTimers.delete(providerId);
    this.setProviderQuotaTelemetryState(providerId, null);
  }

  /** 値だけでなく取得中・予約中のプロバイダーも含め、利用枠の追跡を全件消去する。 */
  public clearAllProviderQuotaTelemetry(): void {
    const providerIds = new Set<string>([
      ...this.providerQuotaTelemetryByProvider.keys(),
      ...this.providerQuotaRefreshPromises.keys(),
      ...this.providerQuotaRefreshTimers.keys(),
      ...this.providerQuotaPollingTimers.keys(),
      ...this.providerQuotaRetryNotBefore.keys(),
      ...this.providerQuotaSuccessNotBefore.keys(),
      ...this.providerQuotaFullSnapshotUpdatedAt.keys(),
      ...this.providerQuotaSnapshotUpdatedAt.keys(),
      ...this.providerQuotaTrailingTimers.keys(),
    ]);
    for (const providerId of providerIds) {
      this.clearProviderQuotaTelemetry(providerId);
    }
  }

  /** 完全な利用枠取得の時刻が欠けるか有効期間を過ぎていれば古いとみなす。単発枠 push だけでは fresh 扱いにしない。 */
  public isProviderQuotaTelemetryStale(
    providerId: string,
    staleTtlMs: number,
  ): boolean {
    const telemetry = this.getProviderQuotaTelemetry(providerId);
    if (!telemetry?.updatedAt) {
      return true;
    }

    const fullUpdatedAt =
      this.providerQuotaFullSnapshotUpdatedAt.get(providerId);
    if (fullUpdatedAt === undefined) {
      return true;
    }

    return Date.now() - fullUpdatedAt >= staleTtlMs;
  }

  /** 同じプロバイダーの取得を共有し、再取得間隔を守る。追跡対象では取得状態を更新し、古い試行からの結果を採用しない。 */
  public async refreshProviderQuotaTelemetry(
    providerId: string,
    refresh: ProviderQuotaRefreshCallback,
  ): Promise<ProviderQuotaTelemetry | null> {
    if (this.disposed) return null;
    if (Date.now() < (this.providerQuotaRetryNotBefore.get(providerId) ?? 0)) {
      return this.getProviderQuotaTelemetry(providerId);
    }
    const inFlight = this.providerQuotaRefreshPromises.get(providerId);
    if (inFlight) {
      return inFlight.promise;
    }
    if (
      Date.now() < (this.providerQuotaSuccessNotBefore.get(providerId) ?? 0)
    ) {
      this.scheduleProviderQuotaTrailingRefresh(providerId, refresh);
      return this.getProviderQuotaTelemetry(providerId);
    }
    clearTimeout(this.providerQuotaTrailingTimers.get(providerId));
    this.providerQuotaTrailingTimers.delete(providerId);
    const controller = new AbortController();
    const attemptStartedAt = Date.now();
    const tracksStatus =
      providerId === "codex" ||
      providerId === "claude" ||
      providerId === "opencode" ||
      providerId === "antigravity";
    const current = this.getProviderQuotaTelemetry(providerId);
    const operation = {
      controller,
      promise: Promise.resolve<ProviderQuotaTelemetry | null>(null),
    };
    operation.promise = Promise.resolve()
      .then(() =>
        controller.signal.aborted ? null : refresh(controller.signal),
      )
      .then(
        (result) => {
          if (this.providerQuotaRefreshPromises.get(providerId) !== operation)
            return null;
          this.providerQuotaRetryNotBefore.delete(providerId);
          if (tracksStatus)
            this.providerQuotaSuccessNotBefore.set(
              providerId,
              Date.now() + PROVIDER_QUOTA_MIN_REFRESH_INTERVAL_MS,
            );
          if (result) {
            this.recordObservedProviderQuota(providerId, result);
            return this.getProviderQuotaTelemetry(providerId);
          }
          const next = tracksStatus
            ? {
                provider: providerId,
                updatedAt: null,
                snapshots: [],
                status: "unsupported" as const,
              }
            : null;
          this.providerQuotaFullSnapshotUpdatedAt.delete(providerId);
          this.providerQuotaSnapshotUpdatedAt.delete(providerId);
          this.setProviderQuotaTelemetryState(providerId, next);
          return next;
        },
        (error: unknown) => {
          if (this.providerQuotaRefreshPromises.get(providerId) !== operation)
            return null;
          if (tracksStatus) {
            this.providerQuotaRetryNotBefore.set(
              providerId,
              attemptStartedAt + PROVIDER_QUOTA_REFRESH_INTERVAL_MS,
            );
            const latest = this.getProviderQuotaTelemetry(providerId);
            this.setProviderQuotaTelemetryState(providerId, {
              ...latest,
              provider: providerId,
              updatedAt: latest?.updatedAt ?? null,
              snapshots: latest?.snapshots ?? [],
              status: "error",
            });
          }
          throw error;
        },
      );
    this.providerQuotaRefreshPromises.set(providerId, operation);
    this.providerQuotaOperations.add(operation.promise);
    if (tracksStatus)
      this.setProviderQuotaTelemetryState(providerId, {
        ...current,
        provider: providerId,
        updatedAt: current?.updatedAt ?? null,
        snapshots: current?.snapshots ?? [],
        status: "loading",
      });
    try {
      return await operation.promise;
    } finally {
      this.providerQuotaOperations.delete(operation.promise);
      if (this.providerQuotaRefreshPromises.get(providerId) === operation)
        this.providerQuotaRefreshPromises.delete(providerId);
    }
  }

  /** 最後の取得がまだ有効ならキャッシュを返し、期限切れまたは未取得なら更新へ進む。 */
  public async getOrRefreshProviderQuotaTelemetry(
    providerId: string,
    staleTtlMs: number,
    refresh: ProviderQuotaRefreshCallback,
  ): Promise<ProviderQuotaTelemetry | null> {
    const current = this.getProviderQuotaTelemetry(providerId);
    if (
      current &&
      !this.isProviderQuotaTelemetryStale(providerId, staleTtlMs)
    ) {
      return current;
    }

    return this.refreshProviderQuotaTelemetry(providerId, refresh);
  }

  /** 現在からの遅延時間ごとに一回更新する予定を入れ替える。直近の成功で取得を抑えている間は後続の一件へまとめる。 */
  public scheduleProviderQuotaTelemetryRefresh(
    providerId: string,
    delaysMs: number[],
    refresh: ProviderQuotaRefreshCallback,
  ): void {
    if (this.disposed) return;
    if (
      Date.now() < (this.providerQuotaSuccessNotBefore.get(providerId) ?? 0)
    ) {
      this.scheduleProviderQuotaTrailingRefresh(providerId, refresh);
      return;
    }
    const existingTimers =
      this.providerQuotaRefreshTimers.get(providerId) ?? [];
    for (const timer of existingTimers) {
      clearTimeout(timer);
    }

    const timers = delaysMs.map((delayMs) =>
      setTimeout(() => {
        void this.refreshProviderQuotaTelemetry(providerId, refresh).catch(
          () => undefined,
        );
      }, delayMs),
    );
    this.providerQuotaRefreshTimers.set(providerId, timers);
  }

  /** 成功後の最短間隔が経過した時点に、一件だけ再取得を予約する。 */
  private scheduleProviderQuotaTrailingRefresh(
    providerId: string,
    refresh: ProviderQuotaRefreshCallback,
  ): void {
    if (this.providerQuotaTrailingTimers.has(providerId)) return;
    const timer = setTimeout(
      () => {
        if (this.providerQuotaTrailingTimers.get(providerId) !== timer) return;
        this.providerQuotaTrailingTimers.delete(providerId);
        void this.refreshProviderQuotaTelemetry(providerId, refresh).catch(
          () => undefined,
        );
      },
      Math.max(
        0,
        (this.providerQuotaSuccessNotBefore.get(providerId) ?? 0) - Date.now(),
      ),
    );
    this.providerQuotaTrailingTimers.set(providerId, timer);
  }

  /** 指定プロバイダーに定期監視のタイマーが登録済みかを返す。 */
  public hasProviderQuotaPolling(providerId: string): boolean {
    return this.providerQuotaPollingTimers.has(providerId);
  }

  /** プロバイダーごとに一つの定期取得を開始する。初回をすぐ予約し、タイマーだけではプロセスを保持しない。 */
  public startProviderQuotaPolling(
    providerId: string,
    intervalMs: number,
    refresh: ProviderQuotaRefreshCallback,
  ): void {
    if (this.disposed || this.hasProviderQuotaPolling(providerId)) return;
    this.scheduleProviderQuotaTelemetryRefresh(providerId, [0], refresh);
    const timer = setInterval(() => {
      void this.refreshProviderQuotaTelemetry(providerId, refresh).catch(
        () => undefined,
      );
    }, intervalMs);
    timer.unref?.();
    this.providerQuotaPollingTimers.set(providerId, timer);
  }

  /** 指定 Session の最後に取得したコンテキスト使用量を返す。未取得なら null。 */
  public getSessionContextTelemetry(
    sessionId: string,
  ): SessionContextTelemetry | null {
    return this.sessionContextTelemetryBySessionId.get(sessionId) ?? null;
  }

  /** コンテキスト使用量を Session ごとに更新または削除し、最新値を通知する。 */
  public setSessionContextTelemetry(
    sessionId: string,
    telemetry: SessionContextTelemetry | null,
  ): void {
    if (telemetry) {
      this.sessionContextTelemetryBySessionId.set(sessionId, telemetry);
    } else {
      this.sessionContextTelemetryBySessionId.delete(sessionId);
    }

    this.options.onSessionContextTelemetryChanged(sessionId, telemetry);
  }

  /** 指定 Session のコンテキスト使用量を消去したことを通知する。 */
  public clearSessionContextTelemetry(sessionId: string): void {
    this.setSessionContextTelemetry(sessionId, null);
  }

  /** 保持中のコンテキスト使用量をすべて取り除き、以前存在した各 Session の消去を通知する。 */
  public clearAllSessionContextTelemetry(): void {
    const sessionIds = Array.from(
      this.sessionContextTelemetryBySessionId.keys(),
    );
    this.sessionContextTelemetryBySessionId.clear();
    for (const sessionId of sessionIds) {
      this.options.onSessionContextTelemetryChanged(sessionId, null);
    }
  }

  /** 指定 Session のライブ実行表示を取得する。未登録なら null。 */
  public getLiveSessionRun(sessionId: string): LiveSessionRunState | null {
    return this.liveSessionRuns.get(sessionId) ?? null;
  }

  /** ライブ実行表示を置き換え、null なら登録を外す。どちらの場合も表示側へ通知する。 */
  public setLiveSessionRun(
    sessionId: string,
    state: LiveSessionRunState | null,
  ): void {
    if (state) {
      this.liveSessionRuns.set(sessionId, state);
    } else {
      this.liveSessionRuns.delete(sessionId);
    }

    this.options.onLiveSessionRunChanged(sessionId, state);
  }

  /** 登録中のライブ状態だけに更新処理を適用する。存在しない Session の表示状態は作らない。 */
  public updateLiveSessionRun(
    sessionId: string,
    recipe: (current: LiveSessionRunState) => LiveSessionRunState,
  ): LiveSessionRunState | null {
    const current = this.getLiveSessionRun(sessionId);
    if (!current) {
      return null;
    }

    const next = recipe(current);
    this.setLiveSessionRun(sessionId, next);
    return next;
  }
}
