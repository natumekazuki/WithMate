import assert from "node:assert/strict";
import { it } from "node:test";
import path from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type {
  OpenCodeClient,
  OpenCodeEvent,
  SessionInfo,
  SessionMessageInfo,
  SessionPromptInput,
  SessionTransferData,
  FormInfo1,
} from "@opencode/client";
import type { OpenCodeTransportOptions } from "../../src-electron/providers/opencode/opencode-transport.js";
import {
  OpenCodeAdapter,
  buildOpenCodePermissions,
} from "../../src-electron/providers/opencode/opencode-adapter.js";
import { resolveOpenCodeModelRef } from "../../src-electron/providers/opencode/opencode-model.js";
import { buildOpenCodeElicitation } from "../../src-electron/providers/opencode/opencode-interactions.js";
import {
  ProviderTurnError,
  type ApprovalDecisionSource,
  type RunSessionTurnInput,
} from "../../src-electron/providers/provider-runtime.js";
import { SessionApprovalService } from "../../src-electron/session/session-approval-service.js";
import {
  ApprovalReviewInputFence,
  WithMateApprovalReviewTurn,
} from "../../src-electron/session/withmate-approval-review.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

/** 新規起動と再開を比較できるよう、同じモデル・作業領域からターン入力を作る。 */
function input(threadId = ""): RunSessionTurnInput {
  const session = {
    ...buildNewSession({
      provider: "opencode",
      taskTitle: "test",
      workspaceLabel: "test",
      workspacePath: process.cwd(),
      branch: "main",
      characterId: "character",
      character: "Character",
      characterIconPath: "",
      characterThemeColors: { main: "#112233", sub: "#445566" },
      approvalMode: "on-request",
      model: "opencode-go/glm-5.3",
      reasoningEffort: "high",
      customAgentName: "",
    }),
    id: crypto.randomUUID(),
    threadId,
  };
  return {
    session,
    executionOptions: captureSessionExecutionOptions(session),
    runtimeOwner: {
      kind: "main",
      id: session.id,
      incarnationId: "incarnation",
    },
    providerCatalog: {
      id: "opencode",
      label: "OpenCode",
      defaultModelId: "opencode-go/glm-5.3",
      defaultReasoningEffort: "high",
      models: [
        {
          id: "opencode-go/glm-5.3",
          label: "GLM",
          reasoningEfforts: ["low", "high", "max"],
        },
      ],
    },
    userMessage: "hello",
    appSettings: createDefaultAppSettings(),
    attachments: [],
  };
}

/** ネイティブのイベントと同じ包みで、テスト用の型・データ・識別子を渡す。 */
function event(
  type: string,
  data: unknown,
  id = crypto.randomUUID(),
): OpenCodeEvent {
  return { id, created: 1, type, data } as OpenCodeEvent;
}

/** 実プロセスの代わりにSDK応答とイベント列を組み合わせ、切断・対話・終了待ちを差し込めるようにする。 */
function fixture(
  turn: RunSessionTurnInput,
  options: {
    disconnect?: boolean;
    unknownInbox?: "synthetic" | "owner-id" | "incarnation";
    pendingInbox?: boolean;
    cleanupPending?: boolean;
    interactions?: boolean;
    permissionAction?: string;
    permissionBurst?: () => AsyncIterable<OpenCodeEvent>;
    form?: FormInfo1;
    replyEvent?: "matching" | "different";
    lateInteraction?: "permission" | "form";
    holdSnapshot?: () => Promise<void>;
    diffUnavailable?: boolean;
    diffStarted?: () => void;
  } = {},
) {
  const calls: string[] = [];
  let prompt: SessionPromptInput | undefined;
  let pending = Boolean(options.pendingInbox || options.unknownInbox);
  let permissionDone!: () => void;
  let formDone!: () => void;
  const permissionReply = new Promise<void>((resolve) => {
    permissionDone = resolve;
  });
  const formReply = new Promise<void>((resolve) => {
    formDone = resolve;
  });
  const formDispatched = Promise.withResolvers<unknown>();
  const mcpRegistrations: Array<{
    server: string;
    location?: { directory?: string };
    config: unknown;
  }> = [];
  const root: SessionInfo = {
    id: "root",
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    location: {
      directory: turn.executionWorkspacePath ?? turn.session.workspacePath,
    },
    metadata: { withmateOwner: { schema: 1, ...turn.runtimeOwner } },
  };
  /** 配信した入力を含む降順の履歴を返し、最終結果をスナップショットから復元できるようにする。 */
  const messages = (): SessionMessageInfo[] => [
    { id: "idle", type: "idle", outcome: "succeeded", time: { created: 4 } },
    {
      id: "assistant",
      type: "assistant",
      time: { created: 3 },
      agent: "build",
      model: { providerID: "opencode-go", id: "glm-5.3" },
      content: [{ type: "text", text: "final" }],
      tokens: {
        input: 10,
        output: 5,
        reasoning: 0,
        cache: { read: 2, write: 0 },
      },
    },
    {
      id: prompt!.id!,
      type: "user",
      text: prompt!.text,
      metadata: prompt!.metadata,
      time: { created: 2 },
    },
  ];
  const client = {
    model: {
      /** 候補のローカルIDと上流のモデルIDが異なるカタログを返す。 */ list: async () => ({
        data: [
          {
            id: "glm-5.3",
            modelID: "upstream-glm",
            providerID: "opencode-go",
            enabled: true,
            variants: [{ id: "high" }],
            capabilities: { input: ["text"], output: ["text"], tools: true },
            limit: { context: 1000 },
          },
        ],
      }),
    },
    session: {
      /** 起動時に受け取ったネイティブの作業場所を保持する。 */ create: async ({
        location,
      }: {
        location: { directory: string };
      }) => {
        calls.push("create");
        root.location = location;
        return root;
      },
      /** 子IDの照会だけに親を持つ会話を返し、親子のイベント帰属を区別する。 */ get: async ({
        sessionID,
      }: {
        sessionID: string;
      }) =>
        sessionID === "child"
          ? { ...root, id: "child", parentID: "root" }
          : root,
      /** 外部モデルの切替を行わず、切替依存を満たす。 */ switchModel:
        async () => {},
      /** 共通のフィクスチャでは保存済み会話の設定変更を行わない。 */ update:
        async () => {},
      inbox: {
        /** 未配送の旧項目を、その所有者と種別を切り替えられる形で返す。 */ list: async () =>
          pending
            ? [
                {
                  id: "old",
                  type:
                    options.unknownInbox === "synthetic" ? "synthetic" : "user",
                  payload: {
                    metadata: {
                      withmateOwner: {
                        schema: 1,
                        ...turn.runtimeOwner,
                        ...(options.unknownInbox === "owner-id"
                          ? { id: "other-session" }
                          : {}),
                        ...(options.unknownInbox === "incarnation"
                          ? { incarnationId: "other-incarnation" }
                          : {}),
                      },
                      withmateRequestID: "old",
                    },
                  },
                },
              ]
            : [],
        /** 旧入力の取消を記録し、次の照会で消えるようにする。 */ cancel:
          async () => {
            calls.push("cancel-inbox");
            pending = false;
          },
      },
      /** ネイティブへ渡した送信内容を保持し、当該入力の受付を返す。 */
      prompt: async (value: SessionPromptInput) => {
        calls.push("prompt");
        prompt = value;
        return {
          id: value.id,
          sessionID: "root",
          type: "user",
          payload: { text: value.text },
          delivery: "queue",
        };
      },
      /** 中断を要求したことを呼出履歴に残す。 */ interrupt: async () => {
        calls.push("interrupt");
      },
      /** 現在のルート入力そのものだけを差分対象とする。 */
      diff: async ({
        sessionID,
        from,
      }: {
        sessionID: string;
        from?: string;
      }) => {
        assert.equal(sessionID, "root");
        assert.ok(prompt?.id);
        assert.equal(from, prompt.id);
        calls.push("diff");
        options.diffStarted?.();
        if (options.diffUnavailable)
          throw new Error("synthetic diff unavailable");
        return [
          {
            file: "changed.txt",
            patch: "@@ -4,1 +4,1 @@\n-before\n+after\n",
            additions: 1,
            deletions: 1,
            status: "modified" as const,
          },
          {
            file: "../owned-by-other-turn.txt",
            patch: "@@ -1 +1 @@\n-private\n+secret\n",
            additions: 1,
            deletions: 1,
            status: "modified" as const,
          },
        ];
      },
      form: {
        /** フォームへ送った回答を記録し、早着イベントのケースではRPC応答を保留する。 */ reply:
          async (
            { answer }: { answer: unknown },
            requestOptions?: { signal?: AbortSignal },
          ) => {
            calls.push(`form:${JSON.stringify(answer)}`);
            if (options.replyEvent) {
              formDispatched.resolve(answer);
              await new Promise<void>((_resolve, reject) =>
                requestOptions?.signal?.addEventListener(
                  "abort",
                  () => reject(new Error("request aborted")),
                  { once: true },
                ),
              );
            } else formDone();
          },
        /** フォームの取消を記録して、イベント列を再開する。 */ cancel:
          async () => {
            calls.push("form:cancel");
            formDone();
          },
      },
    },
    message: {
      /** 最終履歴の取得を観測し、必要なケースだけ履歴返却前に待機する。 */ list: async () => {
        calls.push("snapshot");
        await options.holdSnapshot?.();
        return { data: messages(), cursor: {} };
      },
    },
    mcp: {
      /** 作業場所やターン固有トークンを検査できるようMCP登録を保持する。 */ add: async (
        registration: (typeof mcpRegistrations)[number],
      ) => {
        mcpRegistrations.push(registration);
      },
      /** 登録済みの管理サーバーを接続済みとして返す。 */ list: async () => ({
        data: mcpRegistrations.map((entry) => ({
          name: entry.server,
          status: { status: "connected" },
        })),
      }),
    },
    permission: {
      /** ネイティブへの承認応答を記録し、次の対話に進むため待機を解除する。 */ reply:
        async ({ decision }: { decision: string }) => {
          calls.push(`permission:${decision}`);
          permissionDone();
        },
    },
    event: {
      /** ターン開始からルート会話の終了までの合成イベントストリームを返す。 */ subscribe:
        () => ({
          /** 入力配信、子会話、本文、ルート終端を決まった順序で通知し、必要に応じて途中で切断する。 */ async *[Symbol.asyncIterator]() {
            const snapshots = calls.filter(
              (call) => call === "snapshot",
            ).length;
            calls.push("connected");
            yield event("server.connected", {});
            assert.ok(
              prompt,
              "event connection must be established before prompt admission",
            );
            yield event("session.inbox.delivered", {
              sessionID: "root",
              inboxID: prompt.id,
            });
            if (options.permissionBurst) yield* options.permissionBurst();
            if (options.interactions) {
              yield event("permission.asked", {
                id: "permission",
                sessionID: "child",
                action: options.permissionAction ?? "bash",
                resources: ["echo test"],
              });
              await permissionReply;
              yield event("form.created", {
                form: {
                  id: "form",
                  sessionID: "child",
                  title: "Choose",
                  fields: [
                    {
                      key: "answer",
                      type: "string",
                      options: [{ value: "yes", label: "Yes" }],
                    },
                  ],
                },
              });
              await formReply;
            }
            if (options.lateInteraction === "permission")
              yield event("permission.asked", {
                id: "permission",
                sessionID: "child",
                action: "bash",
                resources: ["echo test"],
              });
            if (options.form) {
              yield event("form.created", { form: options.form });
              if (options.replyEvent) {
                const answer = await formDispatched.promise;
                yield event("form.replied", {
                  id: options.form.id,
                  sessionID: options.form.sessionID,
                  answer:
                    options.replyEvent === "matching"
                      ? answer
                      : { different: "answer" },
                });
              } else await formReply;
            }
            if (options.lateInteraction === "form")
              yield event("form.created", {
                form: {
                  id: "form",
                  sessionID: "child",
                  title: "Choose",
                  fields: [
                    {
                      key: "answer",
                      type: "string",
                      options: [{ value: "yes", label: "Yes" }],
                    },
                  ],
                },
              });
            yield event("session.text.delta", {
              sessionID: "root",
              assistantMessageID: "assistant",
              ordinal: 0,
              delta: "partial",
            });
            if (options.disconnect) return;
            yield event("session.execution.succeeded", { sessionID: "child" });
            assert.equal(
              calls.filter((call) => call === "snapshot").length,
              snapshots,
              "child completion is not root completion",
            );
            yield event("session.text.ended", {
              sessionID: "root",
              assistantMessageID: "assistant",
              ordinal: 0,
              text: "full",
            });
            yield event("session.execution.succeeded", { sessionID: "root" });
          },
        }),
    },
  } as unknown as OpenCodeClient;
  let release!: () => void;
  const closed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const adapter = new OpenCodeAdapter({
    executable: path.join(process.cwd(), "unused.exe"),
    /** テストで組み立てたクライアントを使い、外部プロセスを起動しない。 */ createTransport:
      () => ({
        /** AdapterにネイティブSDKと同じ窓口のスタブを渡す。 */ start:
          async () => client,
        /** 終了要求を記録し、指定時は実際の終了通知より先にタイムアウトさせる。 */ close:
          async () => {
            calls.push("close");
            if (options.cleanupPending) throw new Error("cleanup timeout");
            release();
          },
        /** トランスポートの実終了を、終了要求とは別の待機結果として公開する。 */ whenClosed:
          () => closed,
      }),
  });
  return {
    adapter,
    client,
    calls,
    /** 実際にネイティブ側へ渡した最新の入力を返す。 */ getPrompt: () => prompt,
    mcpRegistrations,
    release,
  };
}

