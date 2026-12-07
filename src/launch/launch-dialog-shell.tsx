import {
  useState,
  type KeyboardEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import { ButtonContent } from "../ui/button-content.js";
import { ErrorDetailsButton } from "../ui/error-details.js";

/** 起動ダイアログの内容とフッター、アクセス可能な名前、閉じ方を呼び出し側から受け取る。 */
type LaunchDialogShellProps = {
  onClose: () => void;
  dialogRef: RefObject<HTMLElement | null>;
  onKeyDown: KeyboardEventHandler<HTMLElement>;
  ariaLabel?: string;
  /** ダイアログ名に使う、画面上の見出しの ID。 */
  ariaLabelledBy?: string;
  showDismissControl?: boolean;
  closeOnBackdropClick?: boolean;
  className?: string;
  dialogClassName?: string;
  dialogTabIndex?: number;
  children: ReactNode;
  footer?: ReactNode;
};

/** 起動の状態と、開始・取消の操作を受け取る。 */
type LaunchDialogFooterProps = {
  feedback?: ReactNode;
  retry?: boolean;
  startButtonDisabled: boolean;
  startButtonBusy?: boolean;
  onStart: () => void;
  startButtonRef?: RefObject<HTMLButtonElement | null>;
  onCancel?: () => void;
  cancelButtonHidden?: boolean;
  cancelButtonBusy?: boolean;
};

/** 状態と操作を同じ列に置き、押したボタンの操作名を応答まで保つ。 */
export function LaunchDialogFooter({
  feedback,
  retry = false,
  startButtonDisabled,
  startButtonBusy = false,
  onStart,
  startButtonRef,
  onCancel,
  cancelButtonHidden = false,
  cancelButtonBusy = false,
}: LaunchDialogFooterProps) {
  const [startedWithRetry, setStartedWithRetry] = useState(false);
  const startLabel = (startButtonBusy ? startedWithRetry : retry)
    ? "Retry"
    : "Start";
  return (
    <div className="launch-footer">
      <div className="launch-footer-feedback">{feedback}</div>
      <div className="launch-footer-actions">
        {onCancel ? (
          <button
            className="drawer-toggle compact secondary launch-cancel-button"
            type="button"
            disabled={cancelButtonHidden || cancelButtonBusy}
            hidden={cancelButtonHidden}
            aria-busy={cancelButtonBusy || undefined}
            onClick={onCancel}
          >
            <ButtonContent busy={cancelButtonBusy}>Cancel</ButtonContent>
          </button>
        ) : null}
        <button
          ref={startButtonRef}
          className="start-session-button"
          type="button"
          disabled={startButtonDisabled || startButtonBusy}
          aria-busy={startButtonBusy || undefined}
          aria-label={startLabel}
          onClick={() => {
            setStartedWithRetry(retry);
            onStart();
          }}
        >
          <ButtonContent busy={startButtonBusy}>{startLabel}</ButtonContent>
        </button>
      </div>
    </div>
  );
}

/** 診断原文を詳細に置く。結果未確定のときだけ、再作成前の案内を表に出す。 */
export function LaunchDialogError({
  label,
  message,
  announcement,
  unconfirmed = false,
}: {
  label: string;
  message: string;
  announcement: string;
  unconfirmed?: boolean;
}) {
  return (
    <div className="launch-error">
      <ErrorDetailsButton
        label={label}
        message={message}
        neutral={unconfirmed}
      />
      <span
        role={unconfirmed ? "status" : "alert"}
        className={unconfirmed ? undefined : "visually-hidden"}
      >
        {announcement}
      </span>
    </div>
  );
}

/** 共通のモーダル枠を描画し、内部クリックを背景で閉じる操作から分離する。 */
export function LaunchDialogShell({
  onClose,
  dialogRef,
  onKeyDown,
  ariaLabel,
  ariaLabelledBy,
  showDismissControl = true,
  closeOnBackdropClick = true,
  className = "launch-modal",
  dialogClassName,
  dialogTabIndex,
  children,
  footer,
}: LaunchDialogShellProps) {
  const dialogClassNameValue = [
    "launch-dialog",
    "panel",
    dialogClassName ?? "",
    showDismissControl ? "" : "launch-dialog-no-dismiss",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={className}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      onClick={closeOnBackdropClick ? onClose : undefined}
    >
      <section
        ref={dialogRef}
        className={dialogClassNameValue}
        tabIndex={dialogTabIndex}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        {showDismissControl ? (
          <div className="launch-dialog-head minimal">
            <button
              className="diff-close"
              type="button"
              aria-label="Close"
              title="Close"
              onClick={onClose}
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        ) : null}

        <div className="launch-panel minimal">{children}</div>

        <div className="launch-dialog-foot minimal">{footer}</div>
      </section>
    </div>
  );
}
