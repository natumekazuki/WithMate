import assert from "node:assert/strict";
import { it } from "node:test";
import { formatCurrentDateTime } from "../../src-electron/session/current-date.js";

/** 年をまたぐ正のオフセットと30分を含む負のオフセットでも、表示文字列を解析し直すと元と同じ瞬間になることを確認する。 */
it("offsetと日付境界を含む現在日時を整形する", () => {
  const date = new Date("2026-12-31T23:45:12.345Z");
  for (const [offset, expected] of [
    [540, "2027-01-01T08:45:12.345+09:00"],
    [-210, "2026-12-31T20:15:12.345-03:30"],
    [0, "2026-12-31T23:45:12.345+00:00"],
  ] as const) {
    const actual = formatCurrentDateTime(date, offset);
    assert.equal(actual, expected);
    assert.equal(Date.parse(actual), date.getTime());
  }
  assert.equal(
    formatCurrentDateTime(date),
    formatCurrentDateTime(date, -date.getTimezoneOffset()),
  );
});
