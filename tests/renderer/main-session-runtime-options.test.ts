import assert from "node:assert/strict";
import test from "node:test";
import {
  runMainRuntimeOptionOperation,
  type MainRuntimeOption,
} from "../../src/chat/runtime/main-session-mutation-operations.js";
import {
  buildNewSession,
  type Session,
} from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";

// @test-value v2
// kind = "contract"
// claim = "実行中Mainでも次送信用の設定を変更でき、読み取り専用、非対応、同一選択では保存しない"
// oracle = { type = "contract", ref = "src/chat/runtime/main-session-mutation-operations.ts" }
// fault = "実行中の選択を拒否する、元Sessionを書き換える、非対応の自動審査を受け付ける"
// observable = "保存した実行設定、変更前の捕捉値、拒否時の戻り値と保存件数"
// observation_boundary = "public-boundary"
// scope = "main runtime option running selection"
// lifecycle = "permanent"
// impact = "次依頼を準備できず、または現在Turnの条件が予期せず変わる"
// distinction = "service testではRenderer helperのrunning拒否とprovider別分岐を通らない"
// @end-test-value
/** 実行中のTurnに捕捉された設定を保持しつつ、次送信用の設定変更に許可条件が適用されることを確認する。 */
test("実行中Mainは次送信用の対応設定を編集できる", async () => {
  const session: Session = {
    ...buildNewSession({
      id: "running-options",
      taskTitle: "Options",
      approvalMode: "on-request",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "character",
      character: "Character",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    }),
    status: "running",
    runState: "running",
    model: "model-a",
    reasoningEffort: "medium",
  };
  const captured = captureSessionExecutionOptions(session);
  let writes = 0;
  const cases: Array<{
    option: MainRuntimeOption;
    field: keyof typeof captured;
    expected: string;
  }> = [
    {
      option: { kind: "approval-choice", value: "auto-run" },
      field: "approvalMode",
      expected: "never",
    },
    {
      option: { kind: "codex-sandbox-mode", value: "danger-full-access" },
      field: "codexSandboxMode",
      expected: "danger-full-access",
    },
    {
      option: { kind: "codex-speed", value: "fast" },
      field: "codexSpeed",
      expected: "fast",
    },
    {
      option: { kind: "approval-choice", value: "auto-review" },
      field: "codexReviewer",
      expected: "auto-review",
    },
    {
      option: {
        kind: "model",
        value: {
          id: "model-b",
          label: "B",
          reasoningEfforts: ["medium", "high"],
        },
      },
      field: "model",
      expected: "model-b",
    },
    {
      option: { kind: "reasoning-effort", value: "high" },
      field: "reasoningEffort",
      expected: "high",
    },
  ];
  const input: Omit<
    Parameters<typeof runMainRuntimeOptionOperation>[0],
    "option"
  > = {
    session,
    isReadOnly: false,
    providerCatalog: {
      id: "codex",
      label: "Codex",
      defaultModelId: "model-a",
      defaultReasoningEffort: "medium",
      models: [
        { id: "model-a", label: "A", reasoningEfforts: ["medium", "high"] },
        { id: "model-b", label: "B", reasoningEfforts: ["medium", "high"] },
      ],
    },
    /** 変更案をそのまま返し、拒否された操作が保存に到達しないことを件数で区別する。 */
    persist: async (next) => {
      writes += 1;
      return next;
    },
    /** 時刻ラベルを固定して設定変更だけを比較する。 */
    createTimestampLabel: () => "now",
  };
  for (const { option, field, expected } of cases) {
    assert.equal(
      (await runMainRuntimeOptionOperation({ ...input, option }))?.[field],
      expected,
    );
  }
  assert.equal(
    (
      await runMainRuntimeOptionOperation({
        ...input,
        session: { ...session, provider: "copilot" },
        option: { kind: "custom-agent", value: "reviewer" },
      })
    )?.customAgentName,
    "reviewer",
  );
  assert.equal(
    await runMainRuntimeOptionOperation({
      ...input,
      isReadOnly: true,
      option: cases[0]!.option,
    }),
    null,
  );
  assert.equal(
    await runMainRuntimeOptionOperation({
      ...input,
      session: { ...session, provider: "copilot" },
      option: { kind: "approval-choice", value: "auto-review" },
    }),
    null,
  );
  assert.deepEqual(captureSessionExecutionOptions(session), captured);
  const claude = {
    ...session,
    provider: "claude",
    codexReviewer: "auto-review" as const,
  };
  assert.equal(
    await runMainRuntimeOptionOperation({
      ...input,
      session: claude,
      option: { kind: "approval-choice", value: "auto-review" },
    }),
    null,
  );
  const autoRun = await runMainRuntimeOptionOperation({
    ...input,
    session: claude,
    option: { kind: "approval-choice", value: "auto-run" },
  });
  assert.equal(autoRun?.approvalMode, "never");
  assert.equal(autoRun?.codexReviewer, "auto-review");
  assert.equal(writes, 8);
});
