import { randomUUID } from "node:crypto";
import type {
  SessionSchedule,
  SessionScheduleActor,
  SessionScheduleChangeEvent,
  SessionScheduleOperation,
  SessionScheduleRequest,
  SessionScheduleResponse,
} from "../../src-shared/session/session-schedule.js";
import type {
  SessionTurnQueueCapturedInput,
  SessionTurnQueueReceipt,
} from "../../src-shared/session/session-turn-queue.js";
import { runWithoutRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import { SessionCommandRecipientRejectedError } from "./session-command-errors.js";
import { SessionScheduleRejectedError } from "./session-schedule-errors.js";
import type {
  SessionScheduleDueRun,
  SessionScheduleDueTurn,
  SessionScheduleFireResult,
  SessionScheduleStorage,
} from "./session-schedule-storage.js";

/** Storage Worker 越しに呼ぶ予約ストア。 */
export type SessionScheduleStore = {
  [
    K in
      | "create"
      | "update"
      | "pause"
      | "resume"
      | "cancel"
      | "get"
      | "list"
      | "listRuns"
      | "acknowledge"
      | "delete"
      | "manualRun"
      | "findManualRun"
      | "nextWakeAt"
      | "captureMissed"
      | "listDue"
      | "findRunReceipt"
      | "findRunCommand"
      | "fire"
      | "reject"
  ]: (
    ...args: Parameters<SessionScheduleStorage[K]>
  ) => Promise<ReturnType<SessionScheduleStorage[K]>>;
};

/** 予約の発火を通常キューの受付前検証と受付通知へつなぐ依存。 */
export type SessionScheduleServiceDeps = {
  store: SessionScheduleStore;
  /** 予約の一回分について、通常送信と同じ受付前検証を行った入力を返す。 */
  prepare(
    run: SessionScheduleDueTurn,
    requestId: string,
  ): Promise<SessionTurnQueueCapturedInput>;
  /** 予約の試行と同時に保存された受付を通常キューへ反映する。 */
  accept(receipt: SessionTurnQueueReceipt): void;
  /** コマンドは通常 Turn の準備を通らず、共通の受付保護から発火する。 */
  fireCommand?(
    run: SessionScheduleDueRun,
    executionId: string,
    now: string,
  ): Promise<SessionScheduleFireResult>;
  /** 評価基準の現在時刻を返す。省略時は実時計を使う。 */
  now?(): Date;
  /** 指定ミリ秒後に再評価を予約し、解除関数を返す。省略時は標準タイマーを使う。 */
  setTimer?(callback: () => void, delayMs: number): () => void;
  /** 定義・発火・受付状態の変化をコミット後に通知する。 */
  onChanged?(event: SessionScheduleChangeEvent): void;
  /** 通知先の例外を記録する。保存や評価の成否には影響させない。 */
  onNotificationError?(error: unknown): void;
  /** 保存結果を確かめられなかった評価を記録する。 */
  onError?(error: unknown): void;
};

/** 受付を一時的に止めているため、予約の回を拒否せず後で評価し直すことを表す。 */
export class SessionScheduleDeferredError extends Error {}

/** 予約ごとの保存結果を確かめられなかったときに、次に評価し直すまでの待ち時間。 */
const UNCONFIRMED_RETRY_MS = 60_000;
/** setTimeout が扱える最大の待ち時間。これより先の予定は途中で一度起きて評価し直す。 */
const MAX_TIMER_MS = 2_147_483_647;

/** 既定のタイマー登録。解除関数で待機中の発火を取り消せる。 */
function defaultSetTimer(callback: () => void, delayMs: number): () => void {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
}

/** 予約定義の管理と、期限が来た回の受付をアプリ側のタイマーで行う。 */
export class SessionScheduleService {
  private readonly listeners = new Set<
    (event: SessionScheduleChangeEvent) => void
  >();
  private cancelTimer: (() => void) | null = null;
  private running: Promise<void> | null = null;
  private rerun = false;
  private rerunRecover = false;
  private closed = false;

  /** 保存と受付の境界を受け取る。 */
  constructor(private readonly deps: SessionScheduleServiceDeps) {}

  /** 定義変更・発火結果・受付状態の変化を購読し、解除関数を返す。 */
  subscribe(listener: (event: SessionScheduleChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 起動時のキュー回復直後に、停止期間中の最新 Cron 回だけを先に確保する。 */
  captureMissed(): Promise<void> {
    return runWithoutRuntimeTurnAdmission(() =>
      this.closed
        ? Promise.resolve()
        : this.deps.store.captureMissed(this.now().toISOString()),
    );
  }

  /** 起動・復帰直後の評価を始める。保存済みの予約から取り逃した最新の回を受け付ける。 */
  start(): void {
    void this.wake({ recover: true });
  }

  /**
   * 予約や受付の状態が変わったときに、期限の評価とタイマーの再設定を行う。
   * 評価は登録や通知を起こした Turn の権限から切り離し、発火時点の対象と権限で受け付ける。
   */
  wake(options?: { recover?: boolean }): Promise<void> {
    const recover = options?.recover === true;
    return runWithoutRuntimeTurnAdmission(() => {
      if (this.closed) return Promise.resolve();
      if (this.running) {
        this.rerun = true;
        if (recover) this.rerunRecover = true;
        return this.running;
      }
      let nextRecover = recover;
      this.running = (async () => {
        do {
          const shouldRecover = nextRecover;
          this.rerun = false;
          this.rerunRecover = false;
          await this.evaluate(shouldRecover);
          nextRecover = this.rerunRecover;
        } while (this.rerun && !this.closed);
      })().finally(() => {
        this.running = null;
      });
      return this.running;
    });
  }

  /** 通常キュー側の状態変化を購読側へ伝え、再試行予定や次回タイマーを再評価する。 */
  notifyQueueChanged(scheduleId?: string): void {
    runWithoutRuntimeTurnAdmission(() => {
      if (scheduleId) {
        this.notifyChanged({ scheduleId, reason: "queue" });
      }
      void this.wake();
    });
  }

  /** タイマーを止め、評価中の処理の確定を待つ。 */
  async close(): Promise<void> {
    this.closed = true;
    this.clearTimer();
    await this.running;
  }

  /** 予約の管理操作を呼出元の Turn の権限のまま保存し、変更が確定したら購読側へ伝えて次回予定を評価し直す。 */
  async execute<K extends SessionScheduleOperation>(
    actor: SessionScheduleActor,
    operation: K,
    request: SessionScheduleRequest<K>,
  ): Promise<SessionScheduleResponse<K>> {
    const { store } = this.deps;
    const now = this.now().toISOString();
    let schedule: SessionSchedule;
    switch (operation) {
      case "get":
        return store.get(
          actor,
          request as SessionScheduleRequest<"get">,
        ) as Promise<SessionScheduleResponse<K>>;
      case "list":
        return store.list(
          actor,
          request as SessionScheduleRequest<"list">,
        ) as Promise<SessionScheduleResponse<K>>;
      case "list_runs":
        return store.listRuns(
          actor,
          request as SessionScheduleRequest<"list_runs">,
        ) as Promise<SessionScheduleResponse<K>>;
      case "acknowledge":
        schedule = await store.acknowledge(
          actor,
          request as SessionScheduleRequest<"acknowledge">,
        );
        break;
      case "delete":
        schedule = await store.delete(
          actor,
          request as SessionScheduleRequest<"delete">,
          now,
        );
        break;
      case "retry": {
        const retry = request as SessionScheduleRequest<"retry">;
        const existing = await store.findManualRun(actor, retry);
        if (existing) return existing as SessionScheduleResponse<K>;
        const run = await store.manualRun(actor, retry, now);
        const outcome = await this.fire(run);
        const saved = await store.findManualRun(actor, retry);
        if (saved) return saved as SessionScheduleResponse<K>;
        if (outcome === "deferred")
          throw new SessionScheduleDeferredError(
            "Retry could not be confirmed. Reuse the same requestId.",
          );
        throw new SessionScheduleRejectedError(
          "The schedule changed before retry could be accepted.",
        );
      }
      case "create":
        schedule = await store.create(
          actor,
          request as SessionScheduleRequest<"create">,
          now,
        );
        break;
      case "update":
        schedule = await store.update(
          actor,
          request as SessionScheduleRequest<"update">,
          now,
        );
        break;
      case "pause":
        schedule = await store.pause(
          actor,
          request as SessionScheduleRequest<"pause">,
          now,
        );
        break;
      case "resume":
        schedule = await store.resume(
          actor,
          request as SessionScheduleRequest<"resume">,
          now,
        );
        break;
      default:
        schedule = await store.cancel(
          actor,
          request as SessionScheduleRequest<"cancel">,
          now,
        );
    }
    this.notifyChanged({
      scheduleId: schedule.id,
      target: schedule.target,
      reason: "definition",
    });
    if (operation !== "acknowledge") void this.wake();
    return schedule as SessionScheduleResponse<K>;
  }

  /** 期限が来た回を受け付け、次に評価する時刻でタイマーを設定する。 */
  private async evaluate(recover = false): Promise<void> {
    this.clearTimer();
    try {
      const evaluatedAt = this.now().toISOString();
      const { due, skipped } = await this.deps.store.listDue(
        evaluatedAt,
        recover,
      );
      for (const item of skipped) {
        this.notifyChanged({
          scheduleId: item.scheduleId,
          target: item.target,
          reason: "fire",
        });
      }
      let deferred = false;
      for (const run of due) {
        if (this.closed) return;
        if ((await this.fire(run)) === "deferred") deferred = true;
      }
      // 未受付のまま残った回（<= evaluatedAt）で delay=0 の連打にならないよう、
      // 延期時は evaluatedAt より後の予定だけを参照し、処理中に期限を迎えた別予約は取りこぼさない。
      const nextAt = await this.deps.store.nextWakeAt(
        deferred ? evaluatedAt : undefined,
      );
      const nextDelay =
        nextAt === null
          ? null
          : Math.max(Date.parse(nextAt) - this.now().getTime(), 0);
      if (deferred) {
        this.arm(
          nextDelay === null
            ? UNCONFIRMED_RETRY_MS
            : Math.min(nextDelay, UNCONFIRMED_RETRY_MS),
        );
      } else if (nextDelay !== null) {
        this.arm(nextDelay);
      }
    } catch (error) {
      this.deps.onError?.(error);
      this.arm(UNCONFIRMED_RETRY_MS);
    }
  }

  /**
   * 受付前検証に通った入力だけを予約の試行とともに保存する。
   * 既知の無効条件は理由付きで拒否し、一時的に未受付と確認できる失敗や結果不明は次回評価で回復・照合する。
   */
  private async fire(run: SessionScheduleDueRun): Promise<"done" | "deferred"> {
    if (run.command) {
      try {
        const result = await this.deps.fireCommand?.(
          run,
          randomUUID(),
          this.now().toISOString(),
        );
        if (!result) return "deferred";
        if (result.outcome !== "stale")
          this.notifyChanged({
            scheduleId: run.scheduleId,
            target: run.target,
            reason: "fire",
          });
        return "done";
      } catch (error) {
        if (this.closed) return "done";
        if (error instanceof SessionCommandRecipientRejectedError) {
          const result = await this.deps.store.reject(
            run,
            error.message,
            this.now().toISOString(),
          );
          if (result.outcome === "rejected")
            this.notifyChanged({
              scheduleId: run.scheduleId,
              target: run.target,
              reason: "fire",
            });
          return "done";
        }
        if (!(error instanceof SessionScheduleDeferredError))
          this.deps.onError?.(error);
        try {
          if (
            await this.deps.store.findRunCommand(
              run.scheduleId,
              run.occurrenceAt,
              run.attempt,
            )
          ) {
            this.notifyChanged({
              scheduleId: run.scheduleId,
              target: run.target,
              reason: "fire",
            });
            return "done";
          }
        } catch {
          /* 次の評価でも同じ試行を保存層で照合する。 */
        }
        return "deferred";
      }
    }
    let captured: SessionTurnQueueCapturedInput;
    try {
      captured = await this.deps.prepare(run, randomUUID());
    } catch (error) {
      if (this.closed) return "done";
      if (error instanceof SessionScheduleRejectedError) {
        const rejected = await this.deps.store.reject(
          run,
          error.message,
          this.now().toISOString(),
        );
        if (rejected.outcome === "rejected") {
          this.notifyChanged({
            scheduleId: run.scheduleId,
            target: run.target,
            reason: "fire",
          });
        }
        return "done";
      }
      if (!(error instanceof SessionScheduleDeferredError))
        this.deps.onError?.(error);
      return "deferred";
    }
    try {
      const result = await this.deps.store.fire(
        run,
        captured,
        this.now().toISOString(),
      );
      if (result.outcome === "accepted") {
        this.deps.accept(result.receipt);
        this.notifyChanged({
          scheduleId: run.scheduleId,
          target: run.target,
          reason: "fire",
        });
      } else if (
        result.outcome === "rejected" ||
        result.outcome === "skipped"
      ) {
        this.notifyChanged({
          scheduleId: run.scheduleId,
          target: run.target,
          reason: "fire",
        });
      }
      return "done";
    } catch (error) {
      this.deps.onError?.(error);
      try {
        const existing = await this.deps.store.findRunReceipt(
          run.scheduleId,
          run.occurrenceAt,
          run.attempt,
        );
        if (existing) {
          this.deps.accept(existing);
          this.notifyChanged({
            scheduleId: run.scheduleId,
            target: run.target,
            reason: "fire",
          });
          return "done";
        }
      } catch {
        /* 照合自体も使えない場合は次の評価で再確認する。 */
      }
      return "deferred";
    }
  }

  /** コミット済みの変化を購読側へ知らせる。通知先の例外は保存や評価へ伝播させない。 */
  private notifyChanged(event: SessionScheduleChangeEvent): void {
    runWithoutRuntimeTurnAdmission(() => {
      if (this.deps.onChanged) {
        try {
          this.deps.onChanged(event);
        } catch (error) {
          this.deps.onNotificationError?.(error);
        }
      }
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (error) {
          this.deps.onNotificationError?.(error);
        }
      }
    });
  }

  /** 指定時間後に評価する。過去の予定はすぐに評価する。 */
  private arm(delay: number): void {
    if (this.closed) return;
    this.clearTimer();
    const clamped = Math.min(Math.max(delay, 0), MAX_TIMER_MS);
    const register = this.deps.setTimer ?? defaultSetTimer;
    let cancel!: () => void;
    cancel = register(() => {
      if (this.cancelTimer === cancel) this.cancelTimer = null;
      void this.wake();
    }, clamped);
    this.cancelTimer = cancel;
  }

  /** 設定済みのタイマーを解除する。 */
  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  /** 現在時刻。 */
  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}
