import {
  type SessionCommandOperation,
  type SessionCommandRequest,
  type SessionCommandResponse,
  type SessionCommandResult,
} from "../../src-shared/session/session-command.js";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionTurnQueueReceipt } from "../../src-shared/session/session-turn-queue.js";
import { runWithoutRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import { posixProcessGroupExists } from "../providers/owned-process.js";
import { StorageWorkerUnknownOutcomeError } from "../storage/storage-worker-client.js";
import type { V6StorageWorkerBundle } from "../storage/storage-worker-bundle.js";
import { SessionCommandRejectedError } from "./session-command-errors.js";
import { runSessionCommand } from "./session-command-process.js";
import type {
  SessionCommandAcceptance,
  SessionCommandActor,
  SessionCommandRecipient,
} from "./session-command-storage.js";

/** 同じ DB 世代の FIFO、結果保存、通常 Turn への通知先。 */
type CommandServiceDeps = {
  store: V6StorageWorkerBundle["stores"]["command"];
  /** 受付時点の再開先設定を捕捉する。 */
  recipient(target: SessionTarget): Promise<SessionCommandRecipient>;
  /** 受付が完了するまで、同じ Crew のファイル保守を抑える。 */
  protectAdmission<T>(target: SessionTarget, run: () => Promise<T>): Promise<T>;
  /** 復旧で読み直した受領には、起点 Turn への自動入力を再試行しない。 */
  notify(receipt: SessionTurnQueueReceipt, newlyAccepted: boolean): void;
  /** 保存状態が変わったことを一覧の購読へ伝える。 */
  changed?(): void;
  /** 即時受付と予約発火の後、会話に保存済みの受付を確認させる。 */
  acceptanceChanged?(target: SessionTarget): void;
  /** 実行枠を安全に進められない場合などをアプリログに残す。 */
  report(error: unknown): void;
};

/** Window や起点 Turn が終了しても、Electron Main が実行元ごとの FIFO を進める。 */
export class SessionCommandService {
  private readonly active = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  private readonly unconfirmed = new Set<string>();
  private claiming: Promise<void> | null = null;
  private readonly pending = new Set<Promise<unknown>>();
  private started = false;
  private recovery?: Promise<void>;
  private closing = false;
  private paused = false;
  private claimFailed = false;
  private dirty = false;
  private delivering: Promise<void> | null = null;
  private notificationTimer: ReturnType<typeof setTimeout> | undefined;
  private notificationDirty = false;

  /** 永続化と通常 Turn キューを現在の DB 世代に固定する。 */
  constructor(private readonly deps: CommandServiceDeps) {}

  /** 起動可能性のあった実行を確定してから、未起動のものだけを取り出す。 */
  async start(): Promise<void> {
    if (this.started) return;
    await this.recover();
    this.started = true;
    this.wake();
    this.wakeNotifications();
  }

  /** 起動時の予約評価より先に中断した実行を確定する。まだ新しい実行枠は取らない。 */
  recover(): Promise<void> {
    return (this.recovery ??= this.recoverBeforeStart());
  }

  /** 旧 Main の監督自身が停止するまで待つ。保存した数値を使って無関係なプロセスにはシグナルを送らない。 */
  private async recoverBeforeStart(): Promise<void> {
    if (process.platform === "win32") {
      await this.deps.store.recover();
      return;
    }
    const deadline = Date.now() + 5000;
    let groups = (await this.deps.store.processGroups()).filter(
      posixProcessGroupExists,
    );
    while (groups.length > 0 && Date.now() < deadline) {
      await delay(25);
      groups = groups.filter(posixProcessGroupExists);
    }
    await this.deps.store.recover(groups);
    if (groups.length > 0)
      this.deps.report(
        new Error("A previous command process group is still present."),
      );
  }

  /** MCP と CLI からの認証済み自己操作を同じ受付に渡す。 */
  async execute<K extends SessionCommandOperation>(
    actor: SessionCommandActor,
    operation: K,
    request: SessionCommandRequest<K>,
  ): Promise<SessionCommandResponse<K>> {
    if (this.closing || (this.paused && operation !== "command_get"))
      throw new SessionCommandRejectedError(
        "WithMate is not accepting command requests.",
      );
    const work = this.executeOperation(actor, operation, request);
    this.pending.add(work);
    try {
      return (await work) as SessionCommandResponse<K>;
    } finally {
      this.pending.delete(work);
    }
  }

  /** 新規受付と取り出しは止めるが、確保済み実行の停止・ログ保存はストアが生きている間に終える。 */
  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.notificationTimer);
    for (const { controller } of this.active.values()) controller.abort();
    await Promise.allSettled([...this.pending, this.recovery, this.claiming]);
    await Promise.allSettled([...this.active.values()].map(({ done }) => done));
    await this.delivering;
  }

  /** 終了確認や DB 保守の準備中は新しい仕事を受付・開始しない。 */
  pause(): void {
    this.paused = true;
  }

  /** 保守が受付を止めた後、受付・発火と未起動の取得を確定する。実コマンドの終了は待たない。 */
  async settleAdmissions(): Promise<void> {
    await Promise.allSettled([...this.pending, this.claiming]);
  }

  /** 終了・DB 保守が取り消されたら、待機分だけ通常通り進める。 */
  resume(): void {
    this.paused = false;
    this.wake();
    this.wakeNotifications();
  }

  /** 保存した実行を受理済みとして起こす。発火の呼び出し元の Turn の権限は持ち越さない。 */
  wake(): void {
    if (!this.started || this.closing || this.paused || this.claimFailed)
      return;
    this.dirty = true;
    if (this.claiming) return;
    this.claiming = runWithoutRuntimeTurnAdmission(async () => {
      try {
        await this.drain();
      } catch (error) {
        this.claimFailed = true;
        this.deps.report(error);
      } finally {
        this.claiming = null;
        if (this.dirty) this.wake();
      }
    });
  }

  /** 公開入口で得た個体と入力を、ファイル保守と競合しない区間で保存する。 */
  private async executeOperation<K extends SessionCommandOperation>(
    actor: SessionCommandActor,
    operation: K,
    request: SessionCommandRequest<K>,
  ): Promise<
    SessionCommandResult | { executionId: string; resultPath: string }
  > {
    if (operation === "command_run") {
      const { requestId: executionId, ...input } =
        request as SessionCommandRequest<"command_run">;
      return this.admit(actor.target, async (recipient) => {
        const acceptance: SessionCommandAcceptance = {
          executionId,
          target: actor.target,
          source: actor.turnId === null ? null : actor,
          input,
          recipient,
        };
        const result = await this.deps.store.accept(acceptance);
        return { executionId, resultPath: result.resultPath };
      });
    }

    const { executionId } = request as SessionCommandRequest<"command_get">;
    if (operation === "command_get")
      return this.deps.store.get(actor, executionId);
    try {
      const result = await this.deps.store.control(
        actor,
        executionId,
        operation === "command_cancel" ? "cancel" : "stop",
      );
      if (result.state === "stopping") this.applyStop(executionId);
      this.deps.changed?.();
      return result;
    } catch (error) {
      if (
        operation === "command_stop" &&
        error instanceof StorageWorkerUnknownOutcomeError
      ) {
        // 確定済みの停止は起点 Turn の失効に依存しない。再認可ではなく実行 ID の保存状態を照合する。
        try {
          if (
            await runWithoutRuntimeTurnAdmission(() =>
              this.deps.store.stopRequested(executionId),
            )
          )
            this.applyStop(executionId);
        } catch {
          /* 元の結果不明を返す。 */
        }
      }
      throw error;
    }
  }

  /** 即時操作と発火を同じ保守境界に入れ、保存後だけ専用キューを起こす。 */
  async admit<T>(
    target: SessionTarget,
    persist: (recipient: SessionCommandRecipient) => Promise<T>,
  ): Promise<T> {
    this.assertAccepting();
    const work = this.deps.protectAdmission(target, async () => {
      const recipient = await this.deps.recipient(target);
      this.assertAccepting();
      return persist(recipient);
    });
    this.pending.add(work);
    try {
      return await work;
    } finally {
      this.pending.delete(work);
      this.deps.acceptanceChanged?.(target);
      this.deps.changed?.();
      this.wake();
    }
  }

  /** 途中で割り込んだ保守・終了を Worker へ渡す直前にも反映する。 */
  private assertAccepting(): void {
    if (this.closing || this.paused || this.claimFailed)
      throw new SessionCommandRejectedError(
        "The command queue is unavailable.",
      );
  }

  /** Worker が停止を確定した実行と、管理中のプロセスを照合する。 */
  private applyStop(executionId: string): void {
    this.active.get(executionId)?.controller.abort();
  }

  /** 取得から起動可否の確定までは直列化し、プロセスの終了・結果保存は別の実行元を待たせない。 */
  private async drain(): Promise<void> {
    while (!this.closing && !this.paused) {
      this.dirty = false;
      const command = await this.deps.store.claim([
        ...this.active.keys(),
        ...this.unconfirmed,
      ]);
      if (!command) {
        if (this.dirty) continue;
        return;
      }
      if (command.state !== "running") {
        this.deps.changed?.();
        continue;
      }
      const { executionId } = command;
      const controller = new AbortController();
      if (this.closing || this.paused) controller.abort();
      await new Promise<void>((settleLaunch) => {
        const done = this.runClaimed(command, controller.signal, settleLaunch)
          .catch((error: unknown) => {
            this.unconfirmed.add(executionId);
            this.deps.report(error);
          })
          .finally(() => {
            this.active.delete(executionId);
            settleLaunch();
            this.wake();
          });
        this.active.set(executionId, { controller, done });
      });
    }
  }

  /** 結果と通知登録が確定したら、通常 Turn の開始や完了を待たず枠を返す。 */
  private async runClaimed(
    command: SessionCommandResult,
    signal: AbortSignal,
    onLaunch: () => void,
  ): Promise<void> {
    const { executionId } = command;
    // claim の応答前に確定した stop も、古い running を使って起動しない。
    const stopped = await this.deps.store.stopRequested(executionId);
    if (stopped || signal.aborted || this.closing || this.paused) {
      await this.deps.store.releaseUnstarted(executionId);
      this.deps.changed?.();
      return;
    }
    this.deps.changed?.();
    onLaunch();
    const outcome = await runSessionCommand(command, signal, async (pid) => {
      await this.deps.store.recordProcessGroup(executionId, pid);
      signal.throwIfAborted();
    });
    /** 保存応答だけが不明なら、同じ実行 ID と終端で照合する。 */
    const finish = () => this.deps.store.finish(executionId, outcome);
    await finish().catch((error: unknown) => {
      if (!(error instanceof StorageWorkerUnknownOutcomeError)) throw error;
      return finish();
    });
    this.deps.changed?.();
    this.wakeNotifications();
    if (outcome.state === "unknown")
      throw new Error(
        outcome.error ?? "Command ownership could not be confirmed.",
      );
  }

  /** 通知の受付だけを再照合する。受付先が止まっても実行枠を確保しない。 */
  private wakeNotifications(): void {
    if (!this.started || this.closing || this.paused) return;
    this.notificationDirty = true;
    if (this.delivering) return;
    clearTimeout(this.notificationTimer);
    this.delivering = runWithoutRuntimeTurnAdmission(async () => {
      let retry = false;
      while (this.notificationDirty && !this.closing && !this.paused) {
        this.notificationDirty = false;
        try {
          retry = await this.deliverNotifications();
        } catch (error) {
          this.deps.report(error);
          retry = true;
        }
      }
      if (retry && !this.closing)
        this.notificationTimer = setTimeout(
          () => this.wakeNotifications(),
          60_000,
        );
    }).finally(() => {
      this.delivering = null;
    });
  }

  /** 一件を照合できなくても、他の Session の通知を保留しない。 */
  private async deliverNotifications(): Promise<boolean> {
    const ids = await this.deps.store.pendingNotifications();
    let retry = false;
    for (const id of ids) {
      if (this.closing || this.paused) break;
      try {
        /** 応答だけを失った場合も、保存済みの受付と同じ実行 ID で照合する。 */
        const deliver = () => this.deps.store.deliverNotification(id);
        const notification = await deliver().catch((error: unknown) => {
          if (!(error instanceof StorageWorkerUnknownOutcomeError)) throw error;
          return deliver();
        });
        if (notification) {
          const { receipt, newlyAccepted } = notification;
          this.deps.notify(receipt, newlyAccepted);
          await this.deps.store.acknowledgeNotification(id, receipt.id);
        }
      } catch (error) {
        retry = true;
        this.deps.report(error);
      }
    }
    return retry;
  }
}
