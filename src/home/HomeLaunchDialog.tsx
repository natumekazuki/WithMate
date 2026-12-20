import { useId, useLayoutEffect, useRef } from "react";

import { focusRovingItemByKey, useDialogA11y } from "../ui/a11y.js";
import {
  LaunchDialogError,
  LaunchDialogFooter,
  LaunchDialogShell,
} from "../launch/launch-dialog-shell.js";
import { DirectoryPathField } from "../launch/directory-path-field.js";
import type { DirectoryPathValidationState } from "../launch/directory-path-validation.js";
import {
  ProviderLaunchPicker,
  type ProviderLaunchLoadStatus,
} from "../launch/provider-launch-picker.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import type { CharacterCatalogEntry } from "../../src-shared/character/character-catalog.js";
import type { HomeCharacterLoadStatus } from "./home-launch-state.js";
import type { HomeLaunchDraft } from "./home-launch-state.js";
import type { resolveRandomHomeLaunchReadiness } from "./home-launch-actions.js";
import { HomeLaunchCharacterPicker } from "./HomeLaunchCharacterPicker.js";

/** 起動の下書きと候補の取得状態、結果確認用の通知、および所有元で実行する入力・開始操作。 */
export type HomeLaunchDialogProps = {
  open: boolean;
  title: string;
  sessionRole: "standalone" | "overall-coordinator";
  orchestrationAllowed?: boolean;
  sessionFolderSelected: boolean;
  workspacePathInput: string;
  workspaceValidation: DirectoryPathValidationState;
  workspaceValidationMessage: string;
  additionalDirectories?: HomeLaunchDraft["additionalDirectories"];
  enabledLaunchProviders: Array<{ id: string; label: string }>;
  providerLoadStatus?: ProviderLaunchLoadStatus;
  providerLoadError?: string;
  selectedLaunchProviderId: string | null;
  characterOptions: CharacterCatalogEntry[];
  selectedCharacterId: string | null;
  randomCharacterSelected: boolean;
  charactersLoaded: boolean;
  characterLoadStatus?: HomeCharacterLoadStatus;
  characterLoadError?: string;
  canStartSession: boolean;
  launchFeedback: string;
  randomLaunchReadiness?: ReturnType<typeof resolveRandomHomeLaunchReadiness>;
  launchCreationDetail?: string;
  launchStarting: boolean;
  onClose: () => void;
  onChangeTitle: (value: string) => void;
  onSelectRole: (role: "standalone" | "overall-coordinator") => void;
  onChangeWorkspacePath: (value: string) => void;
  onBrowseWorkspace: () => void;
  onSelectSessionFolder: () => void;
  onAddAdditionalDirectory?: () => void;
  onBrowseAdditionalDirectory?: () => Promise<void>;
  onEditAdditionalDirectory?: (id: number, value: string | null) => void;
  onSelectProvider: (providerId: string) => void;
  onSelectCharacter: (characterId: string) => void;
  onSelectRandomCharacter: () => void;
  onRetryLaunchCharacters?: () => void;
  onRetryProviderLoad?: () => void;
  onStartSession: () => void;
};

