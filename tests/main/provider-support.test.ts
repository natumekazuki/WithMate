import assert from "node:assert/strict";
import test from "node:test";
import type { ModelCatalogProvider } from "../../src-shared/settings/model-catalog.js";

import type {
  ProviderCodingAdapter,
  ProviderTurnAdapter,
} from "../../src-electron/providers/provider-runtime.js";
import {
  createDefaultAppSettings,
  type AppSettings,
} from "../../src-shared/settings/provider-settings-state.js";
import {
  fetchProviderQuotaTelemetry,
  getProviderRuntimeCapabilities,
  resolveProviderCatalogOrThrow,
  resolveProviderCodingAdapter,
} from "../../src-electron/providers/provider-support.js";

/** 非同期に取得した一覧から指定 ID を選び、スナップショットも保持することを確認する。 */
test("resolveProviderCatalogOrThrow は指定 provider の catalog を返す", () => {
  return (async () => {
    const result = await resolveProviderCatalogOrThrow({
      providerId: "copilot",
      /** 指定した Copilot を先頭以外に含むカタログを非同期で返す。 */
      getModelCatalog: async () => ({
        providers: [
          {
            id: "codex",
            label: "Codex",
            defaultModelId: "gpt-5.4",
            defaultReasoningEffort: "high",
            models: [],
          },
          {
            id: "copilot",
            label: "Copilot",
            defaultModelId: "gpt-5",
            defaultReasoningEffort: "medium",
            models: [],
          },
        ],
      }),
    });

    assert.equal(result.snapshot.providers.length, 2);
    assert.equal(result.provider.id, "copilot");
  })();
});

/** 登録済み ID を個々のアダプターに結び、指定なしと未対応の指定を区別する。 */
test("resolveProviderCodingAdapter は providerId に応じて adapter を返す", () => {
  /** 実装を実行せず、返されたオブジェクトの同一性を検証するためのアダプターを作る。 */
  const createStubAdapter = (): ProviderTurnAdapter => ({
    /** ルーティングの解決中にプロンプト組み立てが起きたら失敗させる。 */
    composePrompt: () => {
      throw new Error("not used");
    },
    /** このアダプターは利用枠情報を持たない。 */
    getProviderQuotaTelemetry: async () => null,
    /** 分岐検査に不要な個別スレッド操作は行わない。 */
    invalidateSessionThread: async () => {},
    /** 全体への無効化にも副作用を持たせない。 */
    invalidateAllSessionThreads: async () => {},
    /** アダプター選択だけでは Turn を開始してはならない。 */
    runSessionTurn: async () => {
      throw new Error("not used");
    },
  });
  const codexAdapter = createStubAdapter();
  const copilotAdapter = createStubAdapter();
  const claudeAdapter = createStubAdapter();
  const opencodeAdapter = createStubAdapter();
  const antigravityAdapter = createStubAdapter();

  assert.equal(
    resolveProviderCodingAdapter({
      providerId: "codex",
      codexAdapter,
      copilotAdapter,
      claudeAdapter,
      opencodeAdapter,
      antigravityAdapter,
    }),
    codexAdapter,
  );
  assert.equal(
    resolveProviderCodingAdapter({
      providerId: "copilot",
      codexAdapter,
      copilotAdapter,
      claudeAdapter,
      opencodeAdapter,
      antigravityAdapter,
    }),
    copilotAdapter,
  );
  assert.equal(
    resolveProviderCodingAdapter({
      providerId: "claude",
      codexAdapter,
      copilotAdapter,
      claudeAdapter,
      opencodeAdapter,
      antigravityAdapter,
    }),
    claudeAdapter,
  );
  assert.equal(
    resolveProviderCodingAdapter({
      providerId: "opencode",
      codexAdapter,
      copilotAdapter,
      claudeAdapter,
      opencodeAdapter,
      antigravityAdapter,
    }),
    opencodeAdapter,
  );
  assert.equal(
    resolveProviderCodingAdapter({
      providerId: "antigravity",
      codexAdapter,
      copilotAdapter,
      claudeAdapter,
      opencodeAdapter,
      antigravityAdapter,
    }),
    antigravityAdapter,
  );

  for (const resolve of [resolveProviderCodingAdapter]) {
    for (const providerId of [null, undefined]) {
      assert.equal(
        resolve({
          providerId,
          codexAdapter,
          copilotAdapter,
          claudeAdapter,
          opencodeAdapter,
          antigravityAdapter,
        }),
        codexAdapter,
      );
    }
    for (const providerId of [
      "unknown",
      "custom",
      "",
      " codex ",
      "__proto__",
      "constructor",
    ]) {
      assert.equal(
        getProviderRuntimeCapabilities({ providerId }).providerSupported,
        false,
      );
      assert.throws(
        () =>
          resolve({
            providerId,
            codexAdapter,
            copilotAdapter,
            claudeAdapter,
            opencodeAdapter,
            antigravityAdapter,
          }),
        /Unsupported provider:/,
      );
    }
    for (const providerId of [
      "codex",
      "copilot",
      "claude",
      "opencode",
      "antigravity",
    ]) {
      assert.equal(
        getProviderRuntimeCapabilities({ providerId }).providerSupported,
        true,
      );
    }
  }
});

