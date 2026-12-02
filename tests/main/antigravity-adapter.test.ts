import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  agent,
  ndJsonStream,
  type AgentConnection,
  type NewSessionRequest,
  type ResumeSessionRequest,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk/unstable";
import { AntigravityAdapter } from "../../src-electron/providers/antigravity/antigravity-adapter.js";
import { AntigravityDiffs } from "../../src-electron/providers/antigravity/antigravity-diffs.js";
import {
  ProviderSteerNotSentError,
  ProviderTurnError,
} from "../../src-electron/providers/provider-runtime.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import type { ComposerAttachment } from "../../src-shared/session/runtime-state.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

const workspace = path.resolve("synthetic-antigravity");
const appSettings = createDefaultAppSettings();
const tierMeta = { antigravity: { tier: { id: "g1-synthetic-tier" } } };

/** モデルごとに異なる Depth を広告する合成の設定一覧。 */
function config(model = "fast", mode = "default"): SessionConfigOption[] {
  const depth = model === "fast" ? "low" : "high";
  return [
    {
      id: "runtime-model",
      type: "select",
      category: "model",
      name: "Model",
      currentValue: model,
      options: [
        { value: "fast", name: "Fast" },
        { value: "deep", name: "Deep" },
      ],
    },
    {
      id: "runtime-depth",
      type: "select",
      category: "thought_level",
      name: "Depth",
      currentValue: depth,
      options: [{ value: depth, name: depth }],
    },
    {
      id: "runtime-mode",
      type: "select",
      category: "mode",
      name: "Mode",
      currentValue: mode,
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];
}

/** SDK を両端に使い、独自の wire 模倣なしで production の request/notification を検査する。 */
function fixture(options: { nonPersonal?: boolean } = {}) {
  const calls = {
    sessions: [] as Array<NewSessionRequest | ResumeSessionRequest>,
    prompts: [] as unknown[],
    environments: [] as NodeJS.ProcessEnv[],
    sandboxEnabled: [] as Array<boolean | undefined>,
    closed: [] as string[],
    canceled: [] as string[],
    elicitation: [] as unknown[],
  };
  const hookClaimed = Promise.withResolvers<void>();
  const rejectedImageRead = Promise.withResolvers<void>();
  let connections = 0;
  /** 実 adapter の OS 接続だけを wire fixture に差し替え、認証・終端は通常実装を通す。 */
  const adapter = new AntigravityAdapter({
    /** 接続は SDK の一時ストリームなので、実行ファイルは検索しない。 */
    resolveExecutable: async () => "fixture-agy",
    /** agy が広告する機能と Session 状態をインメモリで返し、送信された要求を記録する。 */
    connect: (_executable, _cwd, env, clientApp, _spawn, sandboxEnabled) => {
      assert.ok(clientApp);
      calls.environments.push(env);
      calls.sandboxEnabled.push(sandboxEnabled);
      const request = new TransformStream<Uint8Array, Uint8Array>();
      const response = new TransformStream<Uint8Array, Uint8Array>();
      let currentModel = "fast";
      let currentMode = "default";
      /** 合成の native 側で hook との連携と ACP 通知の順序を再現する。 */
      const native: AgentConnection = agent()
        .onRequest("initialize", () => ({
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { resume: {}, additionalDirectories: {} },
            mcpCapabilities: { http: true },
            promptCapabilities: { image: true },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        }))
        .onRequest("session/new", ({ params }) => {
          calls.sessions.push(params);
          return {
            sessionId: `thread-${++connections}`,
            configOptions: config(),
            _meta: options.nonPersonal ? {} : tierMeta,
          };
        })
        .onRequest("session/resume", ({ params, client }) => {
          calls.sessions.push(params);
          void client.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "old playback" },
            },
          });
          return { configOptions: config(), _meta: tierMeta };
        })
        .onRequest("session/set_config_option", ({ params }) => {
          // 選択モデルに合わせて Depth の候補が変わる実ランタイムに合わせる。
          if (params.configId === "runtime-model")
            currentModel = String(params.value);
          if (params.configId === "runtime-mode")
            currentMode = String(params.value);
          return { configOptions: config(currentModel, currentMode) };
        })
        .onRequest("session/prompt", async ({ params, client, signal }) => {
          calls.prompts.push(params);
          if (
            params.prompt.some(
              (item) =>
                item.type === "text" && item.text.endsWith("denied-mcp-only"),
            )
          ) {
            // 読み取り専用 MCP の拒否を受けた native 側が、操作失敗だけで終わる経路を再現する。
            const permission = await client.request(
              "session/request_permission",
              {
                sessionId: params.sessionId,
                toolCall: {
                  toolCallId: "read-probe",
                  name: "read_probe",
                  kind: "other",
                  rawInput: {},
                },
                options: [
                  { optionId: "yes", name: "Allow once", kind: "allow_once" },
                  { optionId: "no", name: "Reject once", kind: "reject_once" },
                ],
              },
            );
            assert.deepEqual(permission, {
              outcome: { outcome: "selected", optionId: "no" },
            });
            await client.notify("session/update", {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "read-probe",
                status: "failed",
              },
            });
            return { stopReason: "end_turn" };
          }
          const steerMode = params.prompt.find(
            (item) =>
              item.type === "text" &&
              /steer-(ack|late|unknown|image|image-no-read|image-cancel|image-invalid)$/.test(
                item.text,
              ),
          );
          if (steerMode?.type === "text") {
            // 実際のループバックハンドラに native hook と同じ要求を通し、ACP 応答側では marker の echo を模擬する。
            const hookUrl = env.WITHMATE_AGY_STEER_HOOK;
            assert.ok(hookUrl);
            /** 指定した native セッションの hook を発火させる。 */
            const fireHook = async (
              event: string,
              sessionId = params.sessionId,
            ) =>
              fetch(hookUrl, {
                method: "POST",
                body: JSON.stringify({ sessionId, event }),
              });
            assert.equal(
              (await fireHook("PreInvocation", "different-native-session"))
                .status,
              409,
            );
            await fireHook("PreInvocation");
            if (steerMode.text.endsWith("steer-late"))
              return { stopReason: "end_turn" };
            const imageMode = steerMode.text.includes("steer-image");
            let delivery: { injectSteps?: { userMessage: string }[] } = {};
            for (let attempt = 0; attempt < (imageMode ? 20 : 1); attempt++) {
              delivery = await (await fireHook("PostInvocation")).json();
              if (delivery.injectSteps?.length) break;
              await wait(10);
            }
            if (steerMode.text.endsWith("steer-image-invalid")) {
              assert.deepEqual(delivery, {});
              return { stopReason: "end_turn" };
            }
            assert.ok(delivery.injectSteps?.[0]);
            assert.deepEqual(
              await (await fireHook("PostInvocation")).json(),
              {},
            );
            hookClaimed.resolve();
            if (steerMode.text.endsWith("steer-unknown")) {
              // Hook の取得後に ACP の受付通知を失った場合を作る。
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                }),
              );
              return { stopReason: "cancelled" };
            }
            const data = delivery.injectSteps[0].userMessage;
            await client.notify("session/update", {
              sessionId: "different-native-session",
              update: {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: data },
              },
            });
            await client.notify("session/update", {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: data },
              },
            });
            if (imageMode) {
              const names = JSON.parse(
                data.split("\n").at(-1) ?? "[]",
              ) as string[];
              assert.equal(names.length, 1);
              const image = names[0];
              assert.match(path.basename(image), /^image-[\w-]+\.png$/);
              /** 同じ tool ID でも別 session、別 path、画像でない結果は受付に使えない。 */
              const reportRead = async (
                sessionId: string,
                toolCallId: string,
                filename: string,
                status: "in_progress" | "completed" | "failed",
                text?: string,
              ) =>
                await client.notify("session/update", {
                  sessionId,
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId,
                    title: "File",
                    status,
                    kind: "read",
                    rawInput: { Path: filename },
                    ...(text
                      ? {
                          content: [
                            {
                              type: "content",
                              content: { type: "text", text },
                            },
                          ],
                        }
                      : {}),
                  },
                });
              const receipt = "Showing binary file of type image/png";
              await reportRead("foreign", "foreign", image, "in_progress");
              await reportRead(
                "foreign",
                "foreign",
                image,
                "completed",
                receipt,
              );
              await reportRead(
                params.sessionId,
                "wrong",
                image + ".other",
                "in_progress",
              );
              await reportRead(
                params.sessionId,
                "wrong",
                image,
                "completed",
                receipt,
              );
              await reportRead(
                params.sessionId,
                "not-an-image",
                image,
                "in_progress",
              );
              await reportRead(
                params.sessionId,
                "not-an-image",
                image,
                "completed",
                "not an image",
              );
              await reportRead(
                params.sessionId,
                "denied",
                image,
                "in_progress",
              );
              await reportRead(
                params.sessionId,
                "denied",
                image,
                "failed",
                receipt,
              );
              rejectedImageRead.resolve();
              if (steerMode.text.endsWith("steer-image-cancel")) {
                await new Promise<void>((resolve) =>
                  signal.addEventListener("abort", () => resolve(), {
                    once: true,
                  }),
                );
                return { stopReason: "cancelled" };
              }
              if (steerMode.text.endsWith("steer-image")) {
                await reportRead(
                  params.sessionId,
                  "read-image",
                  image,
                  "in_progress",
                );
                await reportRead(
                  params.sessionId,
                  "read-image",
                  image,
                  "completed",
                  receipt,
                );
              }
            }
            return { stopReason: "end_turn" };
          }
          await client.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "active-message",
              content: { type: "text", text: "active output" },
            },
          });
          await client.notify("session/update", {
            sessionId: "wrong-session",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "wrong output" },
            },
          });
          if (
            params.prompt.some(
              (item) => item.type === "text" && item.text.endsWith("details"),
            )
          ) {
            // 元の Session に属さない form は GUI に届かないことも検査する。
            const request = {
              mode: "form" as const,
              message: "Select a sample",
              requestedSchema: {
                type: "object" as const,
                required: ["choice"],
                properties: {
                  choice: { type: "string" as const, enum: ["sand", "stone"] },
                },
              },
            };
            calls.elicitation.push(
              await client.request("elicitation/create", {
                ...request,
                sessionId: "foreign-session",
              }),
            );
            calls.elicitation.push(
              await client.request("elicitation/create", {
                ...request,
                sessionId: params.sessionId,
              }),
            );
            for (const [toolCallId, status] of [
              ["edited", "completed"],
              ["failed", "failed"],
            ] as const) {
              // 完了した編集だけ差分として保存し、許可ルート外のファイルは投影しない。
              const editedPath = path.join(workspace, `${toolCallId}.txt`);
              await client.notify("session/update", {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId,
                  title: toolCallId,
                  status,
                  kind: "edit",
                  content: [
                    {
                      type: "diff",
                      path:
                        process.platform === "win32"
                          ? `/${editedPath.replaceAll("\\", "/")}`
                          : editedPath,
                      oldText: "old",
                      newText: "new",
                    },
                    {
                      type: "diff",
                      path: path.resolve("outside.txt"),
                      oldText: "outside secret",
                      newText: "outside",
                    },
                  ],
                },
              });
            }
            // 同じパスへの後続の大容量編集は content なしの終端で確定し、古い差分を失効させる。
            for (const [toolCallId, status, oldText, newText] of [
              ["first-edit", "completed", "A", "B"],
              ["large-edit", "in_progress", "B", "C".repeat(150_000)],
            ] as const) {
              await client.notify("session/update", {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId,
                  title: toolCallId,
                  kind: "edit",
                  status,
                  content: [
                    {
                      type: "diff",
                      path: path.join(workspace, "superseded.txt"),
                      oldText,
                      newText,
                    },
                  ],
                },
              });
            }
            await client.notify("session/update", {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "large-edit",
                status: "completed",
              },
            });
          }
          if (
            params.prompt.some(
              (item) => item.type === "text" && item.text.endsWith("pause"),
            )
          ) {
            await client.notify("session/update", {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tool-1",
                title: "Mock command",
                kind: "execute",
                rawInput: { command: "fixture" },
                status: "pending",
              },
            });
            // 応答が保留の承認を作り、同じ接続で取消が届くまで完了しない故障を検査する。
            await client.request(
              "session/request_permission",
              {
                sessionId: params.sessionId,
                toolCall: { toolCallId: "tool-1" },
                options: [
                  { optionId: "once", name: "Allow once", kind: "allow_once" },
                  {
                    optionId: "always",
                    name: "Always allow",
                    kind: "allow_always",
                  },
                  {
                    optionId: "none",
                    name: "Reject once",
                    kind: "reject_once",
                  },
                ],
              },
              { cancellationSignal: signal, stopWaitingOnCancel: true },
            );
          }
          if (
            params.prompt.some(
              (item) =>
                item.type === "text" && item.text.endsWith("permission-queue"),
            )
          ) {
            // 先頭の承認を待つ間に次の要求も送る。双方の ACP 受付時刻は GUI 表示より前になる。
            const requests = ["first", "second"].map((toolCallId) =>
              client.request("session/request_permission", {
                sessionId: params.sessionId,
                toolCall: {
                  toolCallId,
                  kind: "edit",
                  rawInput: { path: toolCallId },
                },
                options: [
                  { optionId: "yes", name: "Allow once", kind: "allow_once" },
                  { optionId: "no", name: "Reject once", kind: "reject_once" },
                ],
              }),
            );
            await Promise.all(requests);
          }
          return { stopReason: "end_turn" };
        })
        .onNotification("session/cancel", ({ params }) => {
          calls.canceled.push(params.sessionId);
        })
        .onRequest("session/close", ({ params }) => {
          calls.closed.push(params.sessionId);
        })
        .connect(ndJsonStream(response.writable, request.readable));
      const acp = clientApp.connect(
        ndJsonStream(request.writable, response.readable),
      );
      return {
        acp,
        ready: Promise.resolve(),
        /** 一つの接続だけを閉じ、他の Session の SDK stream を終了させない。 */
        async close() {
          acp.close();
          native.close();
        },
      };
    },
  });
  return {
    adapter,
    calls,
    hookClaimed: hookClaimed.promise,
    rejectedImageRead: rejectedImageRead.promise,
  };
}

