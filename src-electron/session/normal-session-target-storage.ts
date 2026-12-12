import type { DatabaseSync } from "node:sqlite";
import {
  sessionTargetMainId,
  type SessionTarget,
} from "../../src-shared/session/session-target.js";
import { hasWritableAuxiliaryParent } from "../auxiliary/auxiliary-session-storage.js";
import { readManagedSubagentCaller } from "../auxiliary/managed-subagent-caller.js";
import { assertSessionLifecycleReady } from "./session-lifecycle-operation.js";

/** Main と通常 Auxiliary の個体・所属・書き込み可否を同じ保存接続で照合する。 */
export function assertNormalSessionTarget(
  db: DatabaseSync,
  target: SessionTarget,
  reject: (message: string) => Error,
): void {
  const mainId = sessionTargetMainId(target);
  const current = (
    target.kind === "main"
      ? db
          .prepare(
            "SELECT session_kind FROM sessions_v6 WHERE id = ? AND incarnation_id = ?",
          )
          .get(mainId, target.incarnationId)
      : db
          .prepare(
            `SELECT s.session_kind FROM auxiliary_sessions a JOIN sessions_v6 s ON s.id = a.parent_session_id
          WHERE a.id = ? AND a.created_at = ? AND s.id = ? AND s.incarnation_id = ?`,
          )
          .get(
            target.sessionId,
            target.incarnationId,
            mainId,
            target.mainIncarnationId,
          )
  ) as { session_kind: string } | undefined;
  if (!current) throw reject("The target Session was replaced or deleted.");
  if (current.session_kind !== "default")
    throw reject("Only normal Main or Auxiliary Sessions are supported.");
  if (
    target.kind === "auxiliary" &&
    readManagedSubagentCaller(db, target.sessionId)
  )
    throw reject("Managed Subagents are not supported.");
  if (!hasWritableAuxiliaryParent(db, mainId))
    throw reject("Read-only Sessions are not supported.");
  try {
    assertSessionLifecycleReady(db, mainId);
  } catch (error) {
    throw reject(error instanceof Error ? error.message : String(error));
  }
}

/** 認証済みの WithMate Turn が保存上もその個体の会話に属するかを照合する。 */
export function ownsSavedSessionTurn(
  db: DatabaseSync,
  target: SessionTarget,
  turnId: string,
): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM session_turns_v6
    WHERE id = ? AND ${
      target.kind === "main"
        ? "session_id = ? AND auxiliary_session_id IS NULL"
        : "auxiliary_session_id = ? AND session_id IS NULL"
    }`,
      )
      .get(Number(turnId), target.sessionId),
  );
}
