import { isAbsolute, parse } from "node:path";
import { physicalFs } from "../files/physical-fs.js";
import {
  gitLine,
  LocalPrError,
  localPrGit,
  runLocalPrGit,
} from "../local-pr/local-pr-git.js";
import { repositoryPathKey } from "./repository-path.js";

const { realpath } = physicalFs;

/** Git操作に使う場所。永続ストアのリポジトリIDとは区別する。 */
export type GitRepository = {
  repositoryPath: string;
  root: string;
  workspacePath: string;
  requestedWorkspacePath: string;
};

/** Worktree と bare リポジトリで共通する Git 管理ディレクトリの実体を読む。 */
async function commonDirectory(root: string): Promise<string> {
  return realpath(
    gitLine(
      await localPrGit(root, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]),
    ),
  );
}

/** Worktree の中のパス、または明示指定された Git 共通ディレクトリを解決する。 */
export async function resolveGitRepository(
  workspacePath: string,
  allowGitDirectory = false,
): Promise<GitRepository> {
  if (
    !isAbsolute(workspacePath) ||
    (process.platform === "win32" && parse(workspacePath).root.length <= 1)
  )
    throw new LocalPrError(
      "PR_REPOSITORY_UNAVAILABLE",
      "Select an absolute local Git repository path.",
    );
  const workspace = await realpath(workspacePath);
  const top = await runLocalPrGit(workspace, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 && allowGitDirectory) {
    const root = await resolveSavedGitDirectory(workspace);
    return {
      repositoryPath: root,
      root,
      workspacePath: workspace,
      requestedWorkspacePath: workspacePath,
    };
  }
  if (top.code !== 0)
    throw new LocalPrError(
      "PR_REPOSITORY_UNAVAILABLE",
      "The workspace is not an accessible Git worktree.",
    );
  const root = await realpath(gitLine(top.stdout));
  return {
    repositoryPath: await commonDirectory(root),
    root,
    workspacePath: workspace,
    requestedWorkspacePath: workspacePath,
  };
}

/** 登録場所が別ディレクトリへのリンクなどに置き換わっても、暗黙に追従しない。 */
export async function resolveSavedGitDirectory(
  repositoryPath: string,
): Promise<string> {
  try {
    const root = await realpath(repositoryPath);
    const key = repositoryPathKey(repositoryPath);
    if (
      repositoryPathKey(root) === key &&
      repositoryPathKey(await commonDirectory(root)) === key
    )
      return root;
  } catch {
    // 保存済みの履歴は、Git の利用可否とは切り離して扱う。
  }
  throw new LocalPrError(
    "PR_REPOSITORY_UNAVAILABLE",
    "The saved Git repository is no longer available at its recorded location.",
  );
}
