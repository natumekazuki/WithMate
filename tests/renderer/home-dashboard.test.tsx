import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { JSDOM } from "jsdom";

import {
  HomeHeader,
  type HomeRightPaneView,
} from "../../src/home/HomeHeader.js";

// @test-value v2
// kind = "contract"
// claim = "Homeの左ナビからキーボードでMentionsと履歴へ移動でき、タブの移動で検索入力を失わない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#home-window" }
// fault = "Recent Sessionsが矢印移動の対象外になるか、選択とfocusがずれる"
// observable = "矢印移動後の選択、focus、検索入力値と消去操作"
// observation_boundary = "component-behavior"
// scope = "HomeHeaderのタブと検索"
// lifecycle = "permanent"
// impact = "キーボードで履歴に移れず、別の一覧を確認するたび検索を入力し直す"
// distinction = "レイアウトの撮影ではキーボード移動と入力保持を検出できない"
// @end-test-value
/** Homeのナビゲーションと検索欄をキーボードで連続操作する。 */
test("Homeの左ナビは矢印でMentionsとRecent Sessionsへ移り検索入力を保つ", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "https://withmate.local/",
  });
  const keys = [
    "window",
    "document",
    "HTMLElement",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const previous = keys.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  [dom.window, dom.window.document, dom.window.HTMLElement, true].forEach(
    (value, index) => {
      Object.defineProperty(globalThis, keys[index], {
        configurable: true,
        value,
      });
    },
  );
  const element = dom.window.document.getElementById("root")!;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(element);
  /** ユーザーが操作したタブと検索値を反映する。 */
  function Header() {
    const [view, setView] = useState<HomeRightPaneView>("monitor");
    const [search, setSearch] = useState("release");
    return (
      <HomeHeader
        searchInputText={search}
        onChangeSearchText={setSearch}
        onOpenLaunchDialog={() => {}}
        canCreateSession
        rightPaneView={view}
        onChangeRightPaneView={setView}
        monitorWindowIcon={null}
        onOpenSessionMonitorWindow={() => {}}
        localPrWindowOpen={{
          opening: false,
          error: false,
          /** この検証では PR ウィンドウを開かない。 */
          open: async () => {},
        }}
        onOpenSettingsWindow={() => {}}
        onRestoreSessionWindows={() => {}}
      />
    );
  }
  try {
    await act(async () => root.render(<Header />));
    const monitor = element.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="Monitor"]',
    )!;
    const recent = element.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="Recent Sessions"]',
    )!;
    const mentions = element.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="Mentions"]',
    )!;
    monitor.focus();
    for (const [from, to] of [
      [monitor, mentions],
      [mentions, recent],
    ]) {
      await act(async () =>
        from.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "ArrowDown",
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      assert.equal(to.getAttribute("aria-selected"), "true");
      assert.equal(from.getAttribute("aria-selected"), "false");
      assert.equal(dom.window.document.activeElement, to);
    }
    const input = element.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    assert.equal(input.value, "release");
    const clear = element.querySelector<HTMLButtonElement>(
      '[aria-label="Clear Search"]',
    )!;
    await act(async () => clear.click());
    assert.equal(input.value, "");
    assert.equal(dom.window.document.activeElement, input);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    keys.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
});
