import {
  RequestError,
  client,
  PROTOCOL_VERSION,
  type ClientApp,
  type ClientContext,
  type InitializeResponse,
  type McpServer,
  type NewSessionRequest,
} from "@agentclientprotocol/sdk/unstable";
import { z } from "zod";
import type {
  ApprovalReviewMcpConnection,
  ApprovalReviewMcpScope,
  OpenApprovalReviewer,
} from "../approval-reviewer.js";
import { buildManagedHttpMcpServers } from "../managed-http-mcp.js";
import { getProviderAppSettings } from "../../../src-shared/settings/provider-settings-state.js";
import { usesWithMateAutoReview } from "../../../src-shared/session/session-execution-options.js";
import { composeProviderPrompt } from "../provider-prompt.js";
import {
  ProviderModelSetupError,
  ProviderSteerNotSentError,
  ProviderTurnError,
  resolveRunWorkspacePath,
  type GetProviderQuotaTelemetryInput,
  type ListProviderModelsInput,
  type ProviderTurnAdapter,
  type RunSessionTurnInput,
  type RunSessionTurnProgressHandler,
} from "../provider-runtime.js";
import {
  acpRequestOptions,
  AntigravityConnection,
  antigravityEnvironment,
  resolveAntigravityExecutable,
} from "./antigravity-connection.js";
import {
  discoverAntigravityModels,
  setAntigravityOption,
} from "./antigravity-models.js";
import {
  AntigravityTurn,
  antigravityPromptBlocks,
} from "./antigravity-turn.js";
import { AntigravitySteer } from "./antigravity-steer.js";
import { readAntigravityQuota } from "./antigravity-quota.js";
import { openAntigravityApprovalReviewer } from "./antigravity-approval-reviewer.js";

const antigravityCapabilities = z.object({
  systemPrompt: z.object({ append: z.literal(true) }),
});
const personalTier = z.object({
  tier: z.object({ id: z.string().regex(/^g1-[\w-]+-tier$/) }),
});

/** 実行時に必要な SDK 接続と、所有範囲の開始・停止を指定する。 */
type AntigravityConnectionHandle = Pick<
  AntigravityConnection,
  "acp" | "ready" | "close"
>;

/** ACP クライアントの表示名と、接続境界だけを差し替える。 */
type AntigravityAdapterOptions = {
  appVersion?: string;
  resolveExecutable?: typeof resolveAntigravityExecutable;
  connect?: (
    ...args: ConstructorParameters<typeof AntigravityConnection>
  ) => AntigravityConnectionHandle;
};

/** 共通の managed MCP 投影を ACP の HTTP 型に変換し、設定や argv へ書き出さない。 */
function antigravityMcpServers(input: RunSessionTurnInput): McpServer[] {
  return Object.entries(
    buildManagedHttpMcpServers(input.agentRuntimeBinding) ?? {},
  ).map(([name, server]) => ({
    type: "http",
    name,
    url: server.url,
    headers: Object.entries(server.headers).map(([name, value]) => ({
      name,
      value,
    })),
  }));
}

/** 個人契約を確認できない native セッションでは一覧や prompt を他の課金経路に渡さない。 */
function requirePersonalTier(
  meta: Record<string, unknown> | null | undefined,
): void {
  if (!personalTier.safeParse(meta?.antigravity).success) {
    // 認証の切替や認証値の探索は行わず、CLI 自身のログインへ案内する。
    throw RequestError.authRequired({
      message:
        "Sign in to Antigravity CLI with a supported personal Google AI plan.",
    });
  }
}

/** 公式 agy の ACP セッションを Turn 単位で開き、保存済みの会話 ID と現行の実行設定を使う。 */
export class AntigravityAdapter implements ProviderTurnAdapter {
  private readonly active = new Map<
    string,
    {
      controller: AbortController;
      completion: Promise<unknown>;
      turn: AntigravityTurn;
    }
  >();

  /** クライアント名は WithMate 自身のものを使い、他クライアントを名乗らない。 */
  constructor(private readonly options: AntigravityAdapterOptions = {}) {}

  /** Main／Auxiliary と共通の入力・システム本文を組み立てる。 */
  composePrompt(input: RunSessionTurnInput) {
    return composeProviderPrompt(input);
  }

