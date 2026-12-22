import assert from "node:assert/strict";
import test from "node:test";

import {
  createComposerPreviewRequest,
  type ComposerPreviewRequestApi,
} from "../../src/chat/use-composer-preview-resolution.js";

/** プレビューの解決先を置き換え、Session ID と本文が IPC に相当する呼出しへ渡るかを記録できるようにする。 */
function createApi(events: string[]): ComposerPreviewRequestApi {
  return {
    /** Session と本文の組を記録し、検証に不要な添付・エラーは空で返す。 */
    async previewComposerInput(sessionId, message) {
      events.push(`session:${sessionId}:${message}`);
      return { attachments: [], errors: [] };
    },
  };
}

/** API または Session ID がなければ呼出し可能な要求を作らず、プレビュー API も呼ばない。 */
test("createComposerPreviewRequest は api または session id がなければ null を返す", () => {
  const events: string[] = [];
  const api = createApi(events);

  assert.equal(
    createComposerPreviewRequest({ api: null, sessionId: "s1" }),
    null,
  );
  assert.equal(createComposerPreviewRequest({ api, sessionId: null }), null);
  assert.deepEqual(events, []);
});

/** 有効な要求を後から呼ぶと、保持した Session ID と呼出し時の本文で一回だけプレビューを取得する。 */
test("createComposerPreviewRequest は session preview request を作る", async () => {
  const events: string[] = [];
  const request = createComposerPreviewRequest({
    api: createApi(events),
    sessionId: "s1",
  });

  await request?.("hello");

  assert.deepEqual(events, ["session:s1:hello"]);
});
