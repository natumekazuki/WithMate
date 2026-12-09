import type { DatabaseSync } from "node:sqlite";
import {
  sessionTargetSchema,
  type SessionTarget,
} from "../../src-shared/session/session-target.js";

/** 管理下の子と実呼出元を通常の Auxiliary から区別して保存する。 */
export const CREATE_MANAGED_SUBAGENT_CALLERS_SQL = `
  CREATE TABLE IF NOT EXISTS managed_subagent_callers (
    child_session_id TEXT PRIMARY KEY REFERENCES auxiliary_sessions(id) ON DELETE CASCADE,
    caller_json TEXT NOT NULL,
    request_id TEXT NOT NULL,
    UNIQUE (caller_json, request_id)
  );
  CREATE TABLE IF NOT EXISTS managed_subagent_returns (
    child_turn_id INTEGER PRIMARY KEY REFERENCES session_turns_v6(id) ON DELETE CASCADE,
    receipt_id TEXT NOT NULL
  );
`;

/** 子の所属 Main と実際の呼出元は別物なので、来歴には保存済みの呼出元を使う。 */
export function readManagedSubagentCaller(
  db: DatabaseSync,
  childId: string,
): SessionTarget | null {
  const row = db
    .prepare(
      "SELECT caller_json FROM managed_subagent_callers WHERE child_session_id = ?",
    )
    .get(childId) as { caller_json: string } | undefined;
  return row ? sessionTargetSchema.parse(JSON.parse(row.caller_json)) : null;
}
