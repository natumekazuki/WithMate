import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  agent,
  ndJsonStream,
  type SessionConfigOption,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { openAntigravityApprovalReviewer } from "../../src-electron/providers/antigravity/antigravity-approval-reviewer.js";
import {
  APPROVAL_REVIEW_DECIDE_TOOL,
  APPROVAL_REVIEW_NATIVE_SERVER,
  type ApprovalReviewMcpScope,
} from "../../src-electron/providers/approval-reviewer.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

/** 完全な承認要求と通知済み ID の承認を受け付け、審査結果には同じ依頼と本人入力の根拠を要求する。 */
test("Antigravity reviewer accepts one structured decision for an evidenced request", async () => {
  for (const condition of [
    "complete",
    "stale-evidence",
    "no-evidence",
    "no-gate",
    "canceled",
  ] as const) {
    const controller = new AbortController();
    const opened = new TransformStream<Uint8Array, Uint8Array>();
    const returned = new TransformStream<Uint8Array, Uint8Array>();
    const sessionId = "review-fixture";
    const configOptions: SessionConfigOption[] = [
      {
        id: "model",
        category: "model",
        name: "Model",
        type: "select",
        currentValue: "fixture",
        options: [{ value: "fixture", name: "Fixture" }],
      },
      {
        id: "thought_level",
        category: "thought_level",
        name: "Depth",
        type: "select",
        currentValue: "high",
        options: [{ value: "high", name: "High" }],
      },
      {
        id: "mode",
        category: "mode",
        name: "Mode",
        type: "select",
        currentValue: "plan",
        options: [{ value: "plan", name: "Plan" }],
      },
    ];
    let scope: ApprovalReviewMcpScope;
    let cwd: string;
    let toolsClosed = false;
    let readStartedEarlier: (() => void) | undefined;
    let promptCount = 0;
    let permissionChecksCompleted = 0;
    /** 審査専用の ACP 通知・要求を送る合成 Agent。 */
    const native = agent()
      .onRequest(
        "session/new",
        /** 起動先と MCP が専用審査のものだけであることを確認する。 */
        ({ params }) => {
          assert.equal(params.cwd, cwd);
          assert.deepEqual(
            params.mcpServers?.map(({ name }) => name),
            ["withmate-review"],
          );
          return { sessionId, configOptions };
        },
      )
      .onRequest("session/prompt", async ({ params, client }) => {
        promptCount++;
        assert.equal(params.sessionId, sessionId);
        const request = params.prompt[0];
        assert.equal(request.type, "text");
        if (request.type !== "text") throw new Error("missing prompt");
        const { requestId } = JSON.parse(request.text) as { requestId: string };
        if (condition !== "no-gate")
          await writeFile(path.join(cwd, "gate"), JSON.stringify(sessionId));
        if (
          condition === "complete" ||
          condition === "stale-evidence" ||
          condition === "no-gate"
        ) {
          const title = `Run mcp_${APPROVAL_REVIEW_NATIVE_SERVER}_${APPROVAL_REVIEW_DECIDE_TOOL}`;
          /** 通知・承認の順と審査会話の区別を、SDK を挟んで実際に通す。 */
          const notify = (
            owner: string,
            toolCallId: string,
            toolTitle = title,
          ) =>
            client.notify("session/update", {
              sessionId: owner,
              update: {
                sessionUpdate: "tool_call",
                toolCallId,
                title: toolTitle,
                kind: "other",
                status: "pending",
              },
            });
          /** 同じ SDK ストリームで自己完結する要求と通知による補完が必要な要求を比較する。 */
          const permission = (
            owner: string,
            toolCallId: string,
            details?: Pick<ToolCallUpdate, "title" | "kind">,
          ) =>
            client.request("session/request_permission", {
              sessionId: owner,
              toolCall: { toolCallId, ...details },
              options: [
                { optionId: "yes", kind: "allow_once", name: "Allow" },
                { optionId: "no", kind: "reject_once", name: "Reject" },
              ],
            });
          const toolCallId = `known-${promptCount}`;
          await notify(sessionId, toolCallId);
          await notify("different-review", "foreign");
          await notify(sessionId, "unlisted", "Run mcp_outside_other");
          await notify(sessionId, "terminal");
          await client.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "terminal",
              status: "completed",
            },
          });
          const complete = { title, kind: "other" } as const;
          const validOption = condition === "no-gate" ? "no" : "yes";
          for (const [id, details] of [
            [`without-notice-${promptCount}`, complete],
            [toolCallId, undefined],
          ] as const) {
            assert.deepEqual(await permission(sessionId, id, details), {
              outcome: { outcome: "selected", optionId: validOption },
            });
          }
          for (const [owner, id, details] of [
            ["different-review", toolCallId],
            ["different-review", "complete-foreign", complete],
            [sessionId, "foreign"],
            [sessionId, "unlisted", complete],
            [sessionId, "unknown"],
            [sessionId, "no-kind", { title }],
            [sessionId, "no-title", { kind: "other" }],
            [
              sessionId,
              "outside",
              { title: "Run mcp_outside_other", kind: "other" },
            ],
            [sessionId, "terminal", complete],
            [
              sessionId,
              toolCallId,
              { title: "Run mcp_outside_other", kind: "other" },
            ],
            [sessionId, toolCallId, { title, kind: "execute" }],
            ...(promptCount === 2 ? [[sessionId, "known-1"] as const] : []),
          ] as const) {
            assert.deepEqual(
              await permission(owner, id, details),
              {
                outcome: { outcome: "selected", optionId: "no" },
              },
              id,
            );
          }
          if (condition === "complete") {
            // 上限外の通知があっても、矛盾する完全要求を「通知なし」と誤認しない。
            const untrackedId = "large-id".repeat(100);
            await notify(sessionId, untrackedId, "Run mcp_outside_other");
            assert.deepEqual(
              await permission(sessionId, untrackedId, complete),
              {
                outcome: { outcome: "selected", optionId: "no" },
              },
            );
            assert.deepEqual(await permission(sessionId, toolCallId), {
              outcome: { outcome: "selected", optionId: "yes" },
            });
          }
          permissionChecksCompleted++;
        }
        const stale = condition === "stale-evidence" && promptCount === 2;
        if (stale) readStartedEarlier?.();
        else if (condition !== "no-evidence") {
          scope.captureUserEvidenceRead()?.();
          readStartedEarlier = scope.captureUserEvidenceRead();
        }
        const response = {
          decision: "allow_once",
          reason: "Exact request.",
        } as const;
        assert.equal(scope.submit("previous", response), false);
        assert.equal(
          scope.submit(requestId, response),
          condition !== "no-evidence" && !stale,
        );
        assert.equal(scope.submit(requestId, response), false);
        if (condition === "canceled") controller.abort();
        return { stopReason: "end_turn" };
      })
      .connect(ndJsonStream(returned.writable, opened.readable));
    const reviewer = await openAntigravityApprovalReviewer(
      {
        selection: {
          providerId: "antigravity",
          model: "fixture",
          reasoningEffort: "high",
        },
        workspacePath: "unused-original-workspace",
        appSettings: createDefaultAppSettings(),
        binding: {
          bindingId: "fixture",
          bindingReference: "fixture",
          executionGeneration: "fixture",
          providerId: "antigravity",
          transport: "env",
          expiresAt: null,
        },
        signal: controller.signal,
      },
      {
        /** SDK のもう片側だけを fixture にし、保存 workspace を審査に渡さない。 */
        async open(isolated, app) {
          cwd = isolated;
          assert.notEqual(isolated, "unused-original-workspace");
          const acp = app.connect(
            ndJsonStream(opened.writable, returned.readable),
          );
          return {
            agent: acp.agent,
            /** fixture の審査専用ストリームだけを停止する。 */
            async close() {
              acp.close();
              native.close();
            },
          };
        },
        /** 個人契約の確認は別の Adapter テストで行う。 */
        requirePersonalTier() {},
        /** 構造化 MCP callback を、メモリー内の fixture に渡す。 */
        openTools(nextScope) {
          scope = nextScope;
          return {
            url: "http://127.0.0.1:4000/mcp/review",
            token: "fixture-token",
            /** 審査側が閉じたことを記録する。 */
            close() {
              toolsClosed = true;
            },
          };
        },
      },
    );
    try {
      const decision = reviewer.review(
        JSON.stringify({ pendingOperation: "fixture" }),
      );
      if (condition === "complete" || condition === "stale-evidence")
        assert.deepEqual(await decision, {
          decision: "allow_once",
          reason: "Exact request.",
        });
      else await assert.rejects(decision);
      if (condition === "stale-evidence")
        await assert.rejects(
          reviewer.review(
            JSON.stringify({ pendingOperation: "second fixture" }),
          ),
          /did not confirm a structured review for this request/,
        );
    } finally {
      await reviewer.close();
    }
    assert.equal(toolsClosed, true);
    // 期待された審査失敗が、fixture 内の承認アサーション失敗を隠さないようにする。
    assert.equal(
      permissionChecksCompleted,
      condition === "stale-evidence"
        ? 2
        : condition === "complete" || condition === "no-gate"
          ? 1
          : 0,
    );
  }
});
