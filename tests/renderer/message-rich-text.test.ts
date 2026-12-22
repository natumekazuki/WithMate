import { readStylesheet } from "../support/read-stylesheet.js";
import { installIntersectionObserver } from "../support/intersection-observer.js";
import assert from "node:assert/strict";
import { markdownUrlTransform } from "../../src/ui/markdown/markdown-links.js";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup as renderRawStaticMarkup } from "react-dom/server";
import type { MarkdownLinkContextMenuResult } from "../../src-shared/window/markdown-link-context-menu.js";

import { MessageRichText } from "../../src/ui/markdown/MessageRichText.js";
import {
  handleMarkdownLinkClick,
  handleMarkdownLinkContextMenu,
} from "../../src/ui/markdown/markdown-links.js";
import { resolveCodeBlockText } from "../../src/ui/markdown/markdown-code.js";
import {
  ImageViewport,
  ImageZoomControls,
  useImageViewport,
} from "../../src/ui/image-viewport.js";

// 以下の構造のアサーションは、検索の利用側が使うソースメタデータに依存しない。
/** DOM構造だけを比較するケース向けに、静的描画結果から検索用の原文範囲属性を除く。 */
function renderToStaticMarkup(element: React.ReactNode): string {
  return renderRawStaticMarkup(element).replace(
    / data-md-(?:source|definition)-(?:start|end)="\d+"/g,
    "",
  );
}

/** 複数の挿入カードは指定順でブロック間に現れ、挿入位置の近くにあるコードフェンスを分断しない。 */
test("multiple inline contents preserve block boundaries and ordering", () => {
  const text = "before\n\n```txt\ncode\n```\n\nafter";
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text,
      inlineContent: [
        {
          key: "first",
          position: 2,
          content: React.createElement("span", null, "CARD-A"),
        },
        {
          key: "second",
          position: 4,
          content: React.createElement("span", null, "CARD-B"),
        },
        {
          key: "third",
          position: text.indexOf("code") + 2,
          content: React.createElement("span", null, "CARD-C"),
        },
      ],
    }),
  );
  const dom = new JSDOM(html);
  const body = dom.window.document.body;
  assert.match(
    body.textContent ?? "",
    /before[\s\S]*CARD-A[\s\S]*CARD-B[\s\S]*code[\s\S]*CARD-C[\s\S]*after/,
  );
  assert.equal(body.querySelectorAll("pre code").length, 1);
  assert.equal(body.querySelector("pre code")?.textContent?.trim(), "code");
  assert.equal(body.querySelectorAll(".message-inline-content").length, 3);
  dom.window.close();
});

/**
 * 見出しや参照、生成プレビューに原文を切り出せる範囲が付き、リンクなどの参照定義の位置も保持することを確認する。
 * 画面に出ない参照定義の URL で検索しても、本文中の対応するリンクを強調できるようにする。
 */
test("MessageRichText は検索用原文範囲を意味要素・生成表示のshellへ渡す", () => {
  const text = [
    "---",
    "title: Metadata",
    "---",
    "# Heading",
    "",
    "**bold** *em* ~~gone~~",
    "",
    "> quote",
    "",
    "- [x] task",
    "",
    "| A | B |",
    "| :- | -: |",
    "| a | b |",
    "",
    "[first][ref] [second][ref] ![alt][ref] note[^n]",
    "",
    '[ref]: https://example.com/hidden "title"',
    "[^n]: Footnote body",
    "",
    "$$a^2$$",
    "",
    "```math",
    "b^2",
    "```",
    "",
    "```mermaid",
    "graph TD; A-->B",
    "```",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
    ':codex-file-citation{path="/tmp/file.ts"}',
    "",
    'visualize{"path":"/tmp/report.html","title":"Report"}',
  ].join("\n");
  const dom = new JSDOM(
    renderRawStaticMarkup(
      React.createElement(MessageRichText, {
        text,
        sourceStart: 400,
        responseProvider: "codex",
      }),
    ),
  );
  const doc = dom.window.document;
  /** 表示要素が公開する開始・終了位置から、対応する元Markdownを切り出す。 */
  function source(selector: string): string {
    const element = doc.querySelector(selector);
    assert.ok(element, selector);
    const start = element.getAttribute("data-md-source-start");
    const end = element.getAttribute("data-md-source-end");
    assert.notEqual(start, null, selector);
    assert.notEqual(end, null, selector);
    return text.slice(Number(start), Number(end));
  }
  assert.equal(
    source(".message-frontmatter-table"),
    "---\ntitle: Metadata\n---",
  );
  assert.equal(source("h1"), "# Heading");
  assert.equal(source("strong"), "**bold**");
  assert.equal(source("em"), "*em*");
  assert.equal(source("del"), "~~gone~~");
  assert.equal(source("blockquote"), "> quote");
  assert.equal(source(".message-list li"), "- [x] task");
  assert.match(
    source(".message-table:not(.message-frontmatter-table)"),
    /\| :- \| -: \|/,
  );
  const references = doc.querySelectorAll("[data-md-definition-start]");
  assert.equal(references.length, 4);
  for (const element of Array.from(references).slice(0, 3)) {
    assert.equal(
      text.slice(
        Number(element.getAttribute("data-md-definition-start")),
        Number(element.getAttribute("data-md-definition-end")),
      ),
      '[ref]: https://example.com/hidden "title"',
    );
  }
  assert.equal(source("a[href='https://example.com/hidden']"), "[first][ref]");
  assert.equal(source(".message-image-shell"), "![alt][ref]");
  assert.equal(source("sup"), "[^n]");
  assert.equal(source("li[id*='fn-n']"), "[^n]: Footnote body");
  const math = Array.from(
    doc.querySelectorAll("[data-md-source-start]"),
  ).filter((element) =>
    element.querySelector(":scope > .katex, :scope > .katex-display"),
  );
  assert.deepEqual(
    math.map((element) =>
      text.slice(
        Number(element.getAttribute("data-md-source-start")),
        Number(element.getAttribute("data-md-source-end")),
      ),
    ),
    ["$$a^2$$", "```math\nb^2\n```"],
  );
  assert.equal(source(".mermaid"), "```mermaid\ngraph TD; A-->B\n```");
  assert.equal(
    source(".message-code-block-shell.copyable pre"),
    "```ts\nconst x = 1;\n```",
  );
  assert.equal(
    source("a[href='/tmp/file.ts']"),
    ':codex-file-citation{path="/tmp/file.ts"}',
  );
  assert.match(source(".message-file-preview-header"), /^visualize/);
  assert.equal(
    doc.querySelector(".message-file-preview-content [data-md-source-start]"),
    null,
  );
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 左クリックをハンドラーへ直接渡し、既定動作の抑止とopenPathの対象を取り出す。 */
function clickMarkdownLink(target: string) {
  const opened: string[] = [];
  let defaultPrevented = false;

  handleMarkdownLinkClick(
    {
      button: 0,
      defaultPrevented: false,
      /** リンクの既定ナビゲーションが抑止されたことを記録する。 */
      preventDefault: () => {
        defaultPrevented = true;
      },
    },
    target,
    (openedTarget) => {
      opened.push(openedTarget);
    },
  );

  return { defaultPrevented, opened };
}

/** 座標付きの右クリックを再現し、システムメニューへの要求と返されたコピー結果を記録する。 */
async function openMarkdownLinkContextMenu(target: string) {
  const requests: unknown[] = [];
  let defaultPrevented = false;

  const result = await handleMarkdownLinkContextMenu(
    {
      clientX: 120,
      clientY: 240,
      currentTarget: {
        /** ポインター座標と区別できるリンク要素の矩形を返す。 */
        getBoundingClientRect: () => ({ left: 10, bottom: 20 }),
      },
      /** ブラウザー既定のメニューが抑止されたか記録する。 */
      preventDefault: () => {
        defaultPrevented = true;
      },
    },
    target,
    async (request) => {
      requests.push(request);
      return { status: "link-copied" };
    },
  );

  return { defaultPrevented, requests, result };
}

/** 実コンポーネントで使うブラウザーのグローバルをJSDOMへ差し替え、テスト終了時の復元処理を返す。 */
function installDomGlobals(dom: JSDOM): () => void {
  const intersection = installIntersectionObserver();
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousNavigator = globalThis.navigator;
  const previousRequestAnimationFrame = globalThis.requestAnimationFrame;
  const previousCancelAnimationFrame = globalThis.cancelAnimationFrame;
  const previousHTMLElement = globalThis.HTMLElement;

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: dom.window.requestAnimationFrame.bind(dom.window),
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: dom.window.cancelAnimationFrame.bind(dom.window),
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: dom.window.HTMLElement,
  });

  return () => {
    intersection.restore();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      value: previousRequestAnimationFrame,
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      value: previousCancelAnimationFrame,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: previousHTMLElement,
    });
  };
}

/** 指定ウィンドウの次の描画フレームまで待つ。 */
function waitForAnimationFrame(window: {
  requestAnimationFrame: (callback: FrameRequestCallback) => number;
}): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

/** 実行前のタイマーを、登録された処理と待ち時間の組で表す。 */
type ControlledTimer = {
  callback: () => void;
  delay: number;
};

/** ウィンドウのタイマーを実行せずキューへ保持し、発火とキャンセルをテスト側で観測可能にする。 */
function installControlledTimers(window: {
  setTimeout: (handler: TimerHandler, timeout?: number) => number;
  clearTimeout: (id: number) => void;
}): {
  pending: Map<number, ControlledTimer>;
  restore: () => void;
} {
  const previousSetTimeout = window.setTimeout;
  const previousClearTimeout = window.clearTimeout;
  const pending = new Map<number, ControlledTimer>();
  let nextTimerId = 1;

  Object.defineProperty(window, "setTimeout", {
    configurable: true,
    /** タイマーを予約として記録し、テストから個別に起動できるIDを返す。 */
    value: (callback: TimerHandler, delay?: number) => {
      const timerId = nextTimerId++;
      pending.set(timerId, {
        callback:
          typeof callback === "function"
            ? (callback as () => void)
            : () => undefined,
        delay: delay ?? 0,
      });
      return timerId;
    },
  });
  Object.defineProperty(window, "clearTimeout", {
    configurable: true,
    /** キャンセルされたタイマーを保留一覧から取り除く。 */
    value: (timerId: number) => {
      pending.delete(timerId);
    },
  });

  return {
    pending,
    /** ウィンドウ固有のsetTimeoutとclearTimeoutを元に戻す。 */
    restore: () => {
      Object.defineProperty(window, "setTimeout", {
        configurable: true,
        value: previousSetTimeout,
      });
      Object.defineProperty(window, "clearTimeout", {
        configurable: true,
        value: previousClearTimeout,
      });
    },
  };
}

/** 画像取得などの非同期応答を任意のタイミングで解決または失敗させる。 */
function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

/** 二重アスタリスクの強調を通常の文字ではなく専用クラス付きstrongへ変換する。 */
test("MessageRichText は **bold** を strong として render する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: "plain **message** tail",
    }),
  );

  assert.match(html, /<strong class="message-inline-strong">message<\/strong>/);
});

