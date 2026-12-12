import path from "node:path";
import {
  applyLocalPrReviews,
  type LocalPrInput,
  type LocalPrReviewEntry,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type {
  HomeLocalPrRowsInput,
  LocalPrOverviewGroup,
  LocalPrOverviewItem,
} from "../../src-shared/local-pr/local-pr-overview.js";
import type { LocalPrStore } from "./local-pr-store.js";

/** 保存された正規の Git 共通ディレクトリから、短いリポジトリ名を取り出す。 */
export function localPrRepositoryLabel(repositoryId: string): string {
  const leaf = path.basename(repositoryId);
  return leaf.toLowerCase() === ".git"
    ? path.basename(path.dirname(repositoryId)) || repositoryId
    : leaf || repositoryId;
}

/** 現在のストレージ世代を読める場合だけ参照を返す依存先。 */
type OverviewStorage = {
  generation: object;
  store: Pick<LocalPrStore, "listLocalPrs">;
};

const pageSize = 100;

/** 共通の PR 一覧から Home で使う件数・項目を投影する。 */
export class LocalPrOverviewService {
  private revision = 0;

  /** 捕捉したストレージが応答時にも有効か確認するため、現在の getter を使う。 */
  constructor(private readonly getStorage: () => OverviewStorage | null) {}

  /** 更新順の共通ページをまたぐ取得中に、並びが変わったことを記録する。 */
  invalidate(): void {
    this.revision++;
  }

  /** 取得失敗を空の一覧に変換せず、保存された repo ID ごとに状態を数える。 */
  async list(): Promise<LocalPrOverviewGroup[]> {
    return this.group(await this.readPages());
  }

  /** 保存済みの状態別件数を調べる間は、Git に触れない。 */
  private async readPages(repositoryId?: string) {
    const { generation, store } = this.requireStorage();
    // 保存でページ境界が動いたときは、一部を集計せず最初から読み直す。
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = this.revision;
      const rows: Awaited<ReturnType<LocalPrStore["listLocalPrs"]>> = [];
      for (let offset = 0; ; offset += pageSize) {
        const page = await store.listLocalPrs(repositoryId, offset, pageSize);
        if (this.requireStorage().generation !== generation)
          throw new Error("The Pull Request store changed.");
        // 同じ取得内でページの順序が変わった場合、混在を返さない。
        if (revision !== this.revision) break;
        rows.push(...page);
        if (page.length < pageSize) return rows;
      }
    }
    throw new Error("Pull requests changed while loading the overview.");
  }

  /** Home の項目の位置は更新日時ではなく作成順で保つ。 */
  async listRows(
    { repositoryId, state, inspect }: HomeLocalPrRowsInput,
    readReviews?: (
      entries: LocalPrInput<"review_prs">["entries"],
    ) => Promise<LocalPrReviewEntry[]>,
  ): Promise<LocalPrOverviewItem[]> {
    const rows = (await this.readPages(repositoryId))
      .filter((row) => state === "all" || row.state === state)
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
      )
      .map(({ id, title, state, latestVersion, targetBranch, review }) => ({
        id,
        title,
        state,
        latestVersion,
        targetBranch,
        ...(review ? { review } : {}),
      }));
    if (!inspect || !readReviews) return rows;
    const entries = rows
      .filter((row) => row.state === "open")
      .map(({ id }) => ({ prId: id, repositoryId }));
    return entries.length
      ? applyLocalPrReviews(rows, await readReviews(entries), repositoryId)
      : rows;
  }

  /** repo の識別子で分類し、共有一覧のうち Home に必要な項目だけを返す。 */
  private group(rows: Awaited<ReturnType<LocalPrStore["listLocalPrs"]>>) {
    const groups = new Map<string, LocalPrOverviewGroup>();
    // 同じ Git 共通ディレクトリを使う worktree や Session を列挙しないため、一行を一度だけ数える。
    for (const { repositoryId, state } of rows) {
      let group = groups.get(repositoryId);
      if (!group) {
        group = {
          repositoryId,
          label: localPrRepositoryLabel(repositoryId),
          counts: { open: 0, merged: 0, closed: 0 },
        };
        groups.set(repositoryId, group);
      }
      group.counts[state]++;
    }
    return [...groups.values()].sort((a, b) =>
      a.repositoryId.localeCompare(b.repositoryId),
    );
  }

  /** 保守中・起動前の状態を空データとして扱わない。 */
  private requireStorage(): OverviewStorage {
    const storage = this.getStorage();
    if (!storage) throw new Error("The Pull Request store is unavailable.");
    return storage;
  }
}