/** Session の起動条件を入力するモーダル。候補未取得、検証中、作成結果不明を別々に表示する。 */
export function HomeLaunchDialog({
  open,
  title,
  sessionRole,
  orchestrationAllowed = true,
  sessionFolderSelected,
  workspacePathInput,
  workspaceValidation,
  workspaceValidationMessage,
  additionalDirectories = [],
  enabledLaunchProviders,
  providerLoadStatus = "loaded",
  providerLoadError = "",
  selectedLaunchProviderId,
  characterOptions,
  selectedCharacterId,
  randomCharacterSelected,
  charactersLoaded,
  characterLoadStatus,
  characterLoadError,
  canStartSession,
  launchFeedback,
  randomLaunchReadiness,
  launchCreationDetail,
  launchStarting,
  onClose,
  onChangeTitle,
  onSelectRole,
  onChangeWorkspacePath,
  onBrowseWorkspace,
  onSelectSessionFolder,
  onAddAdditionalDirectory,
  onBrowseAdditionalDirectory,
  onEditAdditionalDirectory,
  onSelectProvider,
  onSelectCharacter,
  onSelectRandomCharacter,
  onRetryLaunchCharacters,
  onRetryProviderLoad,
  onStartSession,
}: HomeLaunchDialogProps) {
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const workspaceInputRef = useRef<HTMLInputElement | null>(null);
  const addPathButtonRef = useRef<HTMLButtonElement | null>(null);
  const lastDirectoryInputRef = useRef<HTMLInputElement | null>(null);
  const focusAddedDirectoryRef = useRef(false);
  const additionalDirectoriesLabelId = useId();
  const providerLabelId = useId();
  const roleLabelId = useId();
  const { dialogRef, handleDialogKeyDown } = useDialogA11y<HTMLElement>({
    open,
    onClose,
    initialFocusRef: titleInputRef,
    closeOnEscape: false,
  });

  useLayoutEffect(() => {
    if (open && focusAddedDirectoryRef.current) {
      lastDirectoryInputRef.current?.focus();
      focusAddedDirectoryRef.current = false;
    }
  }, [open, additionalDirectories.length]);

  if (!open) {
    return null;
  }

  const resolvedCharacterLoadStatus =
    characterLoadStatus ?? (charactersLoaded ? "loaded" : "loading");
  const providerLoadReady = providerLoadStatus === "loaded";
  const creationUnconfirmed = launchCreationDetail !== undefined;
  const readiness =
    !launchStarting &&
    !creationUnconfirmed &&
    !launchFeedback &&
    providerLoadReady &&
    resolvedCharacterLoadStatus === "loaded"
      ? randomLaunchReadiness
      : null;

  const coordinatorDisabled = !orchestrationAllowed || launchStarting;
  const coordinatorLabel =
    orchestrationAllowed || !selectedLaunchProviderId
      ? "Overall Coordinator"
      : "Overall Coordinator (Orchestration Off)";
  const standaloneTabIndex =
    !launchStarting && (sessionRole === "standalone" || coordinatorDisabled)
      ? 0
      : -1;
  const coordinatorTabIndex =
    !coordinatorDisabled && sessionRole === "overall-coordinator" ? 0 : -1;

  return (
    <LaunchDialogShell
      onClose={onClose}
      dialogRef={dialogRef}
      onKeyDown={handleDialogKeyDown}
      ariaLabel="New Session"
      closeOnBackdropClick={false}
      dialogClassName="home-launch-dialog"
      footer={
        <LaunchDialogFooter
          cancelPlacement="start"
          feedback={
            !launchStarting &&
            (creationUnconfirmed ? (
              <LaunchDialogError
                key={launchCreationDetail}
                message={launchCreationDetail}
                label="Session Creation Details"
                announcement="Creation Unconfirmed"
                unconfirmed
              />
            ) : launchFeedback ? (
              <p className="launch-feedback" role="status">
                {launchFeedback}
              </p>
            ) : readiness?.kind === "error" ? (
              <LaunchDialogError
                label="Random Selection Details"
                message={readiness.message}
                announcement={readiness.message}
              />
            ) : readiness?.kind === "loading" ? (
              <LoadingIndicator label={readiness.message} inline />
            ) : null)
          }
          retry={!!creationUnconfirmed}
          startButtonDisabled={!canStartSession || !providerLoadReady}
          startButtonBusy={launchStarting}
          onCancel={onClose}
          onStart={onStartSession}
        />
      }
    >
      <section className="launch-section minimal">
        <div className="launch-field">
          <label className="launch-field-label" htmlFor="launch-session-title">
            Session Title
          </label>
          <input
            id="launch-session-title"
            ref={titleInputRef}
            className="launch-field-input"
            type="text"
            value={title}
            readOnly={launchStarting}
            onChange={(event) => onChangeTitle(event.target.value)}
          />
        </div>
      </section>

      <section className="launch-section workspace-picker minimal">
        <DirectoryPathField
          id="launch-workspace-path"
          label="Workspace"
          headingActions={
            <div className="workspace-picker-actions">
              <button
                className="browse-button compact"
                type="button"
                disabled={launchStarting}
                onClick={onBrowseWorkspace}
              >
                Browse
              </button>
              <button
                className={`browse-button compact${sessionFolderSelected ? " active" : ""}`}
                type="button"
                aria-pressed={sessionFolderSelected}
                disabled={launchStarting}
                onClick={onSelectSessionFolder}
              >
                Session Folder
              </button>
            </div>
          }
          value={workspacePathInput}
          validation={workspaceValidation}
          errorMessage={workspaceValidationMessage}
          checkingLabel="Checking workspace path…"
          readOnly={launchStarting}
          inputRef={workspaceInputRef}
          onChange={onChangeWorkspacePath}
        />
      </section>

      {onAddAdditionalDirectory || additionalDirectories.length > 0 ? (
        <section
          className="launch-section launch-field"
          aria-labelledby={additionalDirectoriesLabelId}
        >
          <div className="launch-field-heading launch-field-heading-has-actions">
            <span
              className="launch-field-label"
              id={additionalDirectoriesLabelId}
            >
              Additional Directories
            </span>
            <div className="workspace-picker-actions">
              <button
                className="browse-button compact"
                type="button"
                aria-label="Browse for an Additional Directory"
                disabled={launchStarting}
                onClick={() => void onBrowseAdditionalDirectory?.()}
              >
                Browse
              </button>
              <button
                ref={addPathButtonRef}
                className="browse-button compact"
                type="button"
                disabled={launchStarting}
                onClick={() => {
                  focusAddedDirectoryRef.current = true;
                  onAddAdditionalDirectory?.();
                }}
              >
                Add Path
              </button>
            </div>
          </div>
          {additionalDirectories.map(({ id, path }, index) => (
            <div className="home-launch-directory-row" key={id}>
              <input
                ref={
                  index === additionalDirectories.length - 1
                    ? lastDirectoryInputRef
                    : undefined
                }
                className="launch-field-input"
                type="text"
                aria-label={`Additional Directory ${index + 1}`}
                value={path}
                readOnly={launchStarting}
                onChange={(event) =>
                  onEditAdditionalDirectory?.(id, event.target.value)
                }
              />
              <button
                className="surface-close-button"
                type="button"
                aria-label={`Remove Additional Directory ${index + 1}`}
                disabled={launchStarting}
                onClick={(event) => {
                  const row = event.currentTarget.parentElement;
                  const nextInput =
                    row?.nextElementSibling?.querySelector("input") ??
                    row?.previousElementSibling?.querySelector("input") ??
                    addPathButtonRef.current ??
                    workspaceInputRef.current;
                  onEditAdditionalDirectory?.(id, null);
                  nextInput?.focus();
                }}
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>
          ))}
        </section>
      ) : null}

      <section className="launch-section minimal">
        <div className="launch-field">
          <span className="launch-field-label" id={providerLabelId}>
            Provider
          </span>
          <ProviderLaunchPicker
            providers={enabledLaunchProviders}
            loadStatus={providerLoadStatus}
            loadError={providerLoadError}
            selectedProviderId={selectedLaunchProviderId}
            onSelectProvider={onSelectProvider}
            onRetryLoad={onRetryProviderLoad}
            disabled={launchStarting}
          />
        </div>
      </section>

      <section className="launch-section minimal">
        <div className="launch-field">
          <span className="launch-field-label" id={roleLabelId}>
            Role
          </span>
          <div
            className="choice-list launch-provider-list home-launch-role-list"
            role="radiogroup"
            aria-labelledby={roleLabelId}
            aria-orientation="horizontal"
            onKeyDown={(event) => {
              if (!launchStarting) {
                focusRovingItemByKey(event, {
                  orientation: "horizontal",
                  selector: '[role="radio"]:not([disabled])',
                  activateOnFocus: true,
                });
              }
            }}
          >
            <button
              className={`choice-chip${sessionRole === "standalone" ? " active" : ""}`}
              type="button"
              role="radio"
              aria-checked={sessionRole === "standalone"}
              tabIndex={standaloneTabIndex}
              disabled={launchStarting}
              onClick={() => onSelectRole("standalone")}
            >
              Standalone
            </button>
            <button
              className={`choice-chip${sessionRole === "overall-coordinator" ? " active" : ""}`}
              type="button"
              role="radio"
              aria-checked={sessionRole === "overall-coordinator"}
              tabIndex={coordinatorTabIndex}
              disabled={coordinatorDisabled}
              onClick={() => onSelectRole("overall-coordinator")}
            >
              {coordinatorLabel}
            </button>
          </div>
        </div>
      </section>

      <HomeLaunchCharacterPicker
        dialogOpen={open}
        characterOptions={characterOptions}
        selectedCharacterId={selectedCharacterId}
        randomCharacterSelected={randomCharacterSelected}
        loadStatus={resolvedCharacterLoadStatus}
        loadError={characterLoadError}
        disabled={launchStarting}
        onSelectCharacter={onSelectCharacter}
        onSelectRandomCharacter={onSelectRandomCharacter}
        onRetryLoad={onRetryLaunchCharacters}
      />
    </LaunchDialogShell>
  );
}