/** Adapter の通常呼出しに渡す保存済み設定と、合成メッセージを構成する。 */
function turnInput(id: string, threadId = "", userMessage = "hello") {
  const session = buildNewSession({
    id,
    provider: "antigravity",
    workspacePath: workspace,
    workspaceLabel: "Synthetic",
    taskTitle: "Synthetic",
    branch: "",
    characterId: "mate",
    character: "Mate",
    characterIconPath: "",
    characterThemeColors: { main: "#fff", sub: "#000" },
    model: "deep",
    reasoningEffort: "high",
    approvalMode: "on-request",
  });
  session.threadId = threadId;
  return {
    appSettings,
    session,
    attachments: [],
    userMessage,
    executionOptions: captureSessionExecutionOptions(session),
    providerCatalog: {
      id: "antigravity",
      label: "Antigravity",
      models: [],
      defaultModelId: "deep",
      defaultReasoningEffort: "high",
    },
  };
}

/** 接続の Sandbox は受付済み Turn に従い、保存値の後からの変更を使わない。 */
test("Antigravity uses the captured sandbox setting for the new ACP connection", async () => {
  const { adapter, calls } = fixture();
  const input = turnInput("main");
  await adapter.runSessionTurn(input);
  input.session.providerSandboxMode = "workspace-write";
  await adapter.runSessionTurn({
    ...input,
    executionOptions: {
      ...input.executionOptions,
      providerSandboxMode: "danger-full-access",
    },
  });
  await adapter.runSessionTurn({
    ...input,
    executionOptions: captureSessionExecutionOptions(input.session),
  });
  assert.deepEqual(calls.sandboxEnabled, [true, false, true]);
});

