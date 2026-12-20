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
import {
  resolveGitRepository,
  type GitRepository,
} from "../repository/git-repository.js";
import type { RepositoryOperationQueue } from "../repository/repository-operation-queue.js";
import { repositoryPathKey } from "../repository/repository-path.js";
import type {
  RegisteredRepository,
  RepositorySelection,
  RepositoryStore,
} from "../repository/repository-storage.js";
import { RuntimeTurnInactiveError } from "../platform/agent-runtime/runtime-turn-admission.js";
import {
  StorageWorkerGenerationError,
  StorageWorkerRemoteError,
} from "../storage/storage-worker-client.js";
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

/** 解決できない Git を、台帳の有無とは独立した無変更の拒否にする。 */
async function resolveWorkspace(workspacePath: string, code: string) {
  const path = absolutePath(workspacePath);
  return resolveGitRepository(path, true).catch(() => {
    throw new SessionManagementError(
      code,
      "workspacePath must identify an accessible Git repository on this device.",
    );
  });
}

/** リンク先が変わった場合は、待ち合わせで取得したパスとは別の場所を操作しない。 */
async function verifyWorkspace(expected: GitRepository, code: string) {
  const live = await resolveWorkspace(expected.requestedWorkspacePath, code);
  if (
    repositoryPathKey(live.repositoryPath) !==
      repositoryPathKey(expected.repositoryPath) ||
    repositoryPathKey(live.root) !== repositoryPathKey(expected.root) ||
    repositoryPathKey(live.workspacePath) !==
      repositoryPathKey(expected.workspacePath)
  )
    throw new SessionManagementError(
      code,
      "workspacePath no longer identifies the same Git workspace.",
    );
  return live;
}

/** 書込み前の取得・照会や既知の拒否と、書込み後に応答を失った可能性を区別する。 */
async function accessRepositoryStorage<T>(
  phase: "prepare" | "write",
  access: () => Promise<T> | T,
): Promise<T> {
  try {
    return await access();
  } catch (error) {
    if (
      error instanceof RuntimeTurnInactiveError ||
      (error instanceof StorageWorkerRemoteError &&
        error.code === "RUNTIME_TURN_INACTIVE")
    )
      throw new SessionManagementError(
        "SESSION_BINDING_INVALID",
        "The initiating binding or Turn is no longer active.",
      );
    if (
      phase === "prepare" ||
      error instanceof StorageWorkerGenerationError ||
      (error instanceof StorageWorkerRemoteError && error.outcome !== "unknown")
    )
      throw new SessionManagementError(
        "SESSION_REPOSITORY_STORAGE_FAILED",
        "The repository change was not applied.",
      );
    throw new SessionManagementError(
      "SESSION_REPOSITORY_EFFECT_UNKNOWN",
      "The repository change could not be confirmed. Read the saved state before acting again.",
      "unknown",
    );
  }
}

