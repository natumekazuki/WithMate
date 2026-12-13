import { isAbsolute, normalize, resolve } from "node:path";
import {
  OPERATING_POLICY_PROVIDERS,
  type SessionOperatingPolicyOperation,
  type SessionOperatingPolicyRequest,
  type WorktreeRepositoryRule,
} from "../../src-shared/session/session-operating-policy.js";
import type { ProviderQuotaTelemetry } from "../../src-shared/session/runtime-state.js";
import type { SessionOperationResult } from "../../src-shared/session/session-management-contract.js";
import type { AppSettingsStorage } from "../app/app-settings-storage.js";
import { gitUtf8, localPrGit } from "../local-pr/local-pr-git.js";
import { resolveGitRepository } from "../repository/git-repository.js";
import type { RepositoryOperationQueue } from "../repository/repository-operation-queue.js";
import { repositoryPathKey } from "../repository/repository-path.js";
import type { RepositoryStore } from "../repository/repository-storage.js";
import { SessionManagementError } from "./session-management-application.js";

/** 選定と Worktree 配置の保存方針を読む・更新するための、同期または非同期のストア境界。 */
type PolicyStore = {
  [
    K in
      | "getSelectionPolicy"
      | "setSelectionPolicy"
      | "getWorktreePolicy"
      | "setWorktreeRoot"
      | "setWorktreeRepository"
  ]: (
    ...args: Parameters<AppSettingsStorage[K]>
  ) =>
    | ReturnType<AppSettingsStorage[K]>
    | Promise<ReturnType<AppSettingsStorage[K]>>;
};
/** 入力違反を Session 管理 API の無変更のリクエストエラーとして伝える。 */
function invalid(message: string): never {
  throw new SessionManagementError("SESSION_INVALID_REQUEST", message);
}
/** この端末の絶対パスに限定し、Windows のドライブ相対パス等を拒否して正規化する。 */
function absolutePath(value: string): string {
  if (
    !isAbsolute(value) ||
    value.includes("\0") ||
    (process.platform === "win32" &&
      !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/iu.test(value))
  ) {
    invalid("An absolute filesystem path on this device is required.");
  }
  return normalize(value);
}
/** 区切りを揃えて安全な相対ディレクトリ名に限定する。空は明示時だけ許し、親参照・予約名等を拒否する。 */
function relativePath(value: string, allowEmpty = false): string {
  const path = value.replaceAll("\\", "/");
  if (allowEmpty && path === "") return path;
  if (
    isAbsolute(path) ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          /[\x00-\x1f]/u.test(part) ||
          (process.platform === "win32" &&
            (/[<>:"|?*]/u.test(part) ||
              /[. ]$/u.test(part) ||
              /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))),
      )
  ) {
    invalid(
      "Layout components must be safe relative directory names without traversal.",
    );
  }
  return path;
}
/** 分類と名前を検査し、既定の二つの置換項目を持つ安全な Worktree レイアウトを返す。 */
function normalizeRule(rule: WorktreeRepositoryRule): WorktreeRepositoryRule {
  const categoryPath = relativePath(rule.categoryPath, true);
  const repositoryName = relativePath(rule.repositoryName);
  if (repositoryName.includes("/"))
    invalid("repositoryName must be one directory name.");
  const layout = rule.layout.replaceAll("\\", "/");
  if (
    !layout.includes("{repository}") ||
    !layout.includes("{branch}") ||
    /[{}]/u.test(
      layout.replaceAll("{repository}", "").replaceAll("{branch}", ""),
    )
  ) {
    invalid(
      "layout must contain {repository} and {branch}, with no other placeholders.",
    );
  }
  relativePath(
    layout
      .replaceAll("{repository}", "repository")
      .replaceAll("{branch}", "branch"),
  );
  return { categoryPath, repositoryName, layout };
}
/** 公開 JSON スキーマで表せない非有限数値の枠だけを落とし、欠測を 0 等へ変換せずに公開応答へ投影する。 */
function projectPublicProviderQuotaTelemetry(
  telemetry: ProviderQuotaTelemetry | null,
): ProviderQuotaTelemetry | null {
  if (!telemetry) return null;
  const snapshots = telemetry.snapshots.filter(
    (snapshot) =>
      Number.isFinite(snapshot.entitlementRequests) &&
      Number.isFinite(snapshot.usedRequests) &&
      Number.isFinite(snapshot.remainingPercentage) &&
      Number.isFinite(snapshot.overage),
  );
  const rateLimits = telemetry.rateLimits
    ?.filter((entry) => Number.isFinite(entry.usedPercentage))
    .map((entry) => {
      if (
        entry.windowDurationMinutes !== undefined &&
        !Number.isFinite(entry.windowDurationMinutes)
      ) {
        const sanitized = { ...entry };
        delete sanitized.windowDurationMinutes;
        return sanitized;
      }
      return entry;
    });
  return {
    provider: telemetry.provider,
    updatedAt: telemetry.updatedAt,
    snapshots,
    ...(rateLimits !== undefined ? { rateLimits } : {}),
    ...(telemetry.status !== undefined ? { status: telemetry.status } : {}),
  };
}

/** 方針の案内と配置先の照会のみを行う。実行設定の選択や Git Worktree の作成は行わない。 */
export class SessionOperatingPolicyService {
  /** 保存方針のストアと、既に取得された利用枠を参照する依存を設定する。 */
  constructor(
    private readonly deps: {
      /** 現在のストアから選定・配置方針を読み書きする。 */
      getStore(): PolicyStore;
      /** PR と Worktree 配置が同じリポジトリIDを使う。 */
      getRepositoryStore(): RepositoryStore;
      repositoryOperations: RepositoryOperationQueue;
      /** 指定プロバイダーの現在の利用枠観測を返す。まだ得られていなければ null。 */
      getQuota(provider: string): ProviderQuotaTelemetry | null;
    },
  ) {}