/** 属性なしのbrは大文字や自己終了形式でも改行要素になり、段落の文字内容は保たれる。 */
test("MessageRichText は属性なしの正しい HTML br 記法を改行として render する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: "first<br>second<br/>third<br />fourth<BR>fifth",
    }),
  );
  const dom = new JSDOM(html);

  assert.equal(dom.window.document.querySelectorAll("br").length, 4);
  assert.equal(
    dom.window.document.querySelector(".message-paragraph")?.textContent,
    "first\nsecond\nthird\nfourth\nfifth",
  );
});

/** 許可していないHTMLは文字として残し、scriptやイベント属性付きの要素を生成しない。 */
test("MessageRichText は対象外の raw HTML を element として render しない", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "<script>alert('x')</script>",
        "<img src=x onerror=alert(1)>",
        "<br onclick=alert(1)>",
      ].join("\n"),
    }),
  );
  const dom = new JSDOM(html);

  assert.equal(dom.window.document.querySelector("script, img, br"), null);
  assert.match(
    dom.window.document.body.textContent,
    /<script>alert\('x'\)<\/script>/,
  );
  assert.match(
    dom.window.document.body.textContent,
    /<img src=x onerror=alert\(1\)>/,
  );
  assert.match(dom.window.document.body.textContent, /<br onclick=alert\(1\)>/);
});

/** brに似た不正な記法やcode literal内の文字は、PreviewとSourceのどちらでも実際の改行要素へ変換しない。 */
test("MessageRichText は plain text と code literal 内の HTML br 文字列を改変しない", () => {
  const markdown = [
    "invalid </br> closing",
    "",
    "plain &lt;/br&gt; text",
    "",
    "`inline </br> code`",
    "",
    "```txt",
    "fenced </br> code",
    "```",
  ].join("\n");
  const previewHtml = renderToStaticMarkup(
    React.createElement(MessageRichText, { text: markdown }),
  );
  const previewDom = new JSDOM(previewHtml);
  const sourceHtml = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: "source </br> text",
      displayMode: "source",
    }),
  );
  const sourceDom = new JSDOM(sourceHtml);

  assert.equal(previewDom.window.document.querySelector("br"), null);
  assert.match(
    previewDom.window.document.body.textContent,
    /invalid <\/br> closing/,
  );
  assert.match(
    previewDom.window.document.body.textContent,
    /plain <\/br> text/,
  );
  assert.match(
    previewDom.window.document.querySelector("code")?.textContent ?? "",
    /inline <\/br> code/,
  );
  assert.match(
    previewDom.window.document.querySelector("pre")?.textContent ?? "",
    /fenced <\/br> code/,
  );
  assert.equal(sourceDom.window.document.querySelector("br"), null);
  assert.equal(
    sourceDom.window.document.querySelector("pre")?.textContent,
    "source </br> text",
  );
});

/** Source表示のpreへMarkdown原文をそのまま出力し、リンクやリストのDOMを生成しない。 */
test("MessageRichText の Source は元 Markdown を変換せず plain text で描画する", () => {
  const source = [
    "[link label](https://example.test/path)",
    "`inline code`",
    "> quoted line",
    "- list item",
    "",
    "second paragraph",
  ].join("\n");
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: source,
      displayMode: "source",
    }),
  );
  const dom = new JSDOM(html);
  const sourceElement = dom.window.document.body.firstElementChild;

  assert.equal(sourceElement?.textContent, source);
  assert.equal(sourceElement?.querySelector("a, code, blockquote, ul"), null);
});

/** 先頭の単純なYAMLマッピングをキー見出し付きの表で表示し、本文とは別に扱う。 */
test("MessageRichText は先頭 YAML frontmatter の scalar mapping を key/value table として render する", () => {
  const frontmatter = [
    "---",
    "name: withmate-memory",
    "description: Use injected context",
    "---",
  ].join("\n");
  const markdown = `${frontmatter}\n\n# Body`;
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, { text: markdown }),
  );
  const dom = new JSDOM(html);
  const frontmatterTable = dom.window.document.querySelector(
    "table.message-frontmatter-table",
  );

  assert.ok(frontmatterTable);
  assert.equal(frontmatterTable.getAttribute("aria-label"), "YAML frontmatter");
  assert.deepEqual(
    Array.from(frontmatterTable.querySelectorAll("tr")).map((row) => [
      row.querySelector("th")?.textContent,
      row.querySelector("td")?.textContent,
    ]),
    [
      ["name", "withmate-memory"],
      ["description", "Use injected context"],
    ],
  );
  assert.equal(
    frontmatterTable.querySelector("th")?.getAttribute("scope"),
    "row",
  );
  assert.equal(
    dom.window.document.querySelector("pre.message-frontmatter-block"),
    null,
  );
  assert.equal(
    dom.window.document.querySelector("h1.message-heading")?.textContent,
    "Body",
  );
  assert.equal(dom.window.document.querySelector("h2.message-heading"), null);
});

/** YAML frontmatterがあるMarkdownもSource表示では区切りと改行を失わず、要素に変換しない。 */
test("MessageRichText の Source は YAML frontmatter を含む元 Markdown をそのまま描画する", () => {
  const source = [
    "---",
    "name: raw",
    "description: keep line breaks",
    "---",
    "",
    "# Body",
  ].join("\n");
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: source,
      displayMode: "source",
    }),
  );
  const dom = new JSDOM(html);
  const sourceElement = dom.window.document.querySelector(
    "pre.message-source-text",
  );

  assert.equal(sourceElement?.textContent, source);
  assert.equal(sourceElement?.querySelector("code, h1, hr"), null);
});

/** 空・複雑なfrontmatterは表にせずコード表示に戻し、閉じていない記法や本文中の区切り線を通常どおり扱う。 */
test("MessageRichText は空・複雑な frontmatter を code blockへ戻し、未閉鎖や本文中の thematic break は変えない", () => {
  const emptyFrontmatterHtml = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: ["---", "---", "", "# Body"].join("\n"),
    }),
  );
  const emptyFrontmatterDom = new JSDOM(emptyFrontmatterHtml);
  assert.equal(
    emptyFrontmatterDom.window.document.querySelector(
      "pre.message-frontmatter-block code",
    )?.textContent,
    "---\n---",
  );

  const nestedFrontmatter = [
    "---",
    "name: withmate-memory",
    "tags:",
    "  - memory",
    "  - context",
    "---",
  ].join("\n");
  const nestedHtml = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: `${nestedFrontmatter}\n\n# Body`,
    }),
  );
  const nestedDom = new JSDOM(nestedHtml);
  assert.equal(
    nestedDom.window.document.querySelector("table.message-frontmatter-table"),
    null,
  );
  assert.equal(
    nestedDom.window.document.querySelector(
      "pre.message-frontmatter-block code",
    )?.textContent,
    nestedFrontmatter,
  );

  const multilineFrontmatter = [
    "---",
    "description: |",
    "  first line",
    "  second line",
    "---",
  ].join("\n");
  const multilineHtml = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: `${multilineFrontmatter}\n\n# Body`,
    }),
  );
  const multilineDom = new JSDOM(multilineHtml);
  assert.equal(
    multilineDom.window.document.querySelector(
      "table.message-frontmatter-table",
    ),
    null,
  );
  assert.equal(
    multilineDom.window.document.querySelector(
      "pre.message-frontmatter-block code",
    )?.textContent,
    multilineFrontmatter,
  );

  const invalidFrontmatter = ["---", "name: [unclosed", "---"].join("\n");
  const invalidHtml = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: `${invalidFrontmatter}\n\n# Body`,
    }),
  );
  const invalidDom = new JSDOM(invalidHtml);
  assert.equal(
    invalidDom.window.document.querySelector("table.message-frontmatter-table"),
    null,
  );
  assert.equal(
    invalidDom.window.document.querySelector(
      "pre.message-frontmatter-block code",
    )?.textContent,
    invalidFrontmatter,
  );

  const unclosedHtml = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: ["---", "name: stays ordinary Markdown", "", "# Body"].join("\n"),
    }),
  );
  const unclosedDom = new JSDOM(unclosedHtml);
  assert.equal(
    unclosedDom.window.document.querySelector("pre.message-frontmatter-block"),
    null,
  );
  assert.ok(unclosedDom.window.document.querySelector("hr.message-divider"));

  const bodyBreakHtml = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: ["# Body", "", "---", "", "tail"].join("\n"),
    }),
  );
  const bodyBreakDom = new JSDOM(bodyBreakHtml);
  assert.equal(
    bodyBreakDom.window.document.querySelector("pre.message-frontmatter-block"),
    null,
  );
  assert.ok(bodyBreakDom.window.document.querySelector("hr.message-divider"));
});

/** インラインコード、リンク、強調を組み合わせても、それぞれの要素とリンク先を保持する。 */
test("MessageRichText は inline code と link を優先しつつ bold を併用できる", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: "`**literal**` and **bold [file](src/App.tsx)**",
    }),
  );

  assert.match(
    html,
    /<code class="message-inline-code">\*\*literal\*\*<\/code>/,
  );
  assert.match(html, /<strong class="message-inline-strong">/);
  assert.match(html, /<a href="src\/App\.tsx">file<\/a>/);
});

/** フェンス付きコードブロックにだけ名前付きCopy操作を出し、コード本体とは別に配置する。 */
test("MessageRichText は fenced code blockだけにaccessibleなcopy操作を表示する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "plain `inline` text",
        "",
        "````markdown",
        "outer",
        "```ts",
        "const nested = true;",
        "```",
        "",
        "````",
        "",
        "    indented code",
      ].join("\n"),
    }),
  );
  const dom = new JSDOM(html);
  const copyButtons = dom.window.document.querySelectorAll<HTMLButtonElement>(
    ".message-code-copy-button",
  );
  const shell = dom.window.document.querySelector(".message-code-block-shell");
  const actions = shell?.querySelector(".message-code-block-actions");
  const codeBlock = shell?.querySelector("pre.message-code-block");

  assert.equal(copyButtons.length, 1);
  assert.ok(shell);
  assert.ok(actions);
  assert.equal(actions?.parentElement, shell);
  assert.equal(actions?.nextElementSibling, codeBlock);
  assert.equal(
    actions?.querySelector(".message-code-copy-button"),
    copyButtons[0],
  );
  assert.equal(codeBlock?.querySelector(".message-code-copy-button"), null);
  assert.equal(copyButtons[0]?.getAttribute("aria-label"), "Copy code");
  assert.equal(copyButtons[0]?.getAttribute("title"), "Copy code");
  assert.match(
    dom.window.document.querySelector(".message-code-block")?.textContent ?? "",
    /outer\n```ts\nconst nested = true;\n```\n/,
  );
  assert.equal(
    dom.window.document.querySelector(".message-inline-code")?.textContent,
    "inline",
  );
});

