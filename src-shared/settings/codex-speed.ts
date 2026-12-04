import type { RuntimeSelectOption } from "./provider-runtime-options.js";
import type { ModelCatalogItem } from "./model-catalog.js";

/** 実行速度として共有設定に保存できる値。 */
export const CODEX_SPEED_VALUES = ["standard", "fast", "ultrafast"] as const;
/** Provider 間で共有する速度の設定値。 */
export type CodexSpeed = (typeof CODEX_SPEED_VALUES)[number];

/** 高速が明示されていないときに使用する標準速度。 */
export const DEFAULT_CODEX_SPEED: CodexSpeed = "standard";

/** 標準と高速を選ぶときに各 Provider で共用する選択肢。 */
export const codexSpeedOptions = [
  { value: "standard", label: "Standard" },
  { value: "fast", label: "Fast" },
  { value: "ultrafast", label: "UltraFast" },
] as const satisfies readonly RuntimeSelectOption<CodexSpeed>[];

/** Codex へのリクエストに指定するサービスティア。 */
export type CodexServiceTier = "default" | "fast" | "ultrafast";

/** 保存済みの速度を読み取り、未指定や未知の値は標準に戻す。 */
export function normalizeCodexSpeed(value: unknown): CodexSpeed {
  return value === "fast" || value === "ultrafast"
    ? value
    : DEFAULT_CODEX_SPEED;
}

/** 標準速度を Codex の default ティアに対応付ける。 */
export function mapCodexSpeedToServiceTier(
  speed: CodexSpeed,
): CodexServiceTier {
  return speed === "standard" ? "default" : speed;
}

/** Provider とモデルで選択できる速度。速度設定を持たないモデルでは標準のみ使う。 */
export function getCodexSpeedOptions(
  providerId: string | null | undefined,
  model?: Pick<
    ModelCatalogItem,
    "id" | "supportsFastMode" | "supportsUltraFastMode"
  >,
): RuntimeSelectOption<CodexSpeed>[] {
  const fast =
    providerId === "codex" ||
    providerId === "claude" ||
    (providerId === "copilot" &&
      model?.id === "auto" &&
      model.supportsFastMode);
  return codexSpeedOptions.filter(
    ({ value }) =>
      value === "standard" ||
      (value === "fast" && fast) ||
      (value === "ultrafast" &&
        providerId === "codex" &&
        model?.supportsUltraFastMode),
  );
}
