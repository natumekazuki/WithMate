/** OSではなく、アプリ内の表示操作にだけ使う。 */
export const WITHMATE_OPEN_LINK_CHANNEL = "withmate:open-saved-target";

/** URLが指定できるのは保存された表示対象だけ。 */
export type WithMateOpenLinkTarget = { kind: "local-pr"; prId: string };

/** 表示できない理由のうち、利用者に提示できるものだけを返す。 */
export type WithMateOpenLinkResult =
  { status: "opened" } | { status: "failed"; message: string };

const localPrPrefix = "withmate://open/local-pr/";

/** 未対応の内部URLも通常のパスや外部URLに流さない。 */
export function isWithMateLink(value: string): boolean {
  return /^withmate:/i.test(value);
}

/** 特定の提出版や承認操作ではなく、保存されたPRを指定する。 */
export function parseWithMateOpenLink(
  value: string,
): WithMateOpenLinkTarget | null {
  return value.toLowerCase().startsWith(localPrPrefix)
    ? { kind: "local-pr", prId: value.slice(localPrPrefix.length) }
    : null;
}

/** 表示名をMarkdownの構文として解釈させず、アプリとツールで同じ文字列を渡す。 */
export function formatWithMateMarkdownLink(
  title: string,
  target: WithMateOpenLinkTarget,
): string {
  const label = title
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\\x60*_{}\[\]<>!&~$|]/g, "\\$&");
  switch (target.kind) {
    case "local-pr":
      return `[${label}](${localPrPrefix}${target.prId})`;
  }
}
