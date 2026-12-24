import assert from "node:assert/strict";
import test from "node:test";

import { resolveChatHeaderVisibility } from "../../src/chat/chat-header-visibility.js";

/** 通常 Session は名前変更と削除を既定で表示し、削除できないときも名前変更は維持する。 */
test("resolveChatHeaderVisibility は通常 session の header 操作を capability で返す", () => {
  assert.deepEqual(resolveChatHeaderVisibility({}), {
    showRenameButton: true,
    showDeleteButton: true,
  });
  assert.deepEqual(resolveChatHeaderVisibility({ canDeleteSession: false }), {
    showRenameButton: true,
    showDeleteButton: false,
  });
});

/** Auxiliary 表示中は削除可能な親であっても、親の名前変更と削除をどちらも表示しない。 */
test("resolveChatHeaderVisibility は Auxiliary mode で parent 操作を隠す", () => {
  assert.deepEqual(
    resolveChatHeaderVisibility({
      isAuxiliaryMode: true,
      canDeleteSession: true,
    }),
    {
      showRenameButton: false,
      showDeleteButton: false,
    },
  );
});
