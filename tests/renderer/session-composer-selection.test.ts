import assert from "node:assert/strict";
import test from "node:test";

import {
  buildExclusiveComposerPickerToggleState,
  buildSkillPromptInsertionState,
  buildSkillPromptSnippet,
} from "../../src/chat/composer/session-composer-selection.js";

/** エージェント選択を開くとスキル選択が閉じ、再度切り替えると両方閉じる。 */
test("buildExclusiveComposerPickerToggleState は agent picker を開くと skill picker を閉じる", () => {
  assert.deepEqual(buildExclusiveComposerPickerToggleState("agent", false), {
    isAgentPickerOpen: true,
    isSkillPickerOpen: false,
  });
  assert.deepEqual(buildExclusiveComposerPickerToggleState("agent", true), {
    isAgentPickerOpen: false,
    isSkillPickerOpen: false,
  });
});

/** スキル選択を開くとエージェント選択が閉じ、再度切り替えると両方閉じる。 */
test("buildExclusiveComposerPickerToggleState は skill picker を開くと agent picker を閉じる", () => {
  assert.deepEqual(buildExclusiveComposerPickerToggleState("skill", false), {
    isAgentPickerOpen: false,
    isSkillPickerOpen: true,
  });
  assert.deepEqual(buildExclusiveComposerPickerToggleState("skill", true), {
    isAgentPickerOpen: false,
    isSkillPickerOpen: false,
  });
});

/** スキル指示に Codex の記号表記と Copilot の自然文を使い分ける。 */
test("buildSkillPromptSnippet は provider に応じた skill prompt を返す", () => {
  assert.equal(buildSkillPromptSnippet("codex", "review"), "$review");
  assert.equal(
    buildSkillPromptSnippet("copilot", "review"),
    'Use the skill "review" for this task.',
  );
});

/** 空の下書きには末尾改行付きの指示を入れ、カーソルを末尾へ移してスキル選択を閉じる。 */
test("buildSkillPromptInsertionState は空 draft に snippet と末尾改行を入れる", () => {
  assert.deepEqual(buildSkillPromptInsertionState("codex", "review", ""), {
    draft: "$review\n",
    caret: "$review\n".length,
    isActionDockPinnedExpanded: true,
    isSkillPickerOpen: false,
  });
});

/**
 * 既存文の先頭の空白を整理して指示を前置し、カーソルは結合後の文末に置く。
 */
test("buildSkillPromptInsertionState は先頭空白を除いて既存 draft の前に snippet を入れる", () => {
  assert.deepEqual(
    buildSkillPromptInsertionState("copilot", "review", "  直して"),
    {
      draft: 'Use the skill "review" for this task.\n\n直して',
      caret: 'Use the skill "review" for this task.\n\n直して'.length,
      isActionDockPinnedExpanded: true,
      isSkillPickerOpen: false,
    },
  );
});

/** Claude に選んだスキルの実ファイルを示し、他プロバイダーの書式を変えない。 */
test("Claude Skill prompt は選択元の SKILL.md を明示する", () => {
  const sourcePath = "C:/Skills/custom review";
  const expected =
    'Use the skill "review" from "C:/Skills/custom review/SKILL.md" for this task.';
  assert.equal(
    buildSkillPromptSnippet("claude", "review", sourcePath),
    expected,
  );
  assert.equal(
    buildSkillPromptInsertionState("claude", "review", "  fix it", sourcePath)
      .draft,
    `${expected}\n\nfix it`,
  );
  assert.equal(
    buildSkillPromptSnippet("codex", "review", sourcePath),
    "$review",
  );
  assert.equal(
    buildSkillPromptSnippet("copilot", "review", sourcePath),
    'Use the skill "review" for this task.',
  );
});