/** 各モデル固有の Depth を取得し、再開時は同じ ID・新しい system 指示・現行 MCP token を使い、再生通知を取り込まない。 */
test("Antigravity uses advertised model configs and refreshes the same conversation at resume", async () => {
  const { adapter, calls } = fixture();
  const catalog = await adapter.listModels({
    appSettings,
    workspacePath: workspace,
  });
  assert.deepEqual(
    catalog.models.map((model) => model.reasoningEfforts),
    [["low"], ["high"]],
  );
  const first = await adapter.runSessionTurn({
    ...turnInput("main"),
    sessionInstructions: "first",
  });
  assert.ok(first.threadId);
  const resumed = await adapter.runSessionTurn({
    ...turnInput("main", first.threadId),
    sessionInstructions: "second",
    agentRuntimeBinding: {
      bindingId: "binding",
      bindingReference: "fixture-reference",
      providerId: "antigravity",
      executionGeneration: "generation",
      transport: "env",
      expiresAt: null,
      turnCapability: "fixture-capability",
      managedMcp: {
        glossaryUrl: "http://127.0.0.1:12345/mcp/glossary",
        sessionUrl: "http://127.0.0.1:12345/mcp/session",
        token: "fixture-token",
      },
    },
  });
  const resume = calls.sessions.at(-1);
  assert.ok(resume && "sessionId" in resume);
  assert.equal(resume.sessionId, first.threadId);
  assert.equal(
    calls.environments.at(-1)?.WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY,
    "fixture-capability",
  );
  assert.match(JSON.stringify(resume._meta), /Session Instructions.*second/);
  assert.doesNotMatch(
    JSON.stringify(calls.prompts),
    /Session Instructions|fixture-token/,
  );
  assert.equal(resume.mcpServers?.length, 2);
  assert.match(
    JSON.stringify(resume.mcpServers),
    /x-withmate-mcp-token.*fixture-token/,
  );
  assert.equal(resumed.assistantText, "active output");
  assert.equal(resumed.output?.finality, "unknown");
  assert.equal(calls.closed.at(-1), first.threadId);
});

