import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import type { CharacterDetail } from "../../src-shared/character/character-catalog.js";
import {
  parseCharacterDefinitionMarkdown,
  stripCharacterDefinitionFrontmatter,
} from "../../src-shared/character/character-definition.js";
import {
  buildCharacterEditorValidationSummary,
  buildCreateCharacterInputFromDraft,
  createCharacterEditorDraftFromDetail,
  createNewCharacterEditorDraft,
  formatCharacterEditorError,
  getCharacterIconDraftValidationMessage,
  areCharacterEditorDraftsEqual,
  isCharacterEditorDraftDirty,
  reconcileCharacterEditorDraftAfterSave,
  resolveCharacterDefinitionMetadata,
  shouldBlockCharacterEditorBeforeUnload,
  type CharacterEditorDraft,
  type CharacterEditorTab,
  updateCharacterEditorDraft,
} from "./character-editor-state.js";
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
import {
  DEFAULT_PROVIDER_ID,
  type ModelCatalogProvider,
  type ModelCatalogSnapshot,
} from "../../src-shared/settings/model-catalog.js";
import {
  getProviderAppSettings,
  type AppSettings,
} from "../../src-shared/settings/provider-settings-state.js";
import {
  getWithMateApi,
  isDesktopRuntime,
} from "../app/renderer-withmate-api.js";
import { buildCharacterThemeStyle } from "../ui/theme-utils.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import { LoadingIndicator, type ReadStatus } from "../ui/loading-indicator.js";
import { CharacterEditorReadError } from "./character-editor-read-error.js";
import { ButtonContent } from "../ui/button-content.js";
import { markdownComponents } from "../ui/markdown/markdown-components.js";

/** ウィンドウの URL で指定された編集先を返し、ID が空またはウィンドウがなければ新規扱いにする。 */
function getCharacterEditorCharacterIdFromLocation(): string | null {
  if (typeof window === "undefined") {
    return null;
  }

  const characterId =
    new URLSearchParams(window.location.search).get("characterId")?.trim() ??
    "";
  return characterId || null;
}

/** カタログと設定の両方が揃った時点で、設定上有効な作成支援用 Provider に絞る。 */
function listEnabledAuthoringProviders(
  modelCatalog: ModelCatalogSnapshot | null,
  appSettings: AppSettings | null,
): ModelCatalogProvider[] {
  if (!modelCatalog || !appSettings) {
    return [];
  }

  return modelCatalog.providers.filter(
    (provider) => getProviderAppSettings(appSettings, provider.id).enabled,
  );
}

/** 有効な候補から、指定 ID、既定 ID、先頭の順に選ぶ。候補がなければ null。 */
function resolveAuthoringProvider(
  providers: readonly ModelCatalogProvider[],
  providerId: string,
): ModelCatalogProvider | null {
  return (
    providers.find((provider) => provider.id === providerId) ??
    providers.find((provider) => provider.id === DEFAULT_PROVIDER_ID) ??
    providers[0] ??
    null
  );
}

