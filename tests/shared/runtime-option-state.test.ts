import assert from "node:assert/strict";
import test from "node:test";

import {
  buildSessionWithCodexSandboxMode,
  buildSessionWithModelChange,
  buildSessionWithReasoningEffort,
  resolveRuntimeOptionValue,
} from "../../src/settings/runtime-option-state.js";
import type { ModelCatalogProvider } from "../../src-shared/settings/model-catalog.js";

const providerCatalog = {
  id: "codex",
  label: "Codex",
  defaultModelId: "gpt-default",
  defaultReasoningEffort: "medium",
  models: [
    {
      id: "gpt-default",
      label: "GPT Default",
      reasoningEfforts: ["low", "medium", "high"],
    },
    {
      id: "gpt-fast",
      label: "GPT Fast",
      defaultReasoningEffort: "minimal",
      reasoningEfforts: ["minimal", "low"],
    },
  ],
} satisfies ModelCatalogProvider;

/** Codex の Sandbox を read-only に変えた場合、元の Session に新しいモードと時刻を反映する。 */
test("buildSessionWithCodexSandboxMode は sandbox mode と updatedAt を反映する", () => {
  const session = {
    id: "session-1",
    codexSandboxMode: "workspace-write" as const,
    provider: "codex",
    updatedAt: "2026-06-07T00:00:00.000Z",
  };

  const nextSession = buildSessionWithCodexSandboxMode(
    session,
    "read-only",
    "2026-06-07T01:00:00.000Z",
  );

  assert.deepEqual(nextSession, {
    id: "session-1",
    codexSandboxMode: "read-only",
    provider: "codex",
    updatedAt: "2026-06-07T01:00:00.000Z",
  });
});

/** 選択済み Sandbox を選び直しただけなら、変更後のレコードを生成しない。 */
test("buildSessionWithCodexSandboxMode は同じ sandbox mode なら no-op を返す", () => {
  const session = {
    id: "session-1",
    codexSandboxMode: "workspace-write" as const,
    updatedAt: "2026-06-07T00:00:00.000Z",
  };

  assert.equal(
    buildSessionWithCodexSandboxMode(
      session,
      "workspace-write",
      "2026-06-07T01:00:00.000Z",
    ),
    null,
  );
});

/** 移行先モデルで high を使えない場合に、選択したモデルとその既定の minimal を時刻とともに反映する。 */
test("buildSessionWithModelChange は model catalog selection を session patch に反映する", () => {
  const session = {
    id: "session-1",
    model: "gpt-default",
    reasoningEffort: "high" as const,
    updatedAt: "2026-06-07T00:00:00.000Z",
  };

  const nextSession = buildSessionWithModelChange(
    session,
    providerCatalog.models.find((model) => model.id === "gpt-fast")!,
    "2026-06-07T01:00:00.000Z",
  );

  assert.deepEqual(nextSession, {
    id: "session-1",
    model: "gpt-fast",
    reasoningEffort: "minimal",
    updatedAt: "2026-06-07T01:00:00.000Z",
  });
});

/** GPT Fast を維持して、選択した minimal と更新時刻を反映する。 */
test("buildSessionWithReasoningEffort は reasoning effort selection を session patch に反映する", () => {
  const session = {
    id: "session-1",
    model: "gpt-fast",
    reasoningEffort: "low" as const,
    updatedAt: "2026-06-07T00:00:00.000Z",
  };

  const nextSession = buildSessionWithReasoningEffort(
    session,
    providerCatalog,
    "minimal",
    "2026-06-07T01:00:00.000Z",
  );

  assert.deepEqual(nextSession, {
    id: "session-1",
    model: "gpt-fast",
    reasoningEffort: "minimal",
    updatedAt: "2026-06-07T01:00:00.000Z",
  });
});

/** モデルと深度の更新は承認とは異なり、同じ選択でも指定時刻付きの Session を返すことを確認する。 */
test("model / reasoning effort helper は同じ選択でも既存どおり patch を返す", () => {
  const session = {
    id: "session-1",
    model: "gpt-default",
    reasoningEffort: "medium" as const,
    updatedAt: "2026-06-07T00:00:00.000Z",
  };

  assert.deepEqual(
    buildSessionWithModelChange(
      session,
      providerCatalog.models.find((model) => model.id === "gpt-default")!,
      "2026-06-07T01:00:00.000Z",
    ),
    {
      id: "session-1",
      model: "gpt-default",
      reasoningEffort: "medium",
      updatedAt: "2026-06-07T01:00:00.000Z",
    },
  );
  assert.deepEqual(
    buildSessionWithReasoningEffort(
      session,
      providerCatalog,
      "medium",
      "2026-06-07T01:00:00.000Z",
    ),
    {
      id: "session-1",
      model: "gpt-default",
      reasoningEffort: "medium",
      updatedAt: "2026-06-07T01:00:00.000Z",
    },
  );
});

/** モデル変更は一覧外でも指定候補の定義を使い、深度変更は SDK 固有の値を汎用値へ置き換えない。 */
test("model helperは選択候補の定義を使いreasoning helperはSDK固有値を保持する", () => {
  const session = {
    id: "session-1",
    model: "gpt-default",
    reasoningEffort: "medium" as const,
    updatedAt: "2026-06-07T00:00:00.000Z",
  };

  assert.deepEqual(
    buildSessionWithModelChange(
      session,
      {
        id: "displayed-model",
        label: "Displayed",
        reasoningEfforts: ["sdk-depth"],
        defaultReasoningEffort: "sdk-depth",
      },
      "2026-06-07T01:00:00.000Z",
    ),
    {
      ...session,
      model: "displayed-model",
      reasoningEffort: "sdk-depth",
      updatedAt: "2026-06-07T01:00:00.000Z",
    },
  );
  assert.equal(
    buildSessionWithReasoningEffort(
      session,
      providerCatalog,
      "xhigh",
      "2026-06-07T01:00:00.000Z",
    ).reasoningEffort,
    "xhigh",
  );
});

/** 現在値が候補にある限り、候補順や既定値にかかわらず現在の選択を保つ。 */
test("resolveRuntimeOptionValue は selected value が option にあれば維持する", () => {
  assert.equal(
    resolveRuntimeOptionValue(
      "on-request",
      [{ value: "never" }, { value: "on-request" }],
      "untrusted",
    ),
    "on-request",
  );
});

/** 現在値が候補にないときは、指定された既定値より候補一覧の先頭を優先する。 */
test("resolveRuntimeOptionValue は selected value が option にない場合に先頭 option へ fallback する", () => {
  assert.equal(
    resolveRuntimeOptionValue(
      "danger-full-access",
      [{ value: "read-only" }, { value: "workspace-write" }],
      "workspace-write",
    ),
    "read-only",
  );
});

/** 候補が一件もないときは、現在の選択ではなく指定された代替値を返す。 */
test("resolveRuntimeOptionValue は option が空なら fallback value を返す", () => {
  assert.equal(resolveRuntimeOptionValue("custom", [], "fallback"), "fallback");
});
