import assert from "node:assert/strict";
import test from "node:test";

import {
  applySessionDocumentTitle,
  resolveAgentSessionDocumentTitle,
  resolveSessionDocumentTitle,
} from "../../src/chat/window-title.js";

/** Session 名が存在すれば、外側の空白だけを取り除いた名前をタイトルに使う。 */
test("resolveSessionDocumentTitle は session title を window title として使う", () => {
  assert.equal(
    resolveSessionDocumentTitle("Issue 58 cleanup", "Session"),
    "Issue 58 cleanup",
  );
  assert.equal(
    resolveSessionDocumentTitle("  Issue 58 cleanup  ", "Session"),
    "Issue 58 cleanup",
  );
});

/** 空文字列・空白のみ・未読込の名前は、呼び出し元が指定したタイトルに置き換える。 */
test("resolveSessionDocumentTitle は空 title では fallback を使う", () => {
  assert.equal(resolveSessionDocumentTitle("", "Session"), "Session");
  assert.equal(resolveSessionDocumentTitle("   ", "Session"), "Session");
  assert.equal(
    resolveSessionDocumentTitle(null, "WithMate Session"),
    "WithMate Session",
  );
});

/** Document のある環境では、新しい Session 名が document.title に反映されることを確認する。 */
test("applySessionDocumentTitle は document がある場合だけ title を同期する", () => {
  const previousDocument = globalThis.document;

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { title: "before" },
  });

  try {
    applySessionDocumentTitle("Session Title");
    assert.equal(globalThis.document.title, "Session Title");
  } finally {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
  }
});

/**
 * Session ID しかない読み込み中は汎用タイトルを使い、名前を取得した後はその名前を表示する。
 * 内部 ID を表示せず、ウィンドウ作成時のタイトルと役割名を揃える。
 */
test("resolveAgentSessionDocumentTitle は hydrate 前でも sessionId fallback を返す", () => {
  assert.equal(
    resolveAgentSessionDocumentTitle({
      sessionTitle: undefined,
      sessionId: "session-1",
    }),
    "Session",
  );
  assert.equal(
    resolveAgentSessionDocumentTitle({
      sessionTitle: "Issue 58 cleanup",
      sessionId: "session-1",
    }),
    "Issue 58 cleanup",
  );
});
