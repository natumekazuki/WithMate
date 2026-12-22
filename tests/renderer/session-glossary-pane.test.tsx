import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";

import { SessionGlossaryPane } from "../../src/glossary/SessionGlossaryPane.js";
import type { SessionGlossaryProjection } from "../../src-shared/glossary/glossary-contract.js";

const validProjection: SessionGlossaryProjection = {
  sessionId: "session-1",
  scopeRevision: "scope-1",
  sequence: 1,
  checkout: {
    repositoryName: "WithMate",
    branch: "feat-glossary",
    pathLabel: "feat-repository-glossary",
  },
  state: {
    status: "valid",
    relativePath: ".withmate/glossary.yaml",
    revision: "a".repeat(64),
    entries: [
      {
        term: "Runtime",
        aliases: ["RT"],
        definition: "<strong>plain</strong> **not markdown**\nsecond line",
      },
    ],
  },
};

const baseProps = {
  projectionLoading: false,
  projectionError: "",
  searchQuery: "",
  searchEntries: [],
  searchTotal: 0,
  searchLoading: false,
  searchError: "",
  searchStale: false,
  selectedTerm: null,
  /** 静的な一覧表示では検索欄への入力を処理しない。 */
  onSearchQueryChange() {},
  /** 一覧の検証では検索結果の追加取得を行わない。 */
  onLoadMoreSearchResults() {},
  /** 読取結果の表示用フィクスチャのため、取得の再試行は行わない。 */
  onRetryProjection() {},
  /** 失敗表示を描画するだけなので、検索を再試行しない。 */
  onRetrySearch() {},
  /** 詳細の選択状態はpropsで与え、クリックによる切替は対象外とする。 */
  onSelectTerm() {},
  /** 一覧への戻り先は静的描画では操作しない。 */
  onBackToList() {},
};

/** 閲覧専用の一覧に検索と用語を表示し、編集用の部品を置かないことを確認する。 */
test("SessionGlossaryPaneは一覧を用語と検索へ絞りread-onlyで表示する", () => {
  const html = renderToStaticMarkup(
    <SessionGlossaryPane {...baseProps} projection={validProjection} />,
  );
  assert.match(html, /<span class="sr-only">Search Glossary<\/span>/);
  assert.doesNotMatch(html, /placeholder=/);
  assert.match(html, /Runtime/);
  assert.doesNotMatch(html, />RT</);
  assert.doesNotMatch(html, /1 \/ 1 terms/);
  assert.doesNotMatch(html, /作成|編集|削除|初期化/);
});

/** 検索失敗を正常な空結果と区別し、診断と再試行への導線を表示することを確認する。 */
test("SessionGlossaryPaneは検索失敗を空結果として表示しない", () => {
  const html = renderToStaticMarkup(
    <SessionGlossaryPane
      {...baseProps}
      searchQuery="unknown"
      searchError="Search failed"
      projection={validProjection}
    />,
  );
  const document = new JSDOM(html).window.document;
  assert.equal(
    document.querySelector('[role="alert"]')?.textContent,
    "Glossary Search Failed",
  );
  const details = document.querySelector(
    'button[aria-label="Glossary Search Failed: Details"]',
  )!;
  const popup = document.getElementById(
    details.getAttribute("popovertarget")!,
  )!;
  assert.equal(details.getAttribute("aria-controls"), popup.id);
  assert.equal(details.getAttribute("aria-haspopup"), "dialog");
  assert.equal(details.getAttribute("aria-expanded"), "false");
  assert.equal(popup.getAttribute("popover"), "auto");
  assert.equal(popup.getAttribute("role"), "dialog");
  assert.equal(
    popup.getAttribute("aria-label"),
    "Glossary Search Failed: Details",
  );
  assert.notEqual(popup.getAttribute("aria-modal"), "true");
  assert.equal(popup.textContent, "×Search failed");
  const reason = popup.querySelector(".glossary-error-detail")!;
  assert.equal(reason.textContent, "Search failed");
  assert.ok(document.querySelector('button[aria-label="Retry"]'));
  assert.doesNotMatch(html, /No matching terms/);
});

/** 定義内のHTML風文字列やMarkdownをリテラルのまま省略せず表示することを確認する。 */
test("SessionGlossaryPaneはdefinitionをMarkdownやHTMLとして解釈せず完全表示する", () => {
  const html = renderToStaticMarkup(
    <SessionGlossaryPane
      {...baseProps}
      projection={validProjection}
      selectedTerm="Runtime"
    />,
  );
  assert.match(
    html,
    /&lt;strong&gt;plain&lt;\/strong&gt; \*\*not markdown\*\*/,
  );
  assert.doesNotMatch(html, /<strong>plain<\/strong>/);
  assert.match(html, />RT</);
  assert.doesNotMatch(html, /Aliases:/);
  assert.match(html, /aria-label="Back To Entries"/);
});

/** 不正または非対応の用語集を一つの表示で説明し、修正の案内と診断を結び付けることを確認する。 */
test("SessionGlossaryPaneはinvalid/unsupportedの単一描画で失敗と修正案内を表示し診断popupへ接続する", () => {
  for (const state of [
    {
      status: "invalid",
      relativePath: ".withmate/glossary.yaml",
      revision: "b".repeat(64),
      issues: [{ path: "$", code: "INVALID_YAML", message: "Invalid YAML" }],
    },
    {
      status: "unsupported",
      relativePath: ".withmate/glossary.yaml",
      revision: "b".repeat(64),
      schemaVersion: 99,
      issues: [
        {
          path: "schemaVersion",
          code: "UNSUPPORTED_SCHEMA_VERSION",
          message: "Unsupported schema",
        },
      ],
    },
  ] satisfies SessionGlossaryProjection["state"][]) {
    const html = renderToStaticMarkup(
      <SessionGlossaryPane
        {...baseProps}
        projection={{
          ...validProjection,
          sequence: 2,
          state,
        }}
      />,
    );
    const document = new JSDOM(html).window.document;
    const label =
      state.status === "invalid"
        ? "Could not load the glossary"
        : "Unsupported format";
    assert.equal(document.querySelector('[role="alert"]')?.textContent, label);
    const details = document.querySelector(
      `button[aria-label="${label}: Details"]`,
    )!;
    const popup = document.getElementById(
      details.getAttribute("popovertarget")!,
    )!;
    assert.equal(popup.getAttribute("popover"), "auto");
    const reason = popup.querySelector(".glossary-error-detail")!;
    assert.equal(
      reason.textContent,
      state.status === "invalid" ? "Invalid YAML" : "schemaVersion 99",
    );
    const guidance = document.querySelector(".glossary-error-guidance")!;
    assert.equal(popup.contains(guidance), false);
    assert.equal(
      guidance.textContent,
      state.status === "invalid"
        ? "Fix .withmate/glossary.yaml to load the glossary."
        : "Use a supported schemaVersion in .withmate/glossary.yaml.",
    );
    assert.doesNotMatch(html, />Runtime</);
  }
});
