import { useRef } from "react";

import { focusRovingItemByKey, useDialogA11y } from "../ui/a11y.js";
import {
  LaunchDialogError,
  LaunchDialogFooter,
  LaunchDialogShell,
} from "../launch/launch-dialog-shell.js";
import { DirectoryPathField } from "../launch/directory-path-field.js";
import type { DirectoryPathValidationState } from "../launch/directory-path-validation.js";
import {
  ProviderLaunchField,
  type ProviderLaunchLoadStatus,
} from "../launch/provider-launch-picker.js";
import { buildCharacterThemeStyle } from "../ui/theme-utils.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import type { CharacterCatalogEntry } from "../../src-shared/character/character-catalog.js";
import { DEFAULT_CHARACTER_THEME_COLORS } from "../../src-shared/character/character-state.js";
import type { HomeCharacterLoadStatus } from "./home-launch-state.js";
import type { resolveRandomHomeLaunchReadiness } from "./home-launch-actions.js";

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
  launchCreationError?: string;
  launchStarting: boolean;
  onClose: () => void;
  onChangeTitle: (value: string) => void;
  onSelectRole: (role: "standalone" | "overall-coordinator") => void;
  onChangeWorkspacePath: (value: string) => void;
  onBrowseWorkspace: () => void;
  onSelectSessionFolder: () => void;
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
  launchCreationError = "",
  launchStarting,
  onClose,
  onChangeTitle,
  onSelectRole,
  onChangeWorkspacePath,
  onBrowseWorkspace,
  onSelectSessionFolder,
  onSelectProvider,
  onSelectCharacter,
  onSelectRandomCharacter,
  onRetryLaunchCharacters,
  onRetryProviderLoad,
  onStartSession,
}: HomeLaunchDialogProps) {
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const characterFieldRef = useRef<HTMLDivElement | null>(null);
  const { dialogRef, handleDialogKeyDown } = useDialogA11y<HTMLElement>({
    open,
    onClose,
    initialFocusRef: titleInputRef,
    closeOnEscape: false,
  });

  if (!open) {
    return null;
  }

  const resolvedCharacterLoadStatus =
    characterLoadStatus ?? (charactersLoaded ? "loaded" : "loading");
  const providerLoadReady = providerLoadStatus === "loaded";
  const readiness =
    !launchStarting &&
    !launchCreationError &&
    !launchFeedback &&
    providerLoadReady &&
    resolvedCharacterLoadStatus === "loaded"
      ? randomLaunchReadiness
      : null;

  return (
    <LaunchDialogShell
      onClose={onClose}
      dialogRef={dialogRef}
      onKeyDown={handleDialogKeyDown}
      ariaLabel="New Session"
      showDismissControl={false}
      closeOnBackdropClick={false}
      dialogClassName="home-launch-dialog"
      footer={
        <LaunchDialogFooter
          feedback={
            !launchStarting &&
            (launchCreationError ? (
              <LaunchDialogError
                key={launchCreationError}
                message={launchCreationError}
                label="Session Creation Details"
                announcement="Check Recent Sessions before trying again."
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
          retry={!!launchCreationError}
          startButtonDisabled={!canStartSession || !providerLoadReady}
          startButtonBusy={launchStarting}
          onCancel={onClose}
          onStart={onStartSession}
        />
      }
    >
      <section className="launch-section minimal">
        <div className="launch-field">
          <label className="launch-field-label" htmlFor="launch-session-role">
            Role
          </label>
          <select
            id="launch-session-role"
            className="launch-field-input"
            value={sessionRole}
            disabled={launchStarting}
            onChange={(event) =>
              onSelectRole(
                event.target.value === "overall-coordinator"
                  ? "overall-coordinator"
                  : "standalone",
              )
            }
          >
            <option value="standalone">Standalone</option>
            <option
              value="overall-coordinator"
              disabled={!orchestrationAllowed}
            >
              {orchestrationAllowed || !selectedLaunchProviderId
                ? "Overall Coordinator"
                : "Overall Coordinator (Orchestration Off)"}
            </option>
          </select>
        </div>
      </section>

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
            onChange={(event) => onChangeTitle(event.target.value)}
          />
        </div>
      </section>

      <section className="launch-section workspace-picker minimal">
        <DirectoryPathField
          id="launch-workspace-path"
          label="Workspace"
          value={workspacePathInput}
          validation={workspaceValidation}
          errorMessage={workspaceValidationMessage}
          checkingLabel="Checking workspace path…"
          onChange={onChangeWorkspacePath}
        />
        <div className="section-head compact-actions workspace-picker-actions">
          <button
            className="browse-button"
            type="button"
            onClick={onBrowseWorkspace}
          >
            Browse
          </button>
          <button
            className={`browse-button${sessionFolderSelected ? " active" : ""}`}
            type="button"
            aria-pressed={sessionFolderSelected}
            onClick={onSelectSessionFolder}
          >
            Session Folder
          </button>
        </div>
      </section>

      <ProviderLaunchField
        fieldId="launch-provider-picker"
        providers={enabledLaunchProviders}
        loadStatus={providerLoadStatus}
        loadError={providerLoadError}
        selectedProviderId={selectedLaunchProviderId}
        onSelectProvider={onSelectProvider}
        onRetryLoad={onRetryProviderLoad}
      />

      <section className="launch-section minimal home-launch-character-section">
        <div className="launch-field" ref={characterFieldRef} tabIndex={-1}>
          <span className="launch-field-label">Character</span>
          {resolvedCharacterLoadStatus === "loading" ? (
            <div className="launch-character-neutral">
              <LoadingIndicator label="Loading characters" inline />
            </div>
          ) : resolvedCharacterLoadStatus === "error" ? (
            <div className="launch-provider-error">
              <LaunchDialogError
                label="Character Load Error Details"
                message={characterLoadError || "Could not load characters."}
                announcement="Could not load characters."
              />
              {onRetryLaunchCharacters ? (
                <button
                  className="drawer-toggle compact secondary"
                  type="button"
                  onClick={() => {
                    characterFieldRef.current?.focus();
                    onRetryLaunchCharacters();
                  }}
                >
                  Retry
                </button>
              ) : null}
            </div>
          ) : characterOptions.length === 0 ? (
            <div className="launch-character-neutral">
              <span className="character-avatar tiny" aria-hidden="true">
                W
              </span>
              <div className="launch-character-copy">
                <strong>WithMate</strong>
              </div>
            </div>
          ) : (
            <div
              className="launch-character-list"
              role="radiogroup"
              aria-label="Character"
              onKeyDown={(event) => {
                focusRovingItemByKey(event, {
                  orientation: "vertical",
                  activateOnFocus: true,
                });
              }}
            >
              <button
                className={`launch-character-option${randomCharacterSelected ? " selected" : ""}`}
                type="button"
                role="radio"
                aria-checked={randomCharacterSelected}
                tabIndex={randomCharacterSelected ? 0 : -1}
                style={buildCharacterThemeStyle(DEFAULT_CHARACTER_THEME_COLORS)}
                onClick={onSelectRandomCharacter}
              >
                <span className="character-avatar tiny" aria-hidden="true">
                  R
                </span>
                <span className="launch-character-copy">
                  <strong>Random</strong>
                </span>
              </button>
              {characterOptions.map((character) => (
                <button
                  key={character.id}
                  className={`launch-character-option${character.id === selectedCharacterId ? " selected" : ""}`}
                  type="button"
                  role="radio"
                  aria-checked={character.id === selectedCharacterId}
                  tabIndex={character.id === selectedCharacterId ? 0 : -1}
                  style={buildCharacterThemeStyle(character.theme)}
                  onClick={() => onSelectCharacter(character.id)}
                >
                  <CharacterAvatar
                    character={{
                      name: character.name,
                      iconPath: character.iconFilePath,
                    }}
                    size="tiny"
                  />
                  <span className="launch-character-copy">
                    <strong>{character.name}</strong>
                    <span>{character.description || character.id}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>
    </LaunchDialogShell>
  );
}
