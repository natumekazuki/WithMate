/** 真の識別子を保持し、表示にはGitの場所と既存の表示名だけを使う。 */
type RepositoryLabelSource = {
  repositoryId: string;
  repositoryPath: string;
  label?: string;
};

/** 名前と親階層を分ける。チェックアウトの .git 自体は名前に含めない。 */
function repositoryParts(repositoryPath: string) {
  const parents = repositoryPath.split(/[\\/]+/u).filter(Boolean);
  if (parents.at(-1)?.toLowerCase() === ".git") parents.pop();
  const name = parents.pop()?.replace(/\.git$/iu, "") || repositoryPath;
  return { parents, name };
}

/** Git 共通ディレクトリから読みやすい名前を取り出す。 */
export function repositoryName(repositoryPath: string): string {
  return repositoryParts(repositoryPath).name;
}

/** 旧Windows方針で小文字化された表記を含め、同名なら区別できる親階層まで表示する。 */
export function repositoryDisplayLabels(
  repositories: readonly RepositoryLabelSource[],
): Map<string, string> {
  const entries = repositories.map(
    ({ repositoryId, repositoryPath, label }) => {
      const { parents, name } = repositoryParts(repositoryPath);
      return { repositoryId, parents, label: label ?? name };
    },
  );
  return new Map(
    entries.map(({ repositoryId, parents, label }) => {
      const peers = entries.filter(
        (other) =>
          other.repositoryId !== repositoryId &&
          other.label.toLowerCase() === label.toLowerCase(),
      );
      if (!peers.length) return [repositoryId, label];
      const suffixes = parents.map((_, i) => parents.slice(-(i + 1)).join("/"));
      const suffix =
        suffixes.find((candidate, i) =>
          peers.every(
            (other) =>
              other.parents
                .slice(-(i + 1))
                .join("/")
                .toLowerCase() !== candidate.toLowerCase(),
          ),
        ) ??
        // 大小文字でしか区別できない別登録では、保存した綴りで区別する。
        suffixes.find((candidate, i) =>
          peers.every(
            (other) =>
              other.label !== label ||
              other.parents.slice(-(i + 1)).join("/") !== candidate,
          ),
        ) ??
        suffixes.at(-1);
      return [repositoryId, suffix ? `${label} · ${suffix}` : label];
    }),
  );
}
