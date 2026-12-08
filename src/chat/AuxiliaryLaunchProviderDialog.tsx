import { useEffect, useRef } from "react";

import type { AuxiliaryCreationResult } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import { useDialogA11y } from "../ui/a11y.js";
import {
  LaunchDialogError,
  LaunchDialogFooter,
  LaunchDialogShell,
} from "../launch/launch-dialog-shell.js";
import {
  ProviderLaunchPicker,
  type ProviderLaunchLoadStatus,
} from "../launch/provider-launch-picker.js";
import { resolveAuxiliaryLaunchProviderId } from "./auxiliary-launch-state.js";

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
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const creationBusy = creationInFlight || cancelling;
  const showCancelCreation =
    !!onCancelCreation && (canCancelCreation || cancelling);
  const { dialogRef, handleDialogKeyDown } = useDialogA11y<HTMLElement>({
    open,
    onClose,
    initialFocusRef: showCancelCreation ? cancelButtonRef : startButtonRef,
  });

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
  const creationError = cancelled ? "" : feedback;
  const canStart =
    providerLoadStatus === "loaded" && !!resolvedSelectedProviderId;
  const retry = providerLoadFailed
    ? !!onRetryProviderLoad
    : canStart && !!creationError;
  const unconfirmed = creationStatus === "unknown";
  const startBusy = creationBusy && !cancelling && !unconfirmed;

  return (
    <LaunchDialogShell
      onClose={onClose}
      dialogRef={dialogRef}
      onKeyDown={handleDialogKeyDown}
      ariaLabel="Start Auxiliary"
      dialogClassName="provider-launch-dialog auxiliary-create-dialog"
      dialogTabIndex={-1}
      footer={
        <LaunchDialogFooter
          feedback={
            <>
              {providerLoadFailed ? (
                <LaunchDialogError
                  label="Provider Load Error Details"
                  message={
                    providerLoadError || "Could not load coding providers."
                  }
                  announcement="Could not load coding providers."
                />
              ) : null}
              {creationError ? (
                <LaunchDialogError
                  key={creationError}
                  label={
                    creationBusy
                      ? "Cancellation Error Details"
                      : "Creation Error Details"
                  }
                  message={creationError}
                  announcement={
                    creationBusy
                      ? "Could not cancel Auxiliary session creation."
                      : "Could not start the Auxiliary session."
                  }
                />
              ) : null}
              <span className="launch-feedback" role="status">
                {unconfirmed ? "Result Unconfirmed" : ""}
              </span>
              <span className="visually-hidden" role="status">
                {cancelled ? feedback : ""}
              </span>
            </>
          }
          retry={!creationBusy && retry}
          startButtonRef={startButtonRef}
          startButtonDisabled={
            creationBusy ||
            !(providerLoadFailed ? onRetryProviderLoad : canStart)
          }
          startButtonBusy={startBusy}
          onStart={
            providerLoadFailed ? (onRetryProviderLoad ?? onStart) : onStart
          }
          onClose={onClose}
          onCancel={onCancelCreation}
          cancelButtonRef={cancelButtonRef}
          cancelButtonHidden={!showCancelCreation}
          cancelButtonBusy={cancelling}
        />
      }
    >
      <ProviderLaunchPicker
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