/** 提供元がない本文でも、インラインコード・フェンス・図を共通の描画部品へ分ける。 */
test("MessageRichText は提供元がなくてもコードコピーとMermaidを区別する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "Status: `ready`",
        "",
        "```text",
        "sample first",
        "sample second",
        "```",
        "",
        "```",
        "plain fence",
        "```",
        "",
        "    indented code",
        "",
        "```mermaid",
        "flowchart LR",
        "  A --> B",
        "```",
      ].join("\n"),
    }),
  );
  const { document } = new JSDOM(html).window;

  assert.deepEqual(
    Array.from(
      document.querySelectorAll(
        "pre.message-code-block > code:not(.language-mermaid)",
      ),
      (code) => code.textContent,
    ),
    ["sample first\nsample second", "plain fence", "indented code"],
  );
  assert.equal(
    document.querySelector("p > code.message-inline-code")?.textContent,
    "ready",
  );
  assert.equal(
    document.querySelectorAll(".message-code-block-shell.copyable").length,
    2,
  );
  assert.ok(document.querySelector(".message-code-block-shell.mermaid"));
});

/** コードのCRLFをLFへ揃え、parserが加えた末尾改行だけを除いて本文に含まれる改行を残す。 */
test("resolveCodeBlockText は改行をLFへ揃えparser由来の末尾改行だけを除く", () => {
  assert.equal(
    resolveCodeBlockText("first\r\nsecond\rthird\n\n"),
    "first\nsecond\nthird\n",
  );
  assert.equal(
    resolveCodeBlockText("without trailing newline"),
    "without trailing newline",
  );
});

/** コードフェンスを除いた本文だけをClipboardに渡し、書込み待ちの二重操作を抑えて、成功後に通知を出す。 */
test("MessageRichText のcode block copyは本文だけをclipboardへ渡してfeedbackを表示する", async () => {
  const dom = new JSDOM('<div id="root"></div>', {
    pretendToBeVisual: true,
    url: "https://example.test/",
  });
  const restore = installDomGlobals(dom);
  const container = dom.window.document.getElementById("root");
  const root: Root | null = container ? createRoot(container) : null;
  const copied: string[] = [];
  let resolveWrite: (() => void) | undefined;
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      /** Clipboardへの書込み本文を記録し、完了を任意のタイミングまで保留する。 */
      writeText: async (text: string) => {
        copied.push(text);
        await new Promise<void>((resolve) => {
          resolveWrite = resolve;
        });
      },
    },
  });

  try {
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: ["```ts", "const first = 1;", "", "```"].join("\n"),
        }),
      );
    });
    const button = container?.querySelector<HTMLButtonElement>(
      ".message-code-copy-button",
    );
    assert.ok(button);

    await act(async () => {
      button.click();
      button.click();
      await Promise.resolve();
    });

    assert.deepEqual(copied, ["const first = 1;\n"]);
    assert.equal(button.disabled, true);

    await act(async () => {
      resolveWrite?.();
      await Promise.resolve();
    });

    assert.equal(button.disabled, false);
    assert.equal(
      dom.window.document.querySelector(".message-copy-toast")?.textContent,
      "Code copied.",
    );
    assert.equal(
      dom.window.document
        .querySelector(".message-copy-toast")
        ?.getAttribute("role"),
      "status",
    );
    assert.ok(
      dom.window.document
        .querySelector(".message-copy-toast")
        ?.classList.contains("success"),
    );
  } finally {
    await act(async () => {
      root?.unmount();
    });
    restore();
    dom.window.close();
  }
});

/** Clipboardへの書込みが失敗したとき、成功にはせずエラー用のstatusを表示する。 */
test("MessageRichText のcode block copy失敗はerror feedbackを表示する", async () => {
  const dom = new JSDOM('<div id="root"></div>', {
    pretendToBeVisual: true,
    url: "https://example.test/",
  });
  const restore = installDomGlobals(dom);
  const container = dom.window.document.getElementById("root");
  const root: Root | null = container ? createRoot(container) : null;
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      /** Clipboard書込みを失敗させてエラー通知を実際に描画させる。 */
      writeText: async () => {
        throw new Error("clipboard denied");
      },
    },
  });

  try {
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: ["```", "copy me", "```"].join("\n"),
        }),
      );
    });
    const button = container?.querySelector<HTMLButtonElement>(
      ".message-code-copy-button",
    );
    assert.ok(button);

    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    const feedback = dom.window.document.querySelector(".message-copy-toast");
    assert.equal(feedback?.textContent, "Could not copy code.");
    assert.ok(feedback?.classList.contains("error"));
    assert.equal(feedback?.getAttribute("role"), "status");
  } finally {
    await act(async () => {
      root?.unmount();
    });
    restore();
    dom.window.close();
  }
});

/** HTTPリンクの左クリックではブラウザーに遷移を任せず、フラグメント込みの対象をopenPathへ渡す。 */
test("handleMarkdownLinkClick は Markdown link を既定ナビゲーションではなく openPath 経路へ流す", () => {
  const { defaultPrevented, opened } = clickMarkdownLink(
    "https://example.test/docs#intro",
  );

  assert.equal(defaultPrevented, true);
  assert.deepEqual(opened, ["https://example.test/docs#intro"]);
});

/** HTTP URLに含まれる空白のpercent encodingを復号せず、そのままopenPathへ送る。 */
test("handleMarkdownLinkClick は encoded HTTP URL を decode せず openPath 経路へ流す", () => {
  const { defaultPrevented, opened } = clickMarkdownLink(
    "https://example.test/docs/my%20file.md",
  );

  assert.equal(defaultPrevented, true);
  assert.deepEqual(opened, ["https://example.test/docs/my%20file.md"]);
});

/** 空白と日本語を含む相対リンクのpercent encodingを維持して、ファイルを開く経路へ渡す。 */
test("handleMarkdownLinkClick は encoded local link を decode せず openPath 経路へ流す", () => {
  const { defaultPrevented, opened } = clickMarkdownLink(
    "docs/my%20file-%E4%BB%95%E6%A7%98.md",
  );

  assert.equal(defaultPrevented, true);
  assert.deepEqual(opened, ["docs/my%20file-%E4%BB%95%E6%A7%98.md"]);
});

/** HTTP、mailto、ローカルを右クリックすると、元の対象とポインター座標でメニューを出してコピー結果を返す。 */
test("handleMarkdownLinkContextMenu は openPath と同じ各種targetを変換せずmenuへ渡す", async () => {
  const targets = [
    "https://example.test/docs/my%20file.md?raw=%2F#intro",
    "mailto:alice+docs@example.test",
    "docs/review-brief%20final.md",
    "file:///C:/tmp/candidate-source%20final.json",
    "C:%5Cworkspace%5Creview-brief.md",
  ];

  for (const target of targets) {
    const { defaultPrevented, requests, result } =
      await openMarkdownLinkContextMenu(target);
    assert.equal(defaultPrevented, true);
    assert.deepEqual(requests, [{ target, point: { x: 120, y: 240 } }]);
    assert.deepEqual(result, { status: "link-copied" });
  }
});

/** 危険なスキームと同一ページのアンカーではアプリのコピーメニューを呼ばず、ブラウザー既定動作も抑止しない。 */
test("handleMarkdownLinkContextMenu は unsafe link と同一ページanchorをcopy対象にしない", async () => {
  for (const target of [
    "javascript:alert(1)",
    "#message-footnote-example-fn-1",
    "",
  ]) {
    const { defaultPrevented, requests, result } =
      await openMarkdownLinkContextMenu(target);
    assert.equal(defaultPrevented, false);
    assert.deepEqual(requests, []);
    assert.equal(result, null);
  }
});

/** キーボード起点のメニューはポインターの座標ではなく、リンク矩形の左下を丸めた位置に開く。 */
test("handleMarkdownLinkContextMenu はkeyboard起点のmenu位置をanchorから解決する", async () => {
  let request: { target: string; point: { x: number; y: number } } | null =
    null;
  await handleMarkdownLinkContextMenu(
    {
      clientX: 0,
      clientY: 0,
      currentTarget: {
        /** 丸め方向を比較できる小数の左下座標を返す。 */
        getBoundingClientRect: () => ({ left: 32.4, bottom: 48.6 }),
      },
      /** このケースではメニュー位置だけを調べ、既定動作の抑止状態は記録しない。 */
      preventDefault: () => undefined,
    },
    "docs/review-brief.md",
    async (input) => {
      request = input;
      return { status: "dismissed" };
    },
  );

  assert.deepEqual(request, {
    target: "docs/review-brief.md",
    point: { x: 32, y: 49 },
  });
});

/**
 * リンクの右クリックが対象をメニューへ渡し、リンクやファイルのコピー結果を会話列外のlive statusへ表示する。アンマウント時には通知を除去する。
 * 会話列の中に置いた通知は、列の重なり順によって Auxiliary の裏に隠れてしまう。
 */
test("MessageRichText はlink・fileのcopy結果を会話列外のstatus通知で表示する", async () => {
  const dom = new JSDOM(
    '<!doctype html><div class="session-concurrent-chat-column" style="isolation:isolate"><div id="root"></div></div>',
    {
      pretendToBeVisual: true,
      url: "http://localhost/",
    },
  );
  const requests: Array<{ target: string; point: { x: number; y: number } }> =
    [];
  let menuResult: MarkdownLinkContextMenuResult = { status: "link-copied" };
  Object.defineProperty(dom.window, "withmate", {
    configurable: true,
    value: {
      /** レンダラーからのメニュー要求を記録し、リンク・ファイルのコピーまたは失敗を切り替える。 */
      async showMarkdownLinkContextMenu(request: {
        target: string;
        point: { x: number; y: number };
      }) {
        requests.push(request);
        return menuResult;
      },
    },
  });
  const restoreGlobals = installDomGlobals(dom);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          text: "[candidate](docs/candidate-source%20final.json)",
          forceFullRender: true,
          markdownLinkFileContext: { sessionId: "session-1" },
        }),
      );
    });
    const anchor = container.querySelector("a");
    assert.ok(anchor);
    const contextMenuEvent = new dom.window.MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 80,
      clientY: 160,
    });

    await act(async () => {
      anchor.dispatchEvent(contextMenuEvent);
      await Promise.resolve();
    });

    assert.deepEqual(requests, [
      {
        target: "docs/candidate-source%20final.json",
        point: { x: 80, y: 160 },
        fileContext: { sessionId: "session-1" },
      },
    ]);
    assert.equal(contextMenuEvent.defaultPrevented, true);
    /** コピー通知の文言と色調、読み上げ属性、会話列外への配置をまとめて検査する。 */
    const assertFeedback = (message: string, tone: "success" | "error") => {
      const feedback = dom.window.document.querySelector(
        ".message-link-copy-toast",
      );
      assert.ok(feedback);
      assert.equal(feedback.textContent, message);
      assert.ok(feedback.classList.contains(tone));
      assert.equal(feedback.getAttribute("role"), "status");
      assert.equal(feedback.getAttribute("aria-live"), "polite");
      assert.equal(feedback.getAttribute("aria-atomic"), "true");
      assert.equal(feedback.closest(".session-concurrent-chat-column"), null);
    };
    assertFeedback("Link copied.", "success");

    for (const scenario of [
      {
        result: {
          status: "file-copy",
          result: { status: "copied", message: "File copied." },
        },
        message: "File copied.",
        tone: "success",
      },
      {
        result: { status: "failed", message: "Link could not be copied." },
        message: "Link could not be copied.",
        tone: "error",
      },
    ] as const) {
      menuResult = scenario.result;
      await act(async () => {
        anchor.dispatchEvent(
          new dom.window.MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      assertFeedback(scenario.message, scenario.tone);
    }

    await act(async () => root?.unmount());
    root = null;
    assert.equal(
      dom.window.document.querySelector(".message-link-copy-toast"),
      null,
    );
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    restoreGlobals();
    dom.window.close();
  }
});

