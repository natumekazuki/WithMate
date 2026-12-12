/** 実行を保存・変更していないと確定した業務拒否。 */
export class SessionCommandRejectedError extends Error {
  /** 対象外の実行は存在しない実行と同じコードを返す。 */
  constructor(
    message: string,
    readonly code:
      | "SESSION_COMMAND_REJECTED"
      | "SESSION_COMMAND_NOT_FOUND" = "SESSION_COMMAND_REJECTED",
  ) {
    super(message);
    this.name = "SessionCommandRejectedError";
  }
}

/** 実行先の保存情報が不正なため、同じ入力の予約も発火できない。 */
export class SessionCommandRecipientRejectedError extends SessionCommandRejectedError {}

/** Worker が確定拒否した場合だけ、公開操作を未変更として扱う。 */
export function isSessionCommandRejection(
  error: unknown,
): error is SessionCommandRejectedError {
  return (
    error instanceof SessionCommandRejectedError ||
    (error instanceof Error &&
      "outcome" in error &&
      error.outcome === "rejected" &&
      "code" in error &&
      (error.code === "SESSION_COMMAND_REJECTED" ||
        error.code === "SESSION_COMMAND_NOT_FOUND"))
  );
}
