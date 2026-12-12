import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rmdir,
} from "node:fs/promises";
import path from "node:path";
import type {
  LocalPrMergeAvailability,
  LocalPrVersion,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { RuntimeTurnInactiveError } from "../platform/agent-runtime/runtime-turn-admission.js";
import {
  resolveGitRepository,
  type GitRepository,
} from "../repository/git-repository.js";
import { repositoryPathKey } from "../repository/repository-path.js";
import { observeCheckoutChanges } from "./local-pr-merge-read.js";
import {
  gitLine,
  gitObjectId,
  gitUtf8,
  LocalPrError,
  localPrEmptyGitConfigEnv,
  localPrGit,
  readLocalPrBranch,
  runLocalPrGit,
  verifyLocalPrCommit,
} from "./local-pr-git.js";

const operationPaths = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  "BISECT_START",
  "index.lock",
];
const statusArgs = [
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=no",
  "--ignore-submodules=dirty",
];

/** 登録済み worktree が同じリポジトリに所属していることを確かめる。 */
async function validateCheckout(
  repository: GitRepository,
  location: string,
): Promise<string> {
  let checkout: GitRepository;
  try {
    checkout = await resolveGitRepository(location);
  } catch {
    // 一覧にあるチェックアウトが存在しないか使えない場合も、呼び出し元の worktree で代用しない。
    throw new LocalPrError(
      "WORKTREE_UNAVAILABLE",
      "Git could not open the target checkout.",
    );
  }
  // 古い worktree の情報によって、マージ先が別のリポジトリや親ディレクトリに変わってはならない。
  if (
    repositoryPathKey(checkout.repositoryPath) !==
      repositoryPathKey(repository.repositoryPath) ||
    checkout.root !== checkout.workspacePath
  ) {
    throw new LocalPrError(
      "WORKTREE_UNAVAILABLE",
      "The target checkout no longer belongs to this repository.",
    );
  }
  return checkout.root;
}

/** 対象 ref の既存チェックアウトを探す。rebase や bisect で一時的に HEAD が外れる場合も確認する。 */
async function targetWorktree(
  repository: GitRepository,
  branch: string,
): Promise<string | null> {
  const listing = gitUtf8(
    await localPrGit(repository.root, [
      "worktree",
      "list",
      "--porcelain",
      "-z",
    ]),
  );
  const records = listing
    .split("\0\0")
    .map((record) => record.split("\0"))
    .filter(
      (fields) => fields[0].startsWith("worktree ") && !fields.includes("bare"),
    );
  const attached = records.filter((fields) =>
    fields.includes(`branch ${branch}`),
  );
  if (attached.length > 1) {
    throw new LocalPrError(
      "WORKTREE_BUSY",
      "The target branch is checked out in multiple worktrees.",
    );
  }
  if (attached.length)
    return validateCheckout(repository, attached[0][0].slice(9));

  // Git は rebase/bisect が使っているブランチの新規チェックアウトも拒否する。
  for (const fields of records) {
    if (
      !fields.includes("detached") ||
      fields.some((field) => field.startsWith("prunable "))
    )
      continue;
    const root = await validateCheckout(repository, fields[0].slice(9));
    const gitDir = gitLine(
      await localPrGit(root, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]),
    );
    for (const marker of [
      "rebase-merge/head-name",
      "rebase-apply/head-name",
      "BISECT_START",
    ]) {
      const text = await readFile(path.join(gitDir, marker)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      if (
        text &&
        gitLine(text) ===
          (marker === "BISECT_START"
            ? branch.slice("refs/heads/".length)
            : branch)
      )
        return root;
    }
  }
  return null;
}