/** 相対リンク、file URL、Windowsパスの表示済みhrefに、空白と日本語のpercent encodingを保つ。 */
test("MessageRichText は local/file href の encode を保持して render する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "[relative](docs/my%20file.md)",
        "[unicode](docs/%E4%BB%95%E6%A7%98.md)",
        "[file](file:///C:/tmp/a%20b.txt)",
        "[windows](C:/tmp/a%20b.txt)",
      ].join("\n"),
    }),
  );

  assert.match(html, /<a href="docs\/my%20file\.md">relative<\/a>/);
  assert.match(html, /<a href="docs\/%E4%BB%95%E6%A7%98\.md">unicode<\/a>/);
  assert.match(html, /<a href="file:\/\/\/C:\/tmp\/a%20b\.txt">file<\/a>/);
  assert.match(html, /<a href="C:\/tmp\/a%20b\.txt">windows<\/a>/);
});

/** バックスラッシュのWindows絶対パスをクリックすると、既定遷移を止めてhrefでエンコードされた対象をopenPathに渡す。 */
test("MessageRichText は backslash 形式の Windows absolute path を既定ナビゲーションせず開く", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const container = dom.window.document.getElementById("root");
  const opened: string[] = [];
  let root: Root | null = null;

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          text: String.raw`[file](C:\workspace\session-files\report.txt)`,
          forceFullRender: true,
          /** 実クリックで開くよう求められたエンコード済みの対象を記録する。 */
          onOpenPath: (target) => opened.push(target),
        }),
      );
    });

    const anchor = container.querySelector("a");
    assert.ok(anchor);
    assert.equal(
      anchor.getAttribute("href"),
      "C:%5Cworkspace%5Csession-files%5Creport.txt",
    );

    const clickEvent = new dom.window.MouseEvent("click", {
      bubbles: true,
      button: 0,
      cancelable: true,
    });
    const dispatchResult = anchor.dispatchEvent(clickEvent);

    assert.equal(dispatchResult, false);
    assert.equal(clickEvent.defaultPrevented, true);
    assert.deepEqual(opened, ["C:%5Cworkspace%5Csession-files%5Creport.txt"]);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    restoreGlobals();
    dom.window.close();
  }
});

/** 許可されないスキームを含むリンクでは、レンダリング結果に対象のhrefを出力しない。 */
test("MessageRichText は unsafe href を render しない", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "[javascript](javascript:alert(1))",
        "[vbscript](vbscript:msgbox(1))",
        "[data](data:text/html,<script>alert(1)</script>)",
        "[custom](custom:payload)",
      ].join("\n"),
    }),
  );

  assert.doesNotMatch(html, /href="(?:javascript|vbscript|data:text|custom):/i);
});

/** 脚注へのページ内リンクはアプリで開かず、既定のアンカー移動に任せる。 */
test("handleMarkdownLinkClick は footnote などの同一ページアンカーを既定動作に任せる", () => {
  const { defaultPrevented, opened } = clickMarkdownLink(
    "#message-footnote-example-fn-1",
  );

  assert.equal(defaultPrevented, false);
  assert.deepEqual(opened, []);
});

/** mailtoのクリックをブラウザー既定の遷移に任せず、元の宛先をopenPathへ渡す。 */
test("handleMarkdownLinkClick は mailto を openPath 経路へ流す", () => {
  const { defaultPrevented, opened } = clickMarkdownLink(
    "mailto:alice@example.test",
  );

  assert.equal(defaultPrevented, true);
  assert.deepEqual(opened, ["mailto:alice@example.test"]);
});

/** mailtoの件名などに含まれるpercent encodingを変えず、元のリンクをopenPathへ渡す。 */
test("handleMarkdownLinkClick は encoded mailto を decode せず openPath 経路へ流す", () => {
  const { defaultPrevented, opened } = clickMarkdownLink(
    "mailto:alice@example.test?subject=hello%20world%0D%0A",
  );

  assert.equal(defaultPrevented, true);
  assert.deepEqual(opened, [
    "mailto:alice@example.test?subject=hello%20world%0D%0A",
  ]);
});

/** スキームを省略したWeb URLのクリックは既定動作を止め、元の二重スラッシュ形式をopenPathへ渡す。 */
test("handleMarkdownLinkClick は protocol-relative URL を openPath 経路へ流す", () => {
  const { defaultPrevented, opened } = clickMarkdownLink("//example.test/docs");

  assert.equal(defaultPrevented, true);
  assert.deepEqual(opened, ["//example.test/docs"]);
});

/** スラッシュ形式のUNC共有パスは入力のエンコードを保ち、既定遷移ではなくopenPathへ送る。 */
test("handleMarkdownLinkClick は forward-slash UNC path を local path として openPath 経路へ流す", () => {
  const { defaultPrevented, opened } = clickMarkdownLink(
    "//server/share/my%20file.txt",
  );

  assert.equal(defaultPrevented, true);
  assert.deepEqual(opened, ["//server/share/my%20file.txt"]);
});

/** Windowsのドライブ文字をURLスキームとして拒否せず、元の絶対パスをopenPathへ渡す。 */
test("handleMarkdownLinkClick は Windows absolute path を scheme と誤判定せず openPath 経路へ流す", () => {
  const { defaultPrevented, opened } = clickMarkdownLink(
    "C:/workspace/project/src/App.tsx",
  );

  assert.equal(defaultPrevented, true);
  assert.deepEqual(opened, ["C:/workspace/project/src/App.tsx"]);
});

/** GFM表を専用tableと見出し・データセルへ投影し、Markdownの罫線を本文に残さない。 */
test("MessageRichText は GFM table を table 要素として render する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "| 置き場 | 持つもの |",
        "| --- | --- |",
        "| `history` | 状態が変わった時だけのイベント |",
      ].join("\n"),
    }),
  );

  assert.match(html, /<table class="message-table">/);
  assert.match(html, /<th class="message-table-heading">置き場<\/th>/);
  assert.match(
    html,
    /<td class="message-table-cell"><code class="message-inline-code">history<\/code><\/td>/,
  );
  assert.doesNotMatch(html, /\| --- \| --- \|/);
});

/** 12項目の番号付きリストが分断されず、末尾項目の入れ子が10番開始の別のolになることを確認する。 */
test("MessageRichText は2桁番号とnested listをsemanticなordered listとしてrenderする", () => {
  const markdown = [
    ...Array.from(
      { length: 11 },
      (_, index) => `${index + 1}. item ${index + 1}`,
    ),
    "12. viewportで折り返す長い本文でもmarkerと本文を別の領域に保つ項目",
    "",
    "    10. nested item 10",
    "    11. nested item 11",
  ].join("\n");
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, { text: markdown }),
  );
  const dom = new JSDOM(html);
  const rootList = dom.window.document.querySelector("ol.message-list.ordered");
  const rootItems = rootList
    ? Array.from(rootList.children).filter(
        (element) => element.tagName === "LI",
      )
    : [];
  const nestedList = rootItems
    .at(-1)
    ?.querySelector(":scope > ol.message-list.ordered");

  assert.ok(rootList);
  assert.equal(rootItems.length, 12);
  assert.equal(
    rootItems[9]?.querySelector(":scope > .message-paragraph")?.textContent,
    "item 10",
  );
  assert.equal(
    rootItems[11]?.querySelector(":scope > .message-paragraph")?.textContent,
    "viewportで折り返す長い本文でもmarkerと本文を別の領域に保つ項目",
  );
  assert.equal(nestedList?.getAttribute("start"), "10");
  assert.deepEqual(
    Array.from(nestedList?.children ?? []).map((item) => item.textContent),
    ["nested item 10", "nested item 11"],
  );
});

/** 2空白ずつインデントした箇条書きを親liの配下へ入れ子にし、各階層の本文を保持する。 */
test("MessageRichText は2文字ずつのindentをnested unordered listとしてrenderする", () => {
  const markdown = [
    "- aaa",
    "  - bbbb with **inline** text and viewportで折り返す長い本文",
    "    - cccc",
    "",
    "  child paragraph",
  ].join("\n");
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, { text: markdown }),
  );
  const dom = new JSDOM(html);
  const rootList = dom.window.document.querySelector("ul.message-list");
  const rootItem = rootList?.querySelector(":scope > li");
  const nestedList = rootItem?.querySelector(":scope > ul.message-list");
  const nestedItem = nestedList?.querySelector(":scope > li");
  const deepestList = nestedItem?.querySelector(":scope > ul.message-list");

  assert.ok(rootList);
  assert.equal(
    rootItem?.querySelector(":scope > .message-paragraph")?.textContent,
    "aaa",
  );
  assert.match(
    nestedItem?.textContent ?? "",
    /bbbb with inline text and viewportで折り返す長い本文/,
  );
  assert.equal(
    nestedItem?.querySelector("strong.message-inline-strong")?.textContent,
    "inline",
  );
  assert.equal(deepestList?.querySelector(":scope > li")?.textContent, "cccc");
  assert.equal(
    rootItem?.querySelectorAll(":scope > .message-paragraph").length,
    2,
  );
  assert.equal(
    rootItem?.querySelectorAll(":scope > .message-paragraph")[1]?.textContent,
    "child paragraph",
  );
});

/** 一項目だけの箇条書きに不要な本文wrapperを作らず、後続の段落をリストの外へ置く。 */
test("MessageRichText は単独のMarkdown list itemを本文wrapperなしのliとしてrenderする", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: "- Review target:\n\n![alt text](image.png)",
    }),
  );
  const dom = new JSDOM(html);
  const list = dom.window.document.querySelector("ul.message-list");
  const item = list?.querySelector(":scope > li");

  assert.ok(list);
  assert.ok(item);
  assert.equal(item.children.length, 0);
  assert.equal(item.textContent, "Review target:");
  assert.equal(list?.nextElementSibling?.tagName, "P");
});

