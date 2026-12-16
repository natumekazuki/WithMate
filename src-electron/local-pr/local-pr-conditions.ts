import { randomUUID } from "node:crypto";
import type {
  LocalPrCondition,
  LocalPrRepositoryCondition,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { LocalPrError } from "./local-pr-git.js";

/** コピー元の ID は、共通観点を後で編集・削除しても変えない。 */
export function snapshotLocalPrCondition(
  entry: LocalPrRepositoryCondition,
): LocalPrCondition {
  return {
    ...entry,
    origin: { kind: "repository", repositoryConditionId: entry.id },
    judgment: null,
  };
}

/** 入力順を維持し、大文字・小文字だけ違うタグを重複させない。 */
export function newLocalPrConditionContents(input: {
  id?: string;
  text: string;
  tags?: string[];
}): LocalPrRepositoryCondition {
  const seen = new Set<string>();
  return {
    id: input.id ?? randomUUID(),
    text: input.text,
    tags: (input.tags ?? []).filter((tag) => {
      const key = tag.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

/** 同じ条件 ID を別の PR やリポジトリで探さない。 */
export function requireCondition<T extends { id: string }>(
  entries: T[],
  id: string,
): T {
  const entry = entries.find((entry) => entry.id === id);
  if (!entry)
    throw new LocalPrError(
      "CONDITION_NOT_FOUND",
      "The condition does not exist in the selected list.",
    );
  return entry;
}

/** 版と ID が同じでも、確認した本文と保存時の本文が違えば操作しない。 */
export function requireCurrentCondition<T extends { id: string; text: string }>(
  entries: T[],
  { id, expectedText }: { id: string; expectedText: string },
): T {
  const entry = requireCondition(entries, id);
  if (entry.text !== expectedText)
    throw new LocalPrError(
      "CONDITION_CHANGED",
      "The condition changed. Review its current text before retrying.",
    );
  return entry;
}
