import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  client,
  type ClientApp,
  type ClientContext,
} from "@agentclientprotocol/sdk/unstable";
import {
  APPROVAL_REVIEW_DECIDE_TOOL,
  APPROVAL_REVIEW_HISTORY_OPERATIONS,
  APPROVAL_REVIEW_INSTRUCTIONS,
  APPROVAL_REVIEW_NATIVE_SERVER,
  type ApprovalReviewDecision,
  type ApprovalReviewerConversation,
  type ApprovalReviewMcpConnection,
  type ApprovalReviewMcpScope,
  type OpenApprovalReviewer,
} from "../approval-reviewer.js";
import { WITHMATE_MANAGED_MCP_TOKEN_HEADER } from "../managed-http-mcp.js";
import { acpRequestOptions } from "./antigravity-connection.js";
import { setAntigravityOption } from "./antigravity-models.js";
import { antigravityHookCommand } from "./antigravity-steer.js";

const nativeTools = [
  APPROVAL_REVIEW_DECIDE_TOOL,
  ...APPROVAL_REVIEW_HISTORY_OPERATIONS.map(
    (operation) => `session_${operation}`,
  ),
].map((operation) => `mcp_${APPROVAL_REVIEW_NATIVE_SERVER}_${operation}`);
const MAX_REVIEW_TOOLS = 200;

/** 許可リストの名前だけを保持し、リスト外の明示値を未指定とは区別する。 */
function reviewToolName(title: string): string | false {
  const name = title.replace(/^Run /, "");
  return nativeTools.includes(name) && name;
}

/** 許可照合に必要なメタデータ、または再承認できない終端を審査依頼ごとに保持する。 */
type ReviewTool = { name?: string | false; other?: boolean } | "terminal";

/** 許可された MCP ツール以外を native 側の実行前に止める。会話 ID の確認は別のファイルへ出す。 */
async function prepareReviewHooks(workspace: string): Promise<string> {
  const gate = path.join(workspace, "gate");
  const filename = path.join(workspace, "review-hook.cjs");
  const folder = path.join(workspace, ".agents");
  await mkdir(folder);
  await writeFile(
    filename,
    `
const { readFileSync, writeFileSync } = require("node:fs");
try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (input.hookEventName === "PreInvocation") {
    writeFileSync(${JSON.stringify(gate)}, JSON.stringify(input.conversationId));
    process.stdout.write("{}");
  } else {
    process.stdout.write(JSON.stringify({
      decision: ${JSON.stringify(nativeTools)}.includes(input.toolCall?.name) ? "allow" : "deny",
      reason: "Only bound WithMate history and review decisions are available in this review."
    }));
  }
} catch {
  process.stdout.write('{"decision":"deny"}');
}
`,
    { flag: "wx", encoding: "utf8" },
  );
  const hook = {
    type: "command",
    command: antigravityHookCommand(filename),
    timeout: 5,
  };
  await writeFile(
    path.join(folder, "hooks.json"),
    JSON.stringify({
      "withmate-approval-review": {
        PreInvocation: [hook],
        PreToolUse: [{ matcher: ".*", hooks: [hook] }],
      },
    }),
    { flag: "wx", encoding: "utf8" },
  );
  return gate;
}

/** Reviewer の既存起動依存から、同じ公式 ACP 接続・認証を使用する。 */
type ReviewRuntime = {
  /** レビュアー専用の管理下ACP接続を開く。 */
  open(
    cwd: string,
    app: ClientApp,
  ): Promise<{
    agent: ClientContext;
    /** 審査会話を閉じ、所有プロセスの停止を待つ。 */
    close(sessionId?: string): Promise<void>;
  }>;
  /** Nativeの本人契約が確認できない接続を拒否する。 */
  requirePersonalTier(meta: Record<string, unknown> | null | undefined): void;
  /** 現行Turnに紐づく審査専用MCPを発行する。 */
  openTools(scope: ApprovalReviewMcpScope): ApprovalReviewMcpConnection;
};

