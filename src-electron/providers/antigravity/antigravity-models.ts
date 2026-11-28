import type {
  ClientContext,
  SessionConfigOption,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk/unstable";
import type { ModelCatalogProvider } from "../../../src-shared/settings/model-catalog.js";
import { acpRequestOptions } from "./antigravity-connection.js";

/** 新規・再開の応答からモデル設定に必要な共通部分を受け取る。 */
export type AntigravitySessionConfig = {
  sessionId: string;
  configOptions?: SessionConfigOption[] | null;
};

/** ACP が広告した選択設定だけを取り出す。 */
export function antigravitySelectOption(
  options: SessionConfigOption[] | null | undefined,
  category: string,
): Extract<SessionConfigOption, { type: "select" }> | undefined {
  const option = options?.find((entry) => entry.category === category);
  return option?.type === "select" && option.id ? option : undefined;
}

/** グループ内の値も同じ native ID で選べるため、順序を保って展開する。 */
function choices(
  option: ReturnType<typeof antigravitySelectOption>,
): SessionConfigSelectOption[] {
  return (option?.options ?? []).flatMap((entry) =>
    "group" in entry ? entry.options : [entry],
  );
}

/** 応答に要求値が反映されていなければ既定モデル等での実行を許可しない。 */
export async function setAntigravityOption(
  agent: ClientContext,
  session: AntigravitySessionConfig,
  category: string,
  value: string,
  signal: AbortSignal,
): Promise<AntigravitySessionConfig> {
  const option = antigravitySelectOption(session.configOptions, category);
  if (!option || !choices(option).some((entry) => entry.value === value)) {
    // 古い候補を暗黙の既定値には置き換えない。
    throw new Error(
      `The selected Antigravity ${category} is unavailable. Refresh Models and select again.`,
    );
  }
  if (option.currentValue === value) return session;

  const { configOptions } = await agent.request(
    "session/set_config_option",
    { sessionId: session.sessionId, configId: option.id, value },
    acpRequestOptions(signal),
  );
  if (
    antigravitySelectOption(configOptions, category)?.currentValue !== value
  ) {
    // 選択設定の受付と適用は同じではない。
    throw new Error(`Antigravity did not apply the selected ${category}.`);
  }
  return { ...session, configOptions };
}

/** 一覧取得用の会話でだけモデルを切り替え、各モデルの実際の Depth を取得する。 */
export async function discoverAntigravityModels(
  agent: ClientContext,
  initial: AntigravitySessionConfig,
  signal: AbortSignal,
): Promise<ModelCatalogProvider> {
  const model = antigravitySelectOption(initial.configOptions, "model");
  const models = [];
  let session = initial;
  for (const entry of choices(model)) {
    // 別モデルの Depth を、一覧取得時に選ばれていたモデルから推定しない。
    session = await setAntigravityOption(
      agent,
      session,
      "model",
      entry.value,
      signal,
    );
    const depth = antigravitySelectOption(
      session.configOptions,
      "thought_level",
    );
    models.push({
      id: entry.value,
      label: entry.name,
      reasoningEfforts: choices(depth).map((item) => item.value),
      ...(depth ? { defaultReasoningEffort: depth.currentValue } : {}),
    });
  }
  const defaultModel = models.find((entry) => entry.id === model?.currentValue);
  if (!defaultModel) {
    // 接続できても、利用可能なモデルを確定できなければ失敗とする。
    throw new Error("Antigravity did not provide a usable model catalog.");
  }
  return {
    id: "antigravity",
    label: "Antigravity",
    defaultModelId: defaultModel.id,
    defaultReasoningEffort: defaultModel.defaultReasoningEffort ?? "",
    models,
  };
}
