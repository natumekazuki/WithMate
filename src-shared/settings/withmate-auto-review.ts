import type { ModelReasoningEffort } from "./model-catalog.js";
import type { CodexSpeed } from "./codex-speed.js";

/** WithMateの自動レビューで判断する側として選択できるProvider。 */
export const WITHMATE_REVIEW_PROVIDER_IDS = [
  "codex",
  "claude",
  "antigravity",
] as const;
/** レビューを受ける側のProviderではなく、判断役を指定するID。 */
export type WithMateReviewProviderId =
  (typeof WITHMATE_REVIEW_PROVIDER_IDS)[number];

/** 判断役のProviderとモデル設定。Speedの未指定は従来の起動設定を使う。 */
export type WithMateAutoReviewSettings = {
  providerId: WithMateReviewProviderId;
  model: string;
  reasoningEffort: ModelReasoningEffort | "";
  codexSpeed?: CodexSpeed;
};

/** 保存値が判断役として認識されているProviderかを調べる。 */
export function isWithMateReviewProvider(
  providerId: unknown,
): providerId is WithMateReviewProviderId {
  return WITHMATE_REVIEW_PROVIDER_IDS.some((id) => id === providerId);
}

/** 実行先のProviderにWithMate側の自動レビューを提供するかを判定する。 */
export function supportsWithMateAutoReview(providerId: unknown): boolean {
  return (
    providerId === "copilot" ||
    providerId === "opencode" ||
    providerId === "antigravity"
  );
}

/** 不完全または未認識の設定で自動判断が有効になることはない。 */
export function normalizeWithMateAutoReview(
  value: unknown,
): WithMateAutoReviewSettings | null {
  if (!value || typeof value !== "object") return null;
  const { providerId, model, reasoningEffort, codexSpeed } =
    value as Partial<WithMateAutoReviewSettings>;
  if (
    !isWithMateReviewProvider(providerId) ||
    typeof model !== "string" ||
    !model.trim() ||
    typeof reasoningEffort !== "string" ||
    reasoningEffort.trim() !== reasoningEffort
  )
    return null;
  return {
    providerId,
    model: model.trim(),
    reasoningEffort,
    ...((providerId === "codex" || providerId === "claude") &&
    (codexSpeed === "standard" ||
      codexSpeed === "fast" ||
      (providerId === "codex" && codexSpeed === "ultrafast"))
      ? { codexSpeed }
      : {}),
  };
}
