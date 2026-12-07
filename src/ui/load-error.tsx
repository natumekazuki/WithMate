import { ButtonContent } from "./button-content.js";
import { ErrorDetailsButton } from "./error-details.js";

/** 読み取り失敗を通知し、再試行の実行先がある場合だけ処理状態付きのボタンを添える。 */
export function LoadError({
  message,
  detailsLabel,
  onRetry,
  retryIconOnly = false,
  retryDisabled = false,
  retryBusy = false,
  className = "",
  id,
}: {
  message: string;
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
      className={`load-error${className ? ` ${className}` : ""}`}
      role="alert"
    >
      {detailsLabel ? (
        <>
          <span className="visually-hidden">{detailsLabel}</span>
          <ErrorDetailsButton label={detailsLabel} message={message} />
        </>
      ) : (
        <p>{message}</p>
      )}
      {onRetry ? (
        <button
          className="drawer-toggle compact secondary"
          type="button"
          disabled={retryDisabled || retryBusy}
          aria-busy={retryBusy || undefined}
          aria-label={retryIconOnly ? "Retry" : undefined}
          title={retryIconOnly ? "Retry" : undefined}
          onClick={onRetry}
        >
          <ButtonContent busy={retryBusy} busyLabel="Retrying">
            {retryIconOnly ? <span aria-hidden="true">↻</span> : "Retry"}
          </ButtonContent>
        </button>
      ) : null}
    </div>
  );
}
