import { z } from "zod";

const tag = z.string().trim().min(1).max(100);

/** 出所にかかわらず共通の条件本文とタグ。 */
export const localPrConditionContents = z.strictObject({
  text: z.string().trim().min(1).max(4000),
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

/** 未判定は判定レコードの不在とし、対象外には証跡と別に理由を保存する。 */
export const localPrConditionJudgment = z
  .strictObject({
    status: z.enum(["OK", "NG", "OutOfScope"]),
    evidence: z.string().trim().min(1).max(10000),
    reason: z.string().trim().min(1).max(4000).optional(),
  })
  .refine(
    ({ status, reason }) => status !== "OutOfScope" || reason !== undefined,
    {
      path: ["reason"],
      message: "OutOfScope requires a reason.",
    },
  );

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
