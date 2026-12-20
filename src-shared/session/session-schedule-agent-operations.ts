import { z } from "zod";
import {
  refineSessionScheduleWindow,
  sessionScheduleCreateObjectSchema,
  sessionScheduleRequestSchemas,
  sessionScheduleResponseSchemas,
  sessionScheduleSchema,
  type SessionScheduleOperation,
} from "./session-schedule.js";

const {
  get,
  list,
  update,
  pause,
  resume,
  cancel,
  list_runs,
  acknowledge,
  retry,
  delete: remove,
} = sessionScheduleRequestSchemas;

/** 自己以外の宛先は公開引数に含めず、共有の予約管理スキーマを使う。 */
export const sessionScheduleAgentRequestSchemas = {
  schedule_create: sessionScheduleCreateObjectSchema
    .omit({ target: true })
    .superRefine(refineSessionScheduleWindow),
  schedule_get: get,
  schedule_list: list.omit({ target: true }),
  schedule_update: update,
  schedule_pause: pause,
  schedule_resume: resume,
  schedule_cancel: cancel,
  schedule_list_runs: list_runs,
  schedule_acknowledge: acknowledge,
  schedule_retry: retry,
  schedule_delete: remove,
} as const satisfies Record<`schedule_${SessionScheduleOperation}`, z.ZodType>;

/** 通常 Session ランタイムが公開する予約操作名。 */
export type SessionScheduleAgentOperation =
  keyof typeof sessionScheduleAgentRequestSchemas;

/** 公開予約操作だけを識別する。 */
export function isSessionScheduleAgentOperation(
  operation: string,
): operation is SessionScheduleAgentOperation {
  return Object.hasOwn(sessionScheduleAgentRequestSchemas, operation);
}

/** 公開名から共有サービスの操作名へ戻す。 */
export function sessionScheduleOperation(
  operation: SessionScheduleAgentOperation,
) {
  return operation.slice("schedule_".length) as SessionScheduleOperation;
}

/** 共有サービスの応答を通常 Session 操作の成功結果として包む。 */
const success = <T extends z.ZodType>(result: T) =>
  z.strictObject({ ok: z.literal(true), result });

const scheduleWithLink = sessionScheduleSchema.extend({
  markdownLink: z.string().optional(),
});

/** 個別照会だけ共有用のリンクを添え、一覧と操作結果は GUI と同じ形を保つ。 */
export const sessionScheduleAgentSuccessSchemas = {
  schedule_create: success(sessionScheduleResponseSchemas.create),
  schedule_get: success(scheduleWithLink),
  schedule_list: success(sessionScheduleResponseSchemas.list),
  schedule_update: success(sessionScheduleResponseSchemas.update),
  schedule_pause: success(sessionScheduleResponseSchemas.pause),
  schedule_resume: success(sessionScheduleResponseSchemas.resume),
  schedule_cancel: success(sessionScheduleResponseSchemas.cancel),
  schedule_list_runs: success(sessionScheduleResponseSchemas.list_runs),
  schedule_acknowledge: success(sessionScheduleResponseSchemas.acknowledge),
  schedule_retry: success(sessionScheduleResponseSchemas.retry),
  schedule_delete: success(sessionScheduleResponseSchemas.delete),
} as const satisfies Record<SessionScheduleAgentOperation, z.ZodType>;

/** 読み取り操作は MCP のヒントと結果不明時の副作用判定で共用する。 */
export const SESSION_SCHEDULE_AGENT_READS = [
  "schedule_get",
  "schedule_list",
  "schedule_list_runs",
] as const;

/** MCP と CLI が同じ自己個体の境界を案内する。 */
export const SESSION_SCHEDULE_AGENT_SCOPE =
  "Schedules: own Main/Auxiliary only, no managed Subagents or permission overrides. New normal Turn (never Steer) or host command. Changes affect future runs only. If unsure, check schedule_get by original ID.";

/** 定義の操作と発火した Turn の操作を区別して案内する。 */
export const SESSION_SCHEDULE_AGENT_DESCRIPTIONS: Record<
  SessionScheduleAgentOperation,
  string
> = {
  schedule_create:
    "Save, not run: UUID id, UTC timestamp or 5-field UTC Cron, inclusive UTC startsAt/endsAt. Use userMessage or command with absolute cwd, integer checkInMinutes 5-30 and optional resume as in command_run.",
  schedule_get:
    "Read revision, window, next UTC time, latest attempt and (unless deleted) markdownLink.",
  schedule_list:
    "Page by next run; filter by state, unconfirmedOnly or deletedOnly.",
  schedule_update:
    "Change future trigger, input or inclusive UTC bounds (null clears). Command input requires checkInMinutes 5-30.",
  schedule_pause: "Pause Cron without stopping accepted runs.",
  schedule_resume: "Resume Cron without replaying missed runs.",
  schedule_cancel: "Cancel future runs, not accepted Turns or commands.",
  schedule_list_runs:
    "Page through attempts, receipts or command IDs, results and Turn retry times.",
  schedule_acknowledge:
    "Acknowledge one occurrence/attempt error; failure, history and pause remain.",
  schedule_retry:
    "Run saved input once without changing pause or next time. Guard with expectedRevision. Reuse UUID requestId to recover the same run.",
  schedule_delete:
    "Hide, acknowledge errors and stop future runs. History and accepted runs remain.",
};
