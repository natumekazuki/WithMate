import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkRehype from "remark-rehype";
import rehypeKatex from "rehype-katex";
import katex from "katex";
import type { Root as HastRoot } from "hast";
import { createMarkdownParseProjection } from "../../src/ui/markdown/markdown-parse-projection.js";
import { createKatexProjectionPlugin } from "../../src/ui/markdown/markdown-katex-projection.js";
import { MessageRichText } from "../../src/ui/markdown/MessageRichText.js";
import {
  LocalPrCommentBody,
  LocalPrDescription,
  LocalPrDescriptionEditor,
} from "../../src/local-pr/LocalPrDescription.js";
import type { LocalPrWindowApi } from "../../src-shared/local-pr/local-pr-contract.js";
import ReactMarkdown from "react-markdown";
import {
  markdownComponents,
  renderMarkdownFrontmatter,
} from "../../src/ui/markdown/markdown-components.js";
import { MarkdownRenderContext } from "../../src/ui/markdown/markdown-context.js";
import { markdownUrlTransform } from "../../src/ui/markdown/markdown-links.js";
import { formatWithMateMarkdownLink } from "../../src-shared/window/withmate-open-link.js";
import { remarkHtmlLineBreaks } from "../../src/ui/markdown/markdown-plugins.js";
import { installIntersectionObserver } from "../support/intersection-observer.js";
import {
  rehypeSourceRanges,
  remarkReferenceSourceRanges,
} from "../../src/ui/markdown/markdown-source-ranges.js";

/** タイトルにMarkdownの記号があっても表示名を保ち、専用の閲覧経路以外へ渡さない。 */
test("a copied Markdown link opens the saved PR without using the file path handler", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const title = "Release [A] *review* &amp; _notes_";
  const prId = "11111111-1111-4111-8111-111111111111";
  const href = `withmate://open/local-pr/${prId}`;
  const opens: string[] = [];
  const failures: string[] = [];
  Object.assign(dom.window, {
    /** アプリ側の表示要求だけを捕捉し、未対応のリンクでは理由を返す。 */
    withmateOpenLink: async (target: string) => {
      opens.push(target);
      if (target === href) return { status: "opened" };
      if (target === "withmate://open/unknown")
        return {
          status: "failed",
          message: "This WithMate link is not supported.",
        };
      throw new Error(
        "Error invoking withmate:open-saved-target: Error: private diagnostic",
      );
    },
    /** 開けない理由が利用者に伝わる文面を記録する。 */
    alert: (message: string) => failures.push(message),
  });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MessageRichText
          text={`${formatWithMateMarkdownLink(title, { kind: "local-pr", prId })}\n\n[Unsupported](withmate://open/unknown) [Unavailable](withmate://open/local-pr/22222222-2222-4222-8222-222222222222)`}
          onOpenPath={() =>
            assert.fail("An internal link reached the local path handler")
          }
        />,
      ),
    );
    const [target, unsupported, unavailable] = container.querySelectorAll("a");
    assert.equal(target.textContent, title);
    assert.equal(target.getAttribute("href"), href);
    await act(async () => {
      target.click();
      unsupported.click();
      unavailable.click();
    });
    assert.deepEqual(opens, [
      href,
      "withmate://open/unknown",
      unavailable.href,
    ]);
    assert.deepEqual(failures, [
      "This WithMate link is not supported.",
      "The WithMate link could not be opened.",
    ]);
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