  /** 方針の照会・更新と配置先の解決を行う。既存 Worktree があれば予定より優先し、解決処理では作成しない。 */
  async execute(
    operation: SessionOperatingPolicyOperation,
    body: unknown,
    actorWorkspace: string,
    assertCurrent: () => void,
  ): Promise<SessionOperationResult> {
    const store = this.deps.getStore();
    assertCurrent();
    switch (operation) {
      case "get_selection_policy":
        return { ok: true, policy: await store.getSelectionPolicy() };
      case "set_selection_policy":
        return {
          ok: true,
          policy: await store.setSelectionPolicy(
            (body as SessionOperatingPolicyRequest<"set_selection_policy">)
              .policy,
          ),
        };
      case "get_provider_quota": {
        const request =
          body as SessionOperatingPolicyRequest<"get_provider_quota">;
        return {
          ok: true,
          providers: (request.provider
            ? [request.provider]
            : OPERATING_POLICY_PROVIDERS
          ).map((provider) => ({
            provider,
            telemetry: projectPublicProviderQuotaTelemetry(
              this.deps.getQuota(provider),
            ),
          })),
        };
      }
      case "set_worktree_root": {
        const request =
          body as SessionOperatingPolicyRequest<"set_worktree_root">;
        return {
          ok: true,
          rootPath: await store.setWorktreeRoot(
            request.rootPath === null ? null : absolutePath(request.rootPath),
          ),
        };
      }
      case "get_worktree_policy":
      case "set_worktree_repository":
      case "resolve_worktree": {
        const request =
          body as SessionOperatingPolicyRequest<"resolve_worktree">;
        const workspacePath = absolutePath(
          request.workspacePath ?? actorWorkspace,
        );
        /** 待機後の再解決でも、同じ公開エラーで利用不能を返す。 */
        const resolveWorkspace = () =>
          resolveGitRepository(workspacePath, true).catch(() => {
            throw new SessionManagementError(
              "SESSION_WORKTREE_REPOSITORY_UNAVAILABLE",
              "workspacePath must identify an accessible Git repository on this device.",
            );
          });
        const repository = await resolveWorkspace();
        assertCurrent();
        if (operation === "set_worktree_repository") {
          const { rule } =
            body as SessionOperatingPolicyRequest<"set_worktree_repository">;
          const normalized = rule === null ? null : normalizeRule(rule);
          return this.deps.repositoryOperations.runForPath(
            repository.repositoryPath,
            async () => {
              assertCurrent();
              const live = await resolveWorkspace();
              if (
                repositoryPathKey(live.repositoryPath) !==
                repositoryPathKey(repository.repositoryPath)
              )
                throw new SessionManagementError(
                  "SESSION_WORKTREE_REPOSITORY_UNAVAILABLE",
                  "workspacePath no longer identifies the same Git repository.",
                );
              assertCurrent();
              return {
                ok: true,
                ...(await store.setWorktreeRepository(
                  live.repositoryPath,
                  normalized,
                )),
              };
            },
          );
        }
        const id =
          (
            await this.deps
              .getRepositoryStore()
              .findRepository(repository.repositoryPath)
          )?.repositoryId ?? null;
        assertCurrent();
        const policy = await store.getWorktreePolicy();
        const rule = id ? (policy.repositories[id] ?? null) : null;
        if (operation === "get_worktree_policy")
          return {
            ok: true,
            repositoryId: id,
            rootPath: policy.rootPath,
            rule,
          };
        // @{-1} などの省略記法は拒否する。呼び出し元が指定するのはブランチ名そのもの。
        if (request.branch.startsWith("-") || request.branch.includes("@{"))
          invalid("A literal branch name is required.");
        try {
          await localPrGit(repository.root, [
            "check-ref-format",
            "--branch",
            request.branch,
          ]);
        } catch {
          invalid("Invalid Git branch name.");
        }
        const override =
          request.destinationPath === undefined
            ? null
            : absolutePath(request.destinationPath);
        const worktrees = gitUtf8(
          await localPrGit(repository.root, [
            "worktree",
            "list",
            "--porcelain",
            "-z",
          ]),
        ).split("\0\0");
        assertCurrent();
        const existing = worktrees
          .map((record) => record.split("\0"))
          .find((fields) =>
            fields.includes(`branch refs/heads/${request.branch}`),
          )
          ?.find((field) => field.startsWith("worktree "))
          ?.slice("worktree ".length);
        const result = {
          ok: true as const,
          repositoryId: id,
          branch: request.branch,
        };
        if (existing)
          return {
            ...result,
            status: "existing",
            source: "git",
            destinationPath: normalize(existing),
            missing: [],
          };
        if (override)
          return {
            ...result,
            status: "planned",
            source: "override",
            destinationPath: override,
            missing: [],
          };
        const missing = [
          ...(policy.rootPath === null ? ["rootPath"] : []),
          ...(rule === null ? ["repositoryRule"] : []),
        ];
        if (!policy.rootPath || !rule)
          return {
            ...result,
            status: "unconfigured",
            source: null,
            destinationPath: null,
            missing,
          };
        const normalized = normalizeRule(rule);
        const branchPath = relativePath(request.branch);
        const layout = relativePath(
          normalized.layout.replace(/\{repository\}|\{branch\}/gu, (token) =>
            token === "{repository}" ? normalized.repositoryName : branchPath,
          ),
        );
        return {
          ...result,
          status: "planned",
          source: "policy",
          destinationPath: resolve(
            absolutePath(policy.rootPath),
            normalized.categoryPath,
            layout,
          ),
          missing: [],
        };
      }
    }
  }
}