/** 同じ native 要求に回答を返し、完了したルート内の編集だけを共通 artifact に保存する。 */
test("Antigravity routes blocking forms to the original session and preserves completed edit diffs", async () => {
  const { adapter, calls } = fixture();
  const observed: string[] = [];
  let requestId = "";
  const result = await adapter.runSessionTurn({
    ...turnInput("details", "", "details"),
    /** 合成フォームは候補の送信値で回答し、後で配達の ID を照合する。 */
    onElicitationRequest: (request) => {
      requestId = request.requestId;
      assert.equal(request.fields[0]?.type, "select");
      return { action: "accept", content: { choice: "stone" } };
    },
    /** 同一 prompt の完了で照合された要求だけを記録する。 */
    onElicitationDelivered: (id) => {
      observed.push(id);
    },
  });
  assert.ok(requestId);
  assert.deepEqual(observed, [requestId]);
  assert.deepEqual(calls.elicitation, [
    { action: "cancel" },
    { action: "accept", content: { choice: "stone" } },
  ]);
  assert.deepEqual(
    result.artifact?.changedFiles.map((file) => file.path),
    ["edited.txt"],
  );
  assert.equal(result.artifact?.changedFiles[0]?.diffRows[0]?.rightText, "new");
  assert.deepEqual(result.artifact?.runChecks, [
    { label: "File differences", value: "Partial" },
  ]);
});

