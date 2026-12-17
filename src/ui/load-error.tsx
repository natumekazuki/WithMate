import type { MouseEventHandler } from "react";
import { ButtonContent } from "./button-content.js";
import { ErrorDetailsButton } from "./error-details.js";

/** 失敗を通知し、再試行の実行先がある場合だけ処理状態付きのボタンを添える。 */
export function LoadError({
  message,
  label,
  detailsLabel = label && `${label} Error`,
  onRetry,
  retryIconOnly = false,
  retryDisabled = false,
  retryBusy = false,
  className = "",
  id,
}: {
  message: string;
  label?: string;
  detailsLabel?: string;
  onRetry?: () => void;
  retryIconOnly?: boolean;
  retryDisabled?: boolean;
  retryBusy?: boolean;
  className?: string;
  id?: string;
}) {
  return (
    <div
      id={id}
      className={`load-error${label ? " load-error-labeled" : ""}${className ? ` ${className}` : ""}`}
      role="alert"
    >
      {detailsLabel ? (
        <>
          {label ? (
            <span>{label}</span>
          ) : (
            <span className="visually-hidden">{detailsLabel}</span>
          )}
          <ErrorDetailsButton label={detailsLabel} message={message} />
        </>
      ) : (
        <p>{message}</p>
      )}
      {onRetry ? (
        <LoadErrorRetryButton
          label={label}
          onRetry={onRetry}
          iconOnly={retryIconOnly}
          disabled={retryDisabled}
          busy={retryBusy}
        />
      ) : null}
    </div>
  );
}

/** 読み取りの再試行を対象ごとの操作名と処理状態で表示する。 */
export function LoadErrorRetryButton({
  label,
  onRetry,
  iconOnly = false,
  disabled = false,
  busy = false,
}: {
  label?: string;
  onRetry: MouseEventHandler<HTMLButtonElement>;
  iconOnly?: boolean;
  disabled?: boolean;
  busy?: boolean;
}) {
  const name = label ? `Retry ${label}` : "Retry";
  return (
    <button
      className={`drawer-toggle compact secondary${iconOnly ? " load-error-retry-icon" : ""}`}
      type="button"
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      aria-label={label || iconOnly ? name : undefined}
      title={iconOnly ? name : undefined}
      onClick={onRetry}
    >
      <ButtonContent busy={busy} busyLabel="Retrying">
        {iconOnly ? <span aria-hidden="true">↻</span> : "Retry"}
      </ButtonContent>
    </button>
  );
}
