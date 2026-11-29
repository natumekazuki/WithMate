import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAntigravityQuota } from "../../src-electron/providers/antigravity/antigravity-quota.js";
import { projectQuotaRemaining } from "../../src/provider-usage/provider-quota-projection.js";

/** Native が返す枠ごとの残量を表示し、未開始の更新時刻と不明な残量を補わない。 */
test("Antigravity quota distinguishes native windows, unknown buckets, and reset times", () => {
  const at = "2026-11-28T09:00:00Z";
  const data = parseAntigravityQuota(
    {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.345,
                  reset_time: "2026-11-28T11:00:00Z",
                },
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
                { id: "unknown", name: "Unknown", window: "5h" },
              ],
            },
          ],
        },
      },
    },
    at,
  );
  assert.equal(data.updatedAt, at);
  assert.equal(data.status, "ready");
  assert.deepEqual(projectQuotaRemaining(data), [
    {
      key: "gemini-5h",
      label: "Gemini Models · 5h",
      remaining: "34.5%",
      resetDate: "2026-11-28T11:00:00Z",
      summary: true,
    },
    {
      key: "gemini-weekly",
      label: "Gemini Models · 7d",
      remaining: "100%",
      resetDate: undefined,
      summary: false,
    },
  ]);
});

/** 取得失敗や本文による代替値を、観測に成功した残量として扱わない。 */
test("Antigravity quota rejects non-native or empty envelopes", () => {
  for (const value of [
    { status: "SUCCESS", response: "Remaining 100%" },
    { status: "ERROR", command: { name: "usage" } },
    { status: "SUCCESS", command: { name: "usage", data: { groups: [] } } },
  ])
    assert.throws(() => parseAntigravityQuota(value, ""), /Antigravity/);
});