/** 最新の native 設定にないモデルと個人契約を確認できない接続では prompt を一切送らない。 */
test("Antigravity rejects stale model selections and non-personal routes before prompting", async () => {
  const normal = fixture();
  const input = turnInput("normal");
  await assert.rejects(
    normal.adapter.runSessionTurn({
      ...input,
      executionOptions: { ...input.executionOptions, model: "removed" },
    }),
    /selected Antigravity model is unavailable/,
  );
  assert.equal(normal.calls.prompts.length, 0);
  const rejected = fixture({ nonPersonal: true });
  await assert.rejects(
    rejected.adapter.runSessionTurn(input),
    (err: ProviderTurnError) => err.reason === "auth",
  );
  assert.equal(rejected.calls.prompts.length, 0);
});

/** Main と Auxiliary の hook を並行させ、同じ ACP prompt の echo でだけ入力を確定する。 */
test(
  "Antigravity confirms Main and Auxiliary Steer on their owned prompt",
  { timeout: 5_000 },
  async () => {
    const { adapter, calls } = fixture();
    await Promise.all(
      (["main", "auxiliary"] as const).map(async (kind) => {
        const input = turnInput(kind, "", "steer-ack");
        let expected = "";
        let steer: Promise<{ turnId: string }> | undefined;
        await adapter.runSessionTurn(
          {
            ...input,
            runtimeOwner: { kind, id: kind, incarnationId: "fixture" },
          },
          (state) => {
            if (steer || !state.inputAvailable) return;
            assert.ok(state.turnId);
            expected = state.turnId;
            steer = adapter.steerSessionTurn({
              sessionId: kind,
              expectedTurnId: expected,
              userMessage: `Follow-up for ${kind}`,
              attachments: [],
            });
            void steer.catch(() => undefined);
          },
        );
        assert.ok(steer);
        assert.deepEqual(await steer, { turnId: expected });
        await assert.rejects(
          adapter.steerSessionTurn({
            sessionId: kind,
            expectedTurnId: expected,
            userMessage: "late",
            attachments: [],
          }),
          ProviderSteerNotSentError,
        );
      }),
    );
    assert.equal(calls.prompts.length, 2);
  },
);