// @test-value v2
// kind = "contract"
// claim = "OpenCodeの後着と別IDの解決は先頭審査を失効させず、実要求を仲介で別々に判定して同じnative IDへFIFOで返す。ask_userだけを手動公開する"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#一件の判定と手動承認; docs/design/provider-adapter.md#current-runtime (OpenCodeAdapterのnative承認)" }
// fault = "別IDでAを失効させる、取消済みBを審査・応答する、別IDへ結果を適用する、または審査例外を手動へ回す"
// observable = "審査役へ渡るnative ID・read対象列、公開・通知とsource、native replyのID・会話・decision列"
// observation_boundary = "consumer"
// scope = "OpenCodeAdapter、WithMate仲介と承認キューの接続（native通信と審査先を合成）"
// lifecycle = "permanent"
// distinction = "共通FIFOのtestを通っても、OpenCode独自の全要求共通revisionでAを誤って失効できる"
// risk_tags = ["authorization"]
// @end-test-value
/** 要求が重なっても個別のread判定を同じネイティブIDに返し、手動承認は指定された一件だけ公開する。 */
it(
  "OpenCode read decisions from the broker reach only their native request",
  { timeout: 3000 },
  async () => {
    const turn = input();
    const started = Promise.withResolvers<void>();
    const arrivals = Promise.withResolvers<void>();
    const lastReply = Promise.withResolvers<void>();
    const reviewed: Array<[string, string, string[]]> = [];
    const replies: Array<[string, string, string]> = [];
    const sources: Array<[string, ApprovalDecisionSource]> = [];
    const published: string[] = [];
    const notified: string[] = [];
    const manual = Promise.withResolvers<string>();
    const owner = new AbortController();
    turn.signal = owner.signal;
    let state: LiveSessionRunState = {
      sessionId: turn.session.id,
      threadId: "",
      assistantText: "",
      steps: [],
      backgroundTasks: [],
      usage: null,
      errorMessage: "",
      approvalRequest: null,
      elicitationRequest: null,
    };
    const approval = new SessionApprovalService({
      /** 有効な承認要求が切り替わったときだけ、公開された要約を記録する。 */
      updateLiveSessionRun(_id, update) {
        const next = update(state);
        if (
          next.approvalRequest &&
          next.approvalRequest !== state.approvalRequest
        )
          published.push(next.approvalRequest.summary);
        return (state = next);
      },
      /** 通知された要求を記録し、テスト側からその手動承認を解決できるようにする。 */
      notifyApproval(_id, requestId) {
        notified.push(state.approvalRequest!.summary);
        manual.resolve(requestId);
      },
    });
    const reviewer = new WithMateApprovalReviewTurn({
      turnId: "source-turn",
      source: {
        kind: "main",
        sessionId: turn.session.id,
        incarnationId: "incarnation",
      },
      workspacePath: turn.session.workspacePath,
      signal: owner.signal,
      inputs: new ApprovalReviewInputFence(),
      /** 審査側のポリシー自体は失効しない条件で、要求ごとの扱いを検証する。 */ policyCurrent:
        () => true,
      /** ネイティブ要求IDごとに結果を変える審査窓口を開く。 */
      open: async () => ({
        /** この審査スタブには終了時に解放すべき外部リソースがない。 */
        close() {},
        /** 受け取った操作ID・対象を記録し、先頭要求だけ後続到着までは審査を保留する。 */
        async review(prompt) {
          const { pendingOperation } = JSON.parse(prompt);
          const { id, action, resources } = pendingOperation.operation;
          reviewed.push([id, action, resources]);
          if (id === "a") {
            started.resolve();
            await arrivals.promise;
            return { decision: "allow_once", reason: "Authorized read." };
          }
          if (id === "c")
            return { decision: "deny", reason: "Not authorized." };
          if (id === "d")
            return {
              decision: "ask_user",
              reason: "The user must choose this input.",
            };
          throw new Error("Synthetic reviewer failure");
        },
      }),
    });
    const run = fixture(turn, {
      /** 先頭の審査中に別IDの到着と取消を差し込み、応答がすべて返るまで終端へ進ませない。 */
      async *permissionBurst() {
        yield event("permission.asked", {
          id: "a",
          sessionID: "child",
          action: "read",
          resources: ["a.txt"],
        });
        await started.promise;
        yield event("permission.asked", {
          id: "b",
          sessionID: "child",
          action: "read",
          resources: ["b.txt"],
        });
        yield event("permission.asked", {
          id: "c",
          sessionID: "child",
          action: "read",
          resources: ["c.txt"],
        });
        yield event("permission.asked", {
          id: "d",
          sessionID: "child",
          action: "read",
          resources: ["d.txt"],
        });
        yield event("permission.asked", {
          id: "e",
          sessionID: "child",
          action: "read",
          resources: ["e.txt"],
        });
        yield {
          id: crypto.randomUUID(),
          created: 1,
          type: "permission.replied",
          data: { requestID: "b", sessionID: "child", reply: "reject" },
        } satisfies Extract<OpenCodeEvent, { type: "permission.replied" }>;
        arrivals.resolve();
        await lastReply.promise;
      },
    });
    run.client.permission.reply = async ({
      sessionID,
      requestID,
      decision,
    }) => {
      replies.push([sessionID, requestID, decision]);
      if (requestID === "e") lastReply.resolve();
    };
    turn.onApprovalRequest = (request, signal, native) => {
      assert.ok(signal && native);
      const { id } = native.operation as { id: string };
      return approval.waitForLiveApprovalDecision(
        turn.session.id,
        request,
        signal,
        reviewer.pending(request, native),
        (source) => {
          sources.push([id, source]);
        },
      );
    };
    const result = run.adapter.runSessionTurn(turn, () => {});
    try {
      const requestId = await Promise.race([
        manual.promise,
        result.then(() =>
          assert.fail("Turn ended without asking for the current read"),
        ),
      ]);
      assert.deepEqual(reviewed, [
        ["a", "read", ["a.txt"]],
        ["c", "read", ["c.txt"]],
        ["d", "read", ["d.txt"]],
      ]);
      assert.deepEqual(sources, [
        ["a", "reviewer"],
        ["c", "reviewer"],
      ]);
      assert.deepEqual([published, notified], [["d.txt"], ["d.txt"]]);
      assert.deepEqual(replies, [
        ["child", "a", "once"],
        ["child", "c", "reject"],
      ]);
      approval.resolveLiveApproval(turn.session.id, requestId, "approve");
      await result;
      assert.deepEqual(reviewed, [
        ["a", "read", ["a.txt"]],
        ["c", "read", ["c.txt"]],
        ["d", "read", ["d.txt"]],
        ["e", "read", ["e.txt"]],
      ]);
      assert.deepEqual([published, notified], [["d.txt"], ["d.txt"]]);
      assert.deepEqual(sources, [
        ["a", "reviewer"],
        ["c", "reviewer"],
        ["d", "manual"],
        ["e", "blocked"],
      ]);
      assert.deepEqual(replies, [
        ["child", "a", "once"],
        ["child", "c", "reject"],
        ["child", "d", "once"],
        ["child", "e", "reject"],
      ]);
    } finally {
      owner.abort();
      started.resolve();
      arrivals.resolve();
      lastReply.resolve();
      await result.catch(() => undefined);
    }
  },
);

