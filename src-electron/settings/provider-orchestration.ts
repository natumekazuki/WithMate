import {
  getProviderAppSettings,
  type AppSettings,
} from "../../src-shared/settings/provider-settings-state.js";

/** 参加設定により、別 Agent の起動や入力送出を開始しなかったことを示す。 */
export class ProviderOrchestrationDeniedError extends Error {}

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