  /** 一覧取得は使用中の会話を開かず、実行や管理用 MCP の認可も付けない。 */
  async listModels(input: ListProviderModelsInput) {
    const timeout = AbortSignal.timeout(18_000);
    const signal = input.signal
      ? AbortSignal.any([timeout, input.signal])
      : timeout;
    let connection: AntigravityConnectionHandle | undefined;
    let sessionId: string | undefined;
    try {
      ({ connection } = await this.open(input.workspacePath, signal));
      const { agent } = connection.acp;
      const session = await agent.request(
        "session/new",
        { cwd: input.workspacePath, mcpServers: [] },
        acpRequestOptions(signal),
      );
      sessionId = session.sessionId;
      requirePersonalTier(session._meta);
      return await discoverAntigravityModels(agent, session, signal);
    } catch (error) {
      // モデル探索に native 認証が要る。認証エラーを空一覧で隠さない。
      if (error instanceof RequestError && error.code === -32000) {
        throw new ProviderModelSetupError(
          "Antigravity sign-in required. Run agy acp --login with your personal Google account.",
        );
      }
      throw error;
    } finally {
      if (connection) await this.close(connection, sessionId);
    }
  }

  /** 会話用 ACP を使わず、公式 CLI のネイティブな残量照会だけを実行する。 */
  async getProviderQuotaTelemetry({
    appSettings,
    signal,
  }: GetProviderQuotaTelemetryInput) {
    if (!getProviderAppSettings(appSettings, "antigravity").enabled)
      return null;
    const exe = await (
      this.options.resolveExecutable ?? resolveAntigravityExecutable
    )();
    return readAntigravityQuota(exe, signal);
  }

  /** 本人ログイン、同じ公式接続、専用の読み取り認可で審査会話を開く。 */
  openApprovalReviewer(
    input: Parameters<OpenApprovalReviewer>[0],
    openTools: (scope: ApprovalReviewMcpScope) => ApprovalReviewMcpConnection,
  ) {
    return openAntigravityApprovalReviewer(input, {
      requirePersonalTier,
      openTools,
      /** 既存の接続の起動・停止を使うが、通常実行の環境と tool 認可は渡さない。 */
      open: async (cwd, app) => {
        const setup = AbortSignal.any([
          input.signal,
          AbortSignal.timeout(20_000),
        ]);
        const { connection, capabilities } = await this.open(
          cwd,
          setup,
          undefined,
          undefined,
          app,
        );
        if (
          !capabilities.mcpCapabilities?.http ||
          !antigravityCapabilities.safeParse(capabilities._meta?.antigravity)
            .success
        ) {
          await this.close(connection);
          throw new Error(
            "Antigravity did not advertise the required review capabilities.",
          );
        }
        return {
          agent: connection.acp.agent,
          /** 元の通常実行ではなく、この管理対象の審査接続だけを閉じる。 */
          close: (id) => this.close(connection, id),
        };
      },
    });
  }

