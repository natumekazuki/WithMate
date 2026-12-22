import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React from "react";
import { renderToString } from "react-dom/server";

const cssImports = registerHooks({
  /** Node で描画するときは CSS だけを空モジュールに置き換え、実コンポーネントは読み込む。 */
  load(url, context, next) {
    return url.endsWith(".css")
      ? { format: "module", shortCircuit: true, source: "" }
      : next(url, context);
  },
});
const { default: App } =
  await import("../../src/app/SessionWindowApp.js").finally(() =>
    cssImports.deregister(),
  );

/** デスクトップの最初の描画で初期化前変数に触れず、読み込み領域と busy 状態を含む Session 画面を返す。 */
test("App は desktop runtime の初回 render で TDZ 例外を出さない", () => {
  const previousWindow = globalThis.window;

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: {
        search: "?sessionId=session-1",
      },
      withmate: {},
    },
  });

  try {
    let output = "";
    assert.doesNotThrow(() => {
      output = renderToString(React.createElement(App));
    });
    assert.match(output, /role="status"/);
    assert.match(output, /aria-label="Loading session"/);
    assert.match(output, /aria-busy="true"/);
    assert.match(output, /session-work-surface chat-panel/);
  } finally {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
  }
});