/** 旧DBと現行環境の別トランスポートを用意し、親子の移行と途中失敗を観測できるようにする。 */
async function migrationFixture(turn: RunSessionTurnInput) {
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "withmate-opencode-migration-"),
  );
  const databasePath = path.join(temporaryDirectory, "source.db");
  await writeFile(databasePath, "");
  const run = fixture(turn);
  const calls: string[] = [];
  const transports: OpenCodeTransportOptions[] = [];
  const targetData = new Map<string, SessionTransferData>();
  let pending = true;
  let failing = false;
  const root = await run.client.session.get({ sessionID: "root" });
  const child = { ...root, id: "child", parentID: "root" };
  const source = {
    session: {
      /** 旧環境で照会されたIDを記録し、保存された親または子を返す。 */
      get: async ({ sessionID }: { sessionID: string }) => {
        calls.push(`source:get:${sessionID}`);
        return sessionID === "root" ? root : child;
      },
      inbox: {
        /** 未取消の旧入力を、親会話の照会でだけ返す。 */ list: async ({
          sessionID,
        }: {
          sessionID: string;
        }) =>
          pending && sessionID === "root"
            ? [
                {
                  id: "old",
                  type: "user",
                  payload: {
                    metadata: {
                      withmateOwner: root.metadata!.withmateOwner,
                      withmateRequestID: "old",
                    },
                  },
                },
              ]
            : [],
        /** 旧環境の親会話から入力を取り消し、移行前の準備を記録する。 */
        cancel: async () => {
          calls.push("source:cancel");
          pending = false;
        },
      },
      /** 旧環境には稼働中の操作がないものとして、移行を続行できる状態を返す。 */
      active: async () => ({}),
      /** ルートを指定した照会だけに、転送対象の子を返す。 */
      list: async ({ parentID }: { parentID?: string | null }) => ({
        data: parentID === "root" ? [child] : [],
        cursor: {},
      }),
      /** 旧入力の取消完了を確かめてから、指定会話の履歴を転送用に返す。 */
      export: async ({
        sessionID,
      }: {
        sessionID: string;
      }): Promise<SessionTransferData> => {
        calls.push(`source:export:${sessionID}`);
        assert.equal(pending, false, "source preflight precedes export");
        return {
          info: sessionID === "root" ? root : child,
          messages: [
            {
              id: `history-${sessionID}`,
              type: "user",
              text: "saved conversation",
              time: { created: 1 },
            },
          ],
        };
      },
    },
  } as unknown as OpenCodeClient;
  run.client.session.get = async ({ sessionID }) => {
    if (!targetData.has(sessionID))
      throw { _tag: "SessionNotFoundError", sessionID, message: "missing" };
    return targetData.get(sessionID)!.info;
  };
  run.client.session.import = async (data) => {
    calls.push(`target:import:${data.info.id}`);
    if (failing && data.info.id === "child")
      throw new Error("migration unavailable");
    const stored = structuredClone({
      info: data.info,
      messages: data.messages,
    }) as SessionTransferData;
    targetData.set(data.info.id, stored);
    return stored.info;
  };
  const nativePrompt = run.client.session.prompt;
  run.client.session.prompt = async (...args) => {
    calls.push("target:prompt");
    assert.ok(
      targetData.has("child"),
      "the family is transferred before admitting a turn",
    );
    return nativePrompt(...args);
  };
  const adapter = new OpenCodeAdapter({
    legacyDatabasePath: databasePath,
    /** DBパスが付いた旧環境と通常の現行環境を区別し、起動設定を記録する。 */ createTransport:
      (options) => {
        transports.push(options);
        const label = options.databasePath ? "source" : "target";
        return {
          /** 起動した環境名を記録し、対応するSDKスタブを返す。 */ start:
            async () => {
              calls.push(`${label}:start`);
              return options.databasePath ? source : run.client;
            },
          /** 移行元と移行先それぞれの終了回数を記録する。 */ close:
            async () => {
              calls.push(`${label}:close`);
            },
          /** 移行検証では終了通知が待たずに得られるようにする。 */ whenClosed:
            () => Promise.resolve(),
        };
      },
  });
  return {
    adapter,
    calls,
    transports,
    targetData,
    getPrompt: run.getPrompt,
    /** 次回の移行で子のインポートだけ失敗させるかを切り替える。 */ fail: (
      value: boolean,
    ) => {
      failing = value;
    },
    /** 旧DB検出に使った一時ディレクトリを取り除く。 */
    dispose: () => rm(temporaryDirectory, { recursive: true, force: true }),
  };
}

