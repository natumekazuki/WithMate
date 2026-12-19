import type {
  CoordinationRecord,
  CoordinationSummary,
} from "./coordination-contract.js";
import { formatWithMateMarkdownLink } from "../window/withmate-open-link.js";

/** 保存済み一覧と詳細で同じ相談名を作る。SQLite の本文プレビューは先頭180文字。 */
export function coordinationLinkTitle(
  item:
    Pick<CoordinationRecord, "body"> | Pick<CoordinationSummary, "bodyPreview">,
): string {
  const preview =
    "bodyPreview" in item
      ? item.bodyPreview
      : Array.from(item.body).slice(0, 180).join("");
  return preview.replace(/\s+/gu, " ").trim() || "Consultation";
}

/** 既存の結果に表示用リンクを付ける。回答や相談の状態は変更しない。 */
export function withCoordinationMarkdownLink<
  T extends Pick<CoordinationRecord, "id" | "initiator"> &
    (
      | Pick<CoordinationRecord, "body">
      | Pick<CoordinationSummary, "bodyPreview">
    ),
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