/** 進行中の Git 操作には手を加えず、現在の操作を読み取る。 */
async function currentOperation(gitDir: string): Promise<string | null> {
  for (const name of operationPaths) {
    try {
      await lstat(path.join(gitDir, name));
    } catch (error) {
      // 状態ファイルが存在しないのは正常だが、メタデータにアクセスできない場合は別。
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    return name;
  }
  return null;
}

/** マージを止めた同じ理由を、操作結果とレビュー欄で使う。 */
class MergeBlocked extends LocalPrError {
  /** 表示では短い状態名と、分かっている場合だけ worktree を返す。 */
  constructor(
    readonly state: LocalPrMergeAvailability["state"],
    code: string,
    message: string,
    readonly worktreePath?: string,
  ) {
    super(code, message);
  }
}

/** 別の版として承認し直すべきマージ先の変更を検出する。 */
async function requireTargetCommit(
  root: string,
  branch: string,
  old: string,
): Promise<void> {
  if ((await readLocalPrBranch(root, branch)) !== old)
    throw new MergeBlocked(
      "target-changed",
      "TARGET_CHANGED",
      "The approved target moved. Submit and approve a new version.",
    );
}

/** 表示と実行で同じ対象、コミット、進行中の Git 操作を確認する。変更の検査だけ呼び出し元が選ぶ。 */
async function checkMerge(
  repository: GitRepository,
  branch: string,
  version: LocalPrVersion,
  changes: (
    root: string,
    gitDir: string,
    old: string,
  ) => Promise<"clean" | "dirty" | "unavailable">,
  expectedRoot?: string,
): Promise<string | null> {
  const old = gitObjectId(version.targetCommit);
  const source = gitObjectId(version.headCommit);
  await requireTargetCommit(repository.root, branch, old);
  const root = await targetWorktree(repository, branch);
  if (expectedRoot && root !== expectedRoot)
    throw new LocalPrError(
      "GIT_REF_CHANGED",
      "Git did not check out the approved target branch.",
    );
  if (root) {
    const gitDir = gitLine(
      await localPrGit(root, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]),
    );
    const operation = await currentOperation(gitDir);
    const conflicts = (await localPrGit(root, ["ls-files", "--unmerged", "-z"]))
      .length;
    if (conflicts || operation)
      throw new MergeBlocked(
        conflicts
          ? "conflict"
          : operation === "MERGE_HEAD"
            ? "merge-in-progress"
            : "operation-in-progress",
        "WORKTREE_BUSY",
        `Finish the Git operation in ${root} before merging this PR.`,
        root,
      );
    const flags = gitUtf8(await localPrGit(root, ["ls-files", "-v", "-z"]))
      .split("\0")
      .filter(Boolean);
    if (flags.some((entry) => !entry.startsWith("H ")))
      throw new MergeBlocked(
        "unsupported-index",
        "UNSUPPORTED_WORKTREE",
        "The target index has sparse or ignored entries.",
        root,
      );
    await requireCheckout(root, branch, old);
    const changed = await changes(root, gitDir, old);
    if (changed === "dirty")
      throw new MergeBlocked(
        "dirty",
        "WORKTREE_DIRTY",
        "Commit or move work in the target checkout, then retry the merge.",
        root,
      );
    if (changed === "unavailable")
      throw new MergeBlocked(
        "unavailable",
        "WORKTREE_UNAVAILABLE",
        "Git could not verify the target checkout.",
        root,
      );
  }
  await verifyLocalPrCommit(repository.root, source);
  const included = await runLocalPrGit(repository.root, [
    "merge-base",
    "--is-ancestor",
    source,
    old,
  ]);
  if (included.code === 0)
    throw new MergeBlocked(
      "already-included",
      "ALREADY_UP_TO_DATE",
      "The target already contains the submitted commit. No merge commit was created.",
    );
  if (included.code !== 1)
    throw new LocalPrError(
      "GIT_FAILED",
      "Git could not check the submitted commit.",
    );
  return root;
}

/** 表示中は外部プログラムを起動せず、Git 状態を取得できなければマージ可能にしない。 */
export async function readLocalPrMergeAvailability(
  root: string,
  branch: string,
  version: LocalPrVersion,
): Promise<LocalPrMergeAvailability> {
  try {
    await checkMerge(
      {
        root,
        repositoryPath: root,
        workspacePath: root,
        requestedWorkspacePath: root,
      },
      branch,
      version,
      observeCheckoutChanges,
    );
    return { state: "ready" };
  } catch (error) {
    if (error instanceof MergeBlocked)
      return {
        state: error.state,
        ...(error.worktreePath ? { worktreePath: error.worktreePath } : {}),
      };
    if (error instanceof LocalPrError) {
      if (error.code === "GIT_REF_CHANGED") return { state: "target-changed" };
      if (
        error.code === "WORKTREE_UNAVAILABLE" ||
        error.code === "WORKTREE_BUSY"
      )
        return { state: "worktree-unavailable" };
    }
    return { state: "unavailable" };
  }
}

