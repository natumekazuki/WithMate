import type { DatabaseSync } from "node:sqlite";
import type {
  MainSessionTarget,
  SessionTarget,
} from "../../src-shared/session/session-target.js";
import { readySessionClause } from "../session/session-lifecycle-operation.js";

/** Main 同士の展開は保存済みの作成関係をたどり、root ID の一致だけでは参加とみなさない。 */
export function readCrew(
  db: DatabaseSync,
  actorMainId: string,
  mode: "ready" | "character-usage" = "ready",
) {
  const forCharacterUsage = mode === "character-usage";
  /** 到達した Crew の行から直接取得し、一覧やログでは Character の列を読まない。 */
  const characterId = (alias: "r" | "s") =>
    forCharacterUsage
      ? `COALESCE(NULLIF(TRIM(${alias}.character_id), ''),
          CASE WHEN json_valid(${alias}.runtime_policy_json)
            THEN NULLIF(TRIM(json_extract(${alias}.runtime_policy_json, '$.characterId')), '') END)`
      : "NULL";
  return db
    .prepare(
      `WITH RECURSIVE crew(id, incarnation_id, parent_id, role, root_id, depth, character_id) AS (
        SELECT r.id, r.incarnation_id, NULL, r.session_role, r.id, 0, ${characterId("r")}
        FROM sessions_v6 a JOIN sessions_v6 r
          ON r.id = CASE WHEN NULLIF(TRIM(a.parent_session_id), '') IS NULL THEN a.id ELSE a.root_session_id END
        WHERE a.id = ? AND NULLIF(TRIM(r.parent_session_id), '') IS NULL
          ${forCharacterUsage ? "" : `AND ${readySessionClause("r.id")}`}
        UNION ALL
        SELECT s.id, s.incarnation_id, s.parent_session_id, s.session_role, p.root_id, p.depth + 1, ${characterId("s")}
        FROM crew p JOIN sessions_v6 s ON s.parent_session_id = p.id
        WHERE s.root_session_id = p.root_id
          AND s.created_by_session_id = p.id AND s.session_kind = 'default'
          AND ((p.role = 'overall-coordinator' AND s.session_role IN ('task-coordinator', 'executor'))
            OR (p.role = 'task-coordinator' AND s.session_role = 'executor'))
          ${forCharacterUsage ? "" : `AND ${readySessionClause("s.id")}`}
      )
      SELECT id, incarnation_id, parent_id, character_id FROM crew ORDER BY depth`,
    )
    .all(actorMainId)
    .map((row) => {
      const { id, incarnation_id, parent_id, character_id } = row as {
        id: string;
        incarnation_id: string;
        parent_id: string | null;
        character_id: string | null;
      };
      const target: MainSessionTarget = {
        kind: "main",
        sessionId: id,
        incarnationId: incarnation_id.trim() || `legacy:${id}`,
      };
      return { target, parentId: parent_id, characterId: character_id };
    });
}

/** 開窓や通常一覧のフィルターではなく、現存する Main に保存された Auxiliary を採用する。 */
export function readCrewAuxiliaries(
  db: DatabaseSync,
  mains: Map<string, MainSessionTarget>,
) {
  return readCrewAuxiliaryMembers(db, mains).map(({ target }) => target);
}

/** 再送で同じ Character に確定する子 Main は、Session 行を書き込む前でも割当済みと見なす。 */
export function readPreparedCrewMainCharacters(
  db: DatabaseSync,
  mains: ReadonlyMap<string, MainSessionTarget>,
) {
  return db
    .prepare(
      `SELECT json_extract(o.targets_json, '$[0].id') AS id,
          json_extract(o.targets_json, '$[0].parentSessionId') AS parent_id,
          json_extract(o.targets_json, '$[0].parentIncarnationId') AS parent_incarnation_id,
          json_extract(o.prepared_json, '$.characterId') AS character_id
        FROM session_lifecycle_operations_v6 o
        LEFT JOIN sessions_v6 s ON s.id = json_extract(o.targets_json, '$[0].id')
        WHERE o.kind = 'create' AND o.phase = 'preparing' AND o.prepared_json IS NOT NULL
          AND s.id IS NULL
          AND json_extract(o.targets_json, '$[0].parentSessionId') IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify([...mains.keys()]))
    .flatMap((row) => {
      const { id, parent_id, parent_incarnation_id, character_id } = row as {
        id: string;
        parent_id: string;
        parent_incarnation_id: string | null;
        character_id: string | null;
      };
      if (
        !parent_incarnation_id ||
        mains.get(parent_id)?.incarnationId !== parent_incarnation_id
      )
        return [];
      return [{ id, parentId: parent_id, characterId: character_id }];
    });
}

/** 親 Main の現行世代に属する通常 Auxiliary と管理 Subagent の Character を取得する。 */
export function readCrewAuxiliaryMembers(
  db: DatabaseSync,
  mains: ReadonlyMap<string, MainSessionTarget>,
) {
  return db
    .prepare(
      `SELECT a.id, a.parent_session_id, a.created_at, NULLIF(TRIM(a.character_id), '') AS character_id,
         COALESCE(json_extract(a.creation_context_json, '$.parentIncarnationId'),
           CASE json_extract(m.caller_json, '$.kind')
             WHEN 'main' THEN json_extract(m.caller_json, '$.incarnationId')
             WHEN 'auxiliary' THEN json_extract(m.caller_json, '$.mainIncarnationId')
           END) AS saved_parent_incarnation
       FROM auxiliary_sessions a LEFT JOIN managed_subagent_callers m ON m.child_session_id = a.id
       WHERE a.parent_session_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify([...mains.keys()]))
    .flatMap((row) => {
      const {
        id,
        parent_session_id,
        created_at,
        saved_parent_incarnation,
        character_id,
      } = row as {
        id: string;
        parent_session_id: string;
        created_at: string;
        saved_parent_incarnation: string | null;
        character_id: string | null;
      };
      const mainIncarnationId = mains.get(parent_session_id)!.incarnationId;
      if (
        saved_parent_incarnation !== null &&
        saved_parent_incarnation !== mainIncarnationId
      )
        return [];
      const target: SessionTarget = {
        kind: "auxiliary",
        sessionId: id,
        incarnationId: created_at,
        mainSessionId: parent_session_id,
        mainIncarnationId,
      };
      return [{ target, characterId: character_id }];
    });
}
