import { ButtonContent } from "./button-content.js";
import { ErrorDetailsButton } from "./error-details.js";

/** 同じ領域の取得エラーが並ぶとき、どの再試行ボタンにも詳細が重ならない横の余白を返す。 */
function loadErrorSideArea(anchor: HTMLButtonElement) {
  const group = anchor.closest("[data-load-error-group]");
  if (!group) return;
  return {
    left: Math.max(
      ...Array.from(
        group.querySelectorAll(".load-error-labeled"),
        (row) => row.getBoundingClientRect().right,
      ),
    ),
    right: group.getBoundingClientRect().right,
  };
}

/** 読み取り失敗を通知し、再試行の実行先がある場合だけ処理状態付きのボタンを添える。 */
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
          <ErrorDetailsButton
            label={detailsLabel}
            message={message}
            sideArea={label ? loadErrorSideArea : undefined}
          />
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
          aria-label={
            label ? `Retry ${label}` : retryIconOnly ? "Retry" : undefined
          }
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