/** 配信中の表に未反映のセルが残っていても、検索開始を表す指定で待機せず最新セルまで表示する。 */
test("MessageRichTextは検索開始時に受信中の最新本文を即時反映する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const markdown = ["| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n");
  try {
    await act(async () =>
      root.render(
        React.createElement(MessageRichText, {
          text: markdown,
          isStreaming: true,
        }),
      ),
    );
    const latest = markdown + "\n| 3 | 4 |";
    await act(async () =>
      root.render(
        React.createElement(MessageRichText, {
          text: latest,
          isStreaming: true,
        }),
      ),
    );
    assert.deepEqual(
      [...container.querySelectorAll("td")].map((cell) => cell.textContent),
      ["1", "2"],
    );
    await act(async () =>
      root.render(
        React.createElement(MessageRichText, {
          text: latest,
          isStreaming: true,
          forceFullRender: true,
        }),
      ),
    );
    assert.deepEqual(
      [...container.querySelectorAll("td")].map((cell) => cell.textContent),
      ["1", "2", "3", "4"],
    );
  } finally {
    await act(async () => root.unmount());
    restoreGlobals();
    dom.window.close();
  }
});

/** 打消し線、チェック済みtask、自動リンク、脚注が拡張記法のまま残らず、対応するHTMLへ投影される。 */
test("MessageRichText は GFM 拡張記法を render する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "~~old~~",
        "",
        "- [x] done",
        "",
        "https://example.test",
        "",
        "note[^1]",
        "",
        "[^1]: footnote",
      ].join("\n"),
    }),
  );

  assert.match(html, /<del>old<\/del>/);
  assert.match(
    html,
    /<li class="task-list-item"><input type="checkbox" disabled="" checked=""/,
  );
  assert.match(
    html,
    /<a href="https:\/\/example\.test">https:\/\/example\.test<\/a>/,
  );
  assert.match(html, /data-footnote-ref="true"/);
  assert.match(html, /id="message-footnote-[^"]+-fn-1"/);
});

/** 複数メッセージに同じ脚注番号があっても、脚注と読み上げラベルのDOM IDは個別になり、ARIA参照は各メッセージのラベルを指す。 */
test("MessageRichText は footnote の DOM ID と aria 参照を message ごとに分離する", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(MessageRichText, {
        text: ["note[^1]", "", "[^1]: first"].join("\n"),
      }),
      React.createElement(MessageRichText, {
        text: ["note[^1]", "", "[^1]: second"].join("\n"),
      }),
    ),
  );

  const footnoteIds = [
    ...html.matchAll(/id="(message-footnote-[^"]+-fn-1)"/g),
  ].map((match) => match[1]);
  const footnoteLabelIds = [
    ...html.matchAll(/id="(message-footnote-[^"]+-footnote-label)"/g),
  ].map((match) => match[1]);
  const ariaLabelIds = [
    ...html.matchAll(
      /aria-describedby="(message-footnote-[^"]+-footnote-label)"/g,
    ),
  ].map((match) => match[1]);

  assert.equal(new Set(footnoteIds).size, 2);
  assert.equal(new Set(footnoteLabelIds).size, 2);
  assert.deepEqual(ariaLabelIds, footnoteLabelIds);
  assert.doesNotMatch(html, /id="footnote-label"/);
  assert.doesNotMatch(html, /aria-describedby="footnote-label"/);
});

/** 列ごとの整列方向をGFM表の見出しとデータセルの両方へ適用する。 */
test("MessageRichText は GFM table alignment を th と td に引き継ぐ", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "| left | center | right |",
        "| :--- | :---: | ---: |",
        "| a | b | c |",
      ].join("\n"),
    }),
  );

  assert.match(
    html,
    /<th style="text-align:left" class="message-table-heading">left<\/th>/,
  );
  assert.match(
    html,
    /<th style="text-align:center" class="message-table-heading">center<\/th>/,
  );
  assert.match(
    html,
    /<th style="text-align:right" class="message-table-heading">right<\/th>/,
  );
  assert.match(
    html,
    /<td style="text-align:left" class="message-table-cell">a<\/td>/,
  );
  assert.match(
    html,
    /<td style="text-align:center" class="message-table-cell">b<\/td>/,
  );
  assert.match(
    html,
    /<td style="text-align:right" class="message-table-cell">c<\/td>/,
  );
});

/** 二重ドル記号だけを数式表示へ投影し、通常の金額を示す単一ドル記号は文字として保つ。 */
test("MessageRichText は double-dollar math を render し、金額表現の single dollar は維持する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "Inline $$a^2 + b^2$$ math",
        "",
        "$$",
        "a^2 + b^2 = c^2",
        "$$",
        "",
        "$5 and $10",
      ].join("\n"),
    }),
  );

  assert.match(html, /class="katex"/);
  assert.match(html, /class="katex-display"/);
  assert.match(html, /\$5 and \$10/);
});

/** 静的描画におけるMermaidは図用のfallbackにソースを出し、通常コードのCopy操作を置かない。 */
test("MessageRichText は Mermaid code block をdiagram用containerとしてrenderし、copy操作を表示しない", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: ["```mermaid", "flowchart TD", "  A --> B", "```"].join("\n"),
    }),
  );
  const dom = new JSDOM(html);

  assert.match(html, /<div class="message-mermaid fallback">/);
  assert.match(
    html,
    /<code class="message-inline-code language-mermaid">flowchart TD\n  A --&gt; B\n<\/code>/,
  );
  assert.equal(
    dom.window.document.querySelector(".message-code-copy-button"),
    null,
  );
});

/** インライン、フェンス、インデント付きコードのローカルリンク風文字列はリンクに変えず、そのまま表示する。 */
test("MessageRichText は code literal 内の local path link 風テキストを改変しない", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "`[log](C:/tmp/log file.txt)`",
        "",
        "```txt",
        "[sample](meeting notes.md)",
        "```",
        "",
        "    [indented](meeting notes.md)",
        "\t[tabbed](meeting notes.md)",
      ].join("\n"),
    }),
  );

  assert.match(
    html,
    /<code class="message-inline-code">\[log\]\(C:\/tmp\/log file\.txt\)<\/code>/,
  );
  assert.match(
    html,
    /<pre class="message-code-block"><code class="message-inline-code language-txt">\[sample\]\(meeting notes\.md\)<\/code><\/pre>/,
  );
  assert.match(html, /\[indented\]\(meeting notes\.md\)/);
  assert.match(html, /\[tabbed\]\(meeting notes\.md\)/);
});

/** dataとWeb画像は直接表示し、解決元のないローカル画像には認可済みプレビューを案内する。 */
test("MessageRichText は外部画像を直接表示し解決元のないローカル画像に認可案内を示す", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "![local](file:///C:/tmp/secret.png)",
        "![embedded](data:image/png;base64,AAAA)",
        "![remote](https://example.test/image.png)",
        "![protocol-relative](//cdn.example.test/image.png)",
      ].join("\n"),
    }),
  );

  assert.equal((html.match(/<img\b/g) ?? []).length, 3);
  assert.match(html, /Local images require an authorized file preview\./);
  assert.match(html, /src="data:image\/png;base64,AAAA"/);
  assert.match(html, /src="https:\/\/example\.test\/image\.png"/);
  assert.match(html, /src="https:\/\/cdn\.example\.test\/image\.png"/);
});

/**
 * Windows画像パスの区切りがバックスラッシュ、スラッシュ、percent encodingのどれでも同じfile URLをresolverへ渡し、返された画像を描画する。
 * Markdown の解析で区切りが %5C に変わると、ドライブ文字を未知の URL スキームと誤認しやすい。
 */
test("MessageRichText はバックスラッシュのWindows画像pathをresolverへ渡す", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const container = dom.window.document.getElementById("root");
  const resolved: string[] = [];
  let root: Root | null = null;
  const source = "data:image/png;base64,AAAA";
  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: String.raw`![backslash](C:\workspace\sample.png)
![slash](C:/workspace/sample.png)
![encoded](C:%5cworkspace%5Csample.png)`,
          /** resolverが受け取ったURLを記録し、実ファイルを読まず固定画像を返す。 */
          async resolveImageSource(target) {
            resolved.push(target);
            return source;
          },
        }),
      );
    });
    assert.deepEqual(
      resolved,
      Array(3).fill("file:///C:/workspace/sample.png"),
    );
    assert.deepEqual(
      Array.from(container.querySelectorAll("img"), (image) => ({
        alt: image.alt,
        src: image.getAttribute("src"),
      })),
      ["backslash", "slash", "encoded"].map((alt) => ({ alt, src: source })),
    );
  } finally {
    if (root) await act(async () => root?.unmount());
    restoreGlobals();
    dom.window.close();
  }
});

/** 埋込み画像にはeagerと高優先度、外部画像にはlazyと自動優先度を指定する。 */
test("MessageRichText はembedded imageを優先読込しremote imageは遅延読込する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "![embedded](data:image/png;base64,AAAA)",
        "![remote](https://example.test/image.png)",
      ].join("\n"),
    }),
  );
  const dom = new JSDOM(html);
  const images = Array.from(dom.window.document.querySelectorAll("img"));

  assert.equal(images[0]?.getAttribute("loading"), "eager");
  assert.equal(images[0]?.getAttribute("fetchpriority"), "high");
  assert.equal(images[1]?.getAttribute("loading"), "lazy");
  assert.equal(images[1]?.getAttribute("fetchpriority"), "auto");
});

/** 直接画像は待機表示より先に描画され、閾値前のload完了でspinnerを出さず待機タイマーも取り除く。 */
test("MessageRichText は直接 image を表示しながら load 完了後に loading 表示を消す", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const timers = installControlledTimers(dom.window);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![cached](data:image/png;base64,AAAA)",
        }),
      );
    });

    const image = container.querySelector("img");
    assert.ok(image);
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.deepEqual(
      Array.from(timers.pending.values()).map((timer) => timer.delay),
      [1_000],
    );

    await act(async () => {
      image.dispatchEvent(new dom.window.Event("load"));
    });

    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.equal(timers.pending.size, 0);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    timers.restore();
    restoreGlobals();
    dom.window.close();
  }
});

