import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

import { DiffViewer } from "../../src/ui/DiffViewer.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 差分の表示方式を往復して、押下状態の通知と表示ペインが常に一致することを確かめる。 */
test("DiffViewer は現在の表示方式を同期して通知する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    "document",
  );
  const previousResizeObserver = Object.getOwnPropertyDescriptor(
    globalThis,
    "ResizeObserver",
  );
  Object.defineProperty(globalThis, "window", {
    value: dom.window,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: dom.window.document,
    configurable: true,
  });
  Object.defineProperty(globalThis, "ResizeObserver", {
    value: class {
      observe /** 表示方式の検証ではサイズ変更を通知しない。 */() {}
      disconnect /** 試験用のサイズ監視には登録解除が不要。 */() {}
    },
    configurable: true,
  });
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <DiffViewer
          file={{ kind: "edit", path: "test.txt", summary: "", diffRows: [] }}
        />,
      ),
    );
    const buttons = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Diff view mode"] button',
      ),
    ];
    const [split, inline] = buttons;
    assert.equal(split.textContent?.trim(), "Side By Side");
    assert.equal(inline.textContent?.trim(), "Inline");
    assert.equal(split.getAttribute("aria-pressed"), "true");
    assert.equal(inline.getAttribute("aria-pressed"), "false");
    assert.ok(container.querySelector('[aria-label="Before diff"]'));
    await act(async () => inline.click());
    assert.equal(split.getAttribute("aria-pressed"), "false");
    assert.equal(inline.getAttribute("aria-pressed"), "true");
    assert.ok(container.querySelector('[aria-label="Inline diff"]'));
    await act(async () => split.click());
    assert.equal(split.getAttribute("aria-pressed"), "true");
    assert.equal(inline.getAttribute("aria-pressed"), "false");
    assert.ok(container.querySelector('[aria-label="Before diff"]'));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    if (previousWindow)
      Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousDocument)
      Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
    if (previousResizeObserver)
      Object.defineProperty(
        globalThis,
        "ResizeObserver",
        previousResizeObserver,
      );
    else Reflect.deleteProperty(globalThis, "ResizeObserver");
  }
});
