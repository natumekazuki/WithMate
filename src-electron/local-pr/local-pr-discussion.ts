import type { LocalPrComment } from "../../src-shared/local-pr/local-pr-contract.js";

/** 投稿者が書いた本文を先頭に置き、固定版の位置だけを通常の Session 入力に添える。 */
export function buildLocalPrDiscussionMessage(
  prId: string,
  comment: LocalPrComment,
): string {
  const location = [`Local PR ${prId} v${comment.version}`];
  const { anchor } = comment;
  if (anchor) {
    // ファイル名は入力された添付ではない。添付記法や改行を本文構文として扱わせない。
    location.push(
      anchor.path
        .replace(/[\r\n]/g, (char) => (char === "\r" ? "\\r" : "\\n"))
        .replace(/[\\`*_\[\]()<>]/g, "\\$&")
        .replace(/[&@!]/g, (char) => `&#${char.charCodeAt(0)};`),
    );
    if (anchor.mode === "previous") location.push("Since Previous");
    // ファイル単位の場合は、比較側の行を選択したかのようには表示しない。
    if (anchor.startLine === null) {
      location.push("Whole File");
    } else {
      location.push(
        anchor.side === "before" ? "Before" : "After",
        anchor.startLine === anchor.endLine
          ? `Line ${anchor.startLine}`
          : `Lines ${anchor.startLine}–${anchor.endLine}`,
      );
    }
  }
  return `${comment.body.trim()}\n\n${location.join(" · ")}`;
}