// @test-value v2
// kind = "contract"
// claim = "OpenCodeはevent接続後に合成promptを一度だけ送りrootの今回入力終端まで待ちsnapshotで暫定本文を置換する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/879" }
// fault = "admissionや子終端を成功とするか確定本文へdeltaを重複加算する"
// observable = "adapterの送信順序、prompt本文、結果threadと本文とusage"
// observation_boundary = "public-boundary"
// scope = "OpenCode coding root execution boundary"
// lifecycle = "permanent"
// impact = "回答の欠落・二重表示と実行中の後続turn開始を防ぐ"
// distinction = "型検査はlive-only購読の順序やnative終端の意味を検査しない"
// @end-test-value
/** ネイティブのルート要求は、通常のプロンプトとともに固定指示を受け取る。 */
it("OpenCode completes only the current root request and replaces provisional text", async () => {
  const turn = { ...input(), sessionInstructions: "OpenCode 固定指示 🧭" };
  const run = fixture(turn);
  const result = await run.adapter.runSessionTurn(turn);
  assert.equal(run.calls.filter((call) => call === "prompt").length, 1);
  assert.ok(run.calls.indexOf("connected") < run.calls.indexOf("prompt"));
  assert.equal(
    run.getPrompt()!.text,
    run.adapter.composePrompt(turn).logicalPrompt.composedText,
  );
  assert.match(
    run.getPrompt()!.text,
    /# Session Instructions\n\nOpenCode 固定指示 🧭\n\n#/,
  );
  assert.equal(
    run.getPrompt()!.metadata?.withmateRequestID,
    run.getPrompt()!.id,
  );
  assert.equal(result.threadId, "native:root");
  assert.equal(result.assistantText, "final");
  assert.deepEqual(result.usage, {
    inputTokens: 12,
    cachedInputTokens: 2,
    outputTokens: 5,
    reasoningOutputTokens: 0,
    totalTokens: 17,
  });
  assert.ok(result.artifact);
  assert.deepEqual(result.artifact.changedFiles, [
    {
      kind: "edit",
      path: "changed.txt",
      summary: "changed.txt updated",
      diffRows: [
        {
          kind: "modify",
          leftNumber: 4,
          rightNumber: 4,
          leftText: "before",
          rightText: "after",
        },
      ],
    },
  ]);
  assert.deepEqual(result.artifact.runChecks, [
    { label: "File differences", value: "Partial" },
  ]);
  assert.equal(run.calls.at(-1), "close");
});

/** Native 差分の取得失敗では、完了した通常応答を失敗にせず、差分が空だったとは扱わない。 */
it("OpenCode reports unavailable diffs without replacing a successful response", async () => {
  const turn = input();
  const run = fixture(turn, { diffUnavailable: true });
  const result = await run.adapter.runSessionTurn(turn);
  assert.equal(result.assistantText, "final");
  assert.ok(result.artifact);
  assert.deepEqual(result.artifact.changedFiles, []);
  assert.deepEqual(result.artifact.runChecks, [
    { label: "File differences", value: "Unavailable" },
  ]);
});

/** Native の正常終端後、差分取得中に取り消しても元の応答を完了として返す。 */
it("OpenCode does not interrupt a completed native Turn when its diff is aborted", async () => {
  const controller = new AbortController();
  const turn = { ...input(), signal: controller.signal };
  const run = fixture(turn, {
    diffUnavailable: true,
    /** 終了前でなく、完了済み Turn の差分取得時にだけ取消を発生させる。 */
    diffStarted: () => controller.abort(),
  });
  const result = await run.adapter.runSessionTurn(turn);
  assert.equal(result.assistantText, "final");
  assert.deepEqual(result.artifact?.runChecks, [
    { label: "File differences", value: "Unavailable" },
  ]);
  assert.equal(run.calls.includes("interrupt"), false);
});

// @test-value v2
// kind = "contract"
// claim = "OpenCodeは降順の初回pageからcursorを引き継ぎ、現在入力までの全pageを使ってturn結果を返す"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/916" }
// fault = "cursorとorderを同時に送るか、複数pageの現在入力後のmessageを欠落・逆順にする"
// observable = "message.listの要求とadapterが返す確定本文"
// observation_boundary = "public-boundary"
// scope = "OpenCode current request message pagination"
// lifecycle = "permanent"
// impact = "100件を超えるturnが失敗する、または回答を正しい順序で表示できなくなる"
// distinction = "単一pageのturn testと型検査では、cursor付き要求のAPI制約とpage間の順序を確認できない"
// @end-test-value
/** 降順の最初のページで入力が見つからない場合、次のページをカーソルだけで照会して履歴を復元する。 */
it("OpenCode continues descending message pages with the cursor alone", async () => {
  const turn = input();
  const run = fixture(turn);
  const requests: Array<Parameters<typeof run.client.message.list>[0]> = [];
  /** ページをまたいで取得される応答として、任意の本文を含むアシスタントメッセージを作る。 */
  const assistant = (id: string, text?: string): SessionMessageInfo => ({
    id,
    type: "assistant",
    time: { created: 3 },
    agent: "build",
    model: { providerID: "opencode-go", id: "glm-5.3" },
    content: text ? [{ type: "text", text }] : [],
  });
  run.client.message.list = async (request) => {
    requests.push(request);
    if (!request.cursor)
      return {
        data: [
          {
            id: "idle",
            type: "idle",
            outcome: "succeeded",
            time: { created: 4 },
          },
          assistant("newest", "final"),
          ...Array.from({ length: 98 }, (_, index) =>
            assistant(`filler-${index}`),
          ),
        ],
        cursor: { next: "next-page" },
      };
    const prompt = run.getPrompt()!;
    return {
      data: [
        assistant("older", "earlier"),
        {
          id: prompt.id!,
          type: "user",
          text: prompt.text,
          metadata: prompt.metadata,
          time: { created: 2 },
        },
        assistant("prior-turn", "must not appear"),
      ],
      cursor: {},
    };
  };
  const result = await run.adapter.runSessionTurn(turn);
  assert.deepEqual(requests, [
    { sessionID: "root", order: "desc", limit: 100 },
    { sessionID: "root", cursor: "next-page", limit: 100 },
  ]);
  assert.equal(result.assistantText, "earlier\n\nfinal");
});

// @test-value v2
// kind = "invariant"
// claim = "OpenCodeはpageを跨いで現在入力を探す際、同じcursorが再出現したら失敗する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/916" }
// fault = "進まないcursorを再要求し続ける"
// observable = "adapterの失敗とmessage.listの呼出し回数"
// observation_boundary = "public-boundary"
// scope = "OpenCode current request message cursor guard"
// lifecycle = "permanent"
// impact = "終了済みturnの結果取得が無限に続く"
// distinction = "正常なcursorのpage testではcursor停滞時の終了を確認できない"
// @end-test-value
/** 後続ページでカーソルが進まない場合に、履歴取得を繰り返さず失敗することを確認する。 */
it("OpenCode rejects a repeated message cursor", async () => {
  const turn = input();
  const run = fixture(turn);
  let requests = 0;
  run.client.message.list = async () => {
    if (++requests > 2) throw new Error("Unexpected extra message page");
    return { data: [], cursor: { next: "same-cursor" } };
  };
  await assert.rejects(
    run.adapter.runSessionTurn(turn),
    /messages cursor did not advance/,
  );
  assert.equal(requests, 2);
});