/** 実際の HEAD と、マージ先を直接指す ref を個別に確認する。 */
async function checkoutState(root: string, branch: string) {
  const [symbolic, head, target] = await Promise.all([
    runLocalPrGit(root, ["symbolic-ref", "--quiet", "HEAD"]),
    localPrGit(root, ["rev-parse", "--verify", "HEAD^{commit}"]),
    readLocalPrBranch(root, branch),
  ]);
  if (symbolic.code > 1)
    throw new LocalPrError(
      "GIT_FAILED",
      symbolic.stderr || "Git could not read the checkout branch.",
    );
  return {
    branch: symbolic.code === 0 ? gitLine(symbolic.stdout) : null,
    head: gitObjectId(gitLine(head)),
    target,
  };
}

/** Git マージを始める直前に、HEAD の枝と承認済みのコミットを再照合する。 */
async function requireCheckout(
  root: string,
  branch: string,
  old: string,
): Promise<void> {
  const before = await checkoutState(root, branch);
  if (
    before.branch !== branch ||
    before.head !== old ||
    before.target !== old
  ) {
    throw new LocalPrError(
      "GIT_REF_CHANGED",
      "The target branch or its checkout changed. Refresh the PR before retrying.",
    );
  }
}

/** 想定どおりのマージを確認するか、Git の状態を変更せず観測結果を報告する。 */
async function mergeOutcome(
  root: string,
  branch: string,
  old: string,
  source: string,
  result: Awaited<ReturnType<typeof runLocalPrGit>> | undefined,
  reason: string,
): Promise<string> {
  let state: Awaited<ReturnType<typeof checkoutState>>;
  let merging: boolean;
  try {
    state = await checkoutState(root, branch);
    const mergeHead = await runLocalPrGit(root, [
      "rev-parse",
      "--verify",
      "--quiet",
      "MERGE_HEAD",
    ]);
    if (mergeHead.code > 1) throw new Error("Git could not read MERGE_HEAD.");
    merging = mergeHead.code === 0;
  } catch {
    // 起動後にコマンドが失敗しても、Git が何も変更しなかったとは限らない。
    throw new LocalPrError(
      "MERGE_EFFECT_UNKNOWN",
      `${reason} Git state could not be verified in ${root}.`,
      "unknown",
    );
  }

  const sameTarget = state.branch === branch && state.head === state.target;
  const unchanged = sameTarget && state.head === old;
  const manual = merging
    ? ` Git left a merge in progress in ${root}.`
    : ` Inspect ${root} before retrying.`;
  if (result?.code === 1 && unchanged && merging) {
    // コミットが失敗しただけでも MERGE_HEAD は残り得るため、未マージのエントリを確認する。
    const unmerged = await runLocalPrGit(root, [
      "ls-files",
      "--unmerged",
      "-z",
    ]).catch(() => null);
    if (unmerged?.code === 0 && unmerged.stdout.length) {
      throw new LocalPrError(
        "MERGE_CONFLICT",
        `Git reported merge conflicts.${manual}`,
        "unknown",
      );
    }
  }
  const status =
    sameTarget && !merging
      ? await localPrGit(root, statusArgs).catch(() => null)
      : null;
  const clean = status?.length === 0;
  if (result?.code === 0 && clean) {
    if (unchanged) {
      // Git の出力文言に依存せず、変更がなかったことを確認する。
      const included = await runLocalPrGit(root, [
        "merge-base",
        "--is-ancestor",
        source,
        old,
      ]).catch(() => null);
      if (included?.code === 0) {
        throw new LocalPrError(
          "ALREADY_UP_TO_DATE",
          "The target already contains the submitted commit. No merge commit was created.",
        );
      }
    } else {
      const parents = await runLocalPrGit(root, [
        "rev-list",
        "--parents",
        "-n",
        "1",
        state.head,
      ]).catch(() => null);
      if (
        parents?.code === 0 &&
        gitLine(parents.stdout) === `${state.head} ${old} ${source}`
      )
        return state.head;
    }
  }
  if (result && result.code !== 0 && unchanged && clean) {
    throw new LocalPrError("GIT_FAILED", reason);
  }
  const target =
    state.target === null
      ? `${branch} is missing.`
      : `${branch} points to ${state.target}.`;
  const checkout = sameTarget
    ? ""
    : ` Worktree HEAD is ${state.branch ?? "detached"} at ${state.head}.`;
  throw new LocalPrError(
    "MERGE_EFFECT_UNKNOWN",
    `${reason} ${target}${checkout}${manual}`,
    "unknown",
  );
}

