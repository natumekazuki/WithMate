import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ALL_RESET_APP_DATABASE_TARGETS,
  areAllResetAppDatabaseTargetsSelected,
  normalizeResetAppDatabaseTargets,
} from "../../src-shared/window/withmate-window-types.js";

/** データベース初期化の対象の既定値と全選択の判定を検証する。 */
describe("resetAppDatabaseTargets", () => {
  /** 対象を省略したときに Session とアプリ設定の両方を選ぶことを確認する。 */
  it("未指定時は全対象を返す", () => {
    assert.deepEqual(normalizeResetAppDatabaseTargets(undefined), [
      ...ALL_RESET_APP_DATABASE_TARGETS,
    ]);
    assert.deepEqual(
      new Set(normalizeResetAppDatabaseTargets(undefined)),
      new Set(["sessions", "appSettings"]),
    );
  });

  /** アプリ設定だけの初期化を全領域の初期化と判定しないことを確認する。 */
  it("全対象選択を判定できる", () => {
    assert.equal(
      areAllResetAppDatabaseTargetsSelected(ALL_RESET_APP_DATABASE_TARGETS),
      true,
    );
    assert.equal(areAllResetAppDatabaseTargetsSelected(["appSettings"]), false);
  });
});