  /** 同じ WithMate Session が native Turn／cleanup の間に再入しないようにする。 */
  async runSessionTurn(
    input: RunSessionTurnInput,
    onProgress?: RunSessionTurnProgressHandler,
  ) {
    const key = input.session.id;
    if (this.active.has(key)) {
      // 取消後も所有プロセスの終了までは保存済み thread を開かない。
      throw new Error("Antigravity Session is still running or terminating.");
    }
    const controller = new AbortController();
    /** 共通 runtime の取り消しを、この接続にだけ伝える。 */
    const abort = () => controller.abort();
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) abort();
    const turn = new AntigravityTurn(input, controller, onProgress);
    const completion = this.execute(input, turn);
    this.active.set(key, { controller, completion, turn });
    try {
      return await completion;
    } finally {
      input.signal?.removeEventListener("abort", abort);
      this.active.delete(key);
    }
  }

  /** 新しい ACP prompt を送らず、指定実行が所有する hook の受付だけを使う。 */
  async steerSessionTurn(
    input: Parameters<NonNullable<ProviderTurnAdapter["steerSessionTurn"]>>[0],
  ): Promise<{ turnId: string }> {
    const steer = this.active.get(input.sessionId)?.turn.steer;
    if (!steer)
      throw new ProviderSteerNotSentError(
        "The selected Antigravity turn no longer accepts input.",
      );
    return steer.send(
      input.expectedTurnId,
      input.userMessage,
      input.attachments,
    );
  }

  /** 指定 Session の自分が起動した接続を止める。native の履歴は消さない。 */
  async invalidateSessionThread(sessionId: string): Promise<void> {
    const running = this.active.get(sessionId);
    running?.controller.abort();
    await Promise.allSettled(running ? [running.completion] : []);
  }

  /** このアダプターが所有する全接続の停止を待つ。 */
  async invalidateAllSessionThreads(): Promise<void> {
    await Promise.all(
      Array.from(this.active.keys(), (id) => this.invalidateSessionThread(id)),
    );
  }

  /** 最新の binding・system をセッション開始時に渡し、検証済みの native 設定で一度だけ送信する。 */
  private async execute(input: RunSessionTurnInput, turn: AntigravityTurn) {
    const cwd = resolveRunWorkspacePath(input);
    const setup = AbortSignal.any([turn.signal, AbortSignal.timeout(20_000)]);
    let connection: AntigravityConnectionHandle | undefined;
    let sessionId: string | undefined;
    let dispatched = false;
    try {
      const prompt = this.composePrompt(input);
      const steer = await AntigravitySteer.create(
        turn.signal,
        () => turn.publish(),
        usesWithMateAutoReview(
          "antigravity",
          input.executionOptions,
          input.appSettings.withMateAutoReview,
        ),
      );
      turn.attachSteer(steer);
      const opened = await this.open(cwd, setup, input, turn);
      connection = opened.connection;
      const { agent } = connection.acp;
      const { capabilities } = opened;
      const mcpServers = antigravityMcpServers(input);
      if (mcpServers.length && !capabilities.mcpCapabilities?.http) {
        // 管理機能を切り落として実行を継続しない。
        throw new Error("Antigravity does not advertise HTTP MCP support.");
      }
      if (
        !antigravityCapabilities.safeParse(capabilities._meta?.antigravity)
          .success
      ) {
        // 指示を user input 側へ移す互換経路は持たない。
        throw new Error(
          "Antigravity does not advertise system prompt append support. Update agy.",
        );
      }
      if (!capabilities.sessionCapabilities?.additionalDirectories) {
        throw new Error(
          "Antigravity does not advertise additional workspace directories.",
        );
      }
      const request: NewSessionRequest = {
        cwd,
        additionalDirectories: [
          ...prompt.additionalDirectories,
          steer.workspace,
        ],
        mcpServers,
        _meta: {
          antigravity: {
            systemPrompt: {
              append: mcpServers.length
                ? `${prompt.systemBodyText}\n\nIn Antigravity's managed WithMate MCP, a dotted operation described in WithMate docs, such as session.pr_get or glossary.search, appears with an underscore (session_pr_get or glossary_search). Use the available native MCP declaration for that operation; the authority and input contract are unchanged.`
                : prompt.systemBodyText,
            },
            eagerMcpServers: true,
          },
        },
      };
      const savedId = input.session.threadId;
      if (savedId && !capabilities.sessionCapabilities?.resume) {
        // 明示的な新規作成がなければ過去の履歴を失わない。
        throw new Error(
          "Antigravity does not advertise session resume support.",
        );
      }
      const session = savedId
        ? await agent.request(
            "session/resume",
            { ...request, sessionId: savedId },
            acpRequestOptions(setup),
          )
        : await agent.request("session/new", request, acpRequestOptions(setup));
      const returnedId = "sessionId" in session ? session.sessionId : savedId;
      if (
        typeof returnedId !== "string" ||
        !returnedId ||
        (savedId && savedId !== returnedId)
      ) {
        // ACP v1 resume は ID を返さない場合があるが、返った ID の不一致は拒否する。
        throw new Error("Antigravity returned an unexpected Session identity.");
      }
      sessionId = returnedId;
      requirePersonalTier(session._meta);
      turn.setSession(sessionId);

      // 指定モデルを適用してから、そのモデル自身の Depth と承認モードを解決する。
      const { model, reasoningEffort, approvalMode } = input.executionOptions;
      let config = await setAntigravityOption(
        agent,
        { ...session, sessionId },
        "model",
        model,
        setup,
      );
      if (reasoningEffort) {
        config = await setAntigravityOption(
          agent,
          config,
          "thought_level",
          reasoningEffort,
          setup,
        );
      }
      await setAntigravityOption(
        agent,
        config,
        "mode",
        approvalMode === "safety-focused" ? "plan" : "default",
        setup,
      );
      const blocks = await antigravityPromptBlocks(
        input,
        prompt,
        capabilities.promptCapabilities?.image === true,
        setup,
      );
      turn.signal.throwIfAborted();
      turn.start(cwd, prompt.additionalDirectories);
      steer.target(sessionId, capabilities.promptCapabilities?.image === true);
      dispatched = true;
      const response = await agent.request(
        "session/prompt",
        { sessionId, prompt: blocks },
        acpRequestOptions(turn.signal),
      );
      turn.acceptTerminal(response);
      await turn.stop();
      turn.signal.throwIfAborted();
      const result = turn.result();
      if (response.stopReason !== "end_turn") {
        const canceled = response.stopReason === "cancelled";
        // 制限・拒否・取消で途切れた本文を成功扱いしない。
        throw new ProviderTurnError(
          `Antigravity stopped: ${response.stopReason}.`,
          result,
          canceled,
        );
      }
      // 拒否を返した操作が失敗し、本文も届かなければ、正常終端だけで成功としない。
      if (!result.assistantText.trim() && turn.hasFailedRejectedTool) {
        throw new ProviderTurnError(
          "Antigravity ended without an assistant response after a tool permission was denied.",
          result,
          false,
        );
      }
      return result;
    } catch (error) {
      // 接続の EOF は正常終了の証拠にしない。すでに取得した本文と thread は返す。
      if (error instanceof ProviderTurnError) throw error;
      const message =
        error instanceof RequestError && error.code === -32000
          ? "Antigravity sign-in required. Run agy acp --login with your personal Google account."
          : turn.errorMessage(error);
      throw new ProviderTurnError(
        message,
        turn.result(),
        turn.canceled,
        turn.canceled
          ? "canceled"
          : error instanceof RequestError && error.code === -32000
            ? "auth"
            : connection
              ? "unknown"
              : "provider_unavailable",
      );
    } finally {
      await turn.stop().catch(() => undefined);
      if (connection && sessionId && dispatched && turn.signal.aborted) {
        // リクエスト待機の取消とは別に native Session へ停止を通知する。
        void connection.acp.agent
          .notify("session/cancel", { sessionId })
          .catch(() => undefined);
      }
      try {
        if (connection) await this.close(connection, sessionId);
      } finally {
        // 受付終了後の一時領域の回収失敗で、正常結果や部分結果を失わない。
        await turn.steer?.dispose().catch(() => {
          console.warn(
            "[antigravity] Could not clean up the Turn input workspace.",
          );
        });
      }
    }
  }

  /** 起動には native CLI だけを使う。探索は一覧専用接続で初期化する。 */
  private async open(
    cwd: string,
    signal: AbortSignal,
    input?: RunSessionTurnInput,
    turn?: AntigravityTurn,
    appOverride?: ClientApp,
  ) {
    signal.throwIfAborted();
    const exe = await (
      this.options.resolveExecutable ?? resolveAntigravityExecutable
    )();
    signal.throwIfAborted();
    const app =
      appOverride ??
      turn?.client() ??
      client().onRequest("session/request_permission", () => ({
        outcome: { outcome: "cancelled" },
      }));
    const env = {
      ...antigravityEnvironment(input?.agentRuntimeBinding),
      ...turn?.steer?.environment,
    };
    const sandboxEnabled =
      input?.executionOptions.providerSandboxMode !== "danger-full-access";
    const connection =
      this.options.connect?.(exe, cwd, env, app, undefined, sandboxEnabled) ??
      new AntigravityConnection(exe, cwd, env, app, undefined, sandboxEnabled);
    try {
      // 初回の要求にも SDK の中断条件を通し、起動途中の CLI が固まっても後片付けへ進む。
      const [capabilities] = await Promise.all([
        this.initialize(connection.acp.agent, signal, Boolean(turn)),
        connection.ready,
      ]);
      return { connection, capabilities };
    } catch (error) {
      await connection.close();
      throw error;
    }
  }

  /** WithMate が実装する protocol version を合わせる。認証要求を受けても独自にログインは開始しない。 */
  private async initialize(
    agent: ClientContext,
    signal: AbortSignal,
    turns: boolean,
  ): Promise<NonNullable<InitializeResponse["agentCapabilities"]>> {
    const initialized = await agent.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: turns
          ? { plan: {}, elicitation: { form: {}, url: {} } }
          : {},
        clientInfo: {
          name: "withmate",
          title: "WithMate",
          version: this.options.appVersion ?? "0.0.0",
        },
      },
      acpRequestOptions(signal),
    );
    if (initialized.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(
        "The installed Antigravity CLI does not support WithMate's ACP version.",
      );
    }
    return initialized.agentCapabilities ?? {};
  }

  /** 会話を削除せずに閉じ、セッション終了が未対応・失敗でも所有プロセスを解放する。 */
  private async close(
    connection: AntigravityConnectionHandle,
    sessionId?: string,
  ): Promise<void> {
    try {
      if (sessionId) {
        // 再開する会話は close だけを使い、delete や暗黙の置換をしない。
        await connection.acp.agent.request(
          "session/close",
          { sessionId },
          acpRequestOptions(AbortSignal.timeout(1_500)),
        );
      }
    } catch {
      // 通信切断後も OS が所有するこの接続のプロセスは残り得る。
    } finally {
      await connection.close();
    }
  }
}