/** 1秒経過時に未完了の画像だけへ名前付きspinnerを出し、個別のloadまたはerrorで消す。 */
test("MessageRichText は遅い直接 image だけに領域内 spinner を表示する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const timers = installControlledTimers(dom.window);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![fast](data:image/png;base64,AAAA) ![slow](data:image/png;base64,AAAB) ![broken](data:image/png;base64,AAAC)",
        }),
      );
    });

    const fast = container.querySelector<HTMLImageElement>('img[alt="fast"]')!;
    const slow = container.querySelector<HTMLImageElement>('img[alt="slow"]')!;
    const broken =
      container.querySelector<HTMLImageElement>('img[alt="broken"]')!;
    const fastShell = fast.closest(".message-image-shell")!;
    const slowShell = slow.closest(".message-image-shell")!;
    const brokenShell = broken.closest(".message-image-shell")!;
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.deepEqual(
      Array.from(timers.pending.values(), ({ delay }) => delay),
      [1_000, 1_000, 1_000],
    );

    await act(async () => fast.dispatchEvent(new dom.window.Event("load")));
    assert.equal(timers.pending.size, 2);
    await act(async () => {
      for (const [id, { callback }] of timers.pending) {
        timers.pending.delete(id);
        callback();
      }
    });

    assert.equal(container.querySelector('img[alt="slow"]'), slow);
    assert.equal(fastShell.querySelector(".message-image-loading"), null);
    assert.equal(container.querySelectorAll('[role="status"]').length, 2);
    for (const [shell, name] of [
      [slowShell, "slow"],
      [brokenShell, "broken"],
    ] as const) {
      const status = shell.querySelector(
        ':scope > .message-image-loading [role="status"]',
      );
      assert.equal(
        status?.getAttribute("aria-label"),
        `Loading image: ${name}`,
      );
      assert.equal(status?.getAttribute("aria-busy"), "true");
      assert.ok(
        status?.querySelector('.loading-indicator-spinner[aria-hidden="true"]'),
      );
      assert.equal(status?.textContent, "");
    }

    await act(async () => slow.dispatchEvent(new dom.window.Event("load")));
    assert.equal(slowShell.querySelector(".message-image-loading"), null);
    assert.equal(slowShell.getAttribute("aria-busy"), null);
    assert.equal(slowShell.querySelector('[role="alert"]'), null);
    assert.equal(
      brokenShell.querySelector('[role="status"]')?.getAttribute("aria-label"),
      "Loading image: broken",
    );
    await act(async () => broken.dispatchEvent(new dom.window.Event("error")));
    const error = brokenShell.querySelector('[role="alert"]');
    assert.equal(error?.textContent?.trim(), "Image could not be loaded.");
    assert.equal(error?.getAttribute("title"), "data:image/png;base64,AAAC");
    assert.equal(brokenShell.getAttribute("aria-busy"), null);
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.equal(timers.pending.size, 0);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    timers.restore();
    restoreGlobals();
    dom.window.close();
  }
});

/** resolverが画像URLを返しても同一画像の待機タイマーを再予約せず、load前までは元のタイマーでspinnerを制御する。 */
test("MessageRichText は resolver の resolving から loading へ spinner 待機を継続する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const timers = installControlledTimers(dom.window);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;
  let resolveImage: ((source: string | null) => void) | undefined;
  /** 解決処理を保留し、待機タイマー開始後に画像URLを返せるようにする。 */
  const resolver = () =>
    new Promise<string | null>((resolve) => {
      resolveImage = resolve;
    });

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![slow local](images/sample.png)",
          resolveImageSource: resolver,
        }),
      );
    });

    const timerEntry = Array.from(timers.pending.entries())[0];
    assert.ok(timerEntry);
    assert.equal(container.querySelector(".message-image"), null);
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.equal(timers.pending.size, 1);

    await act(async () => {
      resolveImage?.("data:image/png;base64,AAAA");
      await Promise.resolve();
      await Promise.resolve();
    });

    const image = container.querySelector<HTMLImageElement>(".message-image");
    assert.ok(image);
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.equal(timers.pending.size, 1);
    assert.ok(timers.pending.has(timerEntry[0]));

    timers.pending.delete(timerEntry[0]);
    await act(async () => {
      timerEntry[1].callback();
    });
    assert.ok(container.querySelector(".message-image-loading"));

    await act(async () => {
      image.dispatchEvent(new dom.window.Event("load"));
    });
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.equal(timers.pending.size, 0);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    timers.restore();
    restoreGlobals();
    dom.window.close();
  }
});

/** resolver待機中に表示したspinnerは、URLが到着しただけでは消さず、画像のloadで除去する。 */
test("MessageRichText はresolver完了後も表示済みspinnerを画像loadまで維持する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const timers = installControlledTimers(dom.window);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;
  let resolveImage: ((source: string | null) => void) | undefined;
  /** URLの解決を保留し、先にspinnerを発火できるようにする。 */
  const resolver = () =>
    new Promise<string | null>((resolve) => {
      resolveImage = resolve;
    });

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![slow local](images/sample.png)",
          resolveImageSource: resolver,
        }),
      );
    });

    const timerEntry = Array.from(timers.pending.entries())[0];
    assert.ok(timerEntry);
    timers.pending.delete(timerEntry[0]);
    await act(async () => {
      timerEntry[1].callback();
    });
    assert.ok(container.querySelector(".message-image-loading"));
    assert.equal(container.querySelector(".message-image"), null);

    await act(async () => {
      resolveImage?.("data:image/png;base64,AAAA");
      await Promise.resolve();
      await Promise.resolve();
    });
    const image = container.querySelector<HTMLImageElement>(".message-image");
    assert.ok(image);
    assert.ok(container.querySelector(".message-image-loading"));

    await act(async () => {
      image.dispatchEvent(new dom.window.Event("load"));
    });
    assert.equal(container.querySelector(".message-image-loading"), null);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    timers.restore();
    restoreGlobals();
    dom.window.close();
  }
});

/** 画像のパスとresolver世代を別々に変更し、旧応答はDOMへ反映せずblobと旧タイマーを解放する。現行世代では同じパスも改めて取得する。 */
test("MessageRichText はsource変更とresolver世代変更でstale resourceを表示せず解放する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const timers = installControlledTimers(dom.window);
  const container = dom.window.document.getElementById("root");
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const revokedObjectUrls: string[] = [];
  URL.revokeObjectURL = (value) => {
    revokedObjectUrls.push(value);
  };
  let root: Root | null = null;
  const oldSource = createDeferred<string | null>();
  const currentSource = createDeferred<string | null>();
  const staleGenerationSource = createDeferred<string | null>();
  const reloadedSource = createDeferred<string | null>();
  const resolverCalls: string[] = [];
  /** 同じresolverで旧パスと現行パスを別々に解決できるよう要求を記録して振り分ける。 */
  const firstResolver = (source: string) => {
    resolverCalls.push(`first:${source}`);
    if (source.includes("old")) return oldSource.promise;
    return currentSource.promise;
  };
  /** 中間世代の解決を記録し、その応答を次の世代より遅らせる。 */
  const intermediateResolver = (source: string) => {
    resolverCalls.push(`intermediate:${source}`);
    return staleGenerationSource.promise;
  };
  /** 最新のresolverが同じ画像を再取得したか記録し、表示される応答を保留する。 */
  const reloadResolver = (source: string) => {
    resolverCalls.push(`reload:${source}`);
    return reloadedSource.promise;
  };

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![old](images/old.png)",
          resolveImageSource: firstResolver,
        }),
      );
    });
    assert.deepEqual(resolverCalls, ["first:images/old.png"]);
    assert.equal(timers.pending.size, 1);
    const initialTimerId = Array.from(timers.pending.keys())[0];
    assert.ok(initialTimerId);

    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![old](images/old.png)",
          /** 画像と無関係なリンクcallbackだけを差し替える再描画を起こす。 */
          onOpenPath: () => undefined,
          resolveImageSource: firstResolver,
        }),
      );
    });
    assert.deepEqual(resolverCalls, ["first:images/old.png"]);
    assert.equal(timers.pending.size, 1);
    assert.ok(timers.pending.has(initialTimerId));

    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![current](images/current.png)",
          resolveImageSource: firstResolver,
        }),
      );
    });
    assert.deepEqual(resolverCalls, [
      "first:images/old.png",
      "first:images/current.png",
    ]);
    assert.equal(timers.pending.size, 1);

    await act(async () => {
      currentSource.resolve("blob:current-source");
      await Promise.resolve();
      await Promise.resolve();
    });
    const currentImage =
      container.querySelector<HTMLImageElement>(".message-image");
    assert.ok(currentImage);
    assert.equal(currentImage.src, "blob:current-source");
    assert.equal(timers.pending.size, 1);

    await act(async () => {
      oldSource.resolve("blob:stale-source");
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(revokedObjectUrls.includes("blob:stale-source"));
    assert.equal(
      container.querySelector<HTMLImageElement>(".message-image"),
      currentImage,
    );
    assert.equal(currentImage.src, "blob:current-source");
    assert.equal(timers.pending.size, 1);

    await act(async () => {
      currentImage.dispatchEvent(new dom.window.Event("load"));
    });
    assert.equal(timers.pending.size, 0);

    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![current](images/current.png)",
          resolveImageSource: intermediateResolver,
        }),
      );
    });
    assert.deepEqual(resolverCalls, [
      "first:images/old.png",
      "first:images/current.png",
      "intermediate:images/current.png",
    ]);
    assert.ok(revokedObjectUrls.includes("blob:current-source"));
    assert.equal(container.querySelector(".message-image"), null);
    assert.equal(timers.pending.size, 1);
    const intermediateTimerId = Array.from(timers.pending.keys())[0];
    assert.ok(intermediateTimerId);

    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![current](images/current.png)",
          resolveImageSource: reloadResolver,
        }),
      );
    });
    assert.deepEqual(resolverCalls, [
      "first:images/old.png",
      "first:images/current.png",
      "intermediate:images/current.png",
      "reload:images/current.png",
    ]);
    assert.equal(container.querySelector(".message-image"), null);
    assert.equal(timers.pending.size, 1);
    const reloadTimerId = Array.from(timers.pending.keys())[0];
    assert.ok(reloadTimerId);
    assert.notEqual(reloadTimerId, intermediateTimerId);
    assert.ok(!timers.pending.has(intermediateTimerId));

    await act(async () => {
      staleGenerationSource.resolve("blob:stale-generation");
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(revokedObjectUrls.includes("blob:stale-generation"));
    assert.equal(container.querySelector(".message-image"), null);
    assert.equal(timers.pending.size, 1);

    await act(async () => {
      reloadedSource.resolve("blob:reloaded-source");
      await Promise.resolve();
      await Promise.resolve();
    });
    const reloadedImage =
      container.querySelector<HTMLImageElement>(".message-image");
    assert.ok(reloadedImage);
    assert.equal(reloadedImage.src, "blob:reloaded-source");

    await act(async () => {
      root?.unmount();
      await Promise.resolve();
    });
    assert.ok(revokedObjectUrls.includes("blob:reloaded-source"));
    assert.equal(timers.pending.size, 0);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    URL.revokeObjectURL = originalRevokeObjectURL;
    timers.restore();
    restoreGlobals();
    dom.window.close();
  }
});

/** resolverがnullを返した画像と例外で失敗した画像はどちらもerrorとなり、spinnerもタイマーも残らない。 */
test("MessageRichText はresolverのnullとrejectをspinnerなしのerrorへ収束する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const timers = installControlledTimers(dom.window);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;
  const nullFailure = createDeferred<string | null>();
  const rejectedFailure = createDeferred<string | null>();
  /** 画像のパスごとに未解決と例外の応答を独立して制御する。 */
  const resolver = (source: string) =>
    source.includes("reject.png")
      ? rejectedFailure.promise
      : nullFailure.promise;

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: [
            "![null failure](images/null.png)",
            "![rejected failure](images/reject.png)",
          ].join("\n"),
          resolveImageSource: resolver,
        }),
      );
    });

    assert.equal(timers.pending.size, 2);
    await act(async () => {
      nullFailure.resolve(null);
      rejectedFailure.reject(new Error("preview failed"));
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(container.querySelectorAll(".message-image-error").length, 2);
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.equal(timers.pending.size, 0);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    timers.restore();
    restoreGlobals();
    dom.window.close();
  }
});