// @test-value v2
// kind = "invariant"
// claim = "OpenCodeは後続pageで見つけた現在入力のIDとtypeとrequest metadataを照合する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/916" }
// fault = "一致するIDだけで他のtypeや異なるrequest metadataを現在入力とみなす"
// observable = "adapterの帰属不一致エラーとmessage.listの呼出し回数"
// observation_boundary = "public-boundary"
// scope = "OpenCode paginated current request attribution"
// lifecycle = "permanent"
// impact = "別のmessageを境界として誤認し、今回のturnの結果を誤って確定する"
// distinction = "正常な複数pageのtestではID以外の帰属照合を確認できない"
// @end-test-value
/** 後続ページの項目もIDだけでは現在入力と認めず、種別と要求メタデータを照合する。 */
it("OpenCode rejects unattributable current input on a later page", async () => {
  for (const mismatch of ["type", "metadata"] as const) {
    const turn = input();
    const run = fixture(turn);
    let requests = 0;
    run.client.message.list = async (request) => {
      requests++;
      if (!request.cursor) return { data: [], cursor: { next: "next-page" } };
      const prompt = run.getPrompt()!;
      const message: SessionMessageInfo =
        mismatch === "type"
          ? {
              id: prompt.id!,
              type: "assistant",
              time: { created: 2 },
              agent: "build",
              model: { providerID: "opencode-go", id: "glm-5.3" },
              content: [],
            }
          : {
              id: prompt.id!,
              type: "user",
              text: prompt.text,
              metadata: {
                ...prompt.metadata,
                withmateRequestID: "other-request",
              },
              time: { created: 2 },
            };
      return { data: [message], cursor: {} };
    };
    await assert.rejects(
      run.adapter.runSessionTurn(turn),
      /request attribution mismatch/,
    );
    assert.equal(requests, 2);
  }
});

// @test-value v2
// kind = "contract"
// claim = "OpenCodeの切断は取得済み本文とthreadをpartial errorへ保持しpromptを再送しない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/879" }
// fault = "EOFを成功にするか再送で同じ入力の副作用を重複実行する"
// observable = "ProviderTurnError.partialResult、prompt回数、interruptとclose"
// observation_boundary = "public-boundary"
// scope = "OpenCode disconnected turn failure"
// lifecycle = "permanent"
// impact = "切断時の回答消失と入力二重実行を防ぐ"
// distinction = "正常終端testはEOF経路のpartial保存を通らない"
// @end-test-value
/** イベント切断で本文の途中結果とネイティブスレッドを保持し、入力をもう一度送らない。 */
it("OpenCode preserves partial result and does not resend after stream EOF", async () => {
  const turn = input("native:root");
  const run = fixture(turn, { disconnect: true });
  await assert.rejects(run.adapter.runSessionTurn(turn), (error: unknown) => {
    assert.ok(error instanceof ProviderTurnError);
    assert.equal(error.partialResult.threadId, "native:root");
    assert.equal(error.partialResult.assistantText, "partial");
    return true;
  });
  assert.equal(run.calls.filter((call) => call === "prompt").length, 1);
  assert.ok(run.calls.indexOf("interrupt") < run.calls.indexOf("close"));
  assert.ok(!run.calls.includes("create"));
});

// @test-value v2
// kind = "security"
// claim = "OpenCodeは同ownerの識別済み旧inboxだけを取消してから新入力を送り未知ownerは拒否する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/879" }
// fault = "旧入力が次turnで配送されるか所有不明入力を推測取消する"
// observable = "inbox取消とpromptの順序および未知入力時のrejectと未送信"
// observation_boundary = "public-boundary"
// scope = "OpenCode inbox ownership preflight"
// lifecycle = "permanent"
// risk_tags = ["authorization"]
// impact = "取消済み入力の遅延実行と別所有入力の破壊を防ぐ"
// distinction = "通常正常系と型は永続inboxの所有照合を検査しない"
// @end-test-value
/** 次の入力前に同一所有者に帰属する旧入力だけを取り消し、帰属不能なら送信前に止める。 */
it("OpenCode cancels only attributable pending inputs before the next prompt", async () => {
  const turn = input("native:root");
  const known = fixture(turn, { pendingInbox: true });
  await known.adapter.runSessionTurn(turn);
  assert.ok(
    known.calls.indexOf("cancel-inbox") < known.calls.indexOf("prompt"),
  );
  for (const unknownInbox of [
    "synthetic",
    "owner-id",
    "incarnation",
  ] as const) {
    const unknown = fixture(turn, { unknownInbox });
    await assert.rejects(
      unknown.adapter.runSessionTurn(turn),
      /unknown ownership/,
    );
    assert.ok(!unknown.calls.includes("cancel-inbox"));
    assert.ok(!unknown.calls.includes("prompt"));
  }
});

// @test-value v2
// kind = "contract"
// claim = "cleanup timeout後のOpenCode adapter再実行は実終了確認まで拒否しcompletionをruntimeへ渡す"
// oracle = { type = "contract", ref = "docs/design/provider-adapter.md" }
// fault = "bounded closeのrejectだけで同Sessionの再送guardを解除する"
// observable = "onCleanupPending completionと再実行拒否および実終了後の再実行"
// observation_boundary = "public-boundary"
// scope = "OpenCode cleanup pending guard"
// lifecycle = "permanent"
// impact = "旧processと次turnの二重実行を防ぐ"
// distinction = "transport終了testはadapterとruntime間のguard接続を通らない"
// @end-test-value
/** 終了要求がタイムアウトしても実プロセスの終了前は同じ作業領域やスレッドで再開しない。 */
it("OpenCode retains its guard until actual process cleanup", async () => {
  const turn = input();
  const run = fixture(turn, { cleanupPending: true });
  let pending: Promise<void> | undefined;
  turn.onCleanupPending = (completion) => {
    pending = completion;
  };
  await run.adapter.runSessionTurn(turn);
  assert.ok(pending);
  await assert.rejects(run.adapter.runSessionTurn(turn), /terminating/);
  const sameWorkspace = input();
  await assert.rejects(
    run.adapter.runSessionTurn(sameWorkspace),
    /workspace or thread is still terminating/,
  );
  const sameThread = input("native:root");
  sameThread.executionWorkspacePath = path.dirname(process.cwd());
  await assert.rejects(
    run.adapter.runSessionTurn(sameThread),
    /workspace or thread is still terminating/,
  );
  run.release();
  await pending;
  await run.adapter.runSessionTurn(turn);
});

// @test-value v2
// kind = "security"
// claim = "OpenCodeの子承認は対象を共通承認に渡し、Safety Focusedの実要求とSessionの強制denyは手動・自動承認に渡さずrejectする"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#審査会話と履歴の境界; docs/design/provider-adapter.md: OpenCodeAdapter" }
// fault = "実要求の対象を失う、永続許可へ変換する、Safety Focusedで実要求を許可する、または強制deny対象をAuto Runや共通審査へ流す"
// observable = "承認callbackの要求と審査入力、native replyのdecision、form answer"
// observation_boundary = "public-boundary"
// scope = "OpenCode child interaction routing"
// lifecycle = "permanent"
// risk_tags = ["authorization"]
// impact = "別turnまで残るproject権限や質問回答の取り違えを防ぐ"
// distinction = "共通UIのtestはOpenCode native reply変換と子帰属を通らない"
// @end-test-value
/** 子会話の承認とフォームを共通経路に流し、強制拒否の操作に恒久許可を与えない。 */
it("OpenCode routes child permissions and typed forms without permanent grants", async () => {
  for (const [mode, decision, action, reply, expectedApprovals] of [
    ["on-request", "approve", "bash", "once", 1],
    ["on-request", "deny", "bash", "reject", 1],
    ["never", "deny", "bash", "once", 0],
    ["safety-focused", "approve", "bash", "reject", 0],
    ["never", "approve", "subagent", "reject", 0],
    ["on-request", "approve", "opencode_session_move", "reject", 0],
  ] as const) {
    const turn = input();
    turn.executionOptions = { ...turn.executionOptions, approvalMode: mode };
    let approvals = 0;
    turn.onApprovalRequest = (request, _signal, review) => {
      approvals++;
      assert.equal(request.provider, "opencode");
      assert.deepEqual(review?.operation, {
        id: "permission",
        sessionID: "child",
        action: "bash",
        resources: ["echo test"],
      });
      assert.equal(review?.isCurrent?.(), true);
      return decision;
    };
    turn.onElicitationRequest = (request) => {
      assert.equal(request.fields[0].name, "answer");
      return { action: "accept", content: { answer: "yes" } };
    };
    const run = fixture(turn, { interactions: true, permissionAction: action });
    await run.adapter.runSessionTurn(turn);
    assert.equal(approvals, expectedApprovals);
    assert.deepEqual(
      run.calls.filter((call) => call.startsWith("permission:")),
      [`permission:${reply}`],
    );
    assert.ok(run.calls.includes('form:{"answer":"yes"}'));
  }
});

