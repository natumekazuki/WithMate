/** 予約操作の未変更が確定した業務拒否コード。 */
export const SESSION_SCHEDULE_REJECTED_CODE = "SESSION_SCHEDULE_REJECTED";
/** 対象予約が存在しない、または呼出元が扱えない個体である場合の拒否コード。 */
export const SESSION_SCHEDULE_NOT_FOUND_CODE = "SESSION_SCHEDULE_NOT_FOUND";

/** 予約操作の確定拒否コードの型。 */
export type SessionScheduleRejectionCode =
  | typeof SESSION_SCHEDULE_REJECTED_CODE
  | typeof SESSION_SCHEDULE_NOT_FOUND_CODE;

const SCHEDULE_REJECTION_CODES = new Set<string>([
  SESSION_SCHEDULE_REJECTED_CODE,
  SESSION_SCHEDULE_NOT_FOUND_CODE,
]);

/** 予約操作を、保存内容を変更していないと確定できる段階で拒否した結果。 */
export class SessionScheduleRejectedError extends Error {
  readonly code = SESSION_SCHEDULE_REJECTED_CODE;
  readonly effect = "none";
  /** 拒否の理由を、想定外の保存エラーと区別できる形式にする。 */
  constructor(message: string) {
    super(message);
    this.name = "SessionScheduleRejectedError";
  }
}

/** 予約が存在しないか、呼出元が扱えない個体の予約である。どちらかを区別させない。 */
export class SessionScheduleNotFoundError extends Error {
  readonly code = SESSION_SCHEDULE_NOT_FOUND_CODE;
  readonly effect = "none";
  /** 他の個体の予約の有無が分からない共通の文言にする。 */
  constructor() {
    super("The schedule was not found.");
    this.name = "SessionScheduleNotFoundError";
  }
}

/**
 * 保存内容を変更していないと確定した予約操作の拒否かを判定する。
 * Worker からの失敗（StorageWorkerRemoteError）は、予約の拒否コードと結果分類 rejected の両方がそろう場合だけ該当する。
 */
export function isSessionScheduleRejection(
  error: unknown,
): error is Error & { code: SessionScheduleRejectionCode } {
  return (
    error instanceof SessionScheduleRejectedError ||
    error instanceof SessionScheduleNotFoundError ||
    (error instanceof Error &&
      (error as { outcome?: unknown }).outcome === "rejected" &&
      SCHEDULE_REJECTION_CODES.has(String((error as { code?: unknown }).code)))
  );
}