/** ファイルを開く操作と成果物の読み込みで、認可の案内だけを返し、内部の例外詳細を隠す。 */
test("Markdown file actions and previews keep known reasons without exposing IPC errors", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const alerts: string[] = [];
  const denied =
    "Error invoking remote method 'fixture:private': Error: File Preview navigation must use the current Preview resource as its base.";
  const unexpected =
    "Error invoking remote method 'fixture:private': Error: internal path C:/private/details";
  Object.assign(dom.window, {
    /** 認可拒否と想定外の失敗を、Electron と同じ形式で返す。 */
    withmate: {
      /** 認可の拒否と、生の診断を含む失敗結果を区別する。 */
      async openSessionFilePreviewWindow(request: { target: string }) {
        if (request.target === "./denied.md") throw new Error(denied);
        return { status: "failed", message: unexpected };
      },
      /** 認可されないHTMLは内容を返さない。 */
      async readSessionHtmlPreview() {
        throw new Error(denied);
      },
      /** PDFの内部読取例外には画面に出せない情報が含まれている。 */
      async inspectSessionPdf() {
        throw new Error(unexpected);
      },
    },
    /** リンクを開けない場合の利用者向け案内だけを観測する。 */
    alert: (message: string) => alerts.push(message),
  });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MessageRichText
          text={[
            "[Denied](./denied.md) [Failed](./failed.md)",
            ':withmate-preview{path="C:/work/access.html"}',
            ':withmate-preview{path="C:/work/broken.pdf"}',
          ].join("\n\n")}
          markdownLinkFileContext={{ sessionId: "document-owner" }}
        />,
      ),
    );
    await act(async () => {
      container
        .querySelector<HTMLAnchorElement>('a[href="./denied.md"]')!
        .click();
      container
        .querySelector<HTMLAnchorElement>('a[href="./failed.md"]')!
        .click();
    });
    assert.deepEqual(alerts, [
      "The linked file is not authorized for this window.",
      "The link could not be opened.",
    ]);
    assert.deepEqual(
      [...container.querySelectorAll(".message-file-preview [role=alert]")].map(
        (el) => el.textContent,
      ),
      [
        "The linked file is not authorized for this window.",
        "PDF could not be loaded.",
      ],
    );
    assert.doesNotMatch(
      container.textContent!,
      /fixture:private|C:\/private|Error:/,
    );
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

