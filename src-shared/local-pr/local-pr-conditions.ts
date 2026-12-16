import { z } from "zod";

const tag = z.string().trim().min(1).max(100);

/** 比較に使う条件本文も、保存する本文と同じ長さ・空白の規則に従う。 */
export const localPrConditionText = z.string().trim().min(1).max(4000);

/** 出所にかかわらず共通の条件本文とタグ。 */
export const localPrConditionContents = z.strictObject({
  text: localPrConditionText,
  tags: z.array(tag).optional(),
});

/** リポジトリ共通観点のコピーと PR 固有条件を区別する。 */
export const localPrConditionOrigin = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pr") }),
  z.strictObject({
    kind: z.literal("repository"),
    repositoryConditionId: z.uuid(),
  }),
]);

/** OK・NG の根拠は、確認した内容を示す証跡として記録する。 */
export const localPrConditionOutcome = z.strictObject({
  status: z.enum(["OK", "NG"]),
  evidence: z.string().trim().min(1).max(10000),
});

/** 対象外では、確認の代わりに対象外とした理由を記録する。 */
export const localPrConditionOutOfScope = z.strictObject({
  status: z.literal("OutOfScope"),
  reason: z.string().trim().min(1).max(4000),
});

/** 判定区分に応じた根拠を必須とし、別区分の欄は受け付けない。 */
export const localPrConditionJudgment = z.discriminatedUnion("status", [
  localPrConditionOutcome,
  localPrConditionOutOfScope,
]);

/** 検索は本文・タグ、絞り込みは指定した全タグとの一致を見る。 */
export const localPrConditionFilter = z.strictObject({
  query: z.string().trim().optional(),
  tags: z.array(tag).optional(),
});

/** MCP・CLI・PR 詳細で同じ検索とタグ絞り込みを使う。 */
export function filterLocalPrConditions<
  T extends { text: string; tags?: string[] },
>(entries: readonly T[], filter: z.infer<typeof localPrConditionFilter>): T[] {
  const query = filter.query?.trim().toLowerCase();
  const required = filter.tags?.map((tag) => tag.toLowerCase()) ?? [];
  return entries.filter(({ text, tags }) => {
    const normalized = tags?.map((tag) => tag.toLowerCase()) ?? [];
    return (
      (!query ||
        text.toLowerCase().includes(query) ||
        normalized.some((tag) => tag.includes(query))) &&
      required.every((tag) => normalized.includes(tag))
    );
  });
}
