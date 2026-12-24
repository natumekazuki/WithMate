import assert from "node:assert/strict";
import test from "node:test";

import {
  mapCodexReviewerToApprovalsReviewer,
  normalizeCodexReviewer,
  resolveCodexReviewerUpdate,
} from "../../src-shared/settings/codex-reviewer.js";
import { getApprovalReviewerOptionsForProvider } from "../../src-shared/settings/provider-runtime-options.js";

/** 未知値・未設定が User に落ちることと、保存値から SDK 値への写像、プロバイダーと承認方針に応じた候補を確認する。 */
test("Reviewerを正規化してSDK値とprovider別選択肢へ写像する", () => {
  assert.equal(normalizeCodexReviewer("auto-review"), "auto-review");
  assert.equal(normalizeCodexReviewer("unexpected"), "user");
  assert.equal(normalizeCodexReviewer(undefined), "user");
  assert.equal(mapCodexReviewerToApprovalsReviewer("user"), "user");
  assert.equal(
    mapCodexReviewerToApprovalsReviewer("auto-review"),
    "auto_review",
  );
  const choices = [
    { value: "user", label: "User" },
    { value: "auto-review", label: "Auto Review" },
  ];
  assert.deepEqual(
    getApprovalReviewerOptionsForProvider("codex", "untrusted"),
    choices,
  );
  assert.deepEqual(
    getApprovalReviewerOptionsForProvider("claude", "on-request"),
    choices,
  );
  assert.deepEqual(
    getApprovalReviewerOptionsForProvider("claude", "never"),
    choices,
  );
  for (const mode of ["accept-edits", "dont-ask", "plan"] as const) {
    assert.deepEqual(getApprovalReviewerOptionsForProvider("claude", mode), [
      { value: "user", label: "User" },
      { value: "auto-review", label: "Auto Review", disabled: true },
    ]);
  }
  assert.deepEqual(
    getApprovalReviewerOptionsForProvider("copilot", "on-request"),
    [],
  );
});

/**
 * 保存済み方針が never の間は受け取った Reviewer を無視し、承認を求める場合だけ選択値を正規化して採用する。
 * 古い Session の更新で保持値が変わると、承認を再開したときに意図しない Reviewer が有効になる。
 */
test("保存済みApprovalがneverの間はReviewer更新を現在値へ固定する", () => {
  assert.equal(
    resolveCodexReviewerUpdate(
      {
        approvalMode: "never",
        codexReviewer: "auto-review",
      },
      "user",
    ),
    "auto-review",
  );
  assert.equal(
    resolveCodexReviewerUpdate(
      {
        approvalMode: "on-request",
        codexReviewer: "auto-review",
      },
      "user",
    ),
    "user",
  );
  assert.equal(
    resolveCodexReviewerUpdate(
      {
        approvalMode: "on-request",
        codexReviewer: "auto-review",
      },
      "unexpected",
    ),
    "user",
  );
});
