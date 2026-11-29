import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
  agent,
  ndJsonStream,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk/unstable";
import { openAntigravityApprovalReviewer } from "../../src-electron/providers/antigravity/antigravity-approval-reviewer.js";
import {
  APPROVAL_REVIEW_DECIDE_TOOL,
  APPROVAL_REVIEW_NATIVE_SERVER,
  type ApprovalReviewMcpScope,
} from "../../src-electron/providers/approval-reviewer.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

/** 正規の ACP 審査結果と、保留依頼・履歴閲覧の根拠が揃うケースだけを区別する。 */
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
        if (condition === "complete" || condition === "stale-evidence") {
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
          /** 要求には通常 ID しか載せず、必要な否定例だけ現行通知と矛盾する title を入れる。 */
          const permission = (
            owner: string,
            toolCallId: string,
            requestTitle?: string,
          ) =>
            client.request("session/request_permission", {
              sessionId: owner,
              toolCall: { toolCallId, title: requestTitle },
              options: [
                { optionId: "yes", kind: "allow_once", name: "Allow" },
                { optionId: "no", kind: "reject_once", name: "Reject" },
              ],
            });
          const toolCallId = `known-${promptCount}`;
          await notify(sessionId, toolCallId);
          await notify("different-review", "foreign");
          await notify(sessionId, "unlisted", "Run mcp_outside_other");
          assert.deepEqual(await permission(sessionId, toolCallId), {
            outcome: { outcome: "selected", optionId: "yes" },
          });
          for (const check of [
            ["different-review", toolCallId],
            [sessionId, "foreign"],
            [sessionId, "unlisted", title],
            [sessionId, "unknown", title],
            [sessionId, toolCallId, "Run mcp_outside_other"],
            ...(promptCount === 2 ? [[sessionId, "known-1"]] : []),
          ]) {
            assert.deepEqual(await permission(check[0], check[1], check[2]), {
              outcome: { outcome: "selected", optionId: "no" },
            });
          }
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
        );
    } finally {
      await reviewer.close();
    }
    assert.equal(toolsClosed, true);
  }
});
