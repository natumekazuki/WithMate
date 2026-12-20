import { z } from "zod";

/** 選定方針の契約経路および利用枠照会で指定できる Provider の識別子。 */
export const OPERATING_POLICY_PROVIDERS = [
  "codex",
  "copilot",
  "claude",
  "opencode",
  "antigravity",
] as const;
const provider = z.enum(OPERATING_POLICY_PROVIDERS);
const text = z.string().trim().min(1).max(20000);
const path = z.string().min(1).max(32768);
const workspace = { workspacePath: path.optional() };
const repositorySelector = z
  .strictObject({ ...workspace, repositoryId: path.optional() })
  .refine(
    ({ workspacePath, repositoryId }) =>
      workspacePath === undefined || repositoryId === undefined,
    { message: "Select either workspacePath or repositoryId." },
  );

/** 人が作成した指針であり、実行の既定値や Provider の認証情報ではない。配列の順序が優先順位を表す。 */
export const selectionPolicySchema = z
  .object({
    selectionCriteria: text.describe(
      "Task/output/judgment criteria for choosing Provider and Model; not a fixed Role mapping.",
    ),
    executionGuidelines: text.describe(
      "Depth, Speed, Approval and Sandbox guidelines; these never grant permissions. Check model speeds in get_catalog.",
    ),
    contractRoutes: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(300),
            provider,
            nativeProviderId: z.string().trim().min(1).max(300).optional(),
            modelId: z
              .string()
              .trim()
              .min(1)
              .max(500)
              .optional()
              .describe(
                "Native model ID; for OpenCode compare nativeProviderId/modelId against get_catalog.",
              ),
            conditions: text.describe(
              "Usage conditions, plan/billing evidence and limitations. No API keys or authentication data.",
            ),
          })
          .strict(),
      )
      .max(100)
      .describe(
        "Contract routes in preferred order. OpenCode nativeProviderId/modelId identify the actual route when specified.",
      ),
  })
  .strict();
/** 端末に保存する Provider・モデルの選定条件、実行時の指針、優先順付きの契約経路。 */
export type SelectionPolicy = z.infer<typeof selectionPolicySchema>;

/** リポジトリ固有の Worktree 配置設定。分類パスは空にでき、配置パターンはリポジトリ名とブランチ名を展開する。 */
export const worktreeRepositoryRuleSchema = z
  .object({
    categoryPath: z
      .string()
      .max(2000)
      .describe(
        "Relative classification path, e.g. Electron or .net/MAUI. Empty string explicitly means no classification directory.",
      ),
    repositoryName: z
      .string()
      .min(1)
      .max(255)
      .describe("One directory name for this repository."),
    layout: z
      .string()
      .min(1)
      .max(2000)
      .describe(
        "Relative layout below root/categoryPath, containing {repository} and {branch}, e.g. {repository}/{branch}. Branch slashes form nested directories.",
      ),
  })
  .strict();
/** Worktree の端末共通ルートの下に、このリポジトリをどう配置するかを表す規則。 */
export type WorktreeRepositoryRule = z.infer<
  typeof worktreeRepositoryRuleSchema
>;
/** 端末共通の Worktree ルートと、リポジトリごとの規則を別々に保存する。ルートの null は未設定を表す。 */
export const worktreePolicySchema = z
  .object({
    rootPath: path.nullable(),
    repositories: z.record(z.string(), worktreeRepositoryRuleSchema),
  })
  .strict();
/** 端末共通のルートとリポジトリ別の配置規則を持つ Worktree 方針の保存形式。 */
export type WorktreePolicy = z.infer<typeof worktreePolicySchema>;