/** PR画像の未添付と管理対象外は添付案内にし、それ以外の失敗から内部情報を出さない。 */
test("Local PR Markdown asks for an attachment only for known image authorization failures", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const intersection = installIntersectionObserver();
  const inspected: Array<[string, string | undefined]> = [];
  const api = {
    /** 認可結果は本番と同じ固定理由または未知のIPCエラーとして返す。 */
    async inspectImage(target: string, id?: string) {
      inspected.push([target, id]);
      const reason = target.endsWith("unattached.png")
        ? "The image is not attached to this Pull Request."
        : target.endsWith("unmanaged.png")
          ? "The image is not stored in the Pull Request attachment directory."
          : "private failure at C:/internal/secret";
      throw new Error(
        `Error invoking remote method 'fixture:private': Error: ${reason}`,
      );
    },
    /** 検査を拒否された画像のバイトを読み出してはならない。 */
    async readImageChunk() {
      assert.fail("A denied PR image must not be read.");
    },
  } satisfies Pick<LocalPrWindowApi, "inspectImage" | "readImageChunk">;
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <LocalPrDescription
          api={api as unknown as LocalPrWindowApi}
          prId="pr"
          revision={1}
          text={[
            "![Missing](C:/work/unattached.png)",
            "![Unmanaged](C:/work/unmanaged.png)",
            "![Unexpected](C:/work/unexpected.png)",
          ].join("\n\n")}
        />,
      ),
    );
    assert.equal(inspected.length, 3);
    assert.ok(inspected.every(([, id]) => id === "pr"));
    assert.deepEqual(
      [...container.querySelectorAll("[role=alert]")].map(
        (el) => el.textContent,
      ),
      [
        "Attach the image to this Pull Request before previewing it.",
        "Attach the image to this Pull Request before previewing it.",
        "Image could not be loaded.",
      ],
    );
    assert.doesNotMatch(
      container.textContent!,
      /fixture:private|C:\/internal\/secret/,
    );
  } finally {
    await act(async () => root.unmount());
    intersection.restore();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** PR の各表示面に同じ文書を置き、共通操作と未所属ファイルの扱いを比較する。 */
test("PR descriptions, comments and editor previews share Markdown actions without reading unowned files", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const prId = "11111111-1111-4111-8111-111111111111";
  const href = `withmate://open/local-pr/${prId}`;
  const source = [
    "---\nstate: review\n---",
    "| A |\n| - |\n| B |",
    "First<br>second[^n]",
    "[^n]: Footnote",
    "$$\nx^2\n$$",
    "```text\ncopy me\n```",
    ':withmate-preview{path="C:/outside/report.pdf"}',
    `[PR](${href}) [External](https://example.test) [Relative](./relative.md)`,
  ].join("\n\n");
  const opened: string[] = [];
  const copied: string[] = [];
  const codeValues: string[] = [];
  const alerts: string[] = [];
  Object.defineProperty(dom.window.navigator, "clipboard", {
    value: {
      /** コード本文だけがコピーされることを確認する。 */
      writeText: async (value: string) => codeValues.push(value),
    },
  });
  Object.assign(dom.window, {
    /** 保存済み PR リンク専用の経路を通ったことを記録する。 */
    withmateOpenLink: async (target: string) => {
      opened.push(target);
      return { status: "opened" };
    },
    /** 明示された URL だけがパス起動処理を通ったことを記録する。 */
    withmateOpenMarkdownPath: async (target: string) => {
      opened.push(target);
      return { status: "opened", targetType: "external-url", target };
    },
    /** 同じリンク文字列が各画面からメニューへ渡ることを記録する。 */
    withmateMarkdownLinkContextMenu: async ({ target }: { target: string }) => {
      copied.push(target);
      return { status: "link-copied" };
    },
    /** 起点のないリンクを開かず理由を表示したことを記録する。 */
    alert: (message: string) => alerts.push(message),
  });
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const api = {} as LocalPrWindowApi;
  try {
    await act(async () =>
      root.render(
        <>
          <LocalPrDescription
            api={api}
            prId={prId}
            text={source}
            revision={1}
          />
          <LocalPrCommentBody
            api={api}
            prId={prId}
            commentId="comment"
            text={source}
            revision={1}
          />
          <LocalPrDescriptionEditor
            api={api}
            prId={prId}
            text={source}
            onChange={() => {}}
            disabled={false}
            onAttachmentBusy={() => {}}
          />
        </>,
      ),
    );
    assert.equal(container.querySelector("textarea")?.value, source);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Preview"]')!
        .click(),
    );
    const previews = [...container.querySelectorAll(".local-pr-description")];
    assert.equal(previews.length, 3);
    for (const preview of previews) {
      for (const selector of [
        "table",
        "br",
        "[data-footnote-ref]",
        ".katex",
        'button[aria-label="Copy code"]',
      ])
        assert.ok(preview.querySelector(selector), selector);
      assert.equal(
        preview.querySelector('[aria-label="YAML frontmatter"] td')
          ?.textContent,
        "review",
      );
      assert.match(preview.textContent!, /No file source is available/);
      const internal = preview.querySelector<HTMLAnchorElement>(
        `a[href="${href}"]`,
      )!;
      await act(async () => {
        internal.click();
        internal.dispatchEvent(
          new dom.window.MouseEvent("contextmenu", { bubbles: true }),
        );
        preview
          .querySelector<HTMLAnchorElement>('a[href="https://example.test"]')!
          .click();
        preview
          .querySelector<HTMLAnchorElement>('a[href="./relative.md"]')!
          .click();
      });
      assert.match(dom.window.document.body.textContent!, /Link copied/);
      await act(async () =>
        preview
          .querySelector<HTMLButtonElement>('button[aria-label="Copy code"]')!
          .click(),
      );
    }
    assert.deepEqual(opened, [
      href,
      "https://example.test",
      href,
      "https://example.test",
      href,
      "https://example.test",
    ]);
    assert.deepEqual(copied, [href, href, href]);
    assert.deepEqual(codeValues, ["copy me", "copy me", "copy me"]);
    assert.deepEqual(
      alerts,
      Array(3).fill("No base path is available for this relative link."),
    );
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

/** 漸進投影を通さず、フロントマター・GFM・数式を含む Markdown を一括解析する比較用 parser。 */
function parser() {
  return unified()
    .use(remarkParse)
    .use(remarkFrontmatter)
    .use(remarkGfm)
    .use(remarkMath, { singleDollarTextMath: false });
}

// @test-value v2
// kind = "invariant"
// claim = "追記と置換の各prefixでMarkdown projectionのASTと絶対位置は通常の全文parserに一致する"
// oracle = { type = "contract", ref = "docs/design/message-rich-text.md: Streaming projection" }
// fault = "未閉鎖blockを確定する、fragmentのYAMLをfrontmatterにする、後続referenceを反映しない、またはoffsetをずらす"
// observable = "全prefixのAST・positionと置換後のAST"
// observation_boundary = "consumer"
// scope = "Markdown parse projection"
// lifecycle = "permanent"
// impact = "構文・code copy・reference・footnote・選択の表示がstreaming中も全文parserと一致する"
// distinction = "単発renderer testや型検査では観測できない追記境界と絶対offsetを独立した全文parserで照合する"
// @end-test-value
/** 未閉鎖の構文や後続の参照定義を含む全 prefix と fixture 間の置換で、AST と絶対位置を全文解析と照合する。 */
test("Markdown projectionは各文字の追記と置換を全文parseと一致させる", () => {
  const fixtures = [
    "---\ntitle: Sample\n\n# Heading\n\nBody\n\nTail\n---\n",
    "# Initial\n\n    code\n- \nB\n\nC\n\nD\n",
    "---\ntitle: sample\n---\n\n# Heading\n\nintro\n\nbody<br>line\n\n---\nnot: frontmatter\n---\n",
    "# A\n\nB\n\nC\n\nD\n---\n\n| x | y |\n| :--- | ---: |\n| a | b |\n\nnext\n",
    "# A\n\nB\n\n- one\n  - nested\n\n    continuation\n\n- two\n\n> quote\n>\n> - list\ncontinued\n\nend\n",
    "# A\n\nB\n\n  ```ts\nconst emoji = '😀';\n\n### literal\n  ````\n\n    code\n\n    more\n\nnext\n",
    "# A\r\n\r\nB\r\n\r\nC\r\n\r\n~~strike~~ and $$x^2$$\r\n\r\n$$\r\nx+y\r\n$$\r\n\r\n尾\r\n",
    "# A\n\nB\n\n[forward][ref] ![image][img] and [^note]\n\n[ref]: https://example.com\n[img]: image.png\n\n[^note]: footnote\n\n    continuation [^nested]\n\n[^nested]: nested\n",
    "# A\n\nB\n\n[inline](https://example.com) ![icon](image.png)\n\nC\n\n[late]\n\n[late]: target.md\n",
    "# A\n\nB\n\n<div>\nparagraph\n\n</div>\n\n---\n\n~~~mermaid\nflowchart LR\n A[one] --> B[two]\n~~~\n\nend\n",
  ];
  const normal = parser();
  const project = createMarkdownParseProjection();
  for (const fixture of fixtures) {
    for (let length = 0; length <= fixture.length; length++) {
      const text = fixture.slice(0, length);
      assert.deepEqual(
        project(text, (source) => normal.parse(source)),
        normal.parse(text),
        `length=${length}, text=${JSON.stringify(text)}`,
      );
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "受信中の追記を100ms単位でまとめても既存のrich DOMと選択を保持し、最終化・検索・未反映tail内を含む置換・Sourceは最新本文を即時表示する"
// oracle = { type = "contract", ref = "docs/design/message-rich-text.md: Rendering Policy / Streaming projection" }
// fault = "更新ごとに数式や表を未整形へ戻す、継続受信で表示が進まない、または最終本文・検索・Sourceへ未反映の内容を残す"
// observable = "timer数と間隔、更新前後のDOM参照、セル内容、選択文字列、各即時経路の本文、unmount後のtimer数"
// observation_boundary = "component-behavior"
// scope = "MessageRichTextのstreaming snapshotと即時反映境界"
// lifecycle = "permanent"
// impact = "受信中の既存内容を読み続けられ、完了・取消・検索で最新の内容が欠落しない"
// distinction = "全文parseと最終DOMだけの既存確認では検出できない時間境界と表示の連続性を、実componentと制御したtimerで確認する"
// @end-test-value
/** 追記中は期限を延長せず DOM と選択を保ち、終了・検索・Source・訂正では最新本文を即時に描画することを確認する。 */
test("MessageRichTextは追記をまとめてrich DOMを保ち最終本文を即時反映する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const keys = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = keys.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let timerId = 0;
  Object.defineProperty(dom.window, "setTimeout", {
    /** 予約を実行せず、期限と識別子を検査できるよう保存する。 */
    value: (callback: () => void, delay: number) => {
      timers.set(++timerId, { callback, delay });
      return timerId;
    },
  });
  Object.defineProperty(dom.window, "clearTimeout", {
    /** 即時反映や破棄で失効した予約を一覧から取り除く。 */
    value: (id: number) => timers.delete(id),
  });
  for (const [key, value] of [
    ["window", dom.window],
    ["document", dom.window.document],
    ["IS_REACT_ACT_ENVIRONMENT", true],
  ] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  /** 同じ root に次の受信本文と表示条件を渡し、React の更新を待つ。 */
  const render = async (
    text: string,
    isStreaming = true,
    forceFullRender = false,
    displayMode: "preview" | "source" = "preview",
  ) => {
    await act(async () =>
      root.render(
        <MessageRichText
          text={text}
          isStreaming={isStreaming}
          forceFullRender={forceFullRender}
          displayMode={displayMode}
        />,
      ),
    );
  };
  /** 現在の予約だけを実行し、次に作られる予約とは分けて扱う。 */
  const advance = async () => {
    await act(async () => {
      const callbacks = [...timers.values()];
      timers.clear();
      callbacks.forEach(({ callback }) => callback());
    });
  };
  let text =
    "---\ntitle: Report\n---\n\n$$x^2$$\n\nfirst<br>second\n\n| Name | Value |\n| --- | ---: |\n| First | 1 |\n";
  try {
    await render(text);
    const table = container.querySelector(
      "table:not(.message-frontmatter-table)",
    );
    const math = container.querySelector(".katex");
    const frontmatter = container.querySelector(".message-frontmatter-table");
    const br = container.querySelector("br");
    assert.ok(table && math && frontmatter && br);
    const firstCell = table.querySelector("td")!;
    const range = dom.window.document.createRange();
    range.selectNodeContents(firstCell);
    dom.window.getSelection()!.addRange(range);
    const tail = "| Second | 234 |\n";
    let scheduledId: number | undefined;
    for (let index = 0; index < tail.length; index++) {
      text += tail[index];
      await render(text);
      assert.equal(
        timers.size,
        1,
        "継続受信でも同じ予定で次のsnapshotを反映する",
      );
      const currentId = [...timers.keys()][0]!;
      if (scheduledId !== undefined)
        assert.equal(currentId, scheduledId, "追記で予定を延期しない");
      scheduledId = currentId;
      assert.equal([...timers.values()][0]!.delay, 100);
      if (index % 4 === 3) {
        await advance();
        scheduledId = undefined;
      }
      assert.equal(
        container.querySelector("table:not(.message-frontmatter-table)"),
        table,
      );
      assert.equal(container.querySelector(".katex"), math);
      assert.equal(
        container.querySelector(".message-frontmatter-table"),
        frontmatter,
      );
      assert.equal(container.querySelector("br"), br);
      assert.equal(dom.window.getSelection()!.toString(), "First");
    }
    await advance();
    assert.deepEqual(
      [...table.querySelectorAll("td")].map((cell) => cell.textContent),
      ["First", "1", "Second", "234"],
    );

    text += "\n完了した本文";
    await render(text);
    assert.ok(!container.textContent!.includes("完了した本文"));
    await render(text, false);
    assert.ok(container.textContent!.includes("完了した本文"));
    assert.equal(timers.size, 0);

    text += "\n検索対象";
    await render(text);
    assert.ok(!container.textContent!.includes("検索対象"));
    await render(text, true, true);
    assert.ok(container.textContent!.includes("検索対象"));
    assert.equal(timers.size, 0);

    text = text.replace("234", "567");
    await render(text);
    assert.deepEqual(
      [...table.querySelectorAll("td")].map((cell) => cell.textContent),
      ["First", "1", "Second", "567"],
    );
    await render(text + " source", true, false, "source");
    assert.equal(container.textContent, text + " source");
    await render("別の応答");
    assert.equal(container.textContent, "別の応答");
    await render("別の応答の追記");
    assert.equal(timers.size, 1);
    assert.equal(container.textContent, "別の応答");
    await render("別の応答の訂正");
    assert.equal(
      container.textContent,
      "別の応答の訂正",
      "snapshot未反映のtail内訂正もその更新で表示する",
    );
    assert.equal(timers.size, 0, "訂正で古い追記用timerを取り消す");
    await render("別の応答の訂正後の追記");
    const appendTimer = [...timers.keys()][0];
    assert.equal(timers.size, 1);
    await render("別の応答の訂正後の追記を継続");
    assert.equal(container.textContent, "別の応答の訂正");
    assert.deepEqual(
      [...timers.keys()],
      [appendTimer],
      "訂正後の純粋追記も同じ予定へ集約する",
    );
    await advance();
    assert.equal(container.textContent, "別の応答の訂正後の追記を継続");
    await render("別の応答の訂正後の追記を継続中");
    assert.equal(timers.size, 1);
  } finally {
    await act(async () => root.unmount());
    assert.equal(timers.size, 0);
    keys.forEach((key, index) =>
      previous[index]
        ? Object.defineProperty(globalThis, key, previous[index]!)
        : Reflect.deleteProperty(globalThis, key),
    );
    dom.window.close();
  }
});

// @test-value v2
// kind = "invariant"
// claim = "確定blockのある長文追記は全文再parseより少ない文字数を処理し同じASTを返す"
// oracle = { type = "contract", ref = "docs/design/message-rich-text.md: Streaming projection" }
// fault = "projectionを迂回して累積全文を毎回parseする、同じ本文を操作更新で再parseする、または下流mutationを保持ASTへ漏らす"
// observable = "実parserに渡された文字数・呼出回数、各更新のAST、mutation後の再取得AST"
// observation_boundary = "consumer"
// scope = "message-local parse reuse"
// lifecycle = "permanent"
// impact = "長文streamingのCPU削減と現在の本文だけを保持するprojectionの正確性を維持する"
// distinction = "時間の閾値を使わず実parser入力を数え、performance要求とmutable transform境界を少数の更新で検出する"
// @end-test-value
/** 長文の追記を全文解析と照合しつつ parser 入力量を比較し、返した AST の破壊や同文の再取得で再解析が起きないことを確認する。 */
test("Markdown projectionは確定blockを再parseせず下流のmutationから保持ASTを守る", () => {
  const normal = parser();
  const project = createMarkdownParseProjection();
  let parsedUnits = 0;
  let calls = 0;
  /** 実 parser へ委譲しつつ、投影から渡された文字数と呼出回数を測る。 */
  const parse = (text: string) => {
    parsedUnits += text.length;
    calls++;
    return normal.parse(text);
  };
  let text = "";
  let fullUnits = 0;
  for (let index = 0; index < 40; index++) {
    text += `## ${index}\n\n${"確定した本文を保持する。".repeat(15)}\n\n`;
    fullUnits += text.length;
    assert.deepEqual(project(text, parse), normal.parse(text));
  }
  assert.ok(parsedUnits < fullUnits / 5, `${parsedUnits} / ${fullUnits}`);
  const before = calls;
  const changed = project(text, parse);
  changed.children.length = 0;
  assert.deepEqual(project(text, parse), normal.parse(text));
  assert.equal(calls, before);
});

// @test-value v2
// kind = "invariant"
// claim = "同じ数式blockはKaTeX結果を再利用し本文・数式の変更では現行の全文変換と一致する"
// oracle = { type = "contract", ref = "docs/design/message-rich-text.md: Streaming projection" }
// fault = "本文追記で同じ数式を毎回compileする、変更した数式に旧結果を使う、または下流の変更をcacheへ漏らす"
// observable = "実KaTeX renderToString回数と通常rehypeKatexによるHASTとの一致"
// observation_boundary = "consumer"
// scope = "message-local KaTeX projection"
// lifecycle = "permanent"
// impact = "数式表示の正確性と高度描画の再実行削減を同時に維持する"
// distinction = "単発数式testでは測れない再利用と更新を実KaTeX経路の呼出回数と独立oracleで検出する"
// @end-test-value
/** 不変の数式だけを再利用し、変更・削除・再出現を含む各更新で通常の KaTeX 変換と同じ HAST を返すことを確認する。 */
test("KaTeX projectionは同じ数式を再利用し変更・削除を通常変換と一致させる", () => {
  const hast = parser().use(remarkRehype);
  const cached = unified().use(createKatexProjectionPlugin());
  const normal = unified().use(rehypeKatex);
  const originalRender = katex.renderToString;
  let calls = 0;
  katex.renderToString = (...args) => {
    calls++;
    return originalRender(...args);
  };
  try {
    for (const [text, expectedCalls] of [
      ["$$x^2$$\n\nfirst", 1],
      ["$$x^2$$\n\nfirst\n\nsecond", 0],
      ["$$y^2$$\n\nfirst", 1],
      ["no math", 0],
      ["$$x^2$$\n\nfirst", 1],
      ["```math\nx+y\n```\n\n$$z$$", 2],
    ] as const) {
      const tree = hast.runSync(hast.parse(text)) as HastRoot;
      calls = 0;
      const actual = cached.runSync(structuredClone(tree));
      assert.equal(calls, expectedCalls);
      assert.deepEqual(actual, normal.runSync(structuredClone(tree)));
      actual.children.length = 0;
    }
  } finally {
    katex.renderToString = originalRender;
  }
});

// @test-value v2
// kind = "contract"
// claim = "mount済みrendererの追記後final DOMは通常全文描画に一致しcode copy・link・選択対象を保つ"
// oracle = { type = "contract", ref = "docs/design/message-rich-text.md: Streaming projection / Link Handling" }
// fault = "後続定義がDOMへ反映されない、code copy対象や選択対象がずれる、または再利用で古いlinkを開く"
// observable = "更新後innerHTML、選択文字列、clipboard受信本文、openPath受信target"
// observation_boundary = "component-behavior"
// scope = "MessageRichText streaming consumer"
// lifecycle = "permanent"
// impact = "最終Markdownと検索/選択/copy/openの利用者操作を保持する"
// distinction = "projection単体のAST確認とは別に実componentをmountして複数更新と利用者操作を通す"
// @end-test-value
/** 更新後の DOM を通常の全文描画と照合し、選択した本文・コピーしたコード・後から定義されたリンク先を確認する。 */
test("MessageRichTextのstreaming finalは全文DOMに一致しcopy・link・選択を維持する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const keys = [
    "window",
    "document",
    "navigator",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const previous = keys.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  const clipboard: string[] = [];
  Object.defineProperty(dom.window.navigator, "clipboard", {
    value: {
      /** 実クリップボードを使わず、コピー操作が渡した本文を記録する。 */
      writeText: async (text: string) => {
        clipboard.push(text);
      },
    },
  });
  for (const [key, value] of [
    ["window", dom.window],
    ["document", dom.window.document],
    ["navigator", dom.window.navigator],
    ["IS_REACT_ACT_ENVIRONMENT", true],
  ] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const opened: string[] = [];
  let text = "";
  try {
    for (const chunk of [
      "# Heading\n\n",
      "intro\n\n",
      "body\n\n",
      "```ts\nconst value = 1;\n",
      "```\n\n",
      "| A | B |\n| --- | --- |\n| 1 | 2 |\n\n",
      "[later][ref] $$x^2$$\n\n",
      "[ref]: target.md\n",
    ]) {
      text += chunk;
      await act(async () =>
        root.render(
          <MessageRichText
            text={text}
            forceFullRender
            onOpenPath={(target) => opened.push(target)}
          />,
        ),
      );
      const expected = renderToStaticMarkup(
        <div
          className="message-body rich-text"
          data-markdown-render-mode="full"
        >
          <MarkdownRenderContext.Provider
            value={{
              markdown: text,
              isStreaming: false,
              /** 比較用の静的描画ではコピー結果を通知しない。 */
              onCodeBlockCopyResult: () => undefined,
            }}
          >
            <ReactMarkdown
              components={markdownComponents}
              urlTransform={markdownUrlTransform}
              remarkPlugins={[
                remarkFrontmatter,
                remarkGfm,
                [remarkMath, { singleDollarTextMath: false }],
                remarkHtmlLineBreaks,
                remarkReferenceSourceRanges,
              ]}
              rehypePlugins={[rehypeSourceRanges, rehypeKatex]}
              remarkRehypeOptions={{
                handlers: { yaml: renderMarkdownFrontmatter },
              }}
            >
              {text}
            </ReactMarkdown>
          </MarkdownRenderContext.Provider>
        </div>,
      );
      const oracle = dom.window.document.createElement("div");
      oracle.innerHTML = expected;
      for (const element of oracle.querySelectorAll<HTMLElement>("[style]"))
        element.setAttribute("style", element.style.cssText);
      assert.equal(container.innerHTML, oracle.innerHTML);
    }
    const range = dom.window.document.createRange();
    range.selectNodeContents(container.querySelector(".message-paragraph")!);
    dom.window.getSelection()!.addRange(range);
    assert.equal(dom.window.getSelection()!.toString(), "intro");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Copy code"]')!
        .click(),
    );
    assert.deepEqual(clipboard, ["const value = 1;"]);
    await act(async () =>
      container
        .querySelector<HTMLAnchorElement>('a[href="target.md"]')!
        .click(),
    );
    assert.deepEqual(opened, ["target.md"]);
  } finally {
    await act(async () => root.unmount());
    keys.forEach((key, index) =>
      previous[index]
        ? Object.defineProperty(globalThis, key, previous[index]!)
        : Reflect.deleteProperty(globalThis, key),
    );
    dom.window.close();
  }
});
