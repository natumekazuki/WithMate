import { useEffect, useRef, useState } from "react";

import type { AuxiliaryCreationResult } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import { useDialogA11y } from "../ui/a11y.js";
import { ButtonContent } from "../ui/button-content.js";
import { ErrorDetailsButton } from "../ui/error-details.js";
import { LaunchDialogShell } from "../launch/launch-dialog-shell.js";
import {
  ProviderLaunchPicker,
  type ProviderLaunchLoadStatus,
} from "../launch/provider-launch-picker.js";
import {
  AUXILIARY_LAUNCH_NO_PROVIDER_FEEDBACK,
  resolveAuxiliaryLaunchProviderId,
} from "./auxiliary-launch-state.js";

/** 起動候補と選択、作成結果の確認・取消中の状態、および操作を受け取る。 */
type AuxiliaryLaunchProviderDialogProps = {
  open: boolean;
  providers: Array<{ id: string; label: string }>;
  selectedProviderId: string | null;
  providerLoadStatus?: ProviderLaunchLoadStatus;
  providerLoadError?: string;
  feedback: string;
  creationInFlight?: boolean;
  creationStatus?: AuxiliaryCreationResult["status"] | null;
  cancelling?: boolean;
  canCancelCreation?: boolean;
  onClose: () => void;
  onCancelCreation?: () => void;
  onRetryProviderLoad?: () => void;
  onSelectProvider: (providerId: string) => void;
  onStart: () => void;
};

/** Auxiliary の Provider を選び、作成・結果確認中は開始を止めつつ、可能な場合に取消を提示する。 */
export function AuxiliaryLaunchProviderDialog({
  open,
  providers,
  selectedProviderId,
  providerLoadStatus = "loaded",
  providerLoadError = "",
  feedback,
  creationInFlight = false,
  creationStatus,
  cancelling = false,
  canCancelCreation = false,
  onClose,
  onCancelCreation,
  onRetryProviderLoad,
  onSelectProvider,
  onStart,
}: AuxiliaryLaunchProviderDialogProps) {
  const startButtonRef = useRef<HTMLButtonElement | null>(null);
  const [startedWithRetry, setStartedWithRetry] = useState(false);
  const { dialogRef, handleDialogKeyDown } = useDialogA11y<HTMLElement>({
    open,
    onClose,
    initialFocusRef: startButtonRef,
  });
  const creationBusy = creationInFlight || cancelling;
  const showCancelCreation =
    !!onCancelCreation && (canCancelCreation || cancelling);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (
      dialog &&
      (active === document.body ||
        (active && dialog.contains(active) && active.matches(":disabled")))
    ) {
      dialog.focus();
    }
  }, [
    open,
    creationBusy,
    cancelling,
    showCancelCreation,
    providerLoadStatus,
    dialogRef,
  ]);

  if (!open) {
    return null;
  }

  const resolvedSelectedProviderId = resolveAuxiliaryLaunchProviderId(
    providers,
    selectedProviderId,
  );
  const providerLoadFailed = providerLoadStatus === "error";
  const cancelled = creationStatus === "cancelled";
  const creationError =
    !cancelled && feedback !== AUXILIARY_LAUNCH_NO_PROVIDER_FEEDBACK
      ? feedback
      : "";
  const canStart =
    providerLoadStatus === "loaded" && !!resolvedSelectedProviderId;
  const retry = providerLoadFailed
    ? !!onRetryProviderLoad
    : canStart && !!creationError;
  const startLabel = (creationBusy ? startedWithRetry : retry)
    ? "Retry"
    : "Start";
  const startBusy = creationBusy && !cancelling;
  const unconfirmed = creationStatus === "unknown";

  return (
    <LaunchDialogShell
      onClose={onClose}
      dialogRef={dialogRef}
      onKeyDown={handleDialogKeyDown}
      ariaLabel="Start Auxiliary"
      dialogClassName="auxiliary-create-dialog"
      dialogTabIndex={-1}
      showDismissControl={false}
      footer={
        <>
          <div className="auxiliary-create-feedback">
            {providerLoadFailed ? (
              <ErrorDetailsButton
                label="Provider Load Error Details"
                message={
                  providerLoadError || "Could not load coding providers."
                }
              />
            ) : null}
            {creationError ? (
              <ErrorDetailsButton
                key={creationError}
                label={
                  creationBusy
                    ? "Cancellation Error Details"
                    : "Creation Error Details"
                }
                message={creationError}
              />
            ) : null}
            <span className="visually-hidden" role="alert">
              {providerLoadFailed ? "Could not load coding providers." : ""}
            </span>
            <span className="visually-hidden" role="alert">
              {creationError
                ? creationBusy
                  ? "Could not cancel Auxiliary session creation."
                  : "Could not start the Auxiliary session."
                : ""}
            </span>
            <span className="auxiliary-create-status" role="status">
              {unconfirmed ? "Result Unconfirmed" : ""}
            </span>
            <span className="visually-hidden" role="status">
              {cancelled ? feedback : ""}
            </span>
          </div>
          <div className="auxiliary-create-actions">
            <button
              className="drawer-toggle compact secondary launch-cancel-button"
              type="button"
              disabled={!showCancelCreation || cancelling}
              hidden={!showCancelCreation}
              aria-busy={cancelling || undefined}
              onClick={onCancelCreation}
            >
              <ButtonContent busy={cancelling}>Cancel</ButtonContent>
            </button>
            <button
              ref={startButtonRef}
              className="start-session-button"
              type="button"
              disabled={
                creationBusy ||
                !(providerLoadFailed ? onRetryProviderLoad : canStart)
              }
              aria-busy={startBusy || undefined}
              aria-label={startLabel}
              onClick={
                providerLoadFailed
                  ? onRetryProviderLoad
                  : () => {
                      setStartedWithRetry(retry);
                      onStart();
                    }
              }
            >
              <ButtonContent busy={startBusy}>
                <span className="auxiliary-create-primary-label">
                  <span>{startLabel}</span>
                  <span aria-hidden="true">
                    {startLabel === "Start" ? "Retry" : "Start"}
                  </span>
                </span>
              </ButtonContent>
            </button>
          </div>
        </>
      }
    >
      <ProviderLaunchPicker
        id="auxiliary-provider-picker"
        providers={providers}
        selectedProviderId={resolvedSelectedProviderId}
        onSelectProvider={onSelectProvider}
        loadStatus={providerLoadStatus}
        showFeedback={false}
        disabled={creationBusy}
      />
    </LaunchDialogShell>
  );
}
