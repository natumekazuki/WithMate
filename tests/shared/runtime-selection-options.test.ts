import assert from "node:assert/strict";
import test from "node:test";

import type { ModelCatalogProvider } from "../../src-shared/settings/model-catalog.js";
import type { CodexSandboxMode } from "../../src-shared/settings/codex-sandbox-mode.js";
import { buildRuntimeSelectionOptions } from "../../src/settings/runtime-selection-options.js";

const providerCatalog: ModelCatalogProvider = {
  id: "codex",
  label: "Codex",
  defaultModelId: "model-a",
  defaultReasoningEffort: "medium",
  models: [
    {
      id: "model-a",
      label: "Model A",
      reasoningEfforts: ["low", "medium", "high"],
    },
  ],
};

// @test-value v2
// kind = "contract"
// claim = "providerと現在の選択値からruntime optionsを構築し、Depth候補へ省略用Defaultを含める"
// oracle = { type = "contract", ref = "docs/design/provider-adapter.md#sandbox-modes; docs/design/model-catalog.md" }
// fault = "provider非対応の設定が現れるか、既存sessionのmodelまたはreasoning表示が失われる"
// observable = "sandbox、model、reasoning optionsとfallback label"
// observation_boundary = "public-boundary"
// scope = "runtime-selection-options"
// lifecycle = "permanent"
// @end-test-value
/** Copilot では Sandbox 候補を出さず、一覧にない保存モデルのラベルと、深度を省略する Default を保持する。 */
test("buildRuntimeSelectionOptions は Copilot の sandbox / model / reasoning / fallback を構築する", () => {
  const options = buildRuntimeSelectionOptions({
    providerId: "copilot",
    providerCatalog,
    models: providerCatalog.models,
    selectedModel: "legacy-model",
    reasoningEfforts: ["high", "low"],
    selectedCodexSandboxMode: "danger-full-access" as CodexSandboxMode,
    selectedCodexSpeed: "standard",
  });

  assert.deepEqual(options.sandboxChoiceOptions, []);
  assert.deepEqual(options.modelSelectOptions[0], {
    value: "legacy-model",
    label: "legacy-model",
    model: null,
  });
  assert.equal(options.selectedModelFallbackLabel, "legacy-model");
  assert.deepEqual(options.reasoningSelectOptions, [
    { value: "", label: "Default" },
    { value: "high", label: "High" },
    { value: "low", label: "Low" },
  ]);
});

// @test-value v2
// kind = "contract"
// claim = "Codex以外でもsandbox候補を空に保ちmodelとDepth候補および省略用Defaultを構築する"
// oracle = { type = "contract", ref = "runtime-selection-options provider capability contract" }
// fault = "非対応providerにsandbox選択肢を表示するか空の選択結果を返せない"
// observable = "sandboxChoiceOptionsとmodelSelectOptions"
// observation_boundary = "public-boundary"
// scope = "runtime-selection-options non-Codex sandbox"
// lifecycle = "permanent"
// @end-test-value
/** Codex 以外でも、Sandbox 候補を空にしたまま一覧上の選択モデルと指定順の深度候補を返せることを確認する。 */
test("buildRuntimeSelectionOptions は Copilot 以外で sandbox 選択肢が空でも保持できる", () => {
  const options = buildRuntimeSelectionOptions({
    providerId: "openai",
    providerCatalog,
    models: providerCatalog.models,
    selectedModel: "model-a",
    reasoningEfforts: ["low", "high"],
    selectedCodexSandboxMode: "workspace-write",
    selectedCodexSpeed: "standard",
  });

  assert.deepEqual(options.sandboxChoiceOptions, []);
  assert.deepEqual(options.modelSelectOptions, [
    { value: "model-a", label: "Model A", model: providerCatalog.models[0] },
  ]);
  assert.equal(options.selectedModelFallbackLabel, "Model A");
  assert.deepEqual(options.reasoningSelectOptions, [
    { value: "", label: "Default" },
    { value: "low", label: "Low" },
    { value: "high", label: "High" },
  ]);
});

/** Native が選択できると返した Copilot Auto だけに速度欄を出す。 */
test("Copilot shows the speed selector only for advertised Auto routing", () => {
  const input = {
    providerId: "copilot",
    providerCatalog,
    models: [
      {
        id: "auto",
        label: "Auto",
        reasoningEfforts: [],
        supportsFastMode: true,
      },
    ],
    selectedModel: "auto",
    reasoningEfforts: [],
    selectedCodexSandboxMode: "workspace-write" as const,
    selectedCodexSpeed: "standard" as const,
  };
  assert.deepEqual(
    buildRuntimeSelectionOptions(input).speedSelectOptions.map(
      ({ value }) => value,
    ),
    ["standard", "fast"],
  );
  assert.deepEqual(
    buildRuntimeSelectionOptions({
      ...input,
      selectedModel: "an-explicit-model",
    }).speedSelectOptions,
    [],
  );
  assert.deepEqual(
    buildRuntimeSelectionOptions({
      ...input,
      models: [{ ...input.models[0], supportsFastMode: false }],
    }).speedSelectOptions,
    [],
  );
  // 非提供と取得不明の双方で、保存済み Fast を Standard へ戻せる。
  for (const supportsFastMode of [false, undefined]) {
    const options = buildRuntimeSelectionOptions({
      ...input,
      models: [{ ...input.models[0], supportsFastMode }],
      selectedCodexSpeed: "fast",
    }).speedSelectOptions;
    assert.deepEqual(options, [
      { value: "standard", label: "Standard" },
      {
        value: "fast",
        label:
          supportsFastMode === false
            ? "Fast (Unavailable)"
            : "Fast (Unverified)",
        disabled: true,
      },
    ]);
  }
});
