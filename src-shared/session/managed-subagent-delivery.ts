import { z } from "zod";
import type {
  SessionSteerOrigin,
  SessionTurnQueueOrigin,
} from "./session-turn-queue.js";

/** 保存入力と Provider 向け本文に共通する返却の先頭行。 */
export const MANAGED_SUBAGENT_RESULT_PREFIX =
  "WithMate managed Subagent results (not a user request):\n";

const result = z.object({
  childSessionId: z.string(),
  childIncarnationId: z.string(),
  turnId: z.string().nullable(),
  requestId: z.string().nullable(),
  title: z.string(),
  status: z.enum(["completed", "failed", "canceled"]),
  response: z.string().nullable(),
});

const results = z.array(result);

/** 配送本文から、保存された出所と一致する子の結果を表示順に読む。 */
export function readManagedSubagentResults(
  text: string,
  origin: SessionTurnQueueOrigin | SessionSteerOrigin | null | undefined,
) {
  const sources = origin?.operation === "send" ? origin.subagentResults : null;
  if (!sources) return null;
  if (!text.startsWith(MANAGED_SUBAGENT_RESULT_PREFIX)) return [];
  try {
    const parsed = results.parse(
      JSON.parse(text.slice(MANAGED_SUBAGENT_RESULT_PREFIX.length)),
    );
    return parsed.filter((row, index) => {
      const source = sources[index];
      return (
        source?.childSessionId === row.childSessionId &&
        source.childIncarnationId === row.childIncarnationId &&
        source.turnId === row.turnId &&
        source.requestId === row.requestId
      );
    });
  } catch {
    return [];
  }
}
