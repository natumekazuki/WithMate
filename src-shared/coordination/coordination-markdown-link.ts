import type { CoordinationRecord } from "./coordination-contract.js";
import { formatWithMateMarkdownLink } from "../window/withmate-open-link.js";

/** 相談行の本文プレビューと同じ先頭180文字を、共有する相談名に使う。 */
export function coordinationLinkTitle({
  body,
}: Pick<CoordinationRecord, "body">): string {
  const preview = Array.from(body).slice(0, 180).join("");
  return preview.replace(/\s+/gu, " ").trim() || "Consultation";
}

/** 既存の結果に表示用リンクを付ける。回答や相談の状態は変更しない。 */
export function withCoordinationMarkdownLink<
  T extends Pick<CoordinationRecord, "id" | "initiator" | "body">,
>(item: T): T & { markdownLink: string } {
  return {
    ...item,
    markdownLink: formatWithMateMarkdownLink(coordinationLinkTitle(item), {
      kind: "coordination",
      id: item.id,
      initiator: item.initiator,
    }),
  };
}
