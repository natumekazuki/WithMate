import type { CoordinationIdentity } from "../coordination/coordination-contract.js";

/** OSではなく、アプリ内の表示操作にだけ使う。 */
export const WITHMATE_OPEN_LINK_CHANNEL = "withmate:open-saved-target";

/** URLが指定できるのは保存された表示対象だけ。 */
export type WithMateOpenLinkTarget =
  | { kind: "local-pr"; prId: string }
  | SessionOpenLinkTarget
  | CoordinationOpenLinkTarget;

/** 保存された相談と、その保存時の起票元を照合するための参照。 */
export type CoordinationOpenLinkTarget = {
  kind: "coordination";
  id: string;
  initiator: CoordinationIdentity;
};

/** 管理子を通常 Auxiliary と区別し、どの種別でも保存世代を指定する。 */
export type SessionOpenLinkTarget = {
  kind: "session";
  sessionKind: "main" | "auxiliary" | "managed";
  sessionId: string;
  incarnationId: string;
};

/** 表示できない理由のうち、利用者に提示できるものだけを返す。 */
export type WithMateOpenLinkResult =
  { status: "opened" } | { status: "failed"; message: string };

const localPrPrefix = "withmate://open/local-pr/";
const sessionPrefix = "withmate://open/session/";
const coordinationPrefix = "withmate://open/coordination/";

/** 相談形式の不正なリンクを通常のリンクと区別する。 */
export function isWithMateCoordinationLink(value: string): boolean {
  return value.toLowerCase().startsWith(coordinationPrefix);
}

/** Session 形式の不正なリンクに、専用の案内を返すために使う。 */
export function isWithMateSessionLink(value: string): boolean {
  return value.toLowerCase().startsWith(sessionPrefix);
}

/** URLの区切りを読んだ後で復号する。Aux の保存世代には日時の空白やスラッシュが入る。 */
function decodeLinkValue(value: string): string | null {
  try {
    const id = decodeURIComponent(value);
    return id.trim() === id &&
      !Array.from(id).some(
        (character) => character < " " || character === "\x7f",
      )
      ? id
      : null;
  } catch {
    return null;
  }
}

/** 未対応の内部URLも通常のパスや外部URLに流さない。 */
export function isWithMateLink(value: string): boolean {
  return /^withmate:/i.test(value);
}

/** 保存済みの表示先だけを指定し、操作や位置は受け付けない。 */
export function parseWithMateOpenLink(
  value: string,
): WithMateOpenLinkTarget | null {
  if (value.toLowerCase().startsWith(localPrPrefix))
    return { kind: "local-pr", prId: value.slice(localPrPrefix.length) };
  if (isWithMateCoordinationLink(value)) {
    const match =
      /^([0-9a-f-]+)\/(main|auxiliary)\/([^/?#\\\s]+)\?incarnation=([^&?#=\/\\\s]+)$/iu.exec(
        value.slice(coordinationPrefix.length),
      );
    if (!match) return null;
    const [, id, kind, rawSession, rawIncarnation] = match;
    const sessionId = decodeLinkValue(rawSession);
    const incarnationId = decodeLinkValue(rawIncarnation);
    return (kind === "main" || kind === "auxiliary") &&
      sessionId &&
      !/[\s\\/?#]/u.test(sessionId) &&
      incarnationId
      ? {
          kind: "coordination",
          id,
          initiator: { kind, sessionId, incarnationId },
        }
      : null;
  }
  if (!isWithMateSessionLink(value)) return null;
  const match =
    /^(main|auxiliary|managed)\/([^/?#\\\s]+)\?incarnation=([^&?#=\/\\\s]+)$/u.exec(
      value.slice(sessionPrefix.length),
    );
  if (!match) return null;
  const [, sessionKind, rawId, rawIncarnation] = match;
  if (
    sessionKind !== "main" &&
    sessionKind !== "auxiliary" &&
    sessionKind !== "managed"
  )
    return null;
  const sessionId = decodeLinkValue(rawId);
  const incarnationId = decodeLinkValue(rawIncarnation);
  return sessionId && !/[\s\\/?#]/u.test(sessionId) && incarnationId
    ? { kind: "session", sessionKind, sessionId, incarnationId }
    : null;
}

/** 表示名をMarkdownの構文として解釈させず、アプリとツールで同じ文字列を渡す。 */
export function formatWithMateMarkdownLink(
  title: string,
  target: WithMateOpenLinkTarget,
): string {
  const label = (target.kind === "session" ? title || target.sessionId : title)
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\\x60*_{}\[\]<>!&~$|]/g, "\\$&");
  switch (target.kind) {
    case "local-pr":
      return `[${label}](${localPrPrefix}${target.prId})`;
    case "session":
      return `[${label}](${sessionPrefix}${target.sessionKind}/${encodeURIComponent(target.sessionId)}?incarnation=${encodeURIComponent(target.incarnationId)})`;
    case "coordination": {
      const { kind, sessionId, incarnationId } = target.initiator;
      return `[${label}](${coordinationPrefix}${target.id}/${kind}/${encodeCoordinationLinkValue(sessionId)}?incarnation=${encodeCoordinationLinkValue(incarnationId)})`;
    }
  }
}

/** URLの値に含まれる括弧でMarkdownのリンク先を閉じないようにする。 */
function encodeCoordinationLinkValue(value: string): string {
  return encodeURIComponent(value).replace(/[()]/g, (character) =>
    character === "(" ? "%28" : "%29",
  );
}

/** UI と公開ツールが、同じ保存ラベルと個体情報から Session の Markdown を作る。 */
export function formatSessionMarkdownLink(
  title: string,
  sessionKind: SessionOpenLinkTarget["sessionKind"],
  sessionId: string,
  incarnationId: string,
): string {
  return formatWithMateMarkdownLink(title, {
    kind: "session",
    sessionKind,
    sessionId,
    incarnationId,
  });
}