/** 終端が先なら未送信、hook 取得後に取り消して受付通知を失えば結果不明として閉じ、二重送信しない。 */
test(
  "Antigravity distinguishes undelivered Steer from canceled unknown outcome without starting another prompt",
  { timeout: 5_000 },
  async () => {
    for (const mode of ["late", "unknown"]) {
      const { adapter, calls, hookClaimed } = fixture();
      const controller = new AbortController();
      let result: Promise<unknown> | undefined;
      const prompt = adapter.runSessionTurn(
        { ...turnInput(mode, "", `steer-${mode}`), signal: controller.signal },
        (state) => {
          if (result || !state.inputAvailable) return;
          assert.ok(state.turnId);
          result = adapter
            .steerSessionTurn({
              sessionId: mode,
              expectedTurnId: state.turnId,
              userMessage: "One input",
              attachments: [],
            })
            .then(
              (value) => value,
              (error: unknown) => error,
            );
        },
      );
      if (mode === "unknown") {
        // 背後の受付が確認できていない Turn を取り消し、その後の空応答を成功にはしない。
        const canceled = assert.rejects(
          prompt,
          (error: ProviderTurnError) => error.canceled,
        );
        await hookClaimed;
        controller.abort();
        await canceled;
        const error = await result;
        assert.ok(error instanceof Error);
        assert.ok(!(error instanceof ProviderSteerNotSentError));
        assert.match(error.message, /did not confirm/);
      } else {
        // 最初の hook の後、入力を取得する前に通常終端が来る場合を作る。
        await prompt;
        assert.ok((await result) instanceof ProviderSteerNotSentError);
      }
      assert.equal(calls.prompts.length, 1);
    }
  },
);