/** 元の Workspace には入らず、読み取り専用 MCP と構造化判定だけを持つ専用会話を開く。 */
export async function openAntigravityApprovalReviewer(
  { selection, signal }: Parameters<OpenApprovalReviewer>[0],
  runtime: ReviewRuntime,
): Promise<ApprovalReviewerConversation> {
  signal.throwIfAborted();
  const workspace = await mkdtemp(path.join(tmpdir(), "withmate-agy-review-"));
  let tools: ApprovalReviewMcpConnection | undefined;
  let native: Awaited<ReturnType<ReviewRuntime["open"]>> | undefined;
  let sessionId: string | undefined;
  let closing: Promise<void> | undefined;
  let pending:
    | {
        requestId: string;
        evidenceRead: boolean;
        tools: Map<string, ReviewTool>;
        untrackedTools: boolean;
        result?: ApprovalReviewDecision;
      }
    | undefined;
  /** Native と個別 MCP の終了を確認してから、自己所有の隔離領域だけを片付ける。 */
  const close = () =>
    (closing ??= (async () => {
      pending = undefined;
      signal.removeEventListener("abort", onAbort);
      tools?.close();
      try {
        await native?.close(sessionId);
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    })());
  /** 元の Turn を中断せず、審査側の接続だけを停止する。 */
  const onAbort = () => {
    void close().catch(() => undefined);
  };
  try {
    const gate = await prepareReviewHooks(workspace);
    signal.throwIfAborted();
    tools = runtime.openTools({
      /** 開始時と完了時が同じ審査である場合だけ、MCP が確認した本人入力を根拠に数える。 */
      captureUserEvidenceRead() {
        const review = pending;
        if (!review || signal.aborted) return undefined;
        return () => {
          if (pending === review && !signal.aborted) review.evidenceRead = true;
        };
      },
      /** 現在の審査依頼 ID と一致する分だけ、MCP の構造化引数で一度受け付ける。 */
      submit(requestId, decision) {
        if (
          signal.aborted ||
          pending?.requestId !== requestId ||
          pending.result ||
          (decision.decision !== "deny" && !pending.evidenceRead)
        )
          return false;
        pending.result = decision;
        return true;
      },
    });
    const app = client()
      .onNotification("session/update", ({ params }) => {
        const review = pending;
        const update = params.update;
        if (
          !review ||
          signal.aborted ||
          params.sessionId !== sessionId ||
          (update.sessionUpdate !== "tool_call" &&
            update.sessionUpdate !== "tool_call_update")
        )
          return;
        const { toolCallId } = update;
        const recorded = review.tools.get(toolCallId);
        if (recorded === "terminal") return;
        if (
          !recorded &&
          (review.tools.size >= MAX_REVIEW_TOOLS || toolCallId.length > 512)
        ) {
          // 通知を保持できなかった場合、未登録 ID を未通知と見なして許可しない。
          review.untrackedTools = true;
          return;
        }
        // 完全な承認要求でも、既に終端を観測した ID を新規操作として扱わない。
        if (update.status === "completed" || update.status === "failed") {
          review.tools.set(toolCallId, "terminal");
          return;
        }
        const previous =
          update.sessionUpdate === "tool_call_update" ? recorded : undefined;
        const tool = {
          name:
            update.title == null
              ? previous?.name
              : reviewToolName(update.title),
          other:
            update.kind == null ? previous?.other : update.kind === "other",
        };
        if (
          !previous ||
          previous.name !== tool.name ||
          previous.other !== tool.other
        )
          review.tools.set(toolCallId, tool);
      })
      .onRequest(
        "session/request_permission",
        async ({ params, signal: requestSignal }) => {
          const review = pending;
          const { toolCallId, title, kind } = params.toolCall;
          const known = review?.tools.get(toolCallId);
          const reported = known === "terminal" ? undefined : known;
          // ACP の先行通知は必須ではない。要求の欠けた項目だけ同じ審査・会話の通知から補う。
          const name = title == null ? reported?.name : reviewToolName(title);
          const other = kind == null ? reported?.other : kind === "other";
          const allowed =
            !signal.aborted &&
            !requestSignal.aborted &&
            review &&
            params.sessionId === sessionId &&
            known !== "terminal" &&
            name &&
            other === true &&
            (reported?.name === undefined || name === reported.name) &&
            (reported?.other === undefined || other === reported.other) &&
            (reported !== undefined || !review.untrackedTools) &&
            (await readFile(gate, { encoding: "utf8", signal }).catch(
              () => "",
            )) === JSON.stringify(sessionId) &&
            !signal.aborted &&
            !requestSignal.aborted &&
            pending === review &&
            review.tools.get(toolCallId) === known &&
            (reported !== undefined || !review.untrackedTools);
          const option = params.options.find(
            (item) => item.kind === (allowed ? "allow_once" : "reject_once"),
          );
          return {
            outcome: option
              ? { outcome: "selected", optionId: option.optionId }
              : { outcome: "cancelled" },
          };
        },
      );
    native = await runtime.open(workspace, app);
    signal.throwIfAborted();
    signal.addEventListener("abort", onAbort, { once: true });
    const setup = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const { agent } = native;
    const session = await agent.request(
      "session/new",
      {
        cwd: workspace,
        mcpServers: [
          {
            type: "http",
            name: APPROVAL_REVIEW_NATIVE_SERVER,
            url: tools.url,
            headers: [
              { name: WITHMATE_MANAGED_MCP_TOKEN_HEADER, value: tools.token },
            ],
          },
        ],
        _meta: {
          antigravity: {
            eagerMcpServers: true,
            systemPrompt: {
              append: `${APPROVAL_REVIEW_INSTRUCTIONS}

Use only the WithMate review tools. For an allow_once or ask_user decision, read the original user's saved message with session_get_message during this request and verify its speaker is the user, not an agent or an unknown source. Then call submit_decision with the exact requestId, decision and reason. A plain text decision is not accepted. Do not call any commands, workspace files, URLs, or mutation tools.`,
            },
          },
        },
      },
      acpRequestOptions(setup),
    );
    sessionId = session.sessionId;
    runtime.requirePersonalTier(session._meta);
    let config = await setAntigravityOption(
      agent,
      session,
      "model",
      selection.model,
      setup,
    );
    if (selection.reasoningEffort) {
      config = await setAntigravityOption(
        agent,
        config,
        "thought_level",
        selection.reasoningEffort,
        setup,
      );
    }
    await setAntigravityOption(agent, config, "mode", "plan", setup);
    const target = sessionId;
    return {
      close,
      /** 成功終端・native hook 到達・同じ依頼の結果が揃う場合だけアプリへ判定を渡す。 */
      async review(prompt) {
        signal.throwIfAborted();
        if (closing || pending)
          throw new Error("Approval reviewer is unavailable.");
        const review = {
          requestId: randomUUID(),
          evidenceRead: false,
          tools: new Map<string, ReviewTool>(),
          untrackedTools: false,
          result: undefined as ApprovalReviewDecision | undefined,
        };
        pending = review;
        try {
          // 過去の審査で成功した hook 到達は今回の証拠にしない。
          await rm(gate, { force: true });
          signal.throwIfAborted();
          const result = await agent.request(
            "session/prompt",
            {
              sessionId: target,
              prompt: [
                {
                  type: "text",
                  text: JSON.stringify({
                    requestId: review.requestId,
                    pendingReview: JSON.parse(prompt) as unknown,
                  }),
                },
              ],
            },
            acpRequestOptions(signal),
          );
          const owner = await readFile(gate, { encoding: "utf8", signal });
          signal.throwIfAborted();
          if (
            result.stopReason !== "end_turn" ||
            owner !== JSON.stringify(target) ||
            !review.result
          )
            throw new Error(
              "Antigravity did not confirm a structured review for this request.",
            );
          return review.result;
        } finally {
          if (pending === review) pending = undefined;
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