// @test-value v2
// kind = "contract"
// claim = "OpenCode questionの単一・複数質問は選択と自由入力を共通UIへ提示し、元のkeyと値で回答して受付を履歴へ通知する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/914" }
// fault = "customを拒否する、自由入力や必須指定・選択肢説明を失う、または単一文字列と複数回答配列を取り違える"
// observable = "質問callbackのfields、native form.replyのanswer、受付通知と完了したassistantText"
// observation_boundary = "public-boundary"
// scope = "OpenCode question tool form round trip"
// lifecycle = "permanent"
// impact = "標準question toolによるturn失敗と回答の欠落を防ぐ"
// distinction = "共通UI testはOpenCode form.createdからnative replyまでの変換とturn完了を通らず、型検査だけではcustomの拒否を検出しない"
// @end-test-value
/** 質問の単一・複数選択と自由入力を元のキーで回答し、受理済みの要求を履歴に通知する。 */
it("OpenCode completes question forms with selected and custom answers", async () => {
  const options = [
    { value: "a", label: "A", description: "First choice" },
    { value: "b", label: "B" },
  ];
  const single = {
    key: "q0",
    title: "Direction",
    description: "Which direction?",
    type: "string",
    options,
    custom: true,
  } as const;
  const multiple = {
    key: "q1",
    title: "Tools",
    type: "multiselect",
    options,
    custom: true,
  } as const;
  const cases: Array<{
    fields: FormInfo1["fields"];
    answer: Record<string, string | string[]>;
  }> = [
    { fields: [single], answer: { q0: "a" } },
    { fields: [single], answer: { q0: "Another direction\nwith details" } },
    { fields: [multiple], answer: { q1: ["a", "Another tool\nwith details"] } },
    {
      fields: [single, multiple],
      answer: { q0: "b", q1: ["a", "Custom tool"] },
    },
    {
      fields: [
        { ...single, options: [] },
        { ...multiple, options: [] },
      ],
      answer: { q0: "Custom direction", q1: ["Custom tool"] },
    },
  ];
  for (const scenario of cases) {
    const turn = input();
    let questions = 0;
    let displayedRequestId = "";
    const delivered: string[] = [];
    turn.onElicitationDelivered = (id) => {
      delivered.push(id);
    };
    turn.onElicitationRequest = (request) => {
      questions++;
      displayedRequestId = request.requestId;
      assert.equal(request.provider, "opencode");
      assert.equal(request.kind, "question");
      assert.equal(request.blocking, true);
      assert.deepEqual(
        request.fields.map((field) => field.name),
        scenario.fields.map((field) => field.key),
      );
      for (const field of request.fields) {
        assert.equal(field.required, true);
        assert.equal(
          field.type,
          field.name === "q0" ? "select" : "multi-select",
        );
        assert.ok(field.type === "select" || field.type === "multi-select");
        assert.equal(field.allowFreeText, true);
        assert.deepEqual(
          field.options,
          "options" in scenario.fields[0] && scenario.fields[0].options?.length
            ? [
                { value: "a", label: "A — First choice" },
                { value: "b", label: "B" },
              ]
            : [],
        );
      }
      assert.equal(request.fields[0].title, scenario.fields[0].title);
      assert.equal(
        request.fields[0].description,
        scenario.fields[0].description,
      );
      return { action: "accept", content: scenario.answer };
    };
    const run = fixture(turn, {
      form: {
        id: "form",
        sessionID: "root",
        title: "Questions",
        metadata: { kind: "question" },
        fields: scenario.fields,
      },
    });
    const result = await run.adapter.runSessionTurn(turn);
    assert.equal(questions, 1);
    assert.deepEqual(delivered, [displayedRequestId]);
    assert.equal(result.assistantText, "final");
    assert.deepEqual(
      run.calls.filter((call) => call.startsWith("form:")),
      [`form:${JSON.stringify(scenario.answer)}`],
    );
  }
});

// @test-value v2
// kind = "contract"
// claim = "OpenCode form.repliedがreply応答より先に届いても、送信値と一致する同一formの回答だけを確定する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms; @opencode/client FormReplied" }
// fault = "先着イベントによるabortで受理済みの回答を失うか、別の回答を利用者の送信として記録する"
// observable = "matching・異なる回答イベントに対する元request IDの受付通知"
// observation_boundary = "public-boundary"
// scope = "OpenCode form reply event race"
// lifecycle = "permanent"
// impact = "送信済み選択を見返せないか、選んでいない回答を表示する"
// distinction = "通常往復fixtureはnative reply完了がイベントより先に返るため競合を検出しない"
// @end-test-value
/** フォームのRPC応答より先に通知が届いても、同じフォームで回答内容が一致した場合にだけ確定する。 */
it("OpenCode confirms only the matching early form reply", async () => {
  for (const replyEvent of ["matching", "different"] as const) {
    const turn = input();
    const delivered: string[] = [];
    let requestId = "";
    turn.onElicitationRequest = (request) => {
      requestId = request.requestId;
      return { action: "accept", content: { q: "a" } };
    };
    turn.onElicitationDelivered = (id) => {
      delivered.push(id);
    };
    const run = fixture(turn, {
      replyEvent,
      form: {
        id: "form",
        sessionID: "root",
        title: "Choose",
        metadata: { kind: "question" },
        fields: [
          { key: "q", type: "string", options: [{ value: "a", label: "A" }] },
        ],
      },
    });
    await run.adapter.runSessionTurn(turn);
    assert.deepEqual(delivered, replyEvent === "matching" ? [requestId] : []);
  }
});

// @test-value v2
// kind = "contract"
// claim = "OpenCode questionだけ未指定requiredを必須化し、明示required・generic formのoptional・選択制約と既定値を維持する"
// oracle = { type = "contract", ref = "docs/design/provider-adapter.md: OpenCodeAdapter form contract" }
// fault = "全formを必須化するかnativeのrequired、custom、既定値や複数選択数の制約を上書きする"
// observable = "変換後fieldのrequired、allowFreeText、defaultValue、minItems、maxItems"
// observation_boundary = "component-behavior"
// scope = "OpenCode form field semantics"
// lifecycle = "permanent"
// distinction = "question往復fixtureにはgeneric formのoptionalとnativeの明示制約がなく、型検査は値の保持を検出しない"
// @end-test-value
/** 質問固有の必須既定値を一般フォームに広げず、明示的な必須指定や選択制約・既定値を保持する。 */
it("OpenCode preserves explicit form constraints outside question defaults", () => {
  const form: FormInfo1 = {
    id: "form",
    sessionID: "root",
    title: "Form",
    fields: [
      { key: "text", type: "string" },
      {
        key: "choice",
        type: "string",
        required: false,
        custom: false,
        options: [{ value: "a", label: "A" }],
        default: "a",
      },
      {
        key: "many",
        type: "multiselect",
        required: true,
        custom: true,
        options: [{ value: "a", label: "A" }],
        default: ["a"],
        minItems: 1,
        maxItems: 2,
      },
    ],
  };
  const generic = buildOpenCodeElicitation(form, "generic").fields;
  assert.deepEqual(
    generic.map((field) => field.required),
    [false, false, true],
  );
  const question = buildOpenCodeElicitation(
    { ...form, metadata: { kind: "question" } },
    "question",
  ).fields;
  assert.deepEqual(
    question.map((field) => field.required),
    [true, false, true],
  );
  const choice = question[1];
  assert.equal(choice.type, "select");
  assert.ok(choice.type === "select");
  assert.equal(choice.allowFreeText, false);
  assert.equal(choice.defaultValue, "a");
  const many = question[2];
  assert.equal(many.type, "multi-select");
  assert.ok(many.type === "multi-select");
  assert.equal(many.allowFreeText, true);
  assert.deepEqual(many.defaultValue, ["a"]);
  assert.equal(many.minItems, 1);
  assert.equal(many.maxItems, 2);
});