/** 取得対象を切り替えた後に旧resolverが失敗しても、現行画像の同じDOMとsrcを保ちエラーを出さない。 */
test("MessageRichText は現行画像表示後のstale resolver rejectを無視する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const timers = installControlledTimers(dom.window);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;
  const staleSource = createDeferred<string | null>();
  const currentSource = createDeferred<string | null>();

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![stale](images/stale.png)",
          /** 旧画像の取得を保留し、現行画像を表示してから失敗させる。 */
          resolveImageSource: () => staleSource.promise,
        }),
      );
    });
    assert.equal(timers.pending.size, 1);

    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![current](images/current.png)",
          /** 切替後の画像だけを先に解決できるよう、別のPromiseを返す。 */
          resolveImageSource: () => currentSource.promise,
        }),
      );
    });
    assert.equal(timers.pending.size, 1);

    await act(async () => {
      currentSource.resolve("blob:current-after-stale");
      await Promise.resolve();
      await Promise.resolve();
    });
    const currentImage =
      container.querySelector<HTMLImageElement>(".message-image");
    assert.ok(currentImage);
    assert.equal(currentImage.src, "blob:current-after-stale");

    await act(async () => {
      staleSource.reject(new Error("stale source failed"));
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      container.querySelector<HTMLImageElement>(".message-image"),
      currentImage,
    );
    assert.equal(currentImage.src, "blob:current-after-stale");
    assert.equal(container.querySelector(".message-image-error"), null);
    assert.equal(container.querySelector(".message-image-loading"), null);

    await act(async () => {
      currentImage.dispatchEvent(new dom.window.Event("load"));
    });
    assert.equal(timers.pending.size, 0);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    timers.restore();
    restoreGlobals();
    dom.window.close();
  }
});

/** 直接画像がloadに失敗すると、待機表示とタイマーを除いて読み上げ可能なalertを出す。 */
test("MessageRichText は直接画像のload errorをspinnerなしのerrorへ収束する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const timers = installControlledTimers(dom.window);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![broken](data:image/png;base64,AAAA)",
        }),
      );
    });
    const image = container.querySelector<HTMLImageElement>(".message-image");
    assert.ok(image);
    assert.equal(timers.pending.size, 1);

    await act(async () => {
      image.dispatchEvent(new dom.window.Event("error"));
    });
    const error = container.querySelector<HTMLElement>(".message-image-error");
    assert.equal(error?.getAttribute("role"), "alert");
    assert.equal(error?.textContent, "Image could not be loaded.");
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.equal(timers.pending.size, 0);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    timers.restore();
    restoreGlobals();
    dom.window.close();
  }
});

/** 未解決の画像をアンマウントしたらタイマーを破棄し、その後届いた所有blobも表示せず解放する。 */
test("MessageRichText はresolver未完了のunmountでtimerと遅延blobを解放する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const timers = installControlledTimers(dom.window);
  const container = dom.window.document.getElementById("root");
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const revokedObjectUrls: string[] = [];
  URL.revokeObjectURL = (value) => {
    revokedObjectUrls.push(value);
  };
  let root: Root | null = null;
  const pendingSource = createDeferred<string | null>();

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![pending](images/pending.png)",
          /** アンマウント後まで画像取得を保留する。 */
          resolveImageSource: () => pendingSource.promise,
        }),
      );
    });
    assert.equal(timers.pending.size, 1);

    await act(async () => {
      root?.unmount();
    });
    assert.equal(timers.pending.size, 0);

    await act(async () => {
      pendingSource.resolve("blob:after-unmount");
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(revokedObjectUrls.includes("blob:after-unmount"));
    assert.equal(container.querySelector(".message-image"), null);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    URL.revokeObjectURL = originalRevokeObjectURL;
    timers.restore();
    restoreGlobals();
    dom.window.close();
  }
});

/**
 * リンクcallbackの変更や末尾の追記でも同じ画像DOMと読込済み状態を保ち、クリックは古いclosureではなく最新callbackへ届く。
 * コールバックを更新するたびに描画用のコンポーネント型を作り直すと、既存の画像まで再マウントされる。
 */
test("MessageRichText は画像DOMを保持し、更新後のlink callbackを使う", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;
  const opened: string[] = [];
  const initialText =
    "[open](C:/workspace/old.txt)\n\n![cached](data:image/png;base64,AAAA)";
  const appendedText = `${initialText}\n\nappended text`;

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: initialText,
          /** 最初のリンクcallbackに届いた対象を旧世代として記録する。 */
          onOpenPath: (target: string) => opened.push(`old:${target}`),
        }),
      );
    });

    const image = container.querySelector<HTMLImageElement>(".message-image");
    const link = container.querySelector<HTMLAnchorElement>("a");
    const trigger = image?.closest<HTMLButtonElement>(".message-image-trigger");
    assert.ok(image);
    assert.ok(link);
    assert.ok(trigger);
    await act(async () => {
      image.dispatchEvent(new dom.window.Event("load"));
    });
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.equal(trigger.disabled, false);

    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: initialText,
          /** 画像を維持した再描画後に、二つ目のリンクcallbackが使われたことを識別する。 */
          onOpenPath: (target: string) => opened.push(`new:${target}`),
        }),
      );
    });
    link.dispatchEvent(
      new dom.window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
      }),
    );
    assert.deepEqual(opened, ["new:C:/workspace/old.txt"]);
    assert.equal(
      container.querySelector<HTMLImageElement>(".message-image"),
      image,
    );
    assert.equal(container.querySelector(".message-image-loading"), null);
    assert.equal(trigger.disabled, false);

    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          text: appendedText,
          /** さらに更新したcallbackへの通知を識別し、過去のclosureの呼び出しを検出する。 */
          onOpenPath: (target: string) => opened.push(`latest:${target}`),
        }),
      );
    });
    assert.equal(
      container.querySelector<HTMLImageElement>(".message-image"),
      image,
    );
    assert.equal(container.querySelector(".message-image-loading"), null);
    link.dispatchEvent(
      new dom.window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
      }),
    );
    assert.deepEqual(opened, [
      "new:C:/workspace/old.txt",
      "latest:C:/workspace/old.txt",
    ]);
    assert.equal(trigger.disabled, false);

    await act(async () => {
      await waitForAnimationFrame(dom.window);
      await waitForAnimationFrame(dom.window);
    });
    assert.equal(
      container.querySelector<HTMLImageElement>(".message-image"),
      image,
    );
    assert.equal(container.querySelector(".message-image-loading"), null);
    link.dispatchEvent(
      new dom.window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
      }),
    );
    assert.deepEqual(opened, [
      "new:C:/workspace/old.txt",
      "latest:C:/workspace/old.txt",
      "latest:C:/workspace/old.txt",
    ]);
    assert.equal(
      container.querySelector<HTMLButtonElement>(".message-image-trigger"),
      trigger,
    );
    assert.equal(trigger.disabled, false);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    restoreGlobals();
    dom.window.close();
  }
});

/** 画像の待機表示はshell内の操作を妨げないoverlayとし、共通spinnerの回転を後続の動き抑制CSSで無効にする。 */
test("MessageRichText の画像 spinner は領域内 overlay と reduced-motion を持つ", async () => {
  const dom = new JSDOM("<!doctype html>", { url: "http://localhost/" });
  try {
    const style = dom.window.document.createElement("style");
    style.textContent = await readStylesheet();
    dom.window.document.head.append(style);
    assert.ok(style.sheet);
    const rules = Array.from(style.sheet.cssRules);
    /** 指定セレクターと完全一致するスタイル規則だけを判定する。 */
    const styleRule = (rule: CSSRule, selector: string): rule is CSSStyleRule =>
      rule instanceof dom.window.CSSStyleRule && rule.selectorText === selector;
    /** 対象のセレクターを持つstyle ruleから宣言を読み取る。 */
    const declarationsFor = (selector: string) =>
      rules.find((rule): rule is CSSStyleRule => styleRule(rule, selector))
        ?.style;

    const loading = declarationsFor(".message-image-loading");
    assert.equal(loading?.getPropertyValue("position"), "absolute");
    assert.ok(loading?.getPropertyValue("inset"));
    assert.equal(loading?.getPropertyValue("pointer-events"), "none");
    assert.equal(
      declarationsFor(".message-image-shell")?.getPropertyValue("position"),
      "relative",
    );

    const spinner = ".loading-indicator-spinner";
    const normal = rules.findIndex(
      (rule) =>
        styleRule(rule, spinner) &&
        /\binfinite\b/.test(rule.style.getPropertyValue("animation")),
    );
    const reduced = rules.findIndex(
      (rule) =>
        rule instanceof dom.window.CSSMediaRule &&
        rule.conditionText === "(prefers-reduced-motion: reduce)" &&
        Array.from(rule.cssRules).some(
          (entry) =>
            styleRule(entry, spinner) &&
            entry.style.getPropertyValue("animation") === "none",
        ),
    );
    assert.ok(normal >= 0, "the shared spinner animates normally");
    assert.ok(
      reduced > normal,
      "reduced motion overrides the same spinner's animation",
    );
  } finally {
    dom.window.close();
  }
});

/** Fitで実効倍率50%を画像描画と操作表示へ適用し、次のZoom Inをその倍率から60%へ進める。 */
test("ImageViewport はFit実効倍率を画像描画とZoom Inへ反映する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;

  /** 同じ画像viewportの制御状態を拡大操作と画像表示へ共有する。 */
  function ImageViewportHarness() {
    const controller = useImageViewport("image-source");
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(ImageZoomControls, { controller }),
      React.createElement(ImageViewport, {
        controller,
        src: "data:image/png;base64,AAAA",
        alt: "fit target",
      }),
    );
  }

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(React.createElement(ImageViewportHarness));
    });
    const viewport = container.querySelector<HTMLElement>(".image-viewport");
    const image = container.querySelector<HTMLImageElement>(
      ".image-viewport-image",
    );
    assert.ok(viewport);
    assert.ok(image);
    Object.defineProperties(viewport, {
      clientWidth: { configurable: true, value: 800 },
      clientHeight: { configurable: true, value: 450 },
    });
    Object.defineProperties(image, {
      naturalWidth: { configurable: true, value: 1600 },
      naturalHeight: { configurable: true, value: 900 },
    });

    await act(async () => {
      image.dispatchEvent(new dom.window.Event("load"));
    });
    assert.equal(
      container.querySelector<HTMLButtonElement>(
        "button[aria-label='Reset image zoom to 100%']",
      )?.textContent,
      "50%",
    );
    assert.equal(image.style.zoom, "0.5");

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("button[aria-label='Zoom image in']")
        ?.click();
    });
    assert.equal(
      container.querySelector<HTMLButtonElement>(
        "button[aria-label='Reset image zoom to 100%']",
      )?.textContent,
      "60%",
    );
    assert.equal(image.style.zoom, "0.6");
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    restoreGlobals();
    dom.window.close();
  }
});

