import assert from "node:assert/strict";
import test from "node:test";
import { validateSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";

import {
  getApprovalOptionsForProvider,
  getDefaultApprovalModeForProvider,
  getSandboxOptionsForProvider,
  getSandboxOptionsForProviderSelection,
} from "../../src-shared/settings/provider-runtime-options.js";

/**
 * Claude の固有モードが選択肢から漏れず、Claude と Codex がそれぞれの既定の承認方式を維持することを確かめる。
 * Claude の Accept Edits、Preapproved Only、Plan は新規選択用ではなく、保存済みの設定を引き継ぐために受け付ける。
 */
test("Claude preserves accepted internal approval values and the on-request default", () => {
  assert.deepEqual(
    new Set(getApprovalOptionsForProvider("claude").map(({ value }) => value)),
    new Set([
      "never",
      "on-request",
      "accept-edits",
      "dont-ask",
      "plan",
      "safety-focused",
    ]),
  );
  assert.equal(getDefaultApprovalModeForProvider("claude"), "on-request");
  assert.equal(getDefaultApprovalModeForProvider("codex"), "untrusted");
});

/** Claude の有効な承認・Reviewer・Speed の指定は送信時に保持し、非対応の組合せや他 Provider 向け固有モードは拒否することを確認する。 */
test("Claude permission options pass execution validation only for their supported provider", () => {
  const catalog = {
    id: "claude",
    label: "Claude",
    defaultModelId: "model",
    defaultReasoningEffort: "high" as const,
    models: [
      { id: "model", label: "Model", reasoningEfforts: ["high" as const] },
    ],
  };
  const options = {
    model: "model",
    reasoningEffort: "high",
    approvalMode: "on-request",
    codexSandboxMode: "workspace-write",
    codexSpeed: "fast",
    codexReviewer: "user",
    customAgentName: "",
  };
  for (const approvalMode of [
    "never",
    "on-request",
    "accept-edits",
    "dont-ask",
    "plan",
    "safety-focused",
  ]) {
    assert.deepEqual(
      validateSessionExecutionOptions({ ...options, approvalMode }, catalog),
      { ...options, approvalMode },
    );
  }
  assert.throws(
    () =>
      validateSessionExecutionOptions(
        { ...options, approvalMode: "untrusted" },
        catalog,
      ),
    /not supported by this provider/,
  );
  for (const approvalMode of ["never", "on-request"]) {
    const selected = { ...options, approvalMode, codexReviewer: "auto-review" };
    assert.deepEqual(
      validateSessionExecutionOptions(selected, catalog),
      selected,
    );
  }
  for (const approvalMode of ["accept-edits", "dont-ask", "plan"]) {
    assert.throws(
      () =>
        validateSessionExecutionOptions(
          { ...options, approvalMode, codexReviewer: "auto-review" },
          catalog,
        ),
      /reviewer is not supported with this approval mode/,
    );
  }
  for (const provider of ["codex", "copilot"]) {
    assert.deepEqual(
      getApprovalOptionsForProvider(provider).map(({ value }) => value),
      ["never", "on-request", "untrusted", "safety-focused"],
    );
    for (const approvalMode of ["accept-edits", "dont-ask", "plan"]) {
      assert.throws(
        () =>
          validateSessionExecutionOptions(
            { ...options, approvalMode },
            { ...catalog, id: provider },
          ),
        /not supported by this provider/,
      );
    }
  }
});

/** OpenCode の承認候補に Safety Focused を含めても、既定値は on-request のままであることを確認する。 */
test("OpenCode accepts Safety Focused without changing the existing approval default", () => {
  assert.deepEqual(
    getApprovalOptionsForProvider("opencode").map((option) => option.value),
    ["never", "on-request", "safety-focused"],
  );
  assert.equal(getDefaultApprovalModeForProvider("opencode"), "on-request");
});

/** Codex 向けの候補に Workspace への書込みを許す Sandbox が含まれることを確認する。 */
test("getSandboxOptionsForProvider は Codex provider に Sandbox 選択肢を返す", () => {
  const codexOptions = getSandboxOptionsForProvider("codex");

  assert.ok(codexOptions.some((option) => option.value === "workspace-write"));
});

/** コマンド隔離だけを公開する Provider には対応する二択を表示する。 */
test("Antigravity and Claude expose only the native sandbox toggle", () => {
  for (const provider of ["antigravity", "claude"]) {
    assert.deepEqual(
      getSandboxOptionsForProvider(provider).map(({ value }) => value),
      ["workspace-write", "danger-full-access"],
    );
  }
  assert.deepEqual(getSandboxOptionsForProvider(null), []);
});

/** OpenCode のツール許可を Sandbox として表示しない。 */
test("OpenCode has no sandbox choice", () => {
  assert.deepEqual(
    getSandboxOptionsForProviderSelection("opencode", "workspace-write"),
    [],
  );
});

/** Codex の選択肢から保存済みの Workspace Write が欠落しないことを確認する。 */
test("getSandboxOptionsForProviderSelection は Codex provider で保存済み値を選択肢に含める", () => {
  const options = getSandboxOptionsForProviderSelection(
    "codex",
    "workspace-write",
  );

  assert.ok(options.some((option) => option.value === "workspace-write"));
});
