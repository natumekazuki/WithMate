import assert from "node:assert/strict";
import { it } from "node:test";

import {
  assertModelEnabled,
  getModelDisabledReason,
  getModelServiceId,
  normalizeModelAvailability,
} from "../../src-shared/settings/model-availability.js";

/** OpenCode の配信元の無効化が新規モデルにも適用され、配信元を再有効化しても個別の無効指定は残ることを確認する。 */
it("配信元OFFを優先し個別OFFと未設定modelの有効状態を保持する", () => {
  const settings = normalizeModelAvailability({
    opencode: {
      disabledServiceIds: ["openai"],
      disabledModelIds: ["openai/model/nested"],
    },
    codex: { disabledServiceIds: ["openai"], disabledModelIds: ["specific"] },
  });
  assert.equal(getModelServiceId("opencode", "openai/model/nested"), "openai");
  assert.equal(getModelServiceId("codex", "openai/model"), null);
  assert.equal(getModelServiceId("opencode", "model"), null);
  assert.equal(
    getModelDisabledReason(settings, "opencode", "openai/model/nested"),
    "service",
  );
  assert.equal(
    getModelDisabledReason(settings, "opencode", "openai/new-model"),
    "service",
  );
  assert.throws(
    () => assertModelEnabled(settings, "opencode", "openai/new-model"),
    /disabled by service/,
  );
  settings.opencode.disabledServiceIds = [];
  assert.equal(
    getModelDisabledReason(settings, "opencode", "openai/model/nested"),
    "model",
  );
  assert.throws(
    () => assertModelEnabled(settings, "opencode", "openai/model/nested"),
    /disabled by model/,
  );
  assert.doesNotThrow(() =>
    assertModelEnabled(settings, "opencode", "openai/new-model"),
  );
  assert.doesNotThrow(() =>
    assertModelEnabled(settings, "codex", "openai/model"),
  );
  assert.doesNotThrow(() =>
    assertModelEnabled(settings, "unknown", "unlisted-model"),
  );
  assert.equal(getModelDisabledReason(settings, "codex", "specific"), "model");
});

/** 未指定だけを空設定として扱い、不正な明示値では例外を返す。未知の配信元・モデルの指定は独立した配列として保持する。 */
it("未設定だけを補い不正値を拒否し未知のIDを保持する", () => {
  assert.deepEqual(normalizeModelAvailability(undefined), {});
  const unknown = {
    future: {
      disabledServiceIds: ["future-service"],
      disabledModelIds: ["future/model"],
    },
  };
  const normalized = normalizeModelAvailability(unknown);
  assert.deepEqual(normalized, unknown);
  normalized.future.disabledModelIds.push("other");
  assert.deepEqual(unknown.future.disabledModelIds, ["future/model"]);
  for (const value of [
    null,
    [],
    false,
    "",
    { opencode: null },
    { opencode: {} },
    { opencode: { disabledServiceIds: [], disabledModelIds: [42] } },
    { opencode: { disabledServiceIds: [" "], disabledModelIds: [] } },
  ]) {
    assert.throws(
      () => normalizeModelAvailability(value),
      /Model availability/,
    );
  }
});
