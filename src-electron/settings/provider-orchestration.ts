import {
  getProviderAppSettings,
  type AppSettings,
} from "../../src-shared/settings/provider-settings-state.js";

/** 参加設定により、別 Agent の起動や入力送出を開始しなかったことを示す。 */
export class ProviderOrchestrationDeniedError extends Error {}

/** 子ごとの配送可否が受付の固定後に変わり、送出前にバッチを組み直せる場合。 */
export class ManagedReturnOrchestrationChangedError extends ProviderOrchestrationDeniedError {}

/** 返却を送る直前の設定で参加者全員を照合する。 */
export function assertManagedReturnOrchestrationAllowed(
  settings: AppSettings,
  targetProvider: string,
  children: readonly { provider: string }[],
): void {
  const blocked = [
    targetProvider,
    ...children.map(({ provider }) => provider),
  ].find(
    (provider) =>
      !getProviderAppSettings(settings, provider).orchestrationAllowed,
  );
  if (blocked)
    throw new ManagedReturnOrchestrationChangedError(
      `Orchestration is off for ${blocked}.`,
    );
}

/** 同じ現行設定で、この操作に参加する実際の Provider をすべて照合する。 */
export function assertProviderOrchestrationAllowed(
  settings: AppSettings,
  ...providerIds: string[]
): void {
  for (const providerId of new Set(providerIds)) {
    // Provider 自体の有効性やモデル、認可は各操作が担う。ここでは参加許可だけを確認する。
    if (!getProviderAppSettings(settings, providerId).orchestrationAllowed)
      throw new ProviderOrchestrationDeniedError(
        `Orchestration is off for ${providerId}. Enable Allow Orchestration in Settings to use this operation.`,
      );
  }
}
