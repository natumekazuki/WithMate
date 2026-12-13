import { useRef, useState } from "react";
import type { SessionTarget } from "../../../src-shared/session/session-target.js";
import {
  failedTurnRetryInput,
  type SessionTurnQueueReceipt,
} from "../../../src-shared/session/session-turn-queue.js";
import { LoadError } from "../../ui/load-error.js";
import { ComposerIcon } from "../composer/composer-icon.js";
import { createSessionTurnClientRequestId } from "../runtime/session-submit-coordinator.js";
import { useFailedTurnRetry } from "../runtime/failed-turn-retry-context.js";
import { TurnAcceptanceUnknownError } from "../runtime/session-turn-acceptance.js";

/** 開始前・開始後の失敗行から同じ受付と編集操作を使う。 */
export function FailedTurnRetry({
  receipt,
  target,
}: {
  receipt: SessionTurnQueueReceipt;
  target: SessionTarget;
}) {
  const retry = useFailedTurnRetry();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const previous = failedTurnRetryInput(receipt);
  if (!retry || !previous) return null;
  const origin = previous.retrySource?.origin ?? previous.origin;
  const disabled = busy || retry.blocked(target.sessionId);
  /** ボタン連打では同じ操作を重ねず、確定拒否の理由を元の行に残す。 */
  const submit = async () => {
    if (disabled || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await retry.submit({
        target,
        receiptId: receipt.id,
        turnId: receipt.turnId,
        clientRequestId: createSessionTurnClientRequestId(),
      });
    } catch (failure) {
      if (!(failure instanceof TurnAcceptanceUnknownError))
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const name = target.kind === "main" ? "Main" : "Auxiliary";
  const label = `${name}: Resend Failed Turn`;
  return (
    <>
      <button
        className="message-collapse-toggle failed-turn-resend"
        type="button"
        title={label}
        aria-label={label}
        aria-busy={busy || undefined}
        disabled={disabled}
        onClick={() => void submit()}
      >
        <ComposerIcon name="resend" />
      </button>
      {retry.edit && origin?.kind !== "local-pr-review" ? (
        <button
          className="message-collapse-toggle"
          type="button"
          title="Edit and Resend"
          aria-label="Edit and Resend"
          disabled={disabled}
          onClick={() => {
            setError("");
            retry.edit?.(target, receipt);
          }}
        >
          <ComposerIcon name="edit" />
        </button>
      ) : null}
      {error ? (
        <LoadError className="failed-turn-retry-feedback" message={error} />
      ) : null}
    </>
  );
}
