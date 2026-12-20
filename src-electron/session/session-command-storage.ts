import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, win32 } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  sessionCommandCheckInMinutesSchema,
  LEGACY_SESSION_COMMAND_CHECK_IN_MINUTES,
  SESSION_COMMAND_FAILURE_STATES,
  isSessionCommandFailure,
  sessionCommandInputSchema,
  sessionCommandExecutionIdSchema,
  shouldResumeSessionCommand,
  type SessionCommandRequest,
  type SessionCommandResponse,
  type SessionCommandInput,
  type SessionCommandResult,
  type SessionCommandSource,
} from "../../src-shared/session/session-command.js";
import {
  sessionTargetMainId,
  type SessionTarget,
} from "../../src-shared/session/session-target.js";
import type {
  SessionTurnQueueCapturedInput,
  SessionTurnQueueDisplaySnapshot,
  SessionTurnQueueReceipt,
} from "../../src-shared/session/session-turn-queue.js";
import { resolveSessionFilesDirectory } from "../files/session-files.js";
import { assertRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import { openAppDatabase } from "../storage/sqlite-connection.js";
import {
  assertNormalSessionTarget,
  ownsSavedSessionTurn,
} from "./normal-session-target-storage.js";
import { SessionCommandRejectedError } from "./session-command-errors.js";
import { readActiveSessionCommands } from "./session-command-schema.js";
import { SessionTurnQueueStorageV6 } from "./session-turn-queue-storage-v6.js";
import { skipOverlappedCommandOccurrences } from "./session-schedule-schema-v9.js";
import {
  acknowledgeBeforeScheduleRunStart,
  commandRunCurrentOwnerSql,
  commandRunUnconfirmedSql,
  projectCommandRun,
} from "./session-run-error-state.js";
import type { SessionCommandWindowPage } from "../../src-shared/session/session-schedule-window-contract.js";
import type {
  CommandAcceptanceAnchor,
  CommandAcceptanceRead,
} from "../../src-shared/session/session-command-chat.js";

/** Agent は現行 Turn を照合し、Home は認可済み IPC が選んだ個体だけを渡す。 */
export type SessionCommandActor =
  SessionCommandSource | { target: SessionTarget; turnId: null };

/** 受付時に固定した通常 Turn の宛先設定。 */
export type SessionCommandRecipient = Pick<
  SessionTurnQueueCapturedInput,
  "provider" | "workspacePath"
> & {
  executionOptions: SessionTurnQueueCapturedInput["request"]["executionOptions"];
  targetSnapshot: SessionTurnQueueDisplaySnapshot;
};

/** 実行を開始できる、検証済みの保存入力。将来の発火も同じ受付を通す。 */
export type SessionCommandAcceptance = {
  executionId: string;
  target: SessionTarget;
  source: SessionCommandSource | null;
  input: SessionCommandInput;
  recipient: SessionCommandRecipient;
  retryOf?: string;
};

/** 結果保存までに判明した実行の終端。停止要求の競合は Worker で解決する。 */
export type SessionCommandOutcome = Pick<
  SessionCommandResult,
  "exitCode" | "error"
> & {
  state: Extract<
    SessionCommandResult["state"],
    "completed" | "start_failed" | "interrupted" | "unknown" | "save_failed"
  >;
};

/** 実行中コマンドの定期確認を通常キューへ届けた結果。stop は実行終了や宛先失効による以後抑止を示す。 */
export type SessionCommandCheckInDeliveryResult =
  | { status: "enqueued"; receipt: SessionTurnQueueReceipt }
  | { status: "skipped" | "stop" };

/** 実行結果の正本と、再開入力に使う受付時点の宛先設定。 */
type CommandRow = {
  result_json: string;
  recipient_json: string;
  receipt_id: string | null;
  resume_pending: number;
  publish_pending: number;
  deleted: number;
  error_acknowledged: number;
  retry_of: string | null;
};

/** JSON のキー順に依存せず、親 Main の個体まで含めて所有者を照合する。 */
function commandOwner(alias: string): string {
  return `(${alias}.main_id,
    json_extract(${alias}.result_json, '$.target.kind'),
    json_extract(${alias}.result_json, '$.target.sessionId'),
    json_extract(${alias}.result_json, '$.target.incarnationId'),
    json_extract(${alias}.result_json, '$.target.mainIncarnationId'))`;
}

/** 引数・ディレクトリ名は投影せず、展開が必要でない先頭の名前だけを扱う。 */
function commandAcceptanceLabel(command: string): string | null {
  const trimmed = command.trim();
  const first =
    /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'&|;()<>]+))(?=$|[\s&|;()<>])/u.exec(
      trimmed,
    );
  if (!first) return null;
  const token = first[1] ?? first[2] ?? first[3];
  if (/[%$!`^=]/u.test(token)) return null;
  const name = win32.basename(token);
  if (!/^[a-z0-9_][a-z0-9_.-]{0,47}$/iu.test(name)) return null;
  return first[0].length === trimmed.length ? name : `${name} …`;
}

/** cmd.exe は UNC を作業場所にできず、別の場所へフォールバックするため受け付けない。 */
export function assertSessionCommandCwd(cwd: string): void {
  if (
    process.platform === "win32"
      ? !/^[a-z]:[\\/]$/iu.test(win32.parse(cwd).root)
      : !isAbsolute(cwd)
  )
    throw new SessionCommandRejectedError(
      process.platform === "win32"
        ? "Use an absolute command cwd with a drive letter (map network paths to a drive)."
        : "The command cwd must be an absolute path.",
    );
}

/** 実行入力と結果を SQLite に保存し、結果ファイルと通常 Turn の受付を指定順に確定する。 */
export class SessionCommandStorage {
  private readonly db: DatabaseSync;

  /** Storage Worker の DB を開く。予約側からは同じ接続を渡して発火と投入をまとめられる。 */
  constructor(
    db: string | DatabaseSync,
    private readonly userDataPath: string,
  ) {
    this.db = typeof db === "string" ? openAppDatabase(db) : db;
  }

  /** Worker の終了時に接続を閉じる。 */
  close(): void {
    this.db.close();
  }

  /** 待機結果を読める状態で受付を確定する。同じ ID と同じ公開入力の再送では起点を差し替えない。 */
  accept(
    acceptance: SessionCommandAcceptance,
    onRollback?: (cleanup: () => void) => void,
  ): SessionCommandResult {
    let cleanup: (() => void) | undefined;
    try {
      const accepted = this.transaction(() => {
        const { target, recipient, source } = acceptance;
        if (source) {
          if (!isDeepStrictEqual(target, source.target))
            throw new SessionCommandRejectedError(
              "The command origin does not match its owner.",
            );
          this.assertActor(source);
        } else {
          this.assertTarget(target);
        }
        const input = sessionCommandInputSchema.parse(acceptance.input);
        assertSessionCommandCwd(input.cwd);
        const executionId = sessionCommandExecutionIdSchema.parse(
          acceptance.executionId,
        );
        const current = this.row(executionId);
        if (current) {
          const saved = this.result(current);
          if (
            !isDeepStrictEqual(saved.target, target) ||
            saved.command !== input.command ||
            saved.cwd !== input.cwd ||
            saved.resume !== input.resume ||
            saved.checkInMinutes !== input.checkInMinutes ||
            current.retry_of !== (acceptance.retryOf ?? null)
          )
            throw new SessionCommandRejectedError(
              "The command ID cannot be used for this request.",
            );
          if (!statSync(saved.resultPath, { throwIfNoEntry: false })?.isFile())
            throw new SessionCommandRejectedError(
              "The execution was already accepted, but its result file is unavailable.",
            );
          return saved;
        }
        const mainId = sessionTargetMainId(target);
        const folder = join(
          resolveSessionFilesDirectory(this.userDataPath, mainId),
          "commands",
          executionId,
        );
        const result: SessionCommandResult = {
          ...input,
          executionId,
          target,
          source,
          state: "waiting",
          exitCode: null,
          acceptedAt: new Date().toISOString(),
          startedAt: null,
          finishedAt: null,
          resultPath: join(folder, "result.json"),
          stdoutPath: join(folder, "stdout.log"),
          stderrPath: join(folder, "stderr.log"),
          error: null,
        };
        try {
          mkdirSync(dirname(folder), { recursive: true, mode: 0o700 });
          // 既存の結果領域は受付の失敗時にも触らない。
          mkdirSync(folder, { mode: 0o700 });
          cleanup = () => {
            for (const file of [
              result.resultPath,
              result.stdoutPath,
              result.stderrPath,
            ])
              rmSync(file, { force: true });
            rmdirSync(folder);
          };
          writeFileSync(result.stdoutPath, "", { flag: "wx", mode: 0o600 });
          writeFileSync(result.stderrPath, "", { flag: "wx", mode: 0o600 });
          this.writeResult(result);
        } catch {
          throw new SessionCommandRejectedError(
            "The initial command result could not be saved.",
          );
        }
        assertRuntimeTurnAdmission();
        this.db
          .prepare(
            `INSERT INTO session_commands (execution_id, main_id, state, result_json, recipient_json, retry_of, error_acknowledged)
        VALUES (?, ?, 'waiting', ?, ?, ?, 1)`,
          )
          .run(
            executionId,
            mainId,
            JSON.stringify(result),
            JSON.stringify(recipient),
            acceptance.retryOf ?? null,
          );
        return result;
      });
      if (cleanup) onRollback?.(cleanup);
      return accepted;
    } catch (error) {
      cleanup?.();
      throw error;
    }
  }

  /** 認証した個体自身の実行だけを参照する。 */
  get(actor: SessionCommandActor, executionId: string): SessionCommandResult {
    if (actor.turnId === null) this.assertTarget(actor.target);
    else this.assertActor(actor);
    const result = this.ownResult(actor.target, executionId);
    return projectCommandRun(result, this.row(executionId)!);
  }

  /** Home の既存履歴は旧世代でも読める。公開照会と変更操作の現行個体チェックは迂回しない。 */
  getHomeHistory(
    target: SessionTarget,
    executionId: string,
  ): SessionCommandResult {
    const result = this.ownResult(target, executionId);
    if (
      result.state === "waiting" ||
      result.state === "running" ||
      result.state === "stopping"
    )
      return this.get({ target, turnId: null }, executionId);
    const row = this.db
      .prepare(
        `SELECT c.*, ${commandRunCurrentOwnerSql("c")} AS current_owner
      FROM session_commands c WHERE execution_id = ?`,
      )
      .get(executionId) as CommandRow & { current_owner: number };
    return projectCommandRun(result, row);
  }

  /** 親 Main の世代まで含めた自己個体にだけ実行履歴を公開する。 */
  listOwned(
    actor: SessionCommandActor,
    query: SessionCommandRequest<"command_list">,
  ): SessionCommandResponse<"command_list"> {
    if (actor.turnId !== null) this.assertActor(actor);
    const { items, nextOffset } = this.list(
      actor.target,
      query.search,
      query.offset,
      {
        unconfirmedOnly: query.view === "unconfirmed",
        deletedOnly: query.view === "deleted",
        state: query.state,
      },
    );
    return {
      items: items.map(({ result, waitingPosition }) =>
        query.view === "all" && waitingPosition !== null
          ? { ...result, waitingPosition }
          : result,
      ),
      nextOffset,
    };
  }

  /** 管理上の確認・削除はコマンド結果そのものを保存し直さない。 */
  review(
    actor: SessionCommandActor,
    executionId: string,
    remove: boolean,
  ): SessionCommandResult {
    return this.transaction(() => {
      const result = this.get(actor, executionId);
      if (remove && !result.finishedAt)
        throw new SessionCommandRejectedError(
          "Only terminal commands can be deleted.",
        );
      if (
        !remove &&
        !result.unconfirmedError &&
        !isSessionCommandFailure(result)
      )
        throw new SessionCommandRejectedError(
          "Only a command or notification error can be acknowledged.",
        );
      assertRuntimeTurnAdmission();
      this.db
        .prepare(
          "UPDATE session_commands SET error_acknowledged = 1, deleted = max(deleted, ?) WHERE execution_id = ?",
        )
        .run(Number(remove), executionId);
      return this.get(actor, executionId);
    });
  }

  /** 再実行は元の入力と実行 ID を結び、結果ファイルは新規受付として確保する。 */
  retry(
    actor: SessionCommandActor,
    executionId: string,
    requestId: string,
    recipient: SessionCommandRecipient,
  ): SessionCommandResult {
    const prior = this.get(actor, executionId);
    if (
      !isSessionCommandFailure(prior) ||
      (prior.deleted && this.row(requestId)?.retry_of !== executionId)
    )
      throw new SessionCommandRejectedError(
        "Only a failed, non-deleted command can be retried.",
      );
    const { command, cwd, resume, checkInMinutes } = prior;
    return this.accept({
      executionId: requestId,
      target: actor.target,
      source: actor.turnId === null ? null : actor,
      input: {
        command,
        cwd,
        resume,
        checkInMinutes:
          checkInMinutes ?? LEGACY_SESSION_COMMAND_CHECK_IN_MINUTES,
      },
      recipient,
      retryOf: executionId,
    });
  }

  /** キューの claim ではなく実シェル起動時に、再実行の元だけを確認済みにする。 */
  recordActualStart(executionId: string): void {
    this.transaction(() => {
      this.db
        .prepare(
          `UPDATE session_commands SET error_acknowledged = 1
         WHERE execution_id = (SELECT retry_of FROM session_commands WHERE execution_id = ?)`,
        )
        .run(executionId);
      acknowledgeBeforeScheduleRunStart(this.db, "execution_id", executionId);
    });
  }

  /** 各起点で最初の受付だけを読み、チャットには本文でなく省略表示を返す。 */
  readAcceptanceAnchors({
    target,
    messageSeqs,
    liveTurnId,
  }: CommandAcceptanceRead): CommandAcceptanceAnchor[] {
    if (!messageSeqs.length && !liveTurnId) return [];
    const auxiliary = target.kind === "auxiliary";
    const anchors = this.db
      .prepare(
        `
        WITH visible_seqs AS (SELECT value FROM json_each($messageSeqs))
        SELECT CAST(t.id AS TEXT) AS turnId,
          t.user_message_seq AS userMessageSeq, t.assistant_message_seq AS assistantMessageSeq,
          json_extract(first.result_json, '$.command') AS command
        FROM session_turns_v6 t
        ${
          auxiliary
            ? `JOIN auxiliary_sessions a ON a.id = t.auxiliary_session_id
               JOIN sessions_v6 m ON m.id = a.parent_session_id`
            : "JOIN sessions_v6 m ON m.id = t.session_id"
        }
        JOIN session_commands first ON first.position = (
            SELECT c.position FROM session_commands c
            WHERE c.main_id = m.id
              AND json_extract(c.result_json, '$.source.turnId') = CAST(t.id AS TEXT)
              AND json_extract(c.result_json, '$.source.target.kind') = $kind
              AND json_extract(c.result_json, '$.source.target.sessionId') = $sessionId
              AND json_extract(c.result_json, '$.source.target.incarnationId') = $incarnationId
              ${
                auxiliary
                  ? `AND json_extract(c.result_json, '$.source.target.mainSessionId') = $mainId
                     AND json_extract(c.result_json, '$.source.target.mainIncarnationId') = $mainIncarnationId`
                  : ""
              }
            ORDER BY c.position LIMIT 1
        )
        WHERE m.id = $mainId AND m.incarnation_id = $mainIncarnationId
          ${auxiliary ? "AND a.id = $sessionId AND a.created_at = $incarnationId" : ""}
          AND (t.id = $liveTurnId OR t.user_message_seq IN visible_seqs
            OR t.assistant_message_seq IN visible_seqs)
        `,
      )
      .all({
        messageSeqs: JSON.stringify(messageSeqs),
        liveTurnId: liveTurnId ?? null,
        mainId: sessionTargetMainId(target),
        mainIncarnationId: auxiliary
          ? target.mainIncarnationId
          : target.incarnationId,
        kind: target.kind,
        sessionId: target.sessionId,
        incarnationId: target.incarnationId,
      }) as (Omit<CommandAcceptanceAnchor, "commandLabel"> & {
      command: string;
    })[];
    return anchors.map(({ command, ...anchor }) => ({
      ...anchor,
      commandLabel: commandAcceptanceLabel(command),
    }));
  }

  /** Home と自己個体の公開照会で、実行元内の待機順位付きの履歴を共用する。 */
  list(
    target?: SessionTarget,
    search = "",
    offset = 0,
    query: {
      unconfirmedOnly?: boolean;
      deletedOnly?: boolean;
      state?: SessionCommandResult["state"];
    } = {},
  ): SessionCommandWindowPage {
    if (target) this.assertTarget(target);
    const term = search.trim();
    const scope = target
      ? [
          sessionTargetMainId(target),
          target.kind,
          target.sessionId,
          target.incarnationId,
          target.kind === "auxiliary" ? target.mainIncarnationId : null,
        ]
      : [];
    const rows = this.db
      .prepare(
        `WITH page AS MATERIALIZED (
      SELECT c.result_json, c.main_id, c.state, c.position, c.deleted, c.error_acknowledged, c.retry_of,
        ${commandRunCurrentOwnerSql("c")} AS current_owner,
        CASE WHEN c.state IN ('running','stopping') THEN 0 WHEN c.state = 'waiting' THEN 1 ELSE 2 END AS state_order,
        CASE WHEN c.state = 'waiting' THEN c.position ELSE -c.position END AS run_order
      FROM session_commands c WHERE 1
      AND c.deleted = ?
      ${query.unconfirmedOnly ? `AND ${commandRunUnconfirmedSql("c")}` : ""}
      ${term ? "AND instr(lower(json_extract(c.result_json, '$.command')), lower(?)) > 0" : ""}
      ${query.state ? "AND c.state = ?" : ""}
      ${target ? `AND ${commandOwner("c")} IS (?, ?, ?, ?, ?)` : ""}
      ORDER BY state_order, run_order LIMIT 51 OFFSET ?)
      SELECT result_json, deleted, error_acknowledged, retry_of, current_owner,
        CASE WHEN state = 'waiting' THEN (SELECT count(*) FROM session_commands ahead
          WHERE ahead.state = 'waiting' AND ahead.position <= page.position
            AND ${commandOwner("ahead")} IS ${commandOwner("page")}) END AS waiting_position
      FROM page ORDER BY state_order, run_order`,
      )
      .all(
        Number(Boolean(query.deletedOnly)),
        ...(term ? [term] : []),
        ...(query.state ? [query.state] : []),
        ...scope,
        offset,
      ) as (Pick<
      CommandRow,
      "result_json" | "deleted" | "error_acknowledged" | "retry_of"
    > & { waiting_position: number | null; current_owner: number })[];
    return {
      items: rows.slice(0, 50).map((row) => ({
        result: projectCommandRun(
          JSON.parse(row.result_json) as SessionCommandResult,
          row,
        ),
        waitingPosition: row.waiting_position,
      })),
      nextOffset: rows.length > 50 ? offset + 50 : null,
    };
  }

  /** 停止を保存した応答が途絶えた場合も、登録済みの停止だけを Main に通知する。 */
  stopRequested(executionId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM session_commands WHERE execution_id = ? AND state = 'stopping'",
        )
        .get(executionId),
    );
  }

  /** 日付指定の Crew 保守で、削除前に保護対象が残っていないか確認する。 */
  hasActive(mainIds?: readonly string[]): boolean {
    return readActiveSessionCommands(this.db, mainIds).length > 0;
  }

  /** 待機中の取消または実行中の停止要求を、FIFO の取り出しと競合しない形で確定する。 */
  control(
    actor: SessionCommandActor,
    executionId: string,
    operation: "cancel" | "stop",
  ): SessionCommandResult {
    const result = this.transaction(() => {
      this.get(actor, executionId);
      const result = this.result(this.row(executionId)!);
      if (operation === "cancel") {
        if (result.state === "canceled") return result;
        if (result.state !== "waiting")
          throw new SessionCommandRejectedError(
            "Only waiting commands can be canceled.",
          );
        result.state = "canceled";
        result.finishedAt = new Date().toISOString();
      } else {
        if (result.state === "stopping" || result.state === "stopped")
          return result;
        if (result.state !== "running")
          throw new SessionCommandRejectedError(
            "Only running commands can be stopped.",
          );
        result.state = "stopping";
      }
      assertRuntimeTurnAdmission();
      this.save(result);
      if (result.state === "stopping") {
        new SessionTurnQueueStorageV6(this.db).cancelPendingCommandCheckIns(
          executionId,
        );
      }
      if (result.finishedAt)
        skipOverlappedCommandOccurrences(
          this.db,
          executionId,
          result.finishedAt,
        );
      return result;
    });
    return this.publishCommitted(result);
  }

  /** POSIX では起動の許可を送る前に、今回の管理グループを保存する。 */
  recordProcessGroup(executionId: string, pid: number): void {
    const changed = this.db
      .prepare(
        "UPDATE session_commands SET process_group = ? WHERE execution_id = ? AND state = 'running'",
      )
      .run(pid, executionId);
    if (changed.changes !== 1)
      throw new Error("The command can no longer be started.");
  }

  /** Main が落ちたとき、次の起動が旧グループの消滅を確認するための PID。 */
  processGroups(): number[] {
    return (
      this.db
        .prepare(
          "SELECT process_group FROM session_commands WHERE process_group IS NOT NULL",
        )
        .all() as { process_group: number }[]
    ).map(({ process_group }) => process_group);
  }

  /** 起動の可能性があった行を不明にする。待機と取消済みの実行状態は変えない。 */
  recover(remainingGroups: readonly number[] = []): void {
    this.transaction(() => {
      // 未確認の印は起動ごとに破棄する。前回から持ち越した通知も、今回失敗が確定すれば再び対象になる。
      this.db.exec(
        `UPDATE session_commands SET error_acknowledged = 1 WHERE error_acknowledged = 0;
         UPDATE session_schedule_runs_v9 SET error_acknowledged = 1
         WHERE command_rejected = 1 AND error_acknowledged = 0;`,
      );
      const queue = new SessionTurnQueueStorageV6(this.db);
      for (const row of this.db
        .prepare(
          "SELECT * FROM session_commands WHERE state IN ('running','stopping')",
        )
        .all() as CommandRow[]) {
        const result = this.result(row);
        result.state = "unknown";
        result.finishedAt = new Date().toISOString();
        result.error =
          "WithMate closed before the command result could be confirmed.";
        this.save(result);
        queue.cancelPendingCommandCheckIns(result.executionId);
      }
      this.db
        .prepare(
          `UPDATE session_commands SET process_group = NULL
          WHERE process_group IS NOT NULL AND process_group NOT IN (SELECT value FROM json_each(?))`,
        )
        .run(JSON.stringify(remainingGroups));
    });
    for (const row of this.db
      .prepare("SELECT * FROM session_commands WHERE publish_pending = 1")
      .all() as CommandRow[])
      this.publishCommitted(this.result(row));
  }

  /** 実行元が空いている中で最古の待機を確保する。停止未確認の実行元は空きとして扱わない。 */
  claim(heldExecutionIds: readonly string[] = []): SessionCommandResult | null {
    const claim = this.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT candidate.* FROM session_commands candidate
          WHERE candidate.state = 'waiting' AND NOT EXISTS (
            SELECT 1 FROM session_commands blocker
            WHERE ${commandOwner("blocker")} IS ${commandOwner("candidate")}
            AND (blocker.state IN ('running', 'stopping') OR blocker.process_group IS NOT NULL
              OR blocker.publish_pending = 1 OR blocker.execution_id IN (SELECT value FROM json_each(?)))
          )
          ORDER BY candidate.position LIMIT 1`,
        )
        .get(JSON.stringify(heldExecutionIds)) as CommandRow | undefined;
      if (!row) return null;
      const result = this.result(row);
      result.state = "running";
      result.startedAt = new Date().toISOString();
      this.save(result);
      return result;
    });
    return claim ? this.publishCommitted(claim) : null;
  }

  /** Main が起動前と確認できた取得だけを、元の待機位置に戻す。成立済みの停止は取り消さない。 */
  releaseUnstarted(executionId: string): SessionCommandResult {
    const result = this.transaction(() => {
      const row = this.row(executionId);
      if (!row) throw new Error("The claimed command is missing.");
      const result = this.result(row);
      if (result.state === "running") {
        result.state = "waiting";
        result.startedAt = null;
        this.save(result);
      } else if (result.state === "stopping") {
        result.startedAt = null;
        this.save(result);
      }
      return result;
    });
    if (result.state === "stopping") {
      return this.finish(executionId, {
        state: "interrupted",
        exitCode: null,
        error: null,
      });
    }
    return this.publishCommitted(result);
  }

  /** 終端と必要な再開通知を実行行に確定する。通常キューの受付は別の処理で行う。 */
  finish(
    executionId: string,
    outcome: SessionCommandOutcome,
  ): SessionCommandResult {
    const result = this.transaction(() => {
      const row = this.row(executionId);
      if (!row) throw new Error("The claimed command is missing.");
      const result = this.result(row);
      if (result.state !== "running" && result.state !== "stopping")
        return result;
      const stopped =
        result.state === "stopping" &&
        outcome.state !== "completed" &&
        outcome.state !== "save_failed" &&
        outcome.state !== "unknown";
      result.state = stopped ? "stopped" : outcome.state;
      result.exitCode = stopped ? null : outcome.exitCode;
      result.error = stopped ? null : outcome.error;
      result.finishedAt = new Date().toISOString();
      this.save(result);
      new SessionTurnQueueStorageV6(this.db).cancelPendingCommandCheckIns(
        executionId,
      );
      if (outcome.state !== "unknown")
        this.db
          .prepare(
            "UPDATE session_commands SET process_group = NULL WHERE execution_id = ?",
          )
          .run(executionId);
      skipOverlappedCommandOccurrences(this.db, executionId, result.finishedAt);
      if (
        result.state === "completed" &&
        result.exitCode !== null &&
        shouldResumeSessionCommand(result.resume, result.exitCode)
      ) {
        this.db
          .prepare(
            "UPDATE session_commands SET resume_pending = 1 WHERE execution_id = ?",
          )
          .run(executionId);
      }
      return result;
    });
    return this.publishCommitted(result);
  }

  /** 実行枠から独立して、通常キューをまだ起こせていない通知を読む。 */
  pendingNotifications(): string[] {
    return (
      this.db
        .prepare(
          "SELECT execution_id FROM session_commands WHERE resume_pending = 1 AND publish_pending = 0 ORDER BY position",
        )
        .all() as { execution_id: string }[]
    ).map(({ execution_id }) => execution_id);
  }

  /** 固定の要求キーで受付を確定する。Main が配送を促すまでは保存済み受付を再取得できる。 */
  deliverNotification(executionId: string) {
    return this.transaction(() => {
      const row = this.row(executionId);
      if (!row?.resume_pending || row.publish_pending) return null;
      const result = this.result(row);
      const queue = new SessionTurnQueueStorageV6(this.db);
      try {
        if (row.receipt_id) {
          this.assertTarget(result.target);
          const saved = queue.getReceiptById(result.target, row.receipt_id);
          if (saved?.state === "queued")
            return { receipt: saved, newlyAccepted: false };
        } else if (result.exitCode !== null) {
          const digest = createHash("sha256")
            .update(`command-completion:${executionId}`)
            .digest("hex");
          const key = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
          const receipt = queue.enqueueCommandCompletion(
            result.target,
            {
              executionId,
              exitCode: result.exitCode,
              resultPath: result.resultPath,
              source: result.source,
            },
            JSON.parse(row.recipient_json) as SessionCommandRecipient,
            key,
          );
          this.db
            .prepare(
              "UPDATE session_commands SET receipt_id = ? WHERE execution_id = ?",
            )
            .run(receipt.id, executionId);
          return { receipt, newlyAccepted: true };
        }
      } catch (error) {
        if (!(error instanceof SessionCommandRejectedError)) throw error;
      }
      this.db
        .prepare(
          `UPDATE session_commands SET resume_pending = 0,
            error_acknowledged = CASE WHEN receipt_id IS NULL AND deleted = 0 THEN 0 ELSE error_acknowledged END
          WHERE execution_id = ?`,
        )
        .run(executionId);
      return null;
    });
  }

  /** 実行中の定期確認通知を、同じ SQLite トランザクション内で running と宛先世代を照合して通常キューへ登録する。 */
  deliverCheckIn(
    executionId: string,
    sequence: number,
  ): SessionCommandCheckInDeliveryResult {
    if (!Number.isInteger(sequence) || sequence < 1) return { status: "stop" };
    return this.transaction(() => {
      const row = this.row(executionId);
      if (!row) return { status: "stop" };
      const result = this.result(row);
      if (result.state !== "running") return { status: "stop" };
      const parsedInterval = sessionCommandCheckInMinutesSchema.safeParse(
        result.checkInMinutes,
      );
      if (!parsedInterval.success) return { status: "stop" };
      const checkInMinutes = parsedInterval.data;
      const digest = createHash("sha256")
        .update(`command-check-in:${executionId}:${sequence}`)
        .digest("hex");
      const key = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
      const queue = new SessionTurnQueueStorageV6(this.db);
      try {
        this.assertTarget(result.target);
        const receipt = queue.enqueueCommandCheckIn(
          result.target,
          {
            executionId,
            sequence,
            checkInMinutes,
            elapsedMinutes: sequence * checkInMinutes,
            source: result.source,
          },
          JSON.parse(row.recipient_json) as SessionCommandRecipient,
          key,
        );
        if (!receipt || receipt.state !== "queued")
          return { status: "skipped" };
        return { status: "enqueued", receipt };
      } catch (error) {
        if (error instanceof SessionCommandRejectedError)
          return { status: "stop" };
        throw error;
      }
    });
  }

  /** 実シェルの終了観測直後に、ログ保存完了を待たず未開始の定期確認だけを通常キューから失効させる。 */
  cancelPendingCheckIns(executionId: string): void {
    this.transaction(() => {
      new SessionTurnQueueStorageV6(this.db).cancelPendingCommandCheckIns(
        executionId,
      );
    });
  }

  /** Main が保存済みの受付で通常キューの配送を促したことを記録する。 */
  acknowledgeNotification(executionId: string, receiptId: string): void {
    this.db
      .prepare(
        "UPDATE session_commands SET resume_pending = 0 WHERE execution_id = ? AND receipt_id = ?",
      )
      .run(executionId, receiptId);
  }

  /** Worker の保存済み個体と、公開操作を認証した Turn を照合する。 */
  private assertActor(actor: SessionCommandSource): void {
    assertRuntimeTurnAdmission();
    this.assertTarget(actor.target);
    if (!ownsSavedSessionTurn(this.db, actor.target, actor.turnId))
      throw new SessionCommandRejectedError(
        "The command actor Turn does not belong to this Session.",
      );
  }

  /** 明示削除が先に確保したフォルダーには書き込まない。 */
  private assertTarget(target: SessionTarget): void {
    assertNormalSessionTarget(
      this.db,
      target,
      (message) => new SessionCommandRejectedError(message),
    );
    if (
      this.db
        .prepare(
          `SELECT 1 FROM session_lifecycle_operations_v6 op, json_each(op.targets_json) t
      WHERE op.kind = 'delete' AND op.phase <> 'complete' AND json_extract(t.value, '$.id') = ?
      AND json_extract(t.value, '$.incarnationId') = ? LIMIT 1`,
        )
        .get(
          sessionTargetMainId(target),
          target.kind === "main"
            ? target.incarnationId
            : target.mainIncarnationId,
        )
    )
      throw new SessionCommandRejectedError(
        "The command owner is being deleted.",
      );
  }

  /** 結果が別個体に属する場合は存在自体を開示しない。 */
  private ownResult(
    target: SessionTarget,
    executionId: string,
  ): SessionCommandResult {
    const row = this.row(executionId);
    const result = row && this.result(row);
    if (!result || !isDeepStrictEqual(result.target, target))
      throw new SessionCommandRejectedError(
        "The command execution was not found.",
        "SESSION_COMMAND_NOT_FOUND",
      );
    return result;
  }

  /** 受付から終端まで同じ実行行を使用する。 */
  private row(id: string): CommandRow | undefined {
    return this.db
      .prepare("SELECT * FROM session_commands WHERE execution_id = ?")
      .get(id) as CommandRow | undefined;
  }

  /** 保存済み JSON は、結果ファイルと同じ投影を保持する。 */
  private result(row: CommandRow): SessionCommandResult {
    return JSON.parse(row.result_json) as SessionCommandResult;
  }

  /** 状態更新と結果を同時に保存する。 */
  private save(result: SessionCommandResult): void {
    // completed の終了コードは Retry の判断に残し、未確認の印は再開通知の失敗時にだけ付ける。
    const executionError = SESSION_COMMAND_FAILURE_STATES.some(
      (state) => state === result.state,
    );
    this.db
      .prepare(
        "UPDATE session_commands SET state = ?, result_json = ?, publish_pending = 1, error_acknowledged = ? WHERE execution_id = ?",
      )
      .run(
        result.state,
        JSON.stringify(result),
        executionError ? 0 : 1,
        result.executionId,
      );
  }

  /** 読み取り側に書きかけの JSON を見せない。 */
  private writeResult(result: SessionCommandResult): void {
    const temporary = join(
      dirname(result.resultPath),
      `.result-${randomUUID()}.tmp`,
    );
    try {
      writeFileSync(temporary, JSON.stringify(result, null, 2) + "\n", {
        mode: 0o600,
        flush: true,
      });
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(temporary, result.resultPath);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (
            process.platform !== "win32" ||
            attempt === 4 ||
            (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")
          )
            throw error;
          // Windows では結果を開いた直後に置換できないことがある。削除で隙間を作らず読み取りの解放を待つ。
          Atomics.wait(
            new Int32Array(new SharedArrayBuffer(4)),
            0,
            0,
            10 * (attempt + 1),
          );
        }
      }
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  /** SQLite 確定前の状態は公開しない。確定後の中断は実行行の印から再投影する。 */
  private publishCommitted(result: SessionCommandResult): SessionCommandResult {
    if (!this.row(result.executionId)?.publish_pending) return result;
    try {
      this.writeResult(result);
    } catch {
      // 途中の表示が保存できなくても停止要求は残し、実行を止めてから終端を保存する。
      if (result.state !== "stopping") {
        result.state = "save_failed";
        result.finishedAt ??= new Date().toISOString();
        result.error = "The command result file could not be saved.";
        this.transaction(() => {
          this.save(result);
          this.db
            .prepare(
              "UPDATE session_commands SET resume_pending = 0, publish_pending = 0 WHERE execution_id = ?",
            )
            .run(result.executionId);
          skipOverlappedCommandOccurrences(
            this.db,
            result.executionId,
            result.finishedAt!,
          );
        });
        return result;
      }
    }
    this.db
      .prepare(
        "UPDATE session_commands SET publish_pending = 0 WHERE execution_id = ?",
      )
      .run(result.executionId);
    return result;
  }

  /** 予約発火や通常キューの処理が同じ接続を使う場合も、元のトランザクションではまとめて確定する。 */
  private transaction<T>(run: () => T): T {
    this.db.exec("SAVEPOINT session_command_operation");
    try {
      const result = run();
      this.db.exec("RELEASE session_command_operation");
      return result;
    } catch (error) {
      this.db.exec(
        "ROLLBACK TO session_command_operation; RELEASE session_command_operation",
      );
      throw error;
    }
  }
}
