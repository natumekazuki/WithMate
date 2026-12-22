import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ModelCatalogSnapshot } from "../../src-shared/settings/model-catalog.js";
import { normalizeAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import type { SessionSummary } from "../../src-shared/session/session-state.js";
import { SessionLaunchSelectionService } from "../../src-electron/session/session-launch-selection-service.js";

/** Codex・Claude Agent・Copilotに異なる既定モデルと推論深度を持たせたカタログを返す。 */
function createModelCatalogSnapshot(): ModelCatalogSnapshot {
  return {
    providers: [
      {
        id: "codex",
        label: "Codex",
        defaultModelId: "gpt-5.6",
        defaultReasoningEffort: "high",
        models: [
          {
            id: "gpt-5.6",
            label: "GPT-5.6",
            reasoningEfforts: ["high", "xhigh"],
          },
        ],
      },
      {
        id: "claude",
        label: "Claude Agent",
        defaultModelId: "claude-opus-5-5",
        defaultReasoningEffort: "high",
        models: [
          {
            id: "claude-opus-5-5",
            label: "Claude Opus 5.5",
            reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
      },
      {
        id: "copilot",
        label: "Copilot",
        defaultModelId: "claude-sonnet",
        defaultReasoningEffort: "medium",
        models: [
          {
            id: "claude-sonnet",
            label: "Claude Sonnet",
            reasoningEfforts: ["medium", "high"],
          },
        ],
      },
    ],
  };
}

/** 保存済みCopilot選択に速度・旧Reviewer値・エージェント名を揃え、ケースごとの属性上書きを許す。 */
function createLatestSessionSummary(
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    provider: "copilot",
    model: "claude-sonnet",
    reasoningEffort: "high",
    approvalMode: "never",
    codexSandboxMode: "danger-full-access",
    codexSpeed: "fast",
    codexReviewer: "auto-review",
    customAgentName: "reviewer",
    ...overrides,
  } as SessionSummary;
}

/** 新規Sessionで使う実行設定について、現在値・履歴・発見済みカタログとProvider既定値の優先順位を検証する。 */
describe("SessionLaunchSelectionService", () => {
  /** 無効になった履歴モデルを置き換えず拒否し、有効化すれば同じモデルを再び選択する。 */
  it("無効な直近Modelを自動切替せず拒否する", async () => {
    const settings = normalizeAppSettings({
      modelAvailability: {
        codex: { disabledServiceIds: [], disabledModelIds: ["saved-model"] },
      },
    });
    const service = new SessionLaunchSelectionService({
      /** モデルの無効状態を変えた後の設定も同じ解決サービスから読めるようにする。 */
      getAppSettings: () => settings,
      getModelCatalogSnapshot: createModelCatalogSnapshot,
      /** 発見結果の既定モデルとは異なる、保存履歴側のモデルを返す。 */
      getLatestSessionSummaryForProvider: () =>
        createLatestSessionSummary({ provider: "codex", model: "saved-model" }),
    });
    await assert.rejects(service.resolve("codex"), /disabled/);
    settings.modelAvailability = {};
    assert.equal((await service.resolve("codex")).model, "saved-model");
  });
  /** 保存モデルと深度を発見前も保持し、未選択の開始だけ対象ワークスペースでSDK既定値を待つ。 */
  it("保存選択は未取得catalogから保持し未選択だけ対象discoveryを待つ", async () => {
    let latest: SessionSummary | null = createLatestSessionSummary({
      provider: "codex",
      model: "saved-model",
      reasoningEffort: "native-depth",
    });
    const requests: Array<[string | undefined, string | undefined]> = [];
    let discoveredDefault = "gpt-5.6";
    const service = new SessionLaunchSelectionService({
      /** 履歴とカタログの優先順位を妨げる個別の設定制約を設けない。 */
      getAppSettings: () => normalizeAppSettings({}),
      /** 履歴のあるケースとないケースを切り替えられる参照を返す。 */
      getLatestSessionSummaryForProvider: () => latest,
      /** discoveryの対象を記録し、Provider指定で再要求が来たときだけ取得済みのCodex設定を返す。 */
      getModelCatalogSnapshot: (workspace, providerId) => {
        requests.push([workspace, providerId]);
        const snapshot = createModelCatalogSnapshot();
        snapshot.providers[0]!.defaultModelId = discoveredDefault;
        if (!providerId)
          snapshot.providers[0] = {
            ...snapshot.providers[0]!,
            models: [],
            defaultModelId: "",
            defaultReasoningEffort: "",
          };
        return snapshot;
      },
    });
    const saved = await service.resolve("codex", "C:/selected-workspace");
    assert.equal(saved.model, "saved-model");
    assert.equal(saved.reasoningEffort, "native-depth");
    assert.deepEqual(requests, [["C:/selected-workspace", undefined]]);
    latest = null;
    requests.length = 0;
    const initial = await service.resolve("codex", "C:/selected-workspace");
    assert.equal(initial.model, "gpt-5.6");
    assert.deepEqual(requests, [
      ["C:/selected-workspace", undefined],
      ["C:/selected-workspace", "codex"],
    ]);
    discoveredDefault = "updated-sdk-default";
    requests.length = 0;
    assert.equal(
      (await service.resolve("codex", "C:/selected-workspace", initial)).model,
      "gpt-5.6",
    );
    assert.deepEqual(requests, [["C:/selected-workspace", undefined]]);
  });

  /** 未対応IDやカタログで未取得のProviderを黙って置換せず、履歴の読込にも進まない。 */
  it("未対応Providerの明示指定をcatalog登録の有無にかかわらず拒否する", async () => {
    const catalog = createModelCatalogSnapshot();
    const codex = catalog.providers[0]!;
    catalog.providers.push({ ...codex, id: "custom", label: "Custom" });
    let historyReads = 0;
    const service = new SessionLaunchSelectionService({
      /** カタログに登録した未対応IDも設定上は有効にし、単なる無効フラグとの違いを確認する。 */
      getAppSettings: () =>
        normalizeAppSettings({
          codingProviderSettings: {
            codex: { enabled: true },
            custom: { enabled: true },
          },
        }),
      /** ケース途中でProvider数量を変えられるカタログを参照させる。 */
      getModelCatalogSnapshot: () => catalog,
      /** 不適切なProviderが検証を通って履歴へ到達した場合を測る。 */
      getLatestSessionSummaryForProvider: () => {
        historyReads += 1;
        return null;
      },
    });
    for (const providerId of ["custom", "unknown", "", "__proto__"]) {
      await assert.rejects(
        service.resolve(providerId),
        /Unsupported provider:/,
      );
    }
    catalog.providers = [codex];
    await assert.rejects(
      service.resolve("copilot"),
      /Provider copilot model discovery is unavailable/,
    );
    assert.equal(historyReads, 0);
  });

  /** Provider省略時はCodexを選び、無効な場合は別の有効なProviderへフォールバックしない。 */
  it("未指定時はCodexを選び無効なら拒否する", async () => {
    const catalog = createModelCatalogSnapshot();
    catalog.providers.unshift({
      ...catalog.providers[0]!,
      id: "custom",
      label: "Custom",
    });
    const settings = normalizeAppSettings({
      codingProviderSettings: {
        codex: { enabled: false },
        copilot: { enabled: true },
        custom: { enabled: true },
      },
    });
    const service = new SessionLaunchSelectionService({
      /** Codexの有効・無効をケース途中で切り替えた設定を返す。 */
      getAppSettings: () => settings,
      /** Codexより前に未対応Providerを配置したカタログを返す。 */
      getModelCatalogSnapshot: () => catalog,
      /** Provider既定の選択にSession履歴を関与させない。 */
      getLatestSessionSummaryForProvider: () => null,
    });
    await assert.rejects(service.resolve(), /Provider codex is disabled/);
    settings.codingProviderSettings.codex!.enabled = true;
    assert.equal((await service.resolve()).provider, "codex");
    settings.codingProviderSettings.codex!.enabled = false;
    settings.codingProviderSettings.copilot!.enabled = false;
    await assert.rejects(service.resolve(), /Provider codex is disabled/);
  });

  /** checkpoint前でも同Providerの現在選択を優先し、モデル・深度・速度・審査役を引き継ぐ。 */
  it("checkpoint未完了でも現在選択から新規会話を開始する", async () => {
    const service = new SessionLaunchSelectionService({
      /** 現在選択と履歴の比較対象となるCodexを有効化する。 */
      getAppSettings: () =>
        normalizeAppSettings({
          codingProviderSettings: { codex: { enabled: true } },
        }),
      getModelCatalogSnapshot: createModelCatalogSnapshot,
      /** 履歴にはまだ反映されていない深度・Fast・自動審査の現在値を返す。 */
      getCurrentExecutionOptions: () => ({
        model: "gpt-5.6",
        reasoningEffort: "xhigh",
        approvalMode: "untrusted",
        codexSandboxMode: "workspace-write",
        codexSpeed: "fast",
        codexReviewer: "auto-review",
        customAgentName: "",
      }),
      /** 現在値と比べられるよう、保存済みの深度・Standard・Userを返す。 */
      getLatestSessionSummaryForProvider: () =>
        createLatestSessionSummary({
          provider: "codex",
          model: "gpt-5.6",
          reasoningEffort: "high",
          codexSpeed: "standard",
          codexReviewer: "user",
        }),
    });
    const selection = await service.resolve("codex");
    assert.equal(selection.model, "gpt-5.6");
    assert.equal(selection.reasoningEffort, "xhigh");
    assert.equal(selection.codexSpeed, "fast");
    assert.equal(selection.codexReviewer, "auto-review");
  });

  /** 指定したCopilotに対してだけ履歴を問い合わせ、対応する実行設定を継承する。 */
  it("選択した provider の直近 Session から実行設定をまとめて解決する", async () => {
    const queriedProviderIds: string[] = [];
    const service = new SessionLaunchSelectionService({
      /** 指定Providerと別候補のCodexがどちらも有効な条件を作る。 */
      getAppSettings: () =>
        normalizeAppSettings({
          codingProviderSettings: {
            codex: { enabled: true },
            copilot: { enabled: true },
          },
        }),
      getModelCatalogSnapshot: createModelCatalogSnapshot,
      /** 履歴取得に指定されたProviderを記録してから保存済みCopilot設定を返す。 */
      getLatestSessionSummaryForProvider(providerId) {
        queriedProviderIds.push(providerId);
        return createLatestSessionSummary();
      },
    });

    const selection = await service.resolve("copilot");

    assert.deepEqual(queriedProviderIds, ["copilot"]);
    assert.deepEqual(selection, {
      provider: "copilot",
      model: "claude-sonnet",
      reasoningEffort: "high",
      approvalMode: "never",
      codexSandboxMode: "danger-full-access",
      codexSpeed: "fast",
      codexReviewer: "user",
      customAgentName: "reviewer",
    });
  });

  /** 履歴未作成のCodexではカタログ既定モデルと既定の実行設定を使い、速度と審査役をStandard・Userにする。 */
  it("対象 provider の履歴がなければ catalog と安全側の既定値を使う", async () => {
    const service = new SessionLaunchSelectionService({
      /** 履歴のない既定経路でもCodexを起動可能にしておく。 */
      getAppSettings: () =>
        normalizeAppSettings({
          codingProviderSettings: {
            codex: { enabled: true },
          },
        }),
      getModelCatalogSnapshot: createModelCatalogSnapshot,
      /** 対象Providerに前回選択の履歴がない状態を返す。 */
      getLatestSessionSummaryForProvider: () => null,
    });

    const selection = await service.resolve("codex");

    assert.deepEqual(selection, {
      provider: "codex",
      model: "gpt-5.6",
      reasoningEffort: "high",
      approvalMode: "untrusted",
      codexSandboxMode: "workspace-write",
      codexSpeed: "standard",
      codexReviewer: "user",
      customAgentName: "",
    });
  });

  /** Claude Agentの初回起動ではカタログの既定モデルとon-requestを使う。 */
  it("履歴のないClaude Agent Sessionはon-requestとcatalog既定modelを使う", async () => {
    const service = new SessionLaunchSelectionService({
      /** Claude Agentを起動可能にし、Codex省略時の既定経路とは分ける。 */
      getAppSettings: () =>
        normalizeAppSettings({
          codingProviderSettings: { claude: { enabled: true } },
        }),
      getModelCatalogSnapshot: createModelCatalogSnapshot,
      /** Claude Agentには初期値を上書きできる保存履歴がない。 */
      getLatestSessionSummaryForProvider: () => null,
    });

    const selection = await service.resolve("claude");

    assert.equal(selection.provider, "claude");
    assert.equal(selection.model, "claude-opus-5-5");
    assert.equal(selection.approvalMode, "on-request");
  });

  /** 履歴読込が失敗した場合は、履歴なしとして既定値に倒さずエラーを返す。 */
  it("直近設定の取得失敗を既定値で隠さない", async () => {
    const service = new SessionLaunchSelectionService({
      /** 履歴の失敗とは独立に、Provider設定は有効にしておく。 */
      getAppSettings: () =>
        normalizeAppSettings({
          codingProviderSettings: {
            codex: { enabled: true },
          },
        }),
      getModelCatalogSnapshot: createModelCatalogSnapshot,
      /** 正常な履歴なしと区別できるよう、ストレージ読込エラーを発生させる。 */
      getLatestSessionSummaryForProvider: () => {
        throw new Error("storage read failed");
      },
    });

    await assert.rejects(service.resolve("codex"), /storage read failed/);
  });
});