/**
 * 未対応 ID と利用できない登録済み ID を区別し、指定なしの場合だけ既定へ解決する。
 * 指定先を既定値で代替すると、別のサービスに会話を送ってしまう。
 */
test("実行用catalogは指定Providerが見つからなければ拒否する", async () => {
  const providers: ModelCatalogProvider[] = [
    {
      id: "codex",
      label: "Codex",
      defaultModelId: "gpt-5.4",
      defaultReasoningEffort: "high",
      models: [],
    },
  ];
  for (const includeCustomProvider of [false, true]) {
    const catalog = {
      revision: 1,
      providers: includeCustomProvider
        ? [...providers, { ...providers[0]!, id: "custom" }]
        : providers,
    };
    const deps = {
      /** 未対応の候補を含むかどうかだけが異なるスナップショットを渡す。 */
      getModelCatalog: () => catalog,
    };
    await assert.rejects(
      resolveProviderCatalogOrThrow({ ...deps, providerId: "custom" }),
      /Unsupported provider: custom/,
    );
    await assert.rejects(
      resolveProviderCatalogOrThrow({ ...deps, providerId: "copilot" }),
      /Provider copilot is not available/,
    );
    assert.equal(
      (await resolveProviderCatalogOrThrow({ ...deps, providerId: undefined }))
        .provider.id,
      "codex",
    );
  }
});

/** 指定 ID とアプリ設定を利用枠の取得先へそのまま伝え、返された応答を利用する。 */
test("fetchProviderQuotaTelemetry は adapter と app settings を使って quota を取得する", async () => {
  let receivedProviderId = "";
  let receivedSettings: AppSettings | undefined;
  const telemetry = { provider: "codex", remainingPercentage: 50 } as never;
  const adapter = {
    /** 利用枠の問い合わせでプロンプトを作成しないことを保証する。 */
    composePrompt() {
      throw new Error("not used");
    },
    /** アダプターへ伝わった ID と設定を記録し、比較用の利用枠応答を返す。 */
    async getProviderQuotaTelemetry(input) {
      receivedProviderId = input.providerId;
      receivedSettings = input.appSettings;
      return telemetry;
    },
    /** 利用枠の観測には個別スレッドの後片付けを必要としない。 */
    async invalidateSessionThread() {},
    /** 利用枠の観測に全体のスレッド状態を持ち込まない。 */
    async invalidateAllSessionThreads() {},
    /** 利用枠取得のために実際の Turn を実行したら失敗させる。 */
    async runSessionTurn() {
      throw new Error("not used");
    },
  } satisfies ProviderCodingAdapter;
  const appSettings = createDefaultAppSettings();

  const result = await fetchProviderQuotaTelemetry({
    providerId: "codex",
    /** アダプターまで同じ参照で伝わるかを調べる設定を返す。 */
    getAppSettings: () => appSettings,
    /** 実プロバイダーではなく入力を観測するスタブを選ぶ。 */
    getProviderCodingAdapter() {
      return adapter;
    },
  });

  assert.equal(result, telemetry);
  assert.equal(receivedProviderId, "codex");
  assert.equal(receivedSettings, appSettings);
});

/** Copilot の識別子を保ったまま、指示同期・使用量・環境変数バインディングの対応を示す。 */
test("getProviderRuntimeCapabilities は provider から対応状況を返す", () => {
  const capabilities = getProviderRuntimeCapabilities({
    providerId: "copilot",
  });

  assert.equal(capabilities.providerId, "copilot");
  assert.equal(capabilities.providerSupported, true);
  assert.equal(capabilities.instructionSyncSupported, true);
  assert.equal(capabilities.tokenUsageSupported, true);
  assert.equal(capabilities.agentRuntimeBindingSupported, true);
  assert.equal(capabilities.agentRuntimeBindingTransport, "env");
});

/** 未登録 ID ではプロバイダーおよび各実行機能を利用可能と報告しない。 */
test("getProviderRuntimeCapabilities は MVP 対象外 provider の support flag を false にする", () => {
  const capabilities = getProviderRuntimeCapabilities({
    providerId: "unknown",
  });

  assert.equal(capabilities.instructionSyncSupported, false);
  assert.equal(capabilities.tokenUsageSupported, false);
  assert.equal(capabilities.providerSupported, false);
  assert.equal(capabilities.agentRuntimeBindingSupported, false);
  assert.equal(capabilities.agentRuntimeBindingTransport, "unsupported");
});

/** 四つの登録済みプロバイダーすべてが、環境変数経由の実行時バインディングを公開する。 */
test("getProviderRuntimeCapabilities は確認済みproviderへruntime binding capabilityを公開する", () => {
  for (const providerId of ["codex", "copilot", "claude", "opencode"]) {
    const capabilities = getProviderRuntimeCapabilities({ providerId });
    assert.equal(capabilities.agentRuntimeBindingSupported, true);
    assert.equal(capabilities.agentRuntimeBindingTransport, "env");
  }
});
