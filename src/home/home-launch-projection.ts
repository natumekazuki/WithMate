import type { CharacterCatalogEntry } from "../../src-shared/character/character-catalog.js";
import type { CreateSessionRequest } from "../../src-shared/session/session-state.js";
import type {
  ModelCatalogProvider,
  ModelCatalogSnapshot,
} from "../../src-shared/settings/model-catalog.js";
import {
  getProviderAppSettings,
  type AppSettings,
} from "../../src-shared/settings/provider-settings-state.js";
import type { OpenSessionWindowIdsLoadStatus } from "../app/open-session-window-subscription.js";
import type { SessionSummariesLoadStatus } from "../chat/runtime/session-summary-subscription.js";
import { resolveSelectedLaunchProviderId } from "../launch/launch-provider-selection.js";
import type { ProviderLaunchLoadStatus } from "../launch/provider-launch-picker.js";
import type { DirectoryPathValidationState } from "../launch/directory-path-validation.js";
import { resolveRandomHomeLaunchReadiness } from "./home-launch-actions.js";
import {
  resolveLaunchCharacterId,
  type HomeCharacterLoadStatus,
  type LaunchCharacterSelectionMode,
} from "./home-launch-state.js";
import {
  isSessionFolderLaunchWorkspace,
  type LaunchWorkspaceSelection,
} from "./home-launch-workspace.js";

export { inferWorkspaceFromPath } from "./home-launch-workspace.js";
export type {
  LaunchWorkspace,
  LaunchWorkspaceSelection,
} from "./home-launch-workspace.js";

/** 起動フォームの有効な Provider と Character の候補、選択と取得の状態、および開始可否。 */
export type HomeLaunchProjection = {
  enabledLaunchProviders: ModelCatalogProvider[];
  providerLoadStatus: ProviderLaunchLoadStatus;
  providerLoadError: string;
  selectedLaunchProvider: ModelCatalogProvider | null;
  orchestrationAllowed: boolean;
  characterOptions: CharacterCatalogEntry[];
  selectedCharacter: CharacterCatalogEntry | null;
  randomCharacterSelected: boolean;
  charactersLoaded: boolean;
  characterLoadStatus: HomeCharacterLoadStatus;
  launchWorkspacePathLabel: string;
  workspacePathInput: string;
  workspaceValidation: DirectoryPathValidationState;
  workspaceValidationMessage: string;
  sessionFolderSelected: boolean;
  workspaceSelected: boolean;
  canStartSession: boolean;
  randomLaunchReadiness: ReturnType<typeof resolveRandomHomeLaunchReadiness>;
};

/** 入力と取得済みデータから候補と開始可否を計算する。ランダム選択では履歴とウィンドウ一覧も必要とする。 */
export function buildHomeLaunchProjection({
  launchProviderId,
  keepLaunchProvider = false,
  retryRequest,
  launchRole = "standalone",
  launchTitle,
  launchWorkspace,
  workspacePathInput = "",
  workspaceValidation = "idle",
  workspaceValidationMessage = "",
  launchCharacterId,
  launchCharacterSelectionMode = "random",
  characterEntries = [],
  charactersLoaded = true,
  characterLoadStatus,
  sessionCharacterUsageLoadStatus,
  openSessionWindowIdsLoadStatus,
  appSettings,
  modelCatalog,
  providerLoadStatus,
  providerLoadError,
}: {
  launchProviderId: string;
  keepLaunchProvider?: boolean;
  retryRequest?: CreateSessionRequest;
  launchRole?: "standalone" | "overall-coordinator";
  launchTitle: string;
  launchWorkspace: LaunchWorkspaceSelection | null;
  workspacePathInput?: string;
  workspaceValidation?: DirectoryPathValidationState;
  workspaceValidationMessage?: string;
  launchCharacterId?: string;
  launchCharacterSelectionMode?: LaunchCharacterSelectionMode;
  characterEntries?: readonly CharacterCatalogEntry[];
  charactersLoaded?: boolean;
  characterLoadStatus?: HomeCharacterLoadStatus;
  sessionCharacterUsageLoadStatus: SessionSummariesLoadStatus;
  openSessionWindowIdsLoadStatus: OpenSessionWindowIdsLoadStatus;
  appSettings: AppSettings;
  modelCatalog: ModelCatalogSnapshot | null;
  providerLoadStatus?: ProviderLaunchLoadStatus;
  providerLoadError?: string;
}): HomeLaunchProjection {
  const enabledLaunchProviders = (modelCatalog?.providers ?? []).filter(
    (provider) => getProviderAppSettings(appSettings, provider.id).enabled,
  );
  const selectedLaunchProviderId = keepLaunchProvider
    ? launchProviderId
    : resolveSelectedLaunchProviderId(enabledLaunchProviders, launchProviderId);
  const selectedLaunchProvider =
    enabledLaunchProviders.find(
      (provider) => provider.id === selectedLaunchProviderId,
    ) ?? null;
  const orchestrationAllowed =
    selectedLaunchProvider !== null &&
    getProviderAppSettings(appSettings, selectedLaunchProvider.id)
      .orchestrationAllowed;
  const activeCharacterEntries = characterEntries.filter(
    (character) => character.state === "active",
  );
  const selectedCharacterId = resolveLaunchCharacterId(
    activeCharacterEntries,
    launchCharacterId,
  );
  const selectedCharacter =
    launchCharacterSelectionMode === "random"
      ? null
      : (activeCharacterEntries.find(
          (character) => character.id === selectedCharacterId,
        ) ?? null);
  const validCharacterSelection =
    launchCharacterSelectionMode === "random" || selectedCharacter !== null;
  const randomLaunchReadiness = resolveRandomHomeLaunchReadiness({
    selectionMode: launchCharacterSelectionMode,
    retryRequest,
    selectedProviderId: selectedLaunchProvider?.id ?? null,
    characterUsageStatus: sessionCharacterUsageLoadStatus,
    openSessionsStatus: openSessionWindowIdsLoadStatus,
  });
  const sessionFolderSelected = isSessionFolderLaunchWorkspace(launchWorkspace);
  const resolvedCharacterLoadStatus =
    characterLoadStatus ?? (charactersLoaded ? "loaded" : "loading");
  const resolvedProviderLoadStatus = providerLoadStatus ?? "loaded";

  return {
    enabledLaunchProviders,
    providerLoadStatus: resolvedProviderLoadStatus,
    providerLoadError: providerLoadError ?? "",
    selectedLaunchProvider,
    orchestrationAllowed,
    characterOptions: [...activeCharacterEntries],
    selectedCharacter,
    randomCharacterSelected: launchCharacterSelectionMode === "random",
    charactersLoaded,
    characterLoadStatus: resolvedCharacterLoadStatus,
    launchWorkspacePathLabel: sessionFolderSelected
      ? "Session Folder"
      : (launchWorkspace?.path ?? "workspace"),
    workspacePathInput,
    workspaceValidation,
    workspaceValidationMessage,
    sessionFolderSelected,
    workspaceSelected: !!launchWorkspace,
    canStartSession:
      resolvedProviderLoadStatus === "loaded" &&
      charactersLoaded &&
      resolvedCharacterLoadStatus === "loaded" &&
      !!launchTitle.trim() &&
      !!launchWorkspace &&
      !!selectedLaunchProvider &&
      (launchRole === "standalone" || orchestrationAllowed) &&
      validCharacterSelection &&
      randomLaunchReadiness === null,
    randomLaunchReadiness,
  };
}