/** 台帳上に存在しない固定 ID は、新規の登録先として扱わない。 */
function repositoryNotFound(): never {
  throw new SessionManagementError(
    "SESSION_REPOSITORY_NOT_FOUND",
    "The saved repository does not exist.",
  );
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
      /** 終了処理まで Git の場所を使用している CI があれば、同じ ID の移動を止める。 */
      usesRepositoryForCi?(repositoryId: string): boolean;
      /** UI が表示済みの場所・Git 状態を再取得する。 */
      onRepositoryMoved?(repositoryId: string): void;
      /** 指定プロバイダーの現在の利用枠観測を返す。まだ得られていなければ null。 */
      getQuota(provider: string): ProviderQuotaTelemetry | null;
    },
  ) {}

  /** 登録や配置先の照会では、移動や初回保存と同じパスの待ち合わせを使う。 */
  private async withWorkspace<T>(
    workspacePath: string,
    code: string,
    assertCurrent: () => void,
    operation: (live: GitRepository) => Promise<T>,
  ): Promise<T> {
    const selected = await resolveWorkspace(workspacePath, code);
    return this.deps.repositoryOperations.runForPath(
      selected.repositoryPath,
      async () => {
        assertCurrent();
        const live = await verifyWorkspace(selected, code);
        assertCurrent();
        return operation(live);
      },
    );
  }

  /** 配置方針は、Git が読めなくても保存済みの ID から変更・参照できる。 */
  private async withPolicyRepository<T>(
    request: { workspacePath?: string; repositoryId?: string },
    actorWorkspace: string,
    assertCurrent: () => void,
    forWrite: boolean,
    operation: (
      registry: RepositoryStore,
      target: RepositorySelection,
    ) => Promise<T>,
  ): Promise<T> {
    /** 配置方針の保存要求では、実行前に失敗したストアの取得・照会を不適用として扱う。 */
    const prepare = <R>(read: () => Promise<R> | R) =>
      forWrite ? accessRepositoryStorage("prepare", read) : read();
    const registry = await prepare(() => this.deps.getRepositoryStore());
    const { repositoryId } = request;
    if (repositoryId !== undefined)
      return this.deps.repositoryOperations.runForId(repositoryId, async () => {
        assertCurrent();
        if (!(await prepare(() => registry.readRepository(repositoryId))))
          repositoryNotFound();
        assertCurrent();
        return operation(registry, { repositoryId });
      });
    return this.withWorkspace(
      request.workspacePath ?? actorWorkspace,
      "SESSION_WORKTREE_REPOSITORY_UNAVAILABLE",
      assertCurrent,
      ({ repositoryPath }) => operation(registry, { repositoryPath }),
    );
  }

  /** 移動は Git に触らず、取得した元・先パスと固定 ID の中で台帳だけを書き換える。 */
  private async moveRepository(
    {
      repositoryId,
      workspacePath,
    }: SessionOperatingPolicyRequest<"repository_move">,
    assertCurrent: () => void,
  ): Promise<RegisteredRepository> {
    const registry = await accessRepositoryStorage("prepare", () =>
      this.deps.getRepositoryStore(),
    );
    const expected = await accessRepositoryStorage("prepare", () =>
      registry.readRepository(repositoryId),
    );
    if (!expected) repositoryNotFound();
    const selected = await resolveWorkspace(
      workspacePath,
      "SESSION_REPOSITORY_UNAVAILABLE",
    );
    return this.deps.repositoryOperations.runForPaths(
      expected.repositoryPath,
      selected.repositoryPath,
      () =>
        this.deps.repositoryOperations.runForId(repositoryId, async () => {
          assertCurrent();
          const current = await accessRepositoryStorage("prepare", () =>
            registry.readRepository(repositoryId),
          );
          if (current?.repositoryPath !== expected.repositoryPath)
            throw new SessionManagementError(
              "SESSION_REPOSITORY_CHANGED",
              "The saved location changed. Read the repository registration before acting again.",
            );
          const live = await verifyWorkspace(
            selected,
            "SESSION_REPOSITORY_CHANGED",
          );
          assertCurrent();
          if (this.deps.usesRepositoryForCi?.(repositoryId))
            throw new SessionManagementError(
              "SESSION_REPOSITORY_CI_ACTIVE",
              "This repository is in use by CI. Wait for it to finish or stop it before moving.",
            );
          if (current.repositoryPath === live.repositoryPath) return current;
          let result;
          try {
            result = await accessRepositoryStorage("write", () =>
              registry.moveRepository(current, live.repositoryPath),
            );
          } catch (error) {
            if (
              error instanceof SessionManagementError &&
              error.effect === "unknown"
            )
              this.notifyRepositoryMoved(repositoryId);
            throw error;
          }
          if (result.state === "conflict")
            throw new SessionManagementError(
              "SESSION_REPOSITORY_LOCATION_IN_USE",
              "The destination is already registered to a different repository.",
            );
          if (result.state !== "moved")
            throw new SessionManagementError(
              "SESSION_REPOSITORY_CHANGED",
              "The saved location changed. Read the repository registration before acting again.",
            );
          this.notifyRepositoryMoved(repositoryId);
          return result.repository;
        }),
    );
  }

  /** 応答を失っても移動した可能性があり、古い表示は読み直す。 */
  private notifyRepositoryMoved(repositoryId: string): void {
    try {
      this.deps.onRepositoryMoved?.(repositoryId);
    } catch (error) {
      console.warn("Repository relocation notification failed", error);
    }
  }

  /** 方針の照会・更新と配置先の解決を行う。既存 Worktree があれば予定より優先し、解決処理では作成しない。 */
  async execute(
    operation: SessionOperatingPolicyOperation,
    body: unknown,
    actorWorkspace: string,
    assertCurrent: () => void,
  ): Promise<SessionOperationResult> {
    assertCurrent();
    switch (operation) {
      case "get_selection_policy":
        return {
          ok: true,
          policy: await this.deps.getStore().getSelectionPolicy(),
        };
      case "set_selection_policy":
        return {
          ok: true,
          policy: await this.deps
            .getStore()
            .setSelectionPolicy(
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
          rootPath: await this.deps
            .getStore()
            .setWorktreeRoot(
              request.rootPath === null ? null : absolutePath(request.rootPath),
            ),
        };
      }
      case "get_worktree_policy":
      case "set_worktree_repository": {
        const request =
          body as SessionOperatingPolicyRequest<"set_worktree_repository">;
        return this.withPolicyRepository(
          request,
          actorWorkspace,
          assertCurrent,
          operation === "set_worktree_repository",
          async (registry, target) => {
            if (operation === "set_worktree_repository") {
              const rule =
                request.rule === null ? null : normalizeRule(request.rule);
              const store = await accessRepositoryStorage("prepare", () =>
                this.deps.getStore(),
              );
              assertCurrent();
              return {
                ok: true,
                ...(await accessRepositoryStorage("write", () =>
                  store.setWorktreeRepository(target, rule),
                )),
              };
            }
            const id =
              "repositoryId" in target
                ? target.repositoryId
                : ((await registry.findRepository(target.repositoryPath))
                    ?.repositoryId ?? null);
            const policy = await this.deps.getStore().getWorktreePolicy();
            assertCurrent();
            return {
              ok: true,
              repositoryId: id,
              rootPath: policy.rootPath,
              rule: id ? (policy.repositories[id] ?? null) : null,
            };
          },
        );
      }
      case "repository_register": {
        const request =
          body as SessionOperatingPolicyRequest<"repository_register">;
        const registry = await accessRepositoryStorage("prepare", () =>
          this.deps.getRepositoryStore(),
        );
        return this.withWorkspace(
          request.workspacePath ?? actorWorkspace,
          "SESSION_REPOSITORY_UNAVAILABLE",
          assertCurrent,
          async ({ repositoryPath }) => ({
            ok: true,
            ...(await accessRepositoryStorage("write", () =>
              registry.registerRepository(repositoryPath),
            )),
          }),
        );
      }
      case "repository_list": {
        const {
          query,
          offset = 0,
          limit = 50,
        } = body as SessionOperatingPolicyRequest<"repository_list">;
        const items = await this.deps
          .getRepositoryStore()
          .listRepositories(query, offset, limit + 1);
        assertCurrent();
        return {
          ok: true,
          items: items.slice(0, limit),
          nextOffset: items.length > limit ? offset + limit : null,
        };
      }
      case "repository_move":
        return {
          ok: true,
          ...(await this.moveRepository(
            body as SessionOperatingPolicyRequest<"repository_move">,
            assertCurrent,
          )),
        };
      case "resolve_worktree": {
        const request =
          body as SessionOperatingPolicyRequest<"resolve_worktree">;
        const registry = this.deps.getRepositoryStore();
        return this.withWorkspace(
          request.workspacePath ?? actorWorkspace,
          "SESSION_WORKTREE_REPOSITORY_UNAVAILABLE",
          assertCurrent,
          async (repository): Promise<SessionOperationResult> => {
            const id =
              (await registry.findRepository(repository.repositoryPath))
                ?.repositoryId ?? null;
            const policy = await this.deps.getStore().getWorktreePolicy();
            const rule = id ? (policy.repositories[id] ?? null) : null;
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
              normalized.layout.replace(
                /\{repository\}|\{branch\}/gu,
                (token) =>
                  token === "{repository}"
                    ? normalized.repositoryName
                    : branchPath,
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
          },
        );
      }
    }
  }
}
