import {
  type SessionCommandOperation,
  type SessionCommandRequest,
  type SessionCommandResponse,
  type SessionCommandResult,
  type SessionCommandSource,
} from "../../src-shared/session/session-command.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionTurnQueueReceipt } from "../../src-shared/session/session-turn-queue.js";
import { runWithoutRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import { StorageWorkerUnknownOutcomeError } from "../storage/storage-worker-client.js";
import type { V6StorageWorkerBundle } from "../storage/storage-worker-bundle.js";
import { SessionCommandRejectedError } from "./session-command-errors.js";
import { runSessionCommand } from "./session-command-process.js";
import type {
  SessionCommandAcceptance,
  SessionCommandRecipient,
} from "./session-command-storage.js";

/** 同じ DB 世代の FIFO、結果保存、通常 Turn への通知先。 */
type CommandServiceDeps = {
  store: V6StorageWorkerBundle["stores"]["command"];
  /** 受付時点の再開先設定を捕捉する。 */
  recipient(target: SessionTarget): Promise<SessionCommandRecipient>;
  /** 受付が完了するまで、同じ Crew のファイル保守を抑える。 */
  protectAdmission<T>(target: SessionTarget, run: () => Promise<T>): Promise<T>;
  /** 確定済みの通常 Turn 受付を Main の配送処理へ通知する。 */
  notify(receipt: SessionTurnQueueReceipt): void;
  /** 実行枠を安全に進められない場合などをアプリログに残す。 */
  report(error: unknown): void;
};

/** Window や起点 Turn が終了しても、Electron Main が永続キューを一件ずつ進める。 */
export class SessionCommandService {
  private active: { executionId: string; controller: AbortController } | null =
    null;
  private draining: Promise<void> | null = null;
  private readonly pending = new Set<Promise<unknown>>();
  private started = false;
  private closing = false;
  private paused = false;
  private blocked = false;
  private dirty = false;

  /** 永続化と通常 Turn キューを現在の DB 世代に固定する。 */
  constructor(private readonly deps: CommandServiceDeps) {}

  /** 起動可能性のあった実行を確定してから、未起動のものだけを取り出す。 */
  async start(): Promise<void> {
    if (this.started) return;
    await this.deps.store.recover();
    this.started = true;
    this.wake();
  }

  /** MCP と CLI からの認証済み自己操作を同じ受付に渡す。 */
  async execute<K extends SessionCommandOperation>(
    actor: SessionCommandSource,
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
    this.active?.controller.abort();
    await Promise.allSettled([...this.pending]);
    await this.draining;
  }

  /** 終了確認や DB 保守の準備中は新しい仕事を受付・開始しない。 */
  pause(): void {
    this.paused = true;
  }

  /** 終了・DB 保守が取り消されたら、待機分だけ通常通り進める。 */
  resume(): void {
    this.paused = false;
    this.wake();
  }

  /** 保存した実行を受理済みとして起こす。発火の呼び出し元の Turn の権限は持ち越さない。 */
  wake(): void {
    if (!this.started || this.closing || this.paused || this.blocked) return;
    this.dirty = true;
    if (this.draining) return;
    this.draining = runWithoutRuntimeTurnAdmission(async () => {
      try {
        await this.drain();
      } catch (error) {
        this.blocked = true;
        this.deps.report(error);
      } finally {
        this.draining = null;
        if (this.dirty) this.wake();
      }
    });
  }

  /** 公開入口で得た個体と入力を、ファイル保守と競合しない区間で保存する。 */
  private async executeOperation<K extends SessionCommandOperation>(
    actor: SessionCommandSource,
    operation: K,
    request: SessionCommandRequest<K>,
  ): Promise<
    SessionCommandResult | { executionId: string; resultPath: string }
  > {
    if (operation === "command_run") {
      const { requestId: executionId, ...input } =
        request as SessionCommandRequest<"command_run">;
      try {
        return await this.deps.protectAdmission(actor.target, async () => {
          const recipient = await this.deps.recipient(actor.target);
          if (this.closing || this.paused || this.blocked)
            throw new SessionCommandRejectedError(
              "The command queue is unavailable.",
            );
          const acceptance: SessionCommandAcceptance = {
            executionId,
            target: actor.target,
            source: actor,
            input,
            recipient,
          };
          const result = await this.deps.store.accept(acceptance);
          return { executionId, resultPath: result.resultPath };
        });
      } finally {
        this.wake();
      }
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

  /** Worker が停止を確定した実行と、管理中のプロセスを照合する。 */
  private applyStop(executionId: string): void {
    if (this.active?.executionId === executionId)
      this.active.controller.abort();
  }

  /** 結果と通知登録が確定したら、通常 Turn の開始や完了を待たず次へ移る。 */
  private async drain(): Promise<void> {
    while (!this.closing && !this.paused) {
      this.dirty = false;
      const command = await this.deps.store.claim();
      if (!command) {
        if (this.dirty) continue;
        return;
      }
      if (command.state !== "running") continue;
      const controller = new AbortController();
      this.active = { executionId: command.executionId, controller };
      if (this.closing || this.paused) controller.abort();
      const outcome = await runSessionCommand(command, controller.signal);
      this.active = null;
      /** 保存済みか分からない応答を、同じ終端と通知 ID で照合し直す。 */
      const finish = () => this.deps.store.finish(command.executionId, outcome);
      const receipt = await finish().catch((error: unknown) => {
        if (!(error instanceof StorageWorkerUnknownOutcomeError)) throw error;
        return finish();
      });
      if (receipt) {
        try {
          this.deps.notify(receipt);
        } catch (error) {
          this.deps.report(error);
        }
      }
      if (outcome.state === "unknown")
        throw new Error(
          outcome.error ?? "Command ownership could not be confirmed.",
        );
    }
  }
}
