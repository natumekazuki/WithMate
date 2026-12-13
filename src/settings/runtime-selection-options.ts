import type {
  ModelCatalogItem,
  ModelCatalogProvider,
  ModelReasoningEffort,
} from "../../src-shared/settings/model-catalog.js";
import type { CodexSandboxMode } from "../../src-shared/settings/codex-sandbox-mode.js";
import {
  getCodexSpeedOptions,
  type CodexSpeed,
} from "../../src-shared/settings/codex-speed.js";
import {
  buildModelSelectOptions,
  buildReasoningEffortSelectOptions,
  resolveModelFallbackLabel,
  type ModelSelectOption,
  type ReasoningEffortSelectOption,
} from "./model-select-options.js";
import {
  getSandboxOptionsForProviderSelection,
  type RuntimeSelectOption,
} from "../../src-shared/settings/provider-runtime-options.js";
import {
  detectShortcutPlatform,
  type ShortcutPlatform,
} from "./shortcut-registry.js";

/** Provider とモデルの能力に応じた実行設定の候補と、モデル表示名の代替。 */
export type RuntimeSelectionOptions = {
  sandboxChoiceOptions: RuntimeSelectOption<CodexSandboxMode | "">[];
  modelSelectOptions: ModelSelectOption[];
  selectedModelFallbackLabel: string;
  reasoningSelectOptions: ReasoningEffortSelectOption[];
  speedSelectOptions: RuntimeSelectOption<CodexSpeed>[];
};

/** 選択可能な実行設定を組み立て、対応する選択欄ではカタログから外れた保存値も表示に残す。 */
export function buildRuntimeSelectionOptions({
  providerId,
  providerCatalog,
  models,
  selectedModel,
  selectedReasoningEffort,
  reasoningEfforts,
  selectedCodexSandboxMode,
  selectedCodexSpeed,
  editCapturedSelection = false,
  platform = detectShortcutPlatform(),
}: {
  providerId: string | null | undefined;
  providerCatalog: ModelCatalogProvider | null | undefined;
  models: readonly ModelCatalogItem[];
  selectedModel: string;
  selectedReasoningEffort?: string;
  reasoningEfforts: readonly ModelReasoningEffort[];
  selectedCodexSandboxMode: CodexSandboxMode | "";
  selectedCodexSpeed: CodexSpeed;
  editCapturedSelection?: boolean;
  platform?: ShortcutPlatform;
}): RuntimeSelectionOptions {
  const sandboxChoiceOptions = getSandboxOptionsForProviderSelection(
    providerId,
    selectedCodexSandboxMode,
    platform === "windows",
  );
  const modelSelectOptions = buildModelSelectOptions(models, selectedModel);
  const selectedModelFallbackLabel = resolveModelFallbackLabel(
    providerCatalog,
    selectedModel,
  );
  const reasoningSelectOptions =
    buildReasoningEffortSelectOptions(reasoningEfforts);
  if (
    (reasoningSelectOptions.length > 0 ||
      (editCapturedSelection && !!selectedReasoningEffort)) &&
    !reasoningSelectOptions.some((option) => option.value === "")
  ) {
    reasoningSelectOptions.unshift({ value: "", label: "Default" });
  }
  if (
    reasoningSelectOptions.length > 0 &&
    selectedReasoningEffort &&
    !reasoningSelectOptions.some(
      (option) => option.value === selectedReasoningEffort,
    )
  ) {
    reasoningSelectOptions.unshift({
      value: selectedReasoningEffort,
      label: selectedReasoningEffort,
    });
  }
  const model = models.find((model) => model.id === selectedModel);
  const speedSelectOptions = getCodexSpeedOptions(providerId, model);
  if (!speedSelectOptions.some(({ value }) => value === selectedCodexSpeed)) {
    if (providerId === "codex" && selectedCodexSpeed === "ultrafast") {
      speedSelectOptions.push({
        value: "ultrafast",
        label: model ? "UltraFast (Unavailable)" : "UltraFast (Unverified)",
        disabled: true,
      });
    } else if (editCapturedSelection) {
      speedSelectOptions.push({
        value: selectedCodexSpeed,
        label: `${selectedCodexSpeed} (Unavailable)`,
        disabled: true,
      });
    } else if (
      providerId === "copilot" &&
      selectedModel === "auto" &&
      selectedCodexSpeed === "fast"
    ) {
      speedSelectOptions.push({
        value: "fast",
        label:
          model?.supportsFastMode === false
            ? "Fast (Unavailable)"
            : "Fast (Unverified)",
        disabled: true,
      });
    }
  }

  return {
    sandboxChoiceOptions,
    modelSelectOptions,
    selectedModelFallbackLabel,
    reasoningSelectOptions,
    speedSelectOptions: speedSelectOptions.length > 1 ? speedSelectOptions : [],
  };
}