/** 運用方針の読取・更新、利用枠照会、Worktree 配置先の解決に使う操作別の入力検証。 */
export const sessionOperatingPolicyRequestSchemas = {
  get_selection_policy: z.object({}).strict(),
  set_selection_policy: z
    .object({ policy: selectionPolicySchema.nullable() })
    .strict(),
  get_provider_quota: z.object({ provider: provider.optional() }).strict(),
  get_worktree_policy: repositorySelector,
  set_worktree_root: z.object({ rootPath: path.nullable() }).strict(),
  set_worktree_repository: repositorySelector.safeExtend({
    rule: worktreeRepositoryRuleSchema.nullable(),
  }),
  repository_register: z.strictObject(workspace),
  repository_list: z.strictObject({
    query: z.string().trim().min(1).max(500).optional(),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  repository_move: z.strictObject({ repositoryId: path, workspacePath: path }),
  resolve_worktree: z
    .object({
      ...workspace,
      branch: z.string().min(1).max(1000),
      destinationPath: path.optional(),
    })
    .strict(),
} as const;
/** 運用方針の入力契約に登録されている操作名。 */
export type SessionOperatingPolicyOperation =
  keyof typeof sessionOperatingPolicyRequestSchemas;
/** 指定した運用方針の操作に対応する検証済み入力型。 */
export type SessionOperatingPolicyRequest<
  K extends SessionOperatingPolicyOperation,
> = z.infer<(typeof sessionOperatingPolicyRequestSchemas)[K]>;
/** 自身に登録された要求スキーマだけを対象に、文字列を運用方針の操作名へ絞り込む。 */
export function isSessionOperatingPolicyOperation(
  operation: string,
): operation is SessionOperatingPolicyOperation {
  return Object.hasOwn(sessionOperatingPolicyRequestSchemas, operation);
}
/** 保存内容や Git を変更しない運用方針操作。配置先の解決は Worktree の作成を伴わない。 */
export const SESSION_OPERATING_POLICY_READS = [
  "get_selection_policy",
  "get_provider_quota",
  "get_worktree_policy",
  "resolve_worktree",
  "repository_list",
] as const;

const selectionResult = z
  .object({ ok: z.literal(true), policy: selectionPolicySchema.nullable() })
  .strict();
const repositoryResult = z
  .object({
    ok: z.literal(true),
    repositoryId: path.nullable(),
    rootPath: path.nullable(),
    rule: worktreeRepositoryRuleSchema.nullable(),
  })
  .strict();
const registeredRepository = z.strictObject({
  repositoryId: path,
  repositoryPath: path,
});
const registeredResult = registeredRepository.extend({ ok: z.literal(true) });
const quotaTelemetry = z
  .object({
    provider: z.string(),
    updatedAt: z.string().nullable(),
    snapshots: z.array(
      z
        .object({
          quotaKey: z.string(),
          entitlementRequests: z.number(),
          usedRequests: z.number(),
          remainingPercentage: z.number(),
          overage: z.number(),
          overageAllowedWithExhaustedQuota: z.boolean(),
          resetDate: z.string().optional(),
        })
        .strict(),
    ),
    rateLimits: z
      .array(
        z
          .object({
            quotaKey: z.string(),
            label: z.string().optional(),
            usedPercentage: z.number(),
            windowDurationMinutes: z.number().optional(),
            resetDate: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    status: z.enum(["loading", "ready", "error", "unsupported"]).optional(),
  })
  .strict();
/** 運用方針の操作別成功応答。未設定の方針、未観測の利用枠、既存と計画段階の配置先を区別する。 */
export const sessionOperatingPolicySuccessSchemas = {
  get_selection_policy: selectionResult,
  set_selection_policy: selectionResult,
  get_provider_quota: z
    .object({
      ok: z.literal(true),
      providers: z.array(
        z.object({ provider, telemetry: quotaTelemetry.nullable() }).strict(),
      ),
    })
    .strict(),
  get_worktree_policy: repositoryResult,
  set_worktree_root: z
    .object({ ok: z.literal(true), rootPath: path.nullable() })
    .strict(),
  set_worktree_repository: repositoryResult,
  repository_register: registeredResult,
  repository_list: z.strictObject({
    ok: z.literal(true),
    items: z.array(registeredRepository),
    nextOffset: z.number().int().nonnegative().nullable(),
  }),
  repository_move: registeredResult,
  resolve_worktree: z
    .object({
      ok: z.literal(true),
      repositoryId: path.nullable(),
      branch: z.string(),
      status: z.enum(["existing", "planned", "unconfigured"]),
      source: z.enum(["git", "policy", "override"]).nullable(),
      destinationPath: path.nullable(),
      missing: z.array(z.enum(["rootPath", "repositoryRule"])),
    })
    .strict(),
} as const;

/** MCP と CLI の利用者に、実行設定の選び直しや Worktree 作成の前に照会する項目と照会結果の限界を伝える。 */
export const SESSION_OPERATING_POLICY_READ_NOTICE =
  "Before creating children or reselecting settings, read get_selection_policy and destination get_catalog; check get_provider_quota as needed. Policy grants no authority. Session Provider is fixed. Before Git Worktree creation use resolve_worktree, never Session/Crew Folders.";

/** 公開ツールの操作別説明。永続設定の更新に必要な明示依頼や、未観測の利用枠・未設定の配置方針の扱いを示す。 */
export const SESSION_OPERATING_POLICY_DESCRIPTIONS: Record<
  SessionOperatingPolicyOperation,
  string
> = {
  get_selection_policy:
    "Read device selection guidelines and ordered routes (null if unset); verify choices in get_catalog.",
  set_selection_policy:
    "Only on explicit user request for persistent change: replace device policy or clear with policy:null. No credentials. Does not change Session settings, permissions or external rules.",
  get_provider_quota:
    "Cached usage for one or all Providers. Check status, updatedAt, snapshots and rateLimits. Error/loading may be stale; missing data means unknown, not free or unlimited.",
  get_worktree_policy:
    "Read device root and repo layout by workspacePath (default: own Workspace) or fixed repositoryId (shared across linked Worktrees, null if unregistered).",
  set_worktree_root:
    "Only on explicit user request: persist absolute root or clear with rootPath:null. No directory or repo rule changes.",
  set_worktree_repository:
    "Only on explicit user request: replace layout rule across linked Worktrees or clear with rule:null. Use repositoryId or workspacePath (default: own). No root or file changes.",
  repository_register:
    "Only on explicit user request: register workspacePath (default: own Workspace) or return existing ID. No Git or permission changes.",
  repository_list:
    "Search registered paths or IDs, including unavailable ones. Page via nextOffset.",
  repository_move:
    "Only on explicit user request: repoint repositoryId to workspacePath, not another registration. No file move. If unsure, check repository_list first.",
  resolve_worktree:
    "Check literal branch: existing Git Worktree wins, else planned via policy or one-off absolute destinationPath, else unconfigured. No creation or reservation; verify path, base and authority.",
};