/** Character の保存済み状態と編集中の下書きを管理し、作成支援から戻ったときもローカル編集を保護する。 */
export default function CharacterEditorApp() {
  const desktopRuntime = isDesktopRuntime();
  const initialCharacterId = useMemo(
    () => getCharacterEditorCharacterIdFromLocation(),
    [],
  );
  const [persistedDetail, setPersistedDetail] =
    useState<CharacterDetail | null>(null);
  const [draft, setDraft] = useState<CharacterEditorDraft>(() =>
    createNewCharacterEditorDraft(),
  );
  const [modelCatalog, setModelCatalog] = useState<ModelCatalogSnapshot | null>(
    null,
  );
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [authoringProviderLoadStatus, setAuthoringProviderLoadStatus] =
    useState<ProviderLaunchLoadStatus>("loading");
  const [authoringProviderLoadError, setAuthoringProviderLoadError] =
    useState("");
  const [authoringProviderReadRevision, setAuthoringProviderReadRevision] =
    useState(0);
  const [authoringProviderId, setAuthoringProviderId] =
    useState(DEFAULT_PROVIDER_ID);
  const [authoringLaunchOpen, setAuthoringLaunchOpen] = useState(false);
  const [closeConfirmationOpen, setCloseConfirmationOpen] = useState(false);
  const [selectedTab, setSelectedTab] = useState<CharacterEditorTab>("profile");
  const [loadStatus, setLoadStatus] = useState<ReadStatus>(
    initialCharacterId ? "loading" : "ready",
  );
  const [loadError, setLoadError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const loading = loadStatus === "loading";
  const editorReady = loadStatus === "ready";
  const [savingAction, setSavingAction] = useState<"save" | "archive" | null>(
    null,
  );
  const saving = savingAction !== null;
  const [authoringStarting, setAuthoringStarting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [
    {
      message: feedback,
      details: feedbackDetails,
      errorKind: feedbackErrorKind,
    },
    setFeedbackState,
  ] = useState<{
    message: string;
    details: string;
    errorKind: "reload" | "authoring-launch" | null;
  }>({ message: "", details: "", errorKind: null });
  /** 利用者への通知と診断の詳細を一緒に更新し、詳細の指定がなければ前の詳細を消す。 */
  const setFeedback = (
    message: string,
    details = "",
    errorKind: "reload" | "authoring-launch" | null = null,
  ) => setFeedbackState({ message, details, errorKind });
  const [authoringLaunchError, setAuthoringLaunchError] = useState("");
  const draftRef = useRef(draft);
  const definitionImportInputRef = useRef<HTMLInputElement | null>(null);
  const notesImportInputRef = useRef<HTMLInputElement | null>(null);
  const authoringStartButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeConfirmationCancelButtonRef = useRef<HTMLButtonElement | null>(
    null,
  );
  const authoringLaunchOpenRef = useRef(authoringLaunchOpen);
  const authoringStartingRef = useRef(false);
  const mountedRef = useRef(true);
  const authoringRefreshPendingRef = useRef(false);
  const retryCharacterReadRef = useRef<(() => void) | null>(null);
  const confirmedCloseRef = useRef(false);

  draftRef.current = draft;
  authoringLaunchOpenRef.current = authoringLaunchOpen;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const validation = useMemo(
    () => buildCharacterEditorValidationSummary(draft),
    [draft],
  );
  const iconValidationMessage = useMemo(
    () =>
      getCharacterIconDraftValidationMessage(
        draft.iconFilePath,
        persistedDetail?.iconFilePath,
      ),
    [draft.iconFilePath, persistedDetail?.iconFilePath],
  );
  const dirty =
    editorReady && isCharacterEditorDraftDirty(draft, persistedDetail);
  const archived = draft.state === "archived";
  const enabledAuthoringProviders = useMemo(
    () => listEnabledAuthoringProviders(modelCatalog, appSettings),
    [appSettings, modelCatalog],
  );
  const selectedAuthoringProvider = useMemo(
    () =>
      resolveAuthoringProvider(enabledAuthoringProviders, authoringProviderId),
    [authoringProviderId, enabledAuthoringProviders],
  );
  const authoringProviderSelectionReady =
    !desktopRuntime || authoringProviderLoadStatus === "loaded";
  const authoringProviderBlocked =
    desktopRuntime &&
    authoringProviderSelectionReady &&
    enabledAuthoringProviders.length === 0;
  const authoringLaunchFeedback =
    authoringProviderSelectionReady && !authoringProviderBlocked
      ? authoringLaunchError
      : "";
  /** 起動ダイアログだけを閉じ、起動失敗の診断を本体へ残さない。 */
  const closeAuthoringLauncher = () => {
    setAuthoringLaunchOpen(false);
    setAuthoringLaunchError("");
  };
  const {
    dialogRef: authoringDialogRef,
    handleDialogKeyDown: handleAuthoringDialogKeyDown,
  } = useDialogA11y<HTMLElement>({
    open: authoringLaunchOpen,
    onClose: closeAuthoringLauncher,
    initialFocusRef: authoringStartButtonRef,
  });

  useEffect(() => {
    if (!authoringLaunchOpen) return;
    const dialog = authoringDialogRef.current;
    const active = document.activeElement;
    if (
      dialog &&
      (active === document.body ||
        (active && dialog.contains(active) && active.matches(":disabled")))
    ) {
      dialog.focus();
    }
  }, [
    authoringLaunchOpen,
    authoringStarting,
    authoringProviderLoadStatus,
    authoringDialogRef,
  ]);
  const {
    dialogRef: closeConfirmationDialogRef,
    handleDialogKeyDown: handleCloseConfirmationDialogKeyDown,
  } = useDialogA11y<HTMLElement>({
    open: closeConfirmationOpen,
    /** 破棄の確認を取りやめ、エディターに戻る。 */
    onClose: () => setCloseConfirmationOpen(false),
    initialFocusRef: closeConfirmationCancelButtonRef,
  });
  const denseEditorBody =
    selectedTab === "definition" ||
    selectedTab === "notes" ||
    selectedTab === "preview";
  const themeStyle = useMemo(
    () =>
      buildCharacterThemeStyle({
        main: draft.theme.main,
        sub: draft.theme.sub,
      }),
    [draft.theme.main, draft.theme.sub],
  );
  const runtimePromptPreview = useMemo(
    () => stripCharacterDefinitionFrontmatter(draft.definitionMarkdown),
    [draft.definitionMarkdown],
  );

  useEffect(() => {
    let active = true;
    const api = getWithMateApi();
    if (!initialCharacterId) {
      return () => {
        active = false;
      };
    }
    if (!api) {
      setLoadStatus("error");
      setLoadError("Open Character Editor in Electron.");
      return;
    }

    setLoadStatus("loading");
    setLoadError("");
    void api
      .getCharacter(initialCharacterId)
      .then((detail) => {
        if (!active) {
          return;
        }
        if (detail) {
          setPersistedDetail(detail);
          setDraft(createCharacterEditorDraftFromDetail(detail));
          setLoadStatus("ready");
        } else {
          setLoadError("Character not found.");
          setLoadStatus("error");
        }
      })
      .catch((error) => {
        if (active) {
          setLoadError(
            formatCharacterEditorError(error, "Could not load character."),
          );
          setLoadStatus("error");
        }
      });

    return () => {
      active = false;
    };
  }, [initialCharacterId, loadAttempt]);

  useEffect(() => {
    let active = true;
    const api = getWithMateApi();
    if (!api) {
      if (desktopRuntime) {
        const message = "Open Character Editor in Electron.";
        setAuthoringProviderLoadStatus("error");
        setAuthoringProviderLoadError(message);
      }
      return () => {
        active = false;
      };
    }

    setAuthoringProviderLoadStatus("loading");
    setAuthoringProviderLoadError("");
    void Promise.all([api.getModelCatalog(), api.getAppSettings()])
      .then(([catalog, settings]) => {
        if (!active) {
          return;
        }

        setModelCatalog(catalog);
        setAppSettings(settings);
        setAuthoringProviderLoadStatus("loaded");
        setAuthoringProviderLoadError("");
      })
      .catch((error) => {
        if (active) {
          const message = formatCharacterEditorError(
            error,
            "Could not load authoring provider settings.",
          );
          setAuthoringProviderLoadStatus("error");
          setAuthoringProviderLoadError(message);
        }
      });

    return () => {
      active = false;
    };
  }, [desktopRuntime, authoringProviderReadRevision]);

  useEffect(() => {
    const provider = resolveAuthoringProvider(
      enabledAuthoringProviders,
      authoringProviderId,
    );
    if (provider && provider.id !== authoringProviderId) {
      setAuthoringProviderId(provider.id);
    }
  }, [authoringProviderId, enabledAuthoringProviders]);

  useEffect(() => {
    /** 未確認の未保存変更があるときに閉じる操作を止め、破棄確認を表示する。 */
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (
        !shouldBlockCharacterEditorBeforeUnload({
          dirty,
          saving,
          confirmedClose: confirmedCloseRef.current,
        })
      ) {
        return;
      }
      event.preventDefault();
      event.returnValue = "";
      setCloseConfirmationOpen(true);
    };

    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty, saving]);

  useEffect(() => {
    let active = true;
    let refreshInFlight = false;
    setRefreshing(false);
    /** 作成支援後の再読み込みを一度に一件実行し、有効な応答だけを編集中の値と調整する。 */
    const handleFocus = () => {
      if (
        !authoringRefreshPendingRef.current ||
        refreshInFlight ||
        !persistedDetail ||
        saving ||
        authoringStarting
      ) {
        return;
      }

      const api = getWithMateApi();
      if (!api) {
        return;
      }

      refreshInFlight = true;
      setRefreshing(true);
      const baselineDraft =
        createCharacterEditorDraftFromDetail(persistedDetail);
      void api
        .getCharacter(persistedDetail.id)
        .then((detail) => {
          if (!active) {
            return;
          }
          if (!detail) {
            setFeedback(
              "Character files could not be reloaded.",
              "The character could not be found while reloading its files.",
              "reload",
            );
            return;
          }

          authoringRefreshPendingRef.current = false;
          const latestDraft = draftRef.current;
          const hasNewEdits = !areCharacterEditorDraftsEqual(
            baselineDraft,
            latestDraft,
          );
          setPersistedDetail(detail);
          setDraft(
            reconcileCharacterEditorDraftAfterSave(
              createCharacterEditorDraftFromDetail(detail),
              baselineDraft,
              latestDraft,
            ),
          );
          setFeedback(
            hasNewEdits
              ? "Unsaved edits kept after reloading character files."
              : "Character Files Reloaded",
          );
        })
        .catch((error) => {
          if (!active) {
            return;
          }
          setFeedback(
            "Character files could not be reloaded.",
            formatCharacterEditorError(
              error,
              "Could not reload character files.",
            ),
            "reload",
          );
        })
        .finally(() => {
          refreshInFlight = false;
          if (active) setRefreshing(false);
        });
    };

    retryCharacterReadRef.current = handleFocus;
    window.addEventListener("focus", handleFocus);
    return () => {
      active = false;
      retryCharacterReadRef.current = null;
      window.removeEventListener("focus", handleFocus);
    };
  }, [persistedDetail, saving, authoringStarting]);

  /** 最新の下書きに差分を適用し、以前の操作フィードバックを消す。 */
  const updateDraft = (patch: Partial<CharacterEditorDraft>) => {
    setDraft((current) => updateCharacterEditorDraft(current, patch));
    setFeedback("");
  };

  /** 保存可能な下書きを作成または更新し、保存中に進んだローカル編集は保存結果で上書きしない。 */
  const saveCharacter = async () => {
    if (!editorReady || saving) {
      return;
    }
    const api = getWithMateApi();
    if (!api) {
      setFeedback("Open Character Editor in Electron.");
      return;
    }
    if (archived) {
      setFeedback("Archived characters cannot be saved.");
      return;
    }
    if (iconValidationMessage) {
      setFeedback(iconValidationMessage);
      setSelectedTab("profile");
      return;
    }
    if (validation.blockingIssues.length > 0) {
      setFeedback("Resolve validation issues before saving.");
      setSelectedTab(
        validation.definitionIssues.length > 0 ? "definition" : "notes",
      );
      return;
    }

    const draftAtSave = draft;
    setSavingAction("save");
    setFeedback("");
    try {
      if (draftAtSave.mode === "create") {
        const created = await api.createCharacter(
          buildCreateCharacterInputFromDraft(draftAtSave),
        );
        const savedDraft = createCharacterEditorDraftFromDetail(created);
        const latestDraft = draftRef.current;
        const hasNewEdits = !areCharacterEditorDraftsEqual(
          latestDraft,
          draftAtSave,
        );
        setPersistedDetail(created);
        setDraft(
          reconcileCharacterEditorDraftAfterSave(
            savedDraft,
            draftAtSave,
            latestDraft,
          ),
        );
        if (!hasNewEdits) {
          setFeedback("Character Created");
        }
        return;
      }

      if (!draftAtSave.characterId) {
        setFeedback("No character to save.");
        return;
      }

      await api.updateCharacterDefinition({
        characterId: draftAtSave.characterId,
        definitionMarkdown: draftAtSave.definitionMarkdown,
        notesMarkdown: draftAtSave.notesMarkdown,
      });
      const definitionMetadata = resolveCharacterDefinitionMetadata(
        draftAtSave.definitionMarkdown,
      );
      const updated = await api.updateCharacterMetadata({
        characterId: draftAtSave.characterId,
        name: definitionMetadata?.name || draftAtSave.name,
        description: definitionMetadata?.description ?? draftAtSave.description,
        iconFilePath: draftAtSave.iconFilePath,
        theme: draftAtSave.theme,
      });
      const refreshed = await api.getCharacter(draftAtSave.characterId);
      if (!refreshed) {
        throw new Error("Could not reload character after saving.");
      }
      const savedDraft = createCharacterEditorDraftFromDetail(refreshed);
      const latestDraft = draftRef.current;
      const hasNewEdits = !areCharacterEditorDraftsEqual(
        latestDraft,
        draftAtSave,
      );
      authoringRefreshPendingRef.current = false;
      setPersistedDetail(refreshed);
      setDraft(
        reconcileCharacterEditorDraftAfterSave(
          savedDraft,
          draftAtSave,
          latestDraft,
        ),
      );
      if (!hasNewEdits) {
        setFeedback("Saved");
      }
    } catch (error) {
      setFeedback(
        formatCharacterEditorError(error, "Could not save character."),
      );
    } finally {
      setSavingAction(null);
    }
  };

  /** 保存済みの未アーカイブ対象を確認後にアーカイブし、結果を保存情報と下書きの両方に反映する。 */
  const archiveCharacter = async () => {
    const api = getWithMateApi();
    if (!editorReady || !api || !draft.characterId || archived || saving) {
      return;
    }
    if (
      !window.confirm(
        "Archive this character?\n\nIt will be removed from the Home list and New Session selector.",
      )
    ) {
      return;
    }

    setSavingAction("archive");
    setFeedback("");
    try {
      const archivedCharacter = await api.archiveCharacter(draft.characterId);
      setDraft((current) =>
        updateCharacterEditorDraft(current, {
          state: archivedCharacter.state,
        }),
      );
      setPersistedDetail((current) =>
        current
          ? {
              ...current,
              state: archivedCharacter.state,
              archivedAt: archivedCharacter.archivedAt,
              updatedAt: archivedCharacter.updatedAt,
            }
          : current,
      );
      setFeedback(
        "Character archived. It is no longer available in Home or the New Session selector.",
      );
    } catch (error) {
      setFeedback(
        formatCharacterEditorError(error, "Could not archive character."),
      );
    } finally {
      setSavingAction(null);
    }
  };

  /** 保存済みの利用可能な対象と有効な Provider で作成支援を起動し、復帰後の再読み込みを予約する。 */
  const startAuthoringSession = async () => {
    if (authoringStartingRef.current) {
      return;
    }
    const api = getWithMateApi();
    if (!api) {
      if (authoringLaunchOpenRef.current) {
        setAuthoringLaunchError("Open Character Editor in Electron.");
      } else {
        setFeedback("Open Character Editor in Electron.");
      }
      return;
    }
    if (archived) {
      setFeedback("Archived characters cannot start authoring sessions.");
      closeAuthoringLauncher();
      return;
    }
    if (!draft.name.trim()) {
      setFeedback("Enter a name before starting an authoring session.");
      setSelectedTab("profile");
      closeAuthoringLauncher();
      return;
    }
    if (!draft.characterId) {
      setFeedback("Save the character before starting an authoring session.");
      closeAuthoringLauncher();
      return;
    }
    if (dirty) {
      setFeedback("Save your changes before starting an authoring session.");
      closeAuthoringLauncher();
      return;
    }
    if (!selectedAuthoringProvider) {
      setAuthoringLaunchError("");
      setAuthoringLaunchOpen(true);
      return;
    }

    authoringStartingRef.current = true;
    setAuthoringStarting(true);
    setAuthoringLaunchError("");
    try {
      const result = await api.startCharacterAuthoringSession({
        mode: "improve",
        characterId: draft.characterId,
        provider: selectedAuthoringProvider.id,
      });
      if (!mountedRef.current) {
        return;
      }
      authoringRefreshPendingRef.current = true;
      setAuthoringLaunchError("");
      setFeedback(`Authoring session started: ${result.session.taskTitle}`);
      setAuthoringLaunchOpen(false);
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      const message = formatCharacterEditorError(
        error,
        "Could not start authoring session.",
      );
      if (authoringLaunchOpenRef.current) {
        setAuthoringLaunchError(message);
      } else {
        setFeedback(
          "Could not open the authoring session.",
          message,
          "authoring-launch",
        );
      }
    } finally {
      authoringStartingRef.current = false;
      if (mountedRef.current) {
        setAuthoringStarting(false);
      }
    }
  };

  /** 名前のある、未保存変更のない有効な Character に対して作成支援の起動欄を開く。 */
  const openAuthoringLauncher = () => {
    if (archived) {
      setFeedback("Archived characters cannot start authoring sessions.");
      return;
    }
    if (!draft.name.trim()) {
      setFeedback("Enter a name before starting an authoring session.");
      setSelectedTab("profile");
      return;
    }
    if (!draft.characterId) {
      setFeedback("Save the character before starting an authoring session.");
      return;
    }
    if (dirty) {
      setFeedback("Save your changes before starting an authoring session.");
      return;
    }

    setAuthoringLaunchError("");
    setFeedbackState((current) =>
      current.errorKind === "authoring-launch"
        ? { message: "", details: "", errorKind: null }
        : current,
    );
    setAuthoringLaunchOpen(true);
  };

  /** 破棄の承認を記録してウィンドウを閉じ、再度の確認を防ぐ。 */
  const discardDraftAndCloseWindow = () => {
    confirmedCloseRef.current = true;
    window.close();
  };

  /** 指定 ID が有効な候補に含まれる場合にだけ、作成支援の Provider を変更する。 */
  const changeAuthoringProvider = (providerId: string) => {
    const provider = enabledAuthoringProviders.find(
      (entry) => entry.id === providerId,
    );
    if (!provider) {
      return;
    }

    setAuthoringProviderId(provider.id);
    setAuthoringLaunchError("");
  };

  /** 選んだ画像をプロフィールの下書きに設定する。ダイアログを閉じただけなら変更しない。 */
  const importIconImage = async () => {
    if (archived) {
      return;
    }
    const api = getWithMateApi();
    const selected = await api?.pickImageFile(
      draft.iconFilePath || null,
      "character-icon",
    );
    if (selected) {
      updateDraft({ iconFilePath: selected });
      setSelectedTab("profile");
      setFeedback("Icon image imported. Save to apply it.");
    }
  };

  /** 定義ファイルをテキストとして取り込み、解析に成功した場合にだけ名前と説明も更新する。 */
  const importCharacterDefinitionFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        setFeedback("Could not load character.md.");
        return;
      }

      const markdown = reader.result as string;
      const parsed = parseCharacterDefinitionMarkdown(markdown);
      updateDraft({ definitionMarkdown: markdown });
      setSelectedTab("definition");
      setFeedback(
        parsed.ok
          ? `${file.name} imported into the character.md draft; name and description updated. Save to apply.`
          : `${file.name} imported into the character.md draft. Review validation issues.`,
      );
    };
    reader.onerror = () => {
      setFeedback("Could not load character.md.");
    };
    reader.readAsText(file);
  };

  /** ノートファイルを読み取れた場合だけ本文の下書きに反映し、保存前の状態でノートを表示する。 */
  const importCharacterNotesFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        setFeedback("Could not load character-notes.md.");
        return;
      }

      updateDraft({ notesMarkdown: reader.result as string });
      setSelectedTab("notes");
      setFeedback(
        `${file.name} imported into the character-notes.md draft. Save to apply.`,
      );
    };
    reader.onerror = () => {
      setFeedback("Could not load character-notes.md.");
    };
    reader.readAsText(file);
  };

  if (!desktopRuntime) {
    return (
      <div className="page-shell character-editor-page">
        <section className="panel empty-session-card rise-1">
          <p>Open Character Editor in Electron.</p>
        </section>
      </div>
    );
  }

  return (
    <div className="page-shell character-editor-page" style={themeStyle}>
      <section className="character-editor-window">
        <header className="character-editor-window-header">
          <div className="character-editor-heading">
            {editorReady ? (
              <CharacterAvatar
                character={{ name: draft.name, iconPath: draft.iconFilePath }}
                size="large"
              />
            ) : null}
            <div>
              <h1>
                {editorReady
                  ? draft.name || "New Character"
                  : "Character Editor"}
              </h1>
              {editorReady && draft.description ? (
                <p>{draft.description}</p>
              ) : null}
            </div>
          </div>
          <div className="character-editor-header-actions">
            {archived || dirty ? (
              <span className="settings-character-badge">
                {archived ? "Archived" : "Unsaved"}
              </span>
            ) : null}
          </div>
        </header>

        <nav
          className="character-editor-tabs"
          aria-label="Character editor tabs"
        >
          {(["profile", "definition", "notes", "preview"] as const).map(
            (tab) => (
              <button
                key={tab}
                className={`character-editor-tab ${selectedTab === tab ? "active" : ""}`.trim()}
                type="button"
                disabled={!editorReady}
                aria-pressed={selectedTab === tab}
                onClick={() => setSelectedTab(tab)}
              >
                {tab === "definition"
                  ? "character.md"
                  : tab === "notes"
                    ? "character-notes.md"
                    : tab === "profile"
                      ? "Profile"
                      : "Preview"}
              </button>
            ),
          )}
        </nav>

        <main
          className={`character-editor-window-body ${denseEditorBody ? "character-editor-window-body-dense" : ""}`.trim()}
          aria-busy={loading || undefined}
        >
          {loading ? (
            <div className="character-editor-loading-state">
              <LoadingIndicator label="Loading character" />
            </div>
          ) : null}
          {loadStatus === "error" ? (
            <CharacterEditorReadError
              key={loadError}
              subject="Character Load"
              summary="Character could not be loaded."
              details={loadError}
              notice={
                loadError === "Character not found."
                  ? "Character Not Found"
                  : undefined
              }
              onRetry={() => {
                setLoadStatus("loading");
                setLoadAttempt((current) => current + 1);
              }}
            />
          ) : null}
          {editorReady && selectedTab === "profile" ? (
            <section className="character-editor-profile-card">
              <div className="settings-character-form-grid">
                <label className="settings-provider-input">
                  <span>Name</span>
                  <input
                    value={draft.name}
                    onChange={(event) =>
                      updateDraft({ name: event.target.value })
                    }
                    disabled={archived}
                  />
                </label>
                <label className="settings-provider-input">
                  <span>Description</span>
                  <input
                    value={draft.description}
                    onChange={(event) =>
                      updateDraft({ description: event.target.value })
                    }
                    disabled={archived}
                  />
                </label>
                <label className="settings-provider-input">
                  <span>Icon</span>
                  <div className="settings-inline-input-row">
                    <input
                      value={draft.iconFilePath}
                      onChange={(event) =>
                        updateDraft({ iconFilePath: event.target.value })
                      }
                      disabled={archived}
                    />
                    <button
                      className="launch-toggle compact"
                      type="button"
                      onClick={importIconImage}
                      disabled={archived}
                    >
                      Import Image
                    </button>
                  </div>
                </label>
                <div className="settings-character-theme-fields">
                  <label className="settings-provider-input">
                    <span>Main</span>
                    <input
                      type="color"
                      value={draft.theme.main}
                      onChange={(event) =>
                        updateDraft({
                          theme: { ...draft.theme, main: event.target.value },
                        })
                      }
                      disabled={archived}
                    />
                  </label>
                  <label className="settings-provider-input">
                    <span>Sub</span>
                    <input
                      type="color"
                      value={draft.theme.sub}
                      onChange={(event) =>
                        updateDraft({
                          theme: { ...draft.theme, sub: event.target.value },
                        })
                      }
                      disabled={archived}
                    />
                  </label>
                </div>
              </div>
            </section>
          ) : null}

          {editorReady && selectedTab === "definition" ? (
            <section className="character-editor-markdown-card">
              <div className="settings-section-head-row">
                <button
                  className="launch-toggle compact"
                  type="button"
                  onClick={() => definitionImportInputRef.current?.click()}
                  disabled={archived}
                >
                  Import Replace
                </button>
              </div>
              <ValidationList issues={validation.definitionIssues} />
              <input
                ref={definitionImportInputRef}
                type="file"
                accept=".md,text/markdown,text/plain"
                className="settings-character-import-input"
                disabled={archived}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) {
                    importCharacterDefinitionFile(file);
                  }
                  event.currentTarget.value = "";
                }}
              />
              <textarea
                className="settings-character-markdown-textarea character-editor-textarea"
                value={draft.definitionMarkdown}
                onChange={(event) =>
                  updateDraft({ definitionMarkdown: event.target.value })
                }
                disabled={archived}
                spellCheck={false}
                aria-label="character.md"
              />
            </section>
          ) : null}

          {editorReady && selectedTab === "notes" ? (
            <section className="character-editor-markdown-card">
              <div className="settings-section-head-row">
                <button
                  className="launch-toggle compact"
                  type="button"
                  onClick={() => notesImportInputRef.current?.click()}
                  disabled={archived}
                >
                  Import Replace
                </button>
              </div>
              <ValidationList issues={validation.notesIssues} />
              <input
                ref={notesImportInputRef}
                type="file"
                accept=".md,text/markdown,text/plain"
                className="settings-character-import-input"
                disabled={archived}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) {
                    importCharacterNotesFile(file);
                  }
                  event.currentTarget.value = "";
                }}
              />
              <textarea
                className="settings-character-notes-textarea character-editor-textarea"
                value={draft.notesMarkdown}
                onChange={(event) =>
                  updateDraft({ notesMarkdown: event.target.value })
                }
                disabled={archived}
                spellCheck={false}
                aria-label="character-notes.md"
              />
            </section>
          ) : null}

          {editorReady && selectedTab === "preview" ? (
            <section className="character-editor-preview-grid">
              <div className="character-editor-preview-profile">
                <CharacterAvatar
                  character={{ name: draft.name, iconPath: draft.iconFilePath }}
                  size="large"
                />
                <strong>{draft.name || "New Character"}</strong>
                {draft.description ? <p>{draft.description}</p> : null}
              </div>
              <section
                aria-labelledby="character-runtime-preview-label"
                className="settings-provider-input character-editor-runtime-preview"
              >
                <span id="character-runtime-preview-label">
                  Runtime Prompt Preview
                </span>
                <div className="message-body rich-text character-editor-runtime-preview-body">
                  {runtimePromptPreview ? (
                    <>
                      <h2 className="message-heading level-1">
                        Character Definition Snapshot
                      </h2>
                      <p className="message-paragraph">
                        Character: {draft.name.trim() || "Unnamed Character"}
                        {draft.description.trim() ? (
                          <>
                            <br />
                            Description: {draft.description.trim()}
                          </>
                        ) : null}
                      </p>
                      <ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                          ...markdownComponents,
                          /** リンクは操作を追加せず、ラベルを本文として表示する。 */
                          a: ({ children }) => <span>{children}</span>,
                          /** 画像の読み込みはせず、定義にある代替テキストを表示する。 */
                          img: ({ alt }) => alt,
                          /** コード例をコピー操作なしで整形する。 */
                          pre: ({ children }) => (
                            <pre className="message-code-block">{children}</pre>
                          ),
                        }}
                      >
                        {runtimePromptPreview}
                      </ReactMarkdown>
                    </>
                  ) : null}
                </div>
              </section>
            </section>
          ) : null}
        </main>

        {closeConfirmationOpen ? (
          <LaunchDialogShell
            onClose={() => setCloseConfirmationOpen(false)}
            dialogRef={closeConfirmationDialogRef}
            onKeyDown={handleCloseConfirmationDialogKeyDown}
            ariaLabel={
              draft.mode === "create"
                ? "Confirm discard of new character"
                : "Confirm discard of unsaved changes"
            }
            showDismissControl={false}
            dialogClassName="character-editor-close-dialog"
            footer={
              <div className="character-editor-close-dialog-actions">
                <button
                  ref={closeConfirmationCancelButtonRef}
                  className="launch-toggle"
                  type="button"
                  onClick={() => setCloseConfirmationOpen(false)}
                >
                  Cancel
                </button>
                <button
                  className="launch-toggle danger-button"
                  type="button"
                  onClick={discardDraftAndCloseWindow}
                >
                  Discard And Close
                </button>
              </div>
            }
          >
            <div className="character-editor-close-dialog-copy">
              <h2>
                {draft.mode === "create"
                  ? "Discard new character?"
                  : "Discard unsaved changes?"}
              </h2>
            </div>
          </LaunchDialogShell>
        ) : null}

        {authoringLaunchOpen ? (
          <LaunchDialogShell
            onClose={closeAuthoringLauncher}
            dialogRef={authoringDialogRef}
            onKeyDown={handleAuthoringDialogKeyDown}
            ariaLabel="Character authoring provider"
            dialogClassName="provider-launch-dialog"
            dialogTabIndex={-1}
            showDismissControl
            footer={
              <LaunchDialogFooter
                feedback={
                  authoringLaunchFeedback ? (
                    <LaunchDialogError
                      key={authoringLaunchFeedback}
                      label="Authoring Launch Error Details"
                      message={authoringLaunchFeedback}
                      announcement="Could not open the authoring session."
                    />
                  ) : undefined
                }
                retry={
                  !!authoringLaunchFeedback &&
                  !!selectedAuthoringProvider &&
                  authoringProviderSelectionReady &&
                  !authoringProviderBlocked
                }
                startButtonDisabled={
                  authoringStarting ||
                  !selectedAuthoringProvider ||
                  !authoringProviderSelectionReady ||
                  authoringProviderBlocked
                }
                startButtonBusy={authoringStarting}
                onStart={startAuthoringSession}
                startButtonRef={authoringStartButtonRef}
              />
            }
          >
            <ProviderLaunchPicker
              providers={enabledAuthoringProviders}
              loadStatus={authoringProviderLoadStatus}
              loadError={authoringProviderLoadError}
              onRetryLoad={() =>
                setAuthoringProviderReadRevision((revision) => revision + 1)
              }
              selectedProviderId={selectedAuthoringProvider?.id ?? null}
              onSelectProvider={changeAuthoringProvider}
              disabled={authoringStarting}
            />
          </LaunchDialogShell>
        ) : null}

        <footer className="character-editor-window-footer">
          <button
            className="launch-toggle danger-button"
            type="button"
            onClick={archiveCharacter}
            disabled={
              !editorReady ||
              saving ||
              authoringStarting ||
              archived ||
              draft.mode !== "edit"
            }
            aria-busy={savingAction === "archive" || undefined}
            aria-label={
              savingAction === "archive" ? "Archiving character" : "Archive"
            }
          >
            <ButtonContent busy={savingAction === "archive"}>
              Archive
            </ButtonContent>
          </button>
          {feedbackDetails ? (
            <CharacterEditorReadError
              key={`${feedbackErrorKind ?? "error"}:${feedbackDetails}`}
              subject={
                feedbackErrorKind === "authoring-launch"
                  ? "Authoring Launch"
                  : "Character Reload"
              }
              summary={feedback}
              details={feedbackDetails}
              retryBusy={
                feedbackErrorKind === "authoring-launch"
                  ? authoringStarting
                  : refreshing
              }
              onRetry={() => {
                if (feedbackErrorKind === "authoring-launch") {
                  void startAuthoringSession();
                  return;
                }
                retryCharacterReadRef.current?.();
              }}
            />
          ) : (
            <span role="status">{feedback}</span>
          )}
          <button
            className="launch-toggle"
            type="button"
            onClick={openAuthoringLauncher}
            disabled={
              !editorReady ||
              saving ||
              authoringStarting ||
              archived ||
              !draft.characterId
            }
            aria-busy={
              (authoringStarting && feedbackErrorKind !== "authoring-launch") ||
              undefined
            }
            aria-label={
              authoringStarting && feedbackErrorKind !== "authoring-launch"
                ? "Starting authoring session"
                : undefined
            }
          >
            <ButtonContent
              busy={
                authoringStarting && feedbackErrorKind !== "authoring-launch"
              }
            >
              {initialCharacterId || draft.mode === "edit"
                ? "Improve With Agent"
                : "Author With Agent"}
            </ButtonContent>
          </button>
          <button
            className="launch-toggle start-session-button"
            type="button"
            onClick={saveCharacter}
            disabled={
              !editorReady || saving || authoringStarting || archived || !dirty
            }
            aria-busy={savingAction === "save" || undefined}
            aria-label={savingAction === "save" ? "Saving character" : "Save"}
          >
            <ButtonContent busy={savingAction === "save"}>Save</ButtonContent>
          </button>
        </footer>
      </section>
    </div>
  );
}

/** 検証指摘のコードと位置を一覧表示し、指摘がなければ要素を描画しない。 */
function ValidationList({
  issues,
}: {
  issues: readonly { code: string; message: string; path?: string }[];
}) {
  if (issues.length === 0) {
    return null;
  }

  return (
    <ul className="character-editor-validation-list">
      {issues.map((issue, index) => (
        <li key={`${issue.code}-${issue.path ?? ""}-${index}`}>
          <strong>{issue.code}</strong>
          <span>
            {issue.path ? `${issue.message} (${issue.path})` : issue.message}
          </span>
        </li>
      ))}
    </ul>
  );
}
