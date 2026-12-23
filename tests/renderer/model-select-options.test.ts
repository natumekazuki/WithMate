import assert from "node:assert/strict";
import test from "node:test";

import type {
  ModelCatalogItem,
  ModelCatalogProvider,
} from "../../src-shared/settings/model-catalog.js";
import {
  buildModelSelectOptions,
  buildReasoningEffortSelectOptions,
  resolveModelFallbackLabel,
} from "../../src/settings/model-select-options.js";
import { buildRuntimeSelectionOptions } from "../../src/settings/runtime-selection-options.js";

const models: ModelCatalogItem[] = [
  {
    id: "gpt-test",
    label: "GPT Test",
    reasoningEfforts: ["low", "medium"],
  },
  {
    id: "gpt-other",
    label: "GPT Other",
    reasoningEfforts: ["high"],
  },
];

const providerCatalog: ModelCatalogProvider = {
  id: "codex",
  label: "Codex",
  defaultModelId: "gpt-test",
  defaultReasoningEffort: "medium",
  models,
};

/** 選択欄の表示名・値と、選択確定に使う元のモデル定義の対応を確認する。 */
test("buildModelSelectOptions は model catalog item を select option に変換する", () => {
  assert.deepEqual(buildModelSelectOptions(models), [
    { value: "gpt-test", label: "GPT Test", model: models[0] },
    { value: "gpt-other", label: "GPT Other", model: models[1] },
  ]);
});

/** 現在のカタログになくても保存済みモデルを先頭に残し、元定義は割り当てないことを確認する。 */
test("buildModelSelectOptions は catalog にない選択中 model を先頭に保持する", () => {
  assert.deepEqual(buildModelSelectOptions(models, "legacy-model"), [
    { value: "legacy-model", label: "legacy-model", model: null },
    { value: "gpt-test", label: "GPT Test", model: models[0] },
    { value: "gpt-other", label: "GPT Other", model: models[1] },
  ]);
});

/** 取得元ラベルとSDKに渡す不透明なIDが別々に保持されることを確認する。 */
test("取得元とopaque model IDを保持して保存済み候補を残す", () => {
  assert.deepEqual(
    buildModelSelectOptions(
      [
        {
          id: "vendor/model.v1",
          label: "Model",
          sourceLabel: "Vendor",
          reasoningEfforts: [],
        },
      ],
      "saved/model",
    ),
    [
      { value: "saved/model", label: "saved/model", model: null },
      {
        value: "vendor/model.v1",
        label: "Model",
        sourceLabel: "Vendor",
        model: {
          id: "vendor/model.v1",
          label: "Model",
          sourceLabel: "Vendor",
          reasoningEfforts: [],
        },
      },
    ],
  );
});

/** SDKの候補更新で消えたDepthも現在値として表示できることを確認する。 */
test("SDK候補にない保存済みDepthを表示候補に保持する", () => {
  const options = buildRuntimeSelectionOptions({
    providerId: "codex",
    providerCatalog,
    models,
    selectedModel: "gpt-test",
    selectedReasoningEffort: "sdk-specific-depth",
    reasoningEfforts: ["low"],
    selectedCodexSandboxMode: "workspace-write",
    selectedCodexSpeed: "standard",
  });
  assert.deepEqual(options.reasoningSelectOptions, [
    { value: "sdk-specific-depth", label: "sdk-specific-depth" },
    { value: "", label: "Default" },
    { value: "low", label: "Low" },
  ]);
});

/**
 * Depthの未指定を単一のDefaultとして提示し、対応候補がなければ欄を作らないことを確認する。
 * 空値に対応する項目がないと、送信時は未指定なのに画面では先頭の Depth が選ばれて見える。
 */
test("Depthの省略値をDefaultとして一度だけ表示し非対応モデルでは欄を作らない", () => {
  const input = {
    providerId: "codex",
    providerCatalog,
    models,
    selectedModel: "gpt-test",
    selectedReasoningEffort: "",
    selectedCodexSandboxMode: "workspace-write" as const,
    selectedCodexSpeed: "standard" as const,
  };
  const expected = [
    { value: "", label: "Default" },
    { value: "low", label: "Low" },
  ];
  assert.deepEqual(
    buildRuntimeSelectionOptions({ ...input, reasoningEfforts: ["low"] })
      .reasoningSelectOptions,
    expected,
  );
  assert.deepEqual(
    buildRuntimeSelectionOptions({ ...input, reasoningEfforts: ["", "low"] })
      .reasoningSelectOptions,
    expected,
  );
  assert.deepEqual(
    buildRuntimeSelectionOptions({
      ...input,
      selectedReasoningEffort: "saved-depth",
      reasoningEfforts: [],
    }).reasoningSelectOptions,
    [],
  );
  assert.equal(input.selectedReasoningEffort, "");
});

/** 表示用の整形でDepthの保存用IDが変わらないことを確認する。 */
test("buildReasoningEffortSelectOptions は reasoning effort を select option に変換する", () => {
  assert.deepEqual(
    buildReasoningEffortSelectOptions([
      "low",
      "medium",
      "xhigh",
      "max",
      "ultra",
    ]),
    [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "xhigh", label: "X High" },
      { value: "max", label: "Max" },
      { value: "ultra", label: "Ultra" },
    ],
  );
});

/** 保存モデルを表示するとき、カタログに名前がなければIDを使うことを確認する。 */
test("resolveModelFallbackLabel は catalog label または model id を返す", () => {
  assert.equal(
    resolveModelFallbackLabel(providerCatalog, "gpt-test"),
    "GPT Test",
  );
  assert.equal(
    resolveModelFallbackLabel(providerCatalog, "unknown-model"),
    "unknown-model",
  );
  assert.equal(resolveModelFallbackLabel(null, "gpt-test"), "gpt-test");
});
