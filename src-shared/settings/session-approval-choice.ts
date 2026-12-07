import { approvalModeLabel, type ApprovalMode } from "./approval-mode.js";
import type { CodexReviewer } from "./codex-reviewer.js";
import type { RuntimeSelectOption } from "./provider-runtime-options.js";

/** Provider がネイティブの自動審査を提供するかを返す。 */
export function supportsNativeAutoReview(provider: string): boolean {
  return provider === "codex" || provider === "claude";
}

const approvalChoices = [
  { value: "auto-run", label: "Auto Run" },
  { value: "auto-review", label: "Auto Review" },
  { value: "user", label: "User" },
  { value: "safety-focused", label: "Safety Focused" },
] as const;

/** Sessionの設定画面で選択できる承認方式の値。内部の承認モードとは区別する。 */
export type SessionApprovalChoice = (typeof approvalChoices)[number]["value"];

/** 入力文字列が公開されている承認の選択値と一致するか調べる。 */
export function isSessionApprovalChoice(
  value: string,
): value is SessionApprovalChoice {
  return approvalChoices.some((option) => option.value === value);
}

/** 表示に使う Provider と承認設定。 */
type ApprovalSelection = {
  provider: string;
  approvalMode: ApprovalMode;
  codexReviewer: CodexReviewer;
};

/** 表示順と固定ラベルを保ち、呼び出し側で並べ替えられる別の配列を返す。 */
export function getSessionApprovalChoices(
  provider: string,
): RuntimeSelectOption<SessionApprovalChoice>[] {
  return approvalChoices.filter(
    ({ value }) =>
      value !== "auto-review" || supportsNativeAutoReview(provider),
  );
}

/** 実行に使われる承認方式を共通の選択値に変換する。 */
export function getSessionApprovalChoice({
  provider,
  approvalMode,
  codexReviewer,
}: ApprovalSelection): SessionApprovalChoice | null {
  if (approvalMode === "never") return "auto-run";
  if (approvalMode === "safety-focused") return "safety-focused";
  if (approvalMode !== "on-request") return null;
  return supportsNativeAutoReview(provider) ? codexReviewer : "user";
}

/** 共通の候補に含めない承認モードも、現在値をラベルで表示する。 */
export function getSessionApprovalDisplay(settings: ApprovalSelection): {
  value: SessionApprovalChoice | "";
  label: string;
} {
  const { approvalMode } = settings;
  const value = getSessionApprovalChoice(settings) ?? "";
  return {
    value,
    label:
      approvalChoices.find((option) => option.value === value)?.label ??
      (approvalMode === "untrusted"
        ? "Legacy Safety Focused"
        : approvalModeLabel(approvalMode)),
  };
}

/** 選択値を保存用の承認設定へ変換する。 */
export function resolveSessionApprovalChoice(
  provider: string,
  choice: string,
):
  | (Pick<ApprovalSelection, "approvalMode"> &
      Partial<Omit<ApprovalSelection, "provider" | "approvalMode">>)
  | null {
  if (choice === "auto-run") return { approvalMode: "never" };
  if (choice === "safety-focused") return { approvalMode: "safety-focused" };
  const native = supportsNativeAutoReview(provider);
  if (choice === "user" || (choice === "auto-review" && native)) {
    return {
      approvalMode: "on-request",
      ...(native ? { codexReviewer: choice } : {}),
    };
  }
  return null;
}