/** 同じ prompt の読み取りが揃ったときだけ画像の受付を確定し、未知の結果を別 prompt へ送らない。 */
test("Antigravity confirms image Steer only after the owned native image read", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "withmate-ix-"));
  try {
    const filename = path.join(directory, "picture.png");
    const invalidName = path.join(directory, "invalid.png");
    await writeFile(
      filename,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAzQAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    await writeFile(invalidName, "not a picture");
    for (const mode of [
      "image",
      "image-no-read",
      "image-cancel",
      "image-invalid",
    ]) {
      const { adapter, calls, rejectedImageRead } = fixture();
      const controller = new AbortController();
      const attachment: ComposerAttachment = {
        id: "picture",
        source: "markdown-image",
        kind: "image",
        absolutePath: mode === "image-invalid" ? invalidName : filename,
        displayPath: "picture.png",
        workspaceRelativePath: null,
        isOutsideWorkspace: true,
      };
      let steer: Promise<unknown> | undefined;
      const prompt = adapter.runSessionTurn(
        { ...turnInput(mode, "", `steer-${mode}`), signal: controller.signal },
        (state) => {
          if (steer || !state.inputAvailable) return;
          assert.ok(state.turnId);
          steer = adapter
            .steerSessionTurn({
              sessionId: mode,
              expectedTurnId: state.turnId,
              userMessage: "The picture",
              attachments: [attachment],
            })
            .catch((error: unknown) => error);
        },
      );
      if (mode === "image-cancel") {
        const canceled = assert.rejects(
          prompt,
          (error: ProviderTurnError) => error.canceled,
        );
        await rejectedImageRead;
        controller.abort();
        await canceled;
      } else {
        await prompt;
      }
      assert.ok(steer);
      const result = await steer;
      if (mode === "image") {
        assert.ok(result && typeof result === "object" && "turnId" in result);
      } else if (mode === "image-invalid") {
        assert.ok(result instanceof ProviderSteerNotSentError);
      } else {
        assert.ok(
          result instanceof Error &&
            !(result instanceof ProviderSteerNotSentError),
        );
        assert.match(result.message, /did not confirm/);
      }
      assert.equal(calls.prompts.length, 1);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/** 承認待ちで取り消しても取得済み本文を返し、並走する別 Session の応答と接続は維持する。 */
test(
  "Antigravity cancellation with a pending permission is scoped to its session",
  { timeout: 5_000 },
  async () => {
    const { adapter, calls } = fixture();
    const controller = new AbortController();
    const approval = Promise.withResolvers<AbortSignal>();
    const canceled = adapter.runSessionTurn({
      ...turnInput("first", "", "pause"),
      signal: controller.signal,
      /** GUI に見せた承認を保留し、当該 Turn の終了で同じ signal が失効することを観測する。 */
      onApprovalRequest: (request, signal, review) => {
        assert.ok(signal);
        assert.equal(request.summary, "Mock command");
        assert.equal(request.details, '{"command":"fixture"}');
        assert.deepEqual(
          (review?.operation as { toolCall: { rawInput: unknown } }).toolCall
            .rawInput,
          { command: "fixture" },
        );
        approval.resolve(signal);
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve("deny"), {
            once: true,
          }),
        );
      },
    });
    const outcome = canceled.then(
      (result) => result,
      (error: unknown) => error,
    );
    const signal = await approval.promise;
    const other = adapter.runSessionTurn(turnInput("parallel"));
    controller.abort();
    const error = await outcome;
    assert.ok(error instanceof ProviderTurnError, JSON.stringify(error));
    assert.equal(error.canceled, true);
    assert.equal(error.partialResult.assistantText, "active output");
    const result = await other;
    assert.equal(result.assistantText, "active output");
    assert.equal(signal.aborted, true);
    assert.equal(calls.canceled.length, 1);
    assert.notEqual(calls.canceled[0], result.threadId);
    assert.equal(calls.closed.length, 2);
  },
);

/** 待機中に入力世代が変わっても、ACP 受付済みの後続承認が新しい根拠で判定されたことにしない。 */
test(
  "Antigravity captures permission evidence before waiting for the GUI",
  { timeout: 5_000 },
  async () => {
    const { adapter } = fixture();
    const secondCaptured = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<"deny">();
    let revision = 0;
    let captured = 0;
    const current: boolean[] = [];
    const result = adapter.runSessionTurn({
      ...turnInput("queued-permissions", "", "permission-queue"),
      /** 受信時点の世代を控え、2件目到着後の入力変更を試験側へ通知する。 */
      captureApprovalInput: () => {
        const requestRevision = revision;
        if (++captured === 2) secondCaptured.resolve();
        return () => requestRevision === revision;
      },
      /** 表示順を維持して1件目を待たせ、各要求が持つ根拠の有効性を記録する。 */
      onApprovalRequest: (_request, _signal, review) => {
        current.push(review?.isCurrent?.() === true);
        return current.length === 1 ? releaseFirst.promise : "deny";
      },
    });
    await secondCaptured.promise;
    revision++;
    releaseFirst.resolve("deny");
    assert.equal((await result).assistantText, "active output");
    assert.deepEqual(current, [true, false]);
  },
);

/** 操作を拒否した結果、失敗通知だけで本文が届かなければ、操作履歴を残して失敗を返す。 */
test("Antigravity reports an empty turn after a denied tool", async () => {
  const { adapter, calls } = fixture();
  await assert.rejects(
    adapter.runSessionTurn({
      ...turnInput("empty-after-denial", "", "denied-mcp-only"),
      /** WithMate の承認仲介から拒否が返った場合を検証する。 */
      onApprovalRequest: () => "deny",
    }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderTurnError);
      assert.match(error.message, /without an assistant response/);
      assert.equal(error.partialResult.assistantText, "");
      assert.equal(
        error.partialResult.artifact?.operationTimeline?.[0]?.status,
        "failed",
      );
      return true;
    },
  );
  assert.equal(calls.prompts.length, 1);
});

