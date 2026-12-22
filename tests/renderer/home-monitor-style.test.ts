import { readStylesheet } from "../support/read-stylesheet.js";
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { HomeMonitorContent } from "../../src/home/HomeMonitorContent.js";
import { HomeRightPane } from "../../src/home/HomeRightPane.js";

/** 初期描画では、取得前の相談件数を取得済みの0件と区別する。 */
test("Monitor は4分類を表示し、未取得の相談件数は空欄にする", () => {
  for (const auxiliaryDataState of ["loading", "ready"] as const) {
    const html = renderToStaticMarkup(
      createElement(HomeMonitorContent, {
        approvalEntries: [],
        runningEntries: [],
        nonRunningEntries: [],
        auxiliaryDataState,
        /** 静的な表示を検査するためSessionの起動操作は行わない。 */
        onOpenSession: () => {},
        /** 分類のレイアウト確認ではメニューを開かない。 */
        onShowContextMenu: () => {},
      }),
    );
    const document = new JSDOM(html).window.document;
    const sections = document.querySelector(".home-monitor-sections");

    assert.deepEqual(
      [...(sections?.children ?? [])].map(
        (section) =>
          section.getAttribute("aria-labelledby") ??
          section.getAttribute("role"),
      ),
      [
        null,
        "separator",
        "home-monitor-running",
        "separator",
        "home-monitor-inactive",
      ],
    );
    const topRow = sections?.querySelector(".home-monitor-top-row");
    assert.ok(topRow);
    assert.deepEqual(
      [...topRow.children].map(
        (section) =>
          section.getAttribute("aria-labelledby") ??
          section.getAttribute("role"),
      ),
      ["home-monitor-approval", null, "home-monitor-coordination"],
    );
    assert.ok(topRow.querySelector(".home-monitor-top-divider"));
    assert.deepEqual(
      [...document.querySelectorAll(".home-monitor-section-head h3")].map(
        (heading) => heading.textContent,
      ),
      ["Attention", "Coordination", "Running", "Stopped"],
    );
    const headings = [
      ...document.querySelectorAll(".home-monitor-section-head"),
    ];
    assert.equal(headings.length, 4);
    const [attention, coordination, running, stopped] = headings.map(
      (heading) => {
        const slots = heading.querySelectorAll(".home-monitor-count");
        assert.equal(slots.length, 1);
        return slots[0]!;
      },
    );
    assert.deepEqual(
      [attention, running, stopped].map((count) => count?.textContent),
      ["0", "0", "0"],
    );
    assert.ok(coordination);
    assert.equal(coordination.textContent?.trim(), "");
    assert.equal(coordination.hasAttribute("aria-label"), false);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Home Charactersは作成ボタンを一覧の外に描画し、一覧DOMへoverflow-y:auto、bodyへoverflow:hiddenを適用する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#home-window" }
// fault = "toolbarを一覧のscroll owner内へ移すか、描画DOMにbodyのoverflow:hidden・一覧のoverflow-y:auto・縮小可能なmin-heightを適用しない"
// observable = "HomeRightPaneのCharacters panel内のtoolbar/list親子関係と、JSDOM computed styleのoverflow・min-height・flex"
// observation_boundary = "implementation"
// scope = "Home Characters panelのスクロール境界"
// lifecycle = "permanent"
// impact = "長いCharacter一覧でも作成へ到達でき、下端の項目も操作できる"
// distinction = "source文字列の存在ではなく描画DOMへのselector適用を確認する。実レイアウトのscroll寸法や操作はJSDOMでは測定しない"
// @end-test-value
/** Character一覧だけが縦スクロールを持ち、作成ボタンがその外側に保たれることをDOMと適用済みスタイルで確認する。 */
test("Home Characters は一覧をscroll ownerにするDOMとCSSを適用する", async () => {
  const stylesSource = await readStylesheet();
  /** 静的描画のため、作成・編集・Session操作に副作用を持たせない。 */
  const noOp = () => {};
  const html = renderToStaticMarkup(
    createElement(HomeRightPane, {
      rightPaneView: "characters",
      searchText: "",
      approvalMonitorEntries: [],
      runningMonitorEntries: [],
      nonRunningMonitorEntries: [],
      auxiliaryDataState: "ready",
      characterEntries: [
        {
          id: "character-1",
          name: "Mia",
          description: "",
          iconFilePath: "",
          theme: { main: "#3b82f6", sub: "#1d4ed8" },
          state: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          archivedAt: null,
        },
      ],
      onCreateCharacter: noOp,
      onEditCharacter: noOp,
      onOpenSession: noOp,
      schedules: {
        selectedTarget: null,
        onChangeSelectedTarget: noOp,
      },
      onShowSessionMonitorContextMenu: noOp,
      localPrWindowOpen: {
        opening: false,
        error: false,
        /** スタイル検証では PR ウィンドウを開かない。 */
        open: async () => {},
      },
    }),
  );
  const dom = new JSDOM(
    `<style>${stylesSource}</style><div class="home-page">${html}</div>`,
    {
      url: "https://withmate.invalid/",
    },
  );
  const document = dom.window.document;
  const panel = document.querySelector(".home-characters-panel");
  const body = panel?.querySelector(".home-monitor-body");
  const section = body?.querySelector(".home-monitor-section");
  const head = section?.querySelector(".home-monitor-section-head");
  const toolbar = head?.querySelector(".home-character-toolbar");
  const list = section?.querySelector(".home-character-list");
  assert.ok(body && section && head && toolbar && list);
  assert.equal(section.parentElement, body);
  assert.equal(head.parentElement, section);
  assert.equal(list.parentElement, section);
  assert.equal(list.contains(toolbar), false);
  assert.ok(toolbar.querySelector('button[aria-label="Create character"]'));
  assert.equal(list.querySelectorAll(".home-character-card").length, 1);
  assert.equal(dom.window.getComputedStyle(body).overflow, "hidden");
  assert.equal(dom.window.getComputedStyle(list).overflowY, "auto");
  assert.equal(dom.window.getComputedStyle(list).minHeight, "0px");
  assert.equal(dom.window.getComputedStyle(head).flex, "0 0 auto");
  dom.window.close();
});
