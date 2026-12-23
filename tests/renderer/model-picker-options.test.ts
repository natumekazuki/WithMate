import assert from "node:assert/strict";
import test from "node:test";
import { searchModelPickerOptions } from "../../src/settings/model-search.js";

/** 空検索では番号を含む候補名の自然順と同名時の提供元・ID 順を、入力ありでは正規化した語に対する完全一致・前方一致・部分一致・提供元一致の順を確認する。 */
test("Model search ranks name and ID matches before source and sorts naturally", () => {
  const options = [
    { value: "z", label: "Model 10", sourceLabel: "Beta" },
    { value: "b", label: "Model 2", sourceLabel: "Beta" },
    { value: "a2", label: "Model 2", sourceLabel: "Alpha" },
    { value: "a1", label: "Model 2", sourceLabel: "Alpha" },
  ];
  assert.deepEqual(
    searchModelPickerOptions(options, "").map((option) => option.value),
    ["a1", "a2", "b", "z"],
  );
  const matches = [
    { value: "source", label: "A", sourceLabel: "Model" },
    { value: "substring", label: "My Model" },
    { value: "prefix", label: "Model 2" },
    { value: "id", label: "Model" },
    { value: "model", label: "Z" },
    { value: "other", label: "Other" },
  ];
  assert.deepEqual(
    searchModelPickerOptions(matches, " MoDeL ").map((option) => option.value),
    ["id", "model", "prefix", "substring", "source"],
  );
});