/** 容量超過した差分は展開せず、通常サイズの完了済み編集は省略の有無と一緒に返す。 */
test("Antigravity bounds native diff expansion and reports partial output", () => {
  const diffs = new AntigravityDiffs(workspace, []);
  diffs.update(
    undefined,
    [
      {
        type: "diff",
        path: path.join(workspace, "verbose.txt"),
        oldText: null,
        newText: "row\n".repeat(12_000),
      },
    ],
    "edit",
    "completed",
  );
  const pending = diffs.update(
    undefined,
    [
      {
        type: "diff",
        path: path.join(workspace, "oversize.txt"),
        oldText: null,
        newText: "z".repeat(150_000),
      },
    ],
    "edit",
    "in_progress",
  );
  diffs.update(pending, undefined, "edit", "completed");
  diffs.update(
    undefined,
    [
      {
        type: "diff",
        path: path.join(workspace, "small.txt"),
        oldText: "old",
        newText: "new",
      },
    ],
    "edit",
    "completed",
  );
  const files = diffs.changedFiles();
  assert.deepEqual(
    files.map(({ path, diffRows }) => [path, diffRows.length]),
    [
      ["verbose.txt", 0],
      ["small.txt", 1],
    ],
  );
  assert.equal(diffs.partial, true);
});

/** 大きすぎる B→C は成功時だけ A→B を失効させる。失敗・明示置換のときは Partial にしない。 */
test("Antigravity commits omission only for the effective successful tool content", () => {
  for (const terminal of [
    "completed",
    "failed",
    "replacement",
    "empty",
  ] as const) {
    const diffs = new AntigravityDiffs(workspace, []);
    /** 合成ファイルの前後を ACP diff block として送る。 */
    const change = (file: string, oldText: string, newText: string) => ({
      type: "diff" as const,
      path: path.join(workspace, file),
      oldText,
      newText,
    });
    diffs.update(
      undefined,
      [change("target.txt", "A", "B"), change("other.txt", "X", "Y")],
      "edit",
      "completed",
    );
    const pending = diffs.update(
      undefined,
      [change("target.txt", "B", "C".repeat(150_000))],
      "edit",
      "in_progress",
    );
    assert.equal(diffs.partial, false);
    if (terminal === "replacement") {
      const next = diffs.update(
        pending,
        [change("target.txt", "B", "Final")],
        "edit",
        "in_progress",
      );
      diffs.update(next, undefined, "edit", "completed");
    } else {
      diffs.update(
        pending,
        terminal === "empty" ? [] : undefined,
        "edit",
        terminal === "failed" ? "failed" : "completed",
      );
    }
    const files = diffs.changedFiles();
    assert.deepEqual(
      files.map((file) => file.path),
      terminal === "completed" ? ["other.txt"] : ["target.txt", "other.txt"],
    );
    if (terminal === "replacement") {
      const expected = new AntigravityDiffs(workspace, []);
      expected.update(
        undefined,
        [change("target.txt", "A", "Final")],
        "edit",
        "completed",
      );
      assert.deepEqual(files[0], expected.changedFiles()[0]);
    }
    assert.equal(diffs.partial, terminal === "completed");
  }
});

/** ACP 拡張情報を保持せず、差分を確定するために必要な三フィールドだけを保留する。 */
test("Antigravity strips ACP extension data before retaining diff content", () => {
  const diffs = new AntigravityDiffs(workspace, []);
  const pending = diffs.update(
    undefined,
    [
      {
        type: "diff",
        path: path.join(workspace, "allowed.txt"),
        oldText: "before",
        newText: "after",
        _meta: { unused: "opaque".repeat(200_000) },
      },
    ],
    "edit",
    "in_progress",
  );
  assert.deepEqual(pending, {
    bytes: 22,
    changes: [{ path: "allowed.txt", before: "before", after: "after" }],
  });
  diffs.update(pending, undefined, "edit", "completed");
  assert.equal(diffs.changedFiles().length, 1);
  assert.equal(diffs.partial, false);
});