// @test-value v2
// kind = "contract"
// claim = "OpenCodeの選択肢付き文字列は自由入力の有無にかかわらず長さとformatの制約を共通fieldへ保持する"
// oracle = { type = "contract", ref = "docs/design/provider-adapter.md: OpenCode string constraints; review F-1" }
// fault = "enum変換でminLength、maxLength、formatを失いnativeが拒否する回答をUIへ許可する"
// observable = "変換後select fieldのminLength、maxLength、format、optionsとallowFreeText"
// observation_boundary = "component-behavior"
// scope = "OpenCode constrained string selection projection"
// lifecycle = "permanent"
// distinction = "renderer testと型検査はnative formから制約値が引き継がれることを保証しない"
// @end-test-value
/** 選択肢付きの文字列でも自由入力の可否に関係なく、長さと形式を共通フィールドに残す。 */
it("OpenCode retains native string constraints on selection fields", () => {
  for (const format of ["email", "uri", "date", "date-time"] as const) {
    for (const custom of [true, false]) {
      const form: FormInfo1 = {
        id: "form",
        sessionID: "root",
        title: "Constrained",
        fields: [
          {
            key: "answer",
            type: "string",
            options: [{ value: "preset", label: "Preset" }],
            custom,
            minLength: 3,
            maxLength: 50,
            format,
          },
        ],
      };
      const field = buildOpenCodeElicitation(form, "request").fields[0];
      assert.equal(field.type, "select");
      assert.ok(field.type === "select");
      assert.equal(field.allowFreeText, custom);
      assert.equal(field.minLength, 3);
      assert.equal(field.maxLength, 50);
      assert.equal(field.format, format);
      assert.deepEqual(field.options, [{ value: "preset", label: "Preset" }]);
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "OpenCodeはroot終端イベント受信後に解決した承認・form回答をnativeへ送らず最終snapshotの正常結果を維持する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/879" }
// fault = "最終snapshot取得完了まで回答受付を開いたままにして終了済みturnの承認・回答を送る、または受付停止で結果取得まで止める"
// observable = "root終端後に解決したcallbackに対するnative permission/form reply・cancelの有無と結果本文"
// observation_boundary = "public-boundary"
// scope = "OpenCode interaction closure at root completion"
// lifecycle = "permanent"
// risk_tags = ["authorization"]
// impact = "終了済みturnの承認がnativeへ届く権限付与と、その拒否による成功結果の失敗化を防ぐ"
// distinction = "子interaction往復testは終端前に回答が完了し、終端と回答の競合を通らない"
// @end-test-value
/** ルート終了後に承認やフォーム回答が届いてもネイティブへ送らず、正常な最終結果を保持する。 */
it("OpenCode ignores interaction answers resolved after root completion", async () => {
  for (const lateInteraction of ["permission", "form"] as const) {
    const turn = input();
    let resolveRequest: (() => void) | undefined;
    turn.onApprovalRequest = () =>
      new Promise((resolve) => {
        resolveRequest = () => resolve("approve");
      });
    turn.onElicitationRequest = () =>
      new Promise((resolve) => {
        resolveRequest = () =>
          resolve({ action: "accept", content: { answer: "yes" } });
      });
    const run = fixture(turn, {
      lateInteraction,
      /** ルート終了後の履歴取得を留め、その間に遅れた対話の回答を解決する。 */ holdSnapshot:
        async () => {
          assert.ok(
            resolveRequest,
            `the ${lateInteraction} request is pending when the root completes`,
          );
          resolveRequest();
          await new Promise((resolve) => setImmediate(resolve));
        },
    });
    const result = await run.adapter.runSessionTurn(turn);
    assert.equal(result.assistantText, "final");
    assert.deepEqual(
      run.calls.filter(
        (call) => call.startsWith("permission:") || call.startsWith("form:"),
      ),
      [],
    );
  }
});

// @test-value v2
// kind = "security"
// claim = "同workspaceの並行OpenCode turnは各tokenを明示locationのruntime MCPだけへ渡す"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/879" }
// fault = "managed MCP登録locationを省略するか並行turnのtokenを取り違える"
// observable = "並行adapterのMCP登録locationとheaderおよび送信promptのsecret不在"
// observation_boundary = "public-boundary"
// scope = "OpenCode runtime MCP turn isolation"
// lifecycle = "permanent"
// risk_tags = ["authorization", "privacy"]
// impact = "並行turnが別actorのMCP credentialを使うか異なるnative locationへ接続することを防ぐ"
// distinction = "managed MCP host側testはnative location登録や並行provider変換を通らない"
// @end-test-value
/** 並行ターンは同じ作業場所でも自身のトークンだけを、場所を明示した管理MCP登録へ渡す。 */
it("OpenCode keeps per-turn managed MCP tokens at an explicit native location", async () => {
  const turns = [input(), input()];
  turns.forEach((turn, index) => {
    turn.agentRuntimeBinding = {
      providerId: "opencode",
      bindingId: `binding-${index}`,
      bindingReference: `secret-binding-${index}`,
      executionGeneration: `generation-${index}`,
      transport: "env",
      expiresAt: null,
      managedMcp: {
        token: `secret-token-${index}`,
        glossaryUrl: "http://localhost/glossary",
        sessionUrl: "http://localhost/session",
      },
    };
  });
  const fixtures = turns.map((turn) => fixture(turn));
  await Promise.all(
    fixtures.map((run, index) => run.adapter.runSessionTurn(turns[index])),
  );
  fixtures.forEach((run, index) => {
    const expectedUrls: Record<string, string> = {
      "withmate-glossary": "http://localhost/glossary",
      "withmate-session": "http://localhost/session",
    };
    assert.deepEqual(
      run.mcpRegistrations.map((registration) => registration.server).sort(),
      Object.keys(expectedUrls).sort(),
    );
    for (const registration of run.mcpRegistrations) {
      assert.deepEqual(registration.location, { directory: process.cwd() });
      assert.deepEqual(registration.config, {
        type: "remote",
        url: expectedUrls[registration.server],
        headers: { "x-withmate-mcp-token": `secret-token-${index}` },
        oauth: false,
      });
    }
    assert.ok(!JSON.stringify(run.getPrompt()).includes("secret-token"));
    assert.ok(!JSON.stringify(run.getPrompt()).includes("secret-binding"));
  });
});

// @test-value v2
// kind = "security"
// claim = "OpenCode変換はmodel内slashとeffortを別保存しdirectoryのwildcard拡大と未表現form制約を拒否する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/879" }
// fault = "model境界を最後slashで分割するかdirectoryやformの意味を黙って緩める"
// observable = "native model Ref、permission rule、form変換rejectと選択肢label"
// observation_boundary = "component-behavior"
// scope = "OpenCode native input transformations"
// lifecycle = "permanent"
// risk_tags = ["authorization"]
// impact = "意図しないmodel実行、directory権限拡大、不正な質問回答を防ぐ"
// distinction = "各native schemaはWithMateからの意味変換を検査しない"
// @end-test-value
/** モデルIDとバリアントを分離し、権限の拡大や変換できないフォーム制約を無視しない。 */
it("OpenCode native conversions preserve model and permission boundaries", () => {
  assert.deepEqual(resolveOpenCodeModelRef("provider/model/nested", "high"), {
    providerID: "provider",
    id: "model/nested",
    variant: "high",
  });
  assert.throws(() => resolveOpenCodeModelRef("provider/model#high", "high"));
  assert.throws(() =>
    buildOpenCodePermissions([path.join(process.cwd(), "wild*card")]),
  );
  assert.deepEqual(buildOpenCodePermissions([process.cwd()]), [
    { action: "opencode_session_move", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
    {
      action: "external_directory",
      resource: path.join(process.cwd(), "*"),
      effect: "allow",
    },
  ]);
  const form: FormInfo1 = {
    id: "form",
    sessionID: "root",
    title: "question",
    fields: [
      { key: "choice", type: "string", options: [{ value: "a", label: "A" }] },
    ],
  };
  const field = buildOpenCodeElicitation(form, "request").fields[0];
  assert.equal(field.type, "select");
  if (field.type === "select")
    assert.deepEqual(field.options, [{ value: "a", label: "A" }]);
  assert.throws(() =>
    buildOpenCodeElicitation(
      { ...form, fields: [{ key: "x", type: "string", pattern: "a+" }] },
      "request",
    ),
  );
});

// @test-value v2
// kind = "contract"
// claim = "OpenCodeのnative子起動・継続は新規Sessionと既存threadのどちらでもprompt前に拒否される設定を使う"
// oracle = { type = "contract", ref = "docs/design/provider-adapter.md の OpenCode 実行設定" }
// fault = "native子の拒否を作成時か再開前の更新で渡さない、または設定の適用前にpromptを送る"
// observable = "native Session createのpermissionsと、prompt受信時点でrootに最後に適用されたpermissions"
// observation_boundary = "public-boundary"
// scope = "OpenCode adapter → OpenCode 2.2.5 Session API（fixture）、新規と保存済みnative thread"
// lifecycle = "permanent"
// impact = "WithMateが結果受領を保証しないnative子が実行されるのを防ぐ"
// distinction = "既存の完了・再開testはprompt前のnative権限値を観測せず、権限生成関数だけでは経路漏れを検出できない"
// risk_tags = ["authorization"]
// @end-test-value
/** 新規会話と再開のどちらでも、入力前にネイティブ子起動の拒否を設定する。 */
it("OpenCode passes the native subagent deny when creating and before prompting a resumed session", async () => {
  const expected = { action: "subagent", resource: "*", effect: "deny" };
  for (const thread of ["", "native:root"]) {
    const turn = input(thread);
    const { adapter, client } = fixture(turn);
    const create = client.session.create;
    const prompt = client.session.prompt;
    let created = false;
    let updatedPermissions: Parameters<
      typeof client.session.update
    >[0]["permissions"];
    client.session.create = async (request) => {
      created = true;
      assert.deepEqual(
        request?.permissions?.filter((rule) => rule.action === "subagent"),
        [expected],
      );
      return create(request);
    };
    client.session.update = async ({ sessionID, permissions }) => {
      assert.equal(sessionID, "root");
      await new Promise<void>((resolve) => setImmediate(resolve));
      updatedPermissions = permissions;
    };
    client.session.prompt = async (...args) => {
      assert.deepEqual(
        updatedPermissions?.filter((rule) => rule.action === "subagent"),
        [expected],
      );
      return prompt(...args);
    };
    await adapter.runSessionTurn(turn);
    assert.equal(created, thread === "");
  }
});

// @test-value v2
// kind = "contract"
// claim = "旧raw threadはsource preflightとfamily移行後にnative環境で続行しnative参照を返す"
// oracle = { type = "contract", ref = "docs/releases/README.md" }
// fault = "旧DBの会話を移す前に送信するか移行後もraw IDを保存して次回接続先を誤る"
// observable = "source取消・import・promptの順序、返却thread、transportのDB指定とclose"
// observation_boundary = "public-boundary"
// scope = "OpenCode adapter migration orchestration"
// lifecycle = "permanent"
// impact = "公開済みSessionを更新後も同じ会話として続行できる"
// distinction = "helper単体testではadapterのsource選択、preflightと送信の接続順、保存参照を検査できない"
// @end-test-value
/** 旧スレッドの親子と履歴を移行してから入力を渡し、継続用のネイティブ参照を返す。 */
it("OpenCode migrates raw threads before prompting in the native environment", async (context) => {
  const turn = input("root");
  const run = await migrationFixture(turn);
  /** 移行成功の検証後に、旧DBの一時領域を破棄する。 */
  context.after(run.dispose);
  const result = await run.adapter.runSessionTurn(turn);
  assert.equal(result.threadId, "native:root");
  assert.equal(result.assistantText, "final");
  assert.ok(
    run.calls.indexOf("source:cancel") <
      run.calls.indexOf("target:import:root"),
  );
  assert.ok(
    run.calls.indexOf("target:import:root") <
      run.calls.indexOf("target:import:child"),
  );
  assert.ok(
    run.calls.indexOf("target:import:child") <
      run.calls.indexOf("target:prompt"),
  );
  assert.equal(run.getPrompt()?.sessionID, "root");
  assert.equal(run.transports[0].databasePath, undefined);
  assert.ok(run.transports[1].databasePath?.endsWith("source.db"));
  assert.equal(run.calls.filter((call) => call === "source:close").length, 1);
  assert.equal(run.calls.filter((call) => call === "target:close").length, 1);
});

// @test-value v2
// kind = "invariant"
// claim = "途中移行失敗はraw threadを維持し送信せず両transportを閉じ、次runで残りを移せる"
// oracle = { type = "contract", ref = "docs/releases/README.md" }
// fault = "移行失敗を新会話の成功へ置換するかnative参照へ早期更新して再試行不能にする"
// observable = "ProviderTurnErrorのpartial thread、prompt不在、両transport closeと再試行結果"
// observation_boundary = "public-boundary"
// scope = "OpenCode adapter migration failure recovery"
// lifecycle = "permanent"
// impact = "失敗後に公開済み会話の続きを失わず再試行できる"
// distinction = "helper単体testはadapterのerror thread保存、送信停止、process終了を通らない"
// @end-test-value
/** 移行失敗では旧参照を保って送信せず両環境を閉じ、再開時に残りだけを移せることを確認する。 */
it("OpenCode retains raw thread identity and closes both transports after migration failure", async (context) => {
  const turn = input("root");
  const run = await migrationFixture(turn);
  /** 再試行を含む移行検証の終了時に一時領域を破棄する。 */
  context.after(run.dispose);
  run.fail(true);
  await assert.rejects(run.adapter.runSessionTurn(turn), (error: unknown) => {
    assert.ok(error instanceof ProviderTurnError);
    assert.equal(error.partialResult?.threadId, "root");
    return true;
  });
  assert.equal(run.getPrompt(), undefined);
  assert.equal(run.calls.filter((call) => call === "source:close").length, 1);
  assert.equal(run.calls.filter((call) => call === "target:close").length, 1);
  run.fail(false);
  const result = await run.adapter.runSessionTurn(turn);
  assert.equal(result.threadId, "native:root");
  assert.equal(
    run.calls.filter((call) => call === "target:import:root").length,
    1,
  );
  assert.equal(run.calls.filter((call) => call === "target:prompt").length, 1);
  assert.equal(run.calls.filter((call) => call === "source:close").length, 2);
  assert.equal(run.calls.filter((call) => call === "target:close").length, 2);
});

// @test-value v2
// kind = "contract"
// claim = "model一覧と通常turnは同じnative環境を使い保存Go keyで環境認証を上書きしない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/902" }
// fault = "一覧だけ専用DBへ接続するか保存keyをturn環境へ投影して認証先を変える"
// observable = "両transportへ渡すcwd・databasePath・環境keyと通常turnのnative参照"
// observation_boundary = "public-boundary"
// scope = "OpenCode adapter model and turn environment consistency"
// lifecycle = "permanent"
// risk_tags = ["authentication"]
// @end-test-value
/** モデル探索と通常ターンが同じネイティブ認証環境を使い、保存設定で環境認証を置換しない。 */
it("OpenCode model discovery and turns preserve the same native authentication environment", async () => {
  const previousKey = process.env.OPENCODE_API_KEY;
  process.env.OPENCODE_API_KEY = "synthetic-native-key";
  try {
    const turn = input();
    turn.appSettings.codingProviderSettings.opencode = {
      ...turn.appSettings.codingProviderSettings.opencode,
      apiKey: "synthetic-saved-key",
    };
    const run = fixture(turn);
    run.client.model.default = async () => ({
      location: { directory: turn.session.workspacePath },
      data: (await run.client.model.list()).data[0],
    });
    const transports: OpenCodeTransportOptions[] = [];
    const adapter = new OpenCodeAdapter({
      /** 探索とターンが受け取ったトランスポート設定を両方記録する。 */ createTransport:
        (options) => {
          transports.push(options);
          return {
            /** どちらの用途でも同じネイティブSDKスタブを返す。 */ start:
              async () => run.client,
            /** 外部プロセスを起動しないため終了要求に副作用を持たせない。 */ close:
              async () => {},
            /** 探索・実行とも終了状態を直ちに確認できるようにする。 */ whenClosed:
              () => Promise.resolve(),
          };
        },
    });
    await adapter.listModels({
      workspacePath: turn.session.workspacePath,
      appSettings: turn.appSettings,
    });
    assert.equal((await adapter.runSessionTurn(turn)).threadId, "native:root");
    assert.equal(transports.length, 2);
    for (const options of transports) {
      assert.equal(options.cwd, turn.session.workspacePath);
      assert.equal(options.databasePath, undefined);
      assert.equal(options.env?.OPENCODE_API_KEY, "synthetic-native-key");
    }
  } finally {
    if (previousKey === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = previousKey;
  }
});