/** 固定したマージ元を、承認済みのマージ先に Git でマージする。 */
export async function mergeLocalPr(
  repository: GitRepository,
  branch: string,
  version: LocalPrVersion,
  worktreeDirectory: string,
  guard: () => void,
): Promise<string> {
  const old = gitObjectId(version.targetCommit);
  const source = gitObjectId(version.headCommit);
  let inspectionRan = false;
  let created: string | undefined;
  /** 承認済みのマージ要求を実行するときだけ、Git の clean フィルターを許す。 */
  const nativeStatus = async (root: string) => {
    guard();
    inspectionRan = true;
    return (await localPrGit(root, statusArgs)).length ? "dirty" : "clean";
  };
  try {
    let root = await checkMerge(repository, branch, version, nativeStatus);
    if (!root) {
      guard();
      await mkdir(worktreeDirectory, { recursive: true });
      created = await mkdtemp(path.join(worktreeDirectory, "merge-"));
      await requireTargetCommit(repository.root, branch, old);
      guard();
      inspectionRan = true;
      await localPrGit(repository.root, [
        "-c",
        "submodule.recurse=false",
        "-c",
        "core.sparseCheckout=false",
        "worktree",
        "add",
        "--",
        created,
        branch.slice("refs/heads/".length),
      ]);
      root = await realpath(created);
      await checkMerge(repository, branch, version, nativeStatus, root);
    }
    const merged = await mergeCheckedOutVersion(
      root,
      branch,
      old,
      source,
      guard,
    );
    if (created) {
      // フィルターや別の Git プロセスが作業を残した場合は取り外さない。
      try {
        if (!(await localPrGit(root, ["ls-files", "--others", "-z"])).length) {
          await localPrGit(repository.root, ["worktree", "remove", "--", root]);
        }
      } catch {
        // マージは確認済みなので、作業ツリーを取り外せなくても結果は変わらない。
      }
    }
    return merged;
  } catch (error) {
    if (created) await rmdir(created).catch(() => {});
    if (!inspectionRan) throw error;
    // Git の status や merge が設定済みプログラムを実行した後で、操作を拒否する場合がある。
    if (error instanceof LocalPrError && error.effect === "unknown")
      throw error;
    const code =
      error instanceof LocalPrError
        ? error.code
        : error instanceof RuntimeTurnInactiveError
          ? "RUNTIME_TURN_INACTIVE"
          : "MERGE_EFFECT_UNKNOWN";
    const message =
      error instanceof LocalPrError || error instanceof RuntimeTurnInactiveError
        ? error.message
        : "Git could not complete the merge checks.";
    throw new LocalPrError(
      code,
      `${message} Inspect the checkout${created ? ` in ${created}` : ""} for effects of configured Git programs.`,
      "unknown",
    );
  }
}

/** 承認済みチェックアウトの検査と Git の実行は、いずれもそのチェックアウトのフィルター設定を使う。 */
async function mergeCheckedOutVersion(
  root: string,
  branch: string,
  old: string,
  source: string,
  guard: () => void,
): Promise<string> {
  // Git の通常のマージは実際のチェックアウトを使う。この最終照合は、プロセスの起動や、
  // 別の Git プロセスやエディターによる変更に対してアトミックではない。
  await verifyLocalPrCommit(root, source);
  await requireCheckout(root, branch, old);
  guard();
  let result: Awaited<ReturnType<typeof runLocalPrGit>> | undefined;
  let reason: string;
  try {
    // Git 2.49 でマージコミットを作るマージは、同じパスにある既存の無視対象ファイルを上書きする場合がある。
    // この実行経路では、--no-overwrite-ignore を指定しても保護は保証されない。
    result = await runLocalPrGit(root, [
      "-c",
      "submodule.recurse=false",
      // Git は -s の指定があっても branch.mergeOptions を追加する。--config-env ならブランチ名に '=' がある場合も扱える。
      `--config-env=branch.${branch.slice("refs/heads/".length)}.mergeOptions=${localPrEmptyGitConfigEnv}`,
      "merge",
      "-s",
      "ort",
      "--no-ff",
      "--no-squash",
      "--commit",
      "--no-edit",
      "--no-autostash",
      "--no-gpg-sign",
      "--no-stat",
      "--no-overwrite-ignore",
      "--",
      source,
    ]);
    reason =
      result.code === 0
        ? "Git did not confirm the expected merge."
        : result.stderr ||
          result.stdout.toString("utf8").trimEnd() ||
          `Git merge exited with code ${result.code}.`;
  } catch (error) {
    // プロセスの中断と負の終了ステータスでは、副作用について保証できることが異なる。
    reason =
      error instanceof Error ? error.message : "Git merge did not complete.";
  }
  return mergeOutcome(root, branch, old, source, result, reason);
}
