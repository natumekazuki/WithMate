import path from "node:path";
import type { LocalPrOverviewGroup } from "../../src-shared/local-pr/local-pr-overview.js";
import type { LocalPrStore } from "./local-pr-store.js";

/** 保存された正規の Git 共通ディレクトリから、短いリポジトリ名を取り出す。 */
export function localPrRepositoryLabel(repositoryPath: string): string {
  const leaf = path.basename(repositoryPath);
  return leaf.toLowerCase() === ".git"
    ? path.basename(path.dirname(repositoryPath)) || repositoryPath
    : leaf || repositoryPath;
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
    const { generation, store } = this.requireStorage();
    // 保存でページ境界が動いたときは、一部を集計せず最初から読み直す。
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = this.revision;
      const rows: Awaited<ReturnType<LocalPrStore["listLocalPrs"]>> = [];
      // repo を指定せず、最後のページまで共通ストアから読み切る。
      for (let offset = 0; ; offset += pageSize) {
        const page = await store.listLocalPrs(undefined, offset, pageSize);
        if (this.requireStorage().generation !== generation)
          throw new Error("The Pull Request store changed.");
        // 同じ取得内でページの順序が変わった場合、混在を返さない。
        if (revision !== this.revision) break;
        rows.push(...page);
        if (page.length < pageSize) return this.group(rows);
      }
    }
    throw new Error("Pull requests changed while loading the overview.");
  }

  /** repo の識別子で分類し、共有一覧のうち Home に必要な項目だけを返す。 */
  private group(rows: Awaited<ReturnType<LocalPrStore["listLocalPrs"]>>) {
    const groups = new Map<string, LocalPrOverviewGroup>();
    // コメントなどで更新日時が変わっても、Home の項目の位置は作成順で保つ。
    rows.sort(
      (a, b) =>
        a.repositoryPath.localeCompare(b.repositoryPath) ||
        b.createdAt.localeCompare(a.createdAt) ||
        a.id.localeCompare(b.id),
    );
    // 同じ Git 共通ディレクトリを使う worktree や Session を列挙しないため、一行を一度だけ数える。
    for (const {
      repositoryId,
      repositoryPath,
      id,
      title,
      state,
      latestVersion,
      targetBranch,
    } of rows) {
      let group = groups.get(repositoryId);
      if (!group) {
        group = {
          repositoryId,
          repositoryPath,
          label: localPrRepositoryLabel(repositoryPath),
          counts: { open: 0, merged: 0, closed: 0 },
          items: [],
        };
        groups.set(repositoryId, group);
      }
      group.counts[state]++;
      group.items.push({ id, title, state, latestVersion, targetBranch });
    }
    return [...groups.values()];
  }

  /** 保守中・起動前の状態を空データとして扱わない。 */
  private requireStorage(): OverviewStorage {
    const storage = this.getStorage();
    if (!storage) throw new Error("The Pull Request store is unavailable.");
    return storage;
  }
}
