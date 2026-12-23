import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  cloneCharacterProfiles,
  type CharacterProfile,
} from "../../src-shared/character/character-state.js";

/** 一部の値だけを上書きできる Character profile を、比較用の既定テーマ入りで作る。 */
function createCharacter(
  partial?: Partial<CharacterProfile>,
): CharacterProfile {
  return {
    id: "char-1",
    name: "Mia",
    description: "",
    iconPath: "icon.png",
    roleMarkdown: "role",
    notesMarkdown: "notes",
    updatedAt: "2026-03-29T00:00:00.000Z",
    themeColors: {
      main: "#111111",
      sub: "#222222",
    },
    ...partial,
  };
}

/** 表示用 profile を複製した後の値と参照の分離を確認する。 */
describe("character-state", () => {
  /** 複製後も各値は同じだが、元の profile やテーマ色のオブジェクトを共有しないことを確認する。 */
  it("cloneCharacterProfiles は profile を保持して themeColors を deep clone する", () => {
    const source = [createCharacter()];
    const cloned = cloneCharacterProfiles(source);

    assert.deepEqual(cloned, source);
    assert.notEqual(cloned[0], source[0]);
    assert.notEqual(cloned[0]?.themeColors, source[0]?.themeColors);
  });
});