/** 読込後の画像から開くdialogへフォーカスを移して拡大でき、Escapeと背景クリックのどちらで閉じても元の画像ボタンへ戻る。 */
test("MessageRichText の画像はlightboxで拡大操作でき、Escapeと背景clickで元の画像へ戻る", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
    url: "http://localhost/",
  });
  const restoreGlobals = installDomGlobals(dom);
  const container = dom.window.document.getElementById("root");
  let root: Root | null = null;

  try {
    assert.ok(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(MessageRichText, {
          forceFullRender: true,
          text: "![cached](data:image/png;base64,AAAA)",
        }),
      );
    });

    const image = container.querySelector<HTMLImageElement>(".message-image");
    const trigger = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Open image preview: cached']",
    );
    assert.ok(image);
    assert.ok(trigger);
    assert.equal(trigger.disabled, true);

    await act(async () => {
      image.dispatchEvent(new dom.window.Event("load"));
    });
    assert.equal(trigger.disabled, false);

    trigger.focus();
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
    });

    let dialog = dom.window.document.querySelector<HTMLElement>(
      "[role='dialog'][aria-label='Image preview: cached']",
    );
    assert.ok(dialog);
    assert.equal(dom.window.document.activeElement, dialog);
    assert.equal(
      dialog
        .querySelector<HTMLButtonElement>(
          "button[aria-label='Reset image zoom to 100%']",
        )
        ?.textContent?.trim(),
      "100%",
    );

    await act(async () => {
      dialog
        ?.querySelector<HTMLButtonElement>("button[aria-label='Zoom image in']")
        ?.click();
    });
    assert.equal(
      dialog
        .querySelector<HTMLButtonElement>(
          "button[aria-label='Reset image zoom to 100%']",
        )
        ?.textContent?.trim(),
      "110%",
    );

    await act(async () => {
      dialog?.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          bubbles: true,
          key: "Escape",
        }),
      );
    });
    assert.equal(
      dom.window.document.querySelector(".message-image-lightbox"),
      null,
    );
    assert.equal(dom.window.document.activeElement, trigger);

    await act(async () => {
      trigger.click();
    });
    dialog = dom.window.document.querySelector<HTMLElement>(
      "[role='dialog'][aria-label='Image preview: cached']",
    );
    assert.ok(dialog);
    const backdrop = dom.window.document.querySelector<HTMLElement>(
      ".message-image-lightbox",
    );
    assert.ok(backdrop);
    await act(async () => {
      backdrop.click();
    });
    assert.equal(
      dom.window.document.querySelector(".message-image-lightbox"),
      null,
    );
    assert.equal(dom.window.document.activeElement, trigger);
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    restoreGlobals();
    dom.window.close();
  }
});

/**
 * リンク付き画像の拡大や終了で親リンクを開かず、終了後は画像にフォーカスを戻す。明示した親リンクのクリックは引き続き動く。
 * 拡大画面を別の DOM に置いても、背景のクリックは Portal を通って React ツリーの親に伝わる。
 */
test("MessageRichText のリンク付き画像は拡大と終了を親リンクから分離する", async () => {
  for (const target of ["images/image.png", "https://example.com/image.png"]) {
    const dom = new JSDOM('<!doctype html><div id="root"></div>', {
      pretendToBeVisual: true,
      url: "http://localhost/",
    });
    const restoreGlobals = installDomGlobals(dom);
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    const opened: string[] = [];

    try {
      await act(async () => {
        root.render(
          React.createElement(MessageRichText, {
            text: `[![linked](data:image/png;base64,AAAA) destination](${target})`,
            /** 画像操作が誤って親リンクへ伝播した場合も判定できるよう、開いた対象をすべて記録する。 */
            onOpenPath: (path) => opened.push(path),
          }),
        );
      });
      const image =
        container.querySelector<HTMLImageElement>(".message-image")!;
      const trigger = image.closest<HTMLButtonElement>("button")!;
      const link = trigger.closest<HTMLAnchorElement>("a")!;
      assert.ok(link);
      await act(async () => image.dispatchEvent(new dom.window.Event("load")));
      trigger.focus();

      const click = new dom.window.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      await act(async () => image.dispatchEvent(click));
      assert.ok(dom.window.document.querySelector('[role="dialog"]'));
      assert.equal(click.defaultPrevented, true);
      assert.deepEqual(opened, []);

      await act(async () => {
        dom.window.document
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Zoom image in"]',
          )!
          .click();
      });
      assert.ok(dom.window.document.querySelector('[role="dialog"]'));
      assert.deepEqual(opened, []);

      await act(async () => {
        dom.window.document
          .querySelector<HTMLElement>(".message-image-lightbox")!
          .click();
      });
      assert.equal(dom.window.document.querySelector('[role="dialog"]'), null);
      assert.equal(dom.window.document.activeElement, trigger);
      assert.deepEqual(opened, []);

      await act(async () => trigger.click());
      const dialog =
        dom.window.document.querySelector<HTMLElement>('[role="dialog"]')!;
      assert.ok(dialog);
      await act(async () =>
        dialog.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            bubbles: true,
            key: "Escape",
          }),
        ),
      );
      assert.equal(dom.window.document.querySelector('[role="dialog"]'), null);
      assert.equal(dom.window.document.activeElement, trigger);
      assert.deepEqual(opened, []);

      await act(async () => link.click());
      assert.deepEqual(opened, [target]);
      assert.equal(dom.window.document.querySelector('[role="dialog"]'), null);
    } finally {
      await act(async () => root.unmount());
      restoreGlobals();
      dom.window.close();
    }
  }
});

/** チャット内の相対画像パスを環境依存URLのimgにせず、認可済みプレビューを案内する。 */
test("MessageRichText は chat context の相対 Markdown image を環境依存URLとして読み込まない", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: "![relative](images/sample.png)",
    }),
  );

  assert.doesNotMatch(html, /<img\b/);
  assert.match(html, /Local images require an authorized file preview\./);
});

/** スキームを省いた外部リンクを、描画後のhrefではHTTPSへ揃える。 */
test("MessageRichText は protocol-relative link を HTTPS に正規化する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: "[site](//example.test/docs)",
    }),
  );
  assert.match(html, /href="https:\/\/example\.test\/docs"/);
});

/** スラッシュとバックスラッシュのWindows画像パスを、エンコード済みの空白を壊さずfile URLに揃える。 */
test("markdownUrlTransformはslashとbackslashのWindows画像pathをfile URLへ変換する", () => {
  const node = {
    type: "element" as const,
    tagName: "img",
    properties: {},
    children: [],
  };
  assert.equal(
    markdownUrlTransform("C:/workspace/image%20folder/sample.png", "src", node),
    "file:///C:/workspace/image%20folder/sample.png",
  );
  assert.equal(
    markdownUrlTransform(
      String.raw`C:\workspace\image-folder\sample.png`,
      "src",
      node,
    ),
    "file:///C:/workspace/image-folder/sample.png",
  );
});

/** ATXとSetextの見出しを対応する階層のHTMLに変換し、区切り線も段落にせずhrで表す。 */
test("MessageRichText は heading 階層と thematic break の semantic HTML を保持する", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "# ATX H1",
        "## ATX H2",
        "### ATX H3",
        "#### ATX H4",
        "##### ATX H5",
        "###### ATX H6",
        "",
        "---",
        "",
        "Setext H1",
        "=========",
        "",
        "Setext H2",
        "---------",
      ].join("\n"),
    }),
  );

  assert.match(html, /<h1 class="message-heading level-1">ATX H1<\/h1>/);
  assert.match(html, /<h2 class="message-heading level-2">ATX H2<\/h2>/);
  assert.match(html, /<h3 class="message-heading level-3">ATX H3<\/h3>/);
  assert.match(html, /<h4 class="message-heading level-4">ATX H4<\/h4>/);
  assert.match(html, /<h5 class="message-heading level-5">ATX H5<\/h5>/);
  assert.match(html, /<h6 class="message-heading level-6">ATX H6<\/h6>/);
  assert.match(html, /<hr class="message-divider"\/>/);
  assert.match(html, /<h1 class="message-heading level-1">Setext H1<\/h1>/);
  assert.match(html, /<h2 class="message-heading level-2">Setext H2<\/h2>/);
});

/** 先頭に2空白がある見出し・両種のリスト・コードフェンスでも描画が停止せず、期待する要素を出力する。 */
test(
  "MessageRichText は先頭空白付き Markdown 行でも停止せずに render できる",
  { timeout: 2_000 },
  () => {
    const input = [
      "  # title",
      "",
      "  - item",
      "  1. first",
      "",
      "  ```ts",
      "const answer = 42;",
      "  ```",
    ].join("\n");
    const html = renderToStaticMarkup(
      React.createElement(MessageRichText, {
        text: input,
      }),
    );

    assert.match(html, /<h1 class="message-heading level-1">title<\/h1>/);
    assert.match(html, /<ul class="message-list">\s*<li>item<\/li>\s*<\/ul>/);
    assert.match(
      html,
      /<ol class="message-list ordered">\s*<li>first<\/li>\s*<\/ol>/,
    );
    assert.match(
      html,
      /<pre class="message-code-block"><code class="message-inline-code language-ts">const answer = 42;<\/code><\/pre>/,
    );
  },
);

/** 短いインデントのある見出しとリストでも強調・リンク・インラインコードを維持し、後続段落を別の要素にする。 */
test("MessageRichText は先頭空白付き Markdown を既存 block と inline のまま扱う", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "  # **title**",
        "",
        "  - [file](src/App.tsx)",
        "  - `literal`",
        "",
        "  1. **step**",
        "",
        "tail paragraph",
      ].join("\n"),
    }),
  );

  assert.match(
    html,
    /<h1 class="message-heading level-1"><strong class="message-inline-strong">title<\/strong><\/h1>/,
  );
  assert.match(
    html,
    /<ul class="message-list">\s*<li><a href="src\/App\.tsx">file<\/a><\/li>\s*<li><code class="message-inline-code">literal<\/code><\/li>\s*<\/ul>/,
  );
  assert.match(
    html,
    /<ol class="message-list ordered">\s*<li><strong class="message-inline-strong">step<\/strong><\/li>\s*<\/ol>/,
  );
  assert.match(html, /<p class="message-paragraph">tail paragraph<\/p>/);
});

/** 4空白以上で始まる見出しやリストの記号をブロック構文にせず、コードの文字として残す。 */
test("MessageRichText は 4 文字以上インデントされた block marker を CommonMark の code block として扱う", () => {
  const html = renderToStaticMarkup(
    React.createElement(MessageRichText, {
      text: [
        "    # not heading",
        "    - not list",
        "    1. not ordered",
        "    ```ts",
      ].join("\n"),
    }),
  );

  assert.doesNotMatch(html, /message-heading/);
  assert.doesNotMatch(html, /<ul class="message-list">/);
  assert.doesNotMatch(html, /<ol class="message-list ordered">/);
  assert.match(
    html,
    /<pre class="message-code-block"><code class="message-inline-code"># not heading\n- not list\n1\. not ordered\n```ts<\/code><\/pre>/,
  );
});
