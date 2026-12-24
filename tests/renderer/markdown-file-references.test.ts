import assert from "node:assert/strict";
import test from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Link, Root, RootContent } from "mdast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import {
  assistantFileReferencesFromMarkdown,
  assistantFileReferencesSyntax,
} from "../../src-shared/text/assistant-file-references.js";
import { remarkMarkdownFileReferences } from "../../src-shared/text/provider-response-markdown.js";

/** ファイル参照の構文とmdast拡張を組み込んだMarkdownパーサーで入力を解析する。 */
function parse(source: string): Root {
  return fromMarkdown(source, {
    extensions: [assistantFileReferencesSyntax(true)],
    mdastExtensions: [assistantFileReferencesFromMarkdown()],
  });
}

/** ASTをたどってリンクノードを集め、独自記法がリンクに変換されたかを調べられるようにする。 */
function links(tree: Root | RootContent): Link[] {
  return tree.type === "link"
    ? [tree]
    : "children" in tree
      ? tree.children.flatMap(links)
      : [];
}

/** 指定パスと固定のタイトル・表示モードを含むvisualize記法の入力を作る。 */
function visualize(path: string): string {
  return `visualize${JSON.stringify({ path, mode: "wide", title: "成果物" })}`;
}

/** 両記法を記号入りの絶対パスで解析し、リンク先と原文範囲を保つこと、visualizeだけが短いラベルとプレビュー属性を持つことを確認する。 */
test("file references preserve links and exact offsets with visualize preview metadata", () => {
  const sources = ["html", "xlsx", "docx", "pptx", "pdf"].flatMap(
    (extension) => {
      const path = `C:/work/日本語 _[成果💡] (1).${extension}`;
      return [
        { path, source: visualize(path) },
        {
          path,
          source: `:codex-file-citation{path="${path}" artifact_kind="workbook" purpose="output" sheet="Sheet 1" range="C27"}`,
        },
      ];
    },
  );
  for (const { path, source } of sources) {
    const body = `前 **強調** ${source} 後`;
    const tree = parse(body);
    const references = links(tree);
    assert.equal(references.length, 1);
    assert.equal(decodeURIComponent(references[0].url), path);
    assert.deepEqual(references[0].children, [
      {
        type: "text",
        value: source.startsWith("visualize")
          ? `日本語 _[成果💡] (1).${path.split(".").pop()}`
          : path,
      },
    ]);
    assert.deepEqual(
      references[0].data?.hProperties,
      source.startsWith("visualize")
        ? {
            "data-codex-visualize-path": path,
            "data-codex-visualize-title": "成果物",
            "data-codex-visualize-mode": "wide",
          }
        : undefined,
    );
    assert.equal(
      body.slice(
        references[0].position?.start.offset,
        references[0].position?.end.offset,
      ),
      source,
    );
    assert.deepEqual(
      unified()
        .use(remarkParse)
        .use(remarkMarkdownFileReferences, "codex")
        .parse(body),
      tree,
    );
  }
});

/** 提供元のない本文でも同じプレビュー記法を扱い、外部参照や旧Codex記法とは区別する。 */
test("all Markdown surfaces opt into local previews; only Codex understands legacy markers", () => {
  const path = "C:/workspace/report draft.html";
  const marker = `:withmate-preview{path="${path}" title="Report"}`;
  const remote = ':withmate-preview{path="https://example.com/report.html"}';
  const plain = ':withmate-preview{path="C:/workspace/report.txt"}';
  for (const provider of [
    "codex",
    "copilot",
    "claude",
    "opencode",
    "antigravity",
    "unknown",
    undefined,
  ]) {
    const processor = unified()
      .use(remarkParse)
      .use(remarkMarkdownFileReferences, provider);
    const parsed = links(
      processor.parse(`${marker}\n\n${remote}\n\n${plain}\n\n\`${marker}\``),
    );
    assert.equal(parsed.length, 1);
    assert.match(parsed[0].url, /report%20draft\.html$/);
    assert.equal(
      parsed[0].data?.hProperties?.["data-codex-visualize-path"],
      path,
    );
    assert.equal(
      parsed[0].data?.hProperties?.["data-codex-visualize-title"],
      "Report",
    );
    assert.equal(
      links(processor.parse(visualize(path))).length,
      provider === "codex" ? 1 : 0,
    );
  }
});

/** Windows、UNC、file URLを引用してもリンク先を変えず、visualizeのラベルだけを読みやすいファイル名にする。 */
test("literal and escaped local paths preserve their exact file targets", () => {
  const cases = [
    {
      source: String.raw`:codex-file-citation{path="C:\work\new_file (1).html"}`,
      path: String.raw`C:\work\new_file (1).html`,
    },
    {
      source: String.raw`:codex-file-citation{path="C:\\work\\new_file (1).html"}`,
      path: String.raw`C:\work\new_file (1).html`,
    },
    {
      source: String.raw`:codex-file-citation{path="\\server\share\book.xlsx"}`,
      path: String.raw`\\server\share\book.xlsx`,
    },
    {
      source: String.raw`:codex-file-citation{path="\\\\server\\share\\book.xlsx"}`,
      path: String.raw`\\server\share\book.xlsx`,
    },
    {
      source: String.raw`:codex-file-citation{path="/work/quote\"_file.docx"}`,
      path: '/work/quote"_file.docx',
    },
    {
      source: ':codex-file-citation{path="file:///C:/work/a%20b.pptx"}',
      path: "file:///C:/work/a%20b.pptx",
    },
    {
      source: visualize(String.raw`C:\work\new_file [1].pdf`),
      path: String.raw`C:\work\new_file [1].pdf`,
      label: "new_file [1].pdf",
    },
    {
      source: visualize("file:///C:/work/a%20b.html"),
      path: "file:///C:/work/a%20b.html",
      label: "a b.html",
    },
  ];
  for (const { source, path, label } of cases) {
    const references = links(parse(source));
    assert.equal(references.length, 1, source);
    assert.equal(
      /^file:/u.test(path)
        ? references[0].url
        : decodeURIComponent(references[0].url),
      path,
    );
    assert.deepEqual(references[0].children, [
      { type: "text", value: label ?? path },
    ]);
  }
});

/** コード例では参照記法をそのまま保ち、成立したMarkdownリンクや画像の内側では通常のパーサーと同じASTを返す。 */
test("code and existing Markdown link contexts retain literal references", () => {
  for (const source of [
    visualize("/work/view.html"),
    ':codex-file-citation{path="/work/book.xlsx"}',
  ]) {
    for (const wrapped of [
      `\`${source}\``,
      `\`\`\`text\n${source}\n\`\`\``,
      `    ${source}`,
    ]) {
      const tree = parse(wrapped);
      assert.deepEqual(links(tree), []);
      const first = tree.children[0];
      if (first.type === "code") assert.equal(first.value, source);
      else {
        assert.equal(first.type, "paragraph");
        assert.equal(first.children[0].type, "inlineCode");
        assert.equal(first.children[0].value, source);
      }
    }
    for (const wrapped of [
      `[${source}](https://example.com)`,
      `[${source}][result]\n\n[result]: https://example.com`,
      `[${source}]\n\n[${source}]: https://example.com`,
    ]) {
      assert.deepEqual(parse(wrapped), fromMarkdown(wrapped));
    }
    for (const wrapped of [
      `![${source}](image.png)`,
      `![${source}][image]\n\n[image]: image.png`,
    ]) {
      assert.deepEqual(parse(wrapped), fromMarkdown(wrapped));
    }
  }
});

/** 角括弧がリンクや画像を成立させていないときは、内側の完成した参照をリンクにして原文上の位置も保つ。 */
test("ordinary brackets and unresolved labels allow completed file references", () => {
  for (const { path, source } of [
    { path: "/work/a.html", source: visualize("/work/a.html") },
    {
      path: "/work/a.xlsx",
      source: ':codex-file-citation{path="/work/a.xlsx"}',
    },
  ]) {
    for (const wrapped of [
      `[${source}]`,
      `参考 [${source}]`,
      `未閉じ [ ${source}`,
      `[[${source}]]`,
      `![${source}]`,
      `[${source}][undefined]`,
    ]) {
      const tree = parse(wrapped);
      const references = links(tree);
      assert.equal(references.length, 1, wrapped);
      assert.equal(references[0].url, path);
      assert.deepEqual(references[0].children, [
        {
          type: "text",
          value: source.startsWith("visualize") ? "a.html" : path,
        },
      ]);
      assert.equal(
        wrapped.slice(
          references[0].position?.start.offset,
          references[0].position?.end.offset,
        ),
        source,
      );
      assert.deepEqual(
        unified()
          .use(remarkParse)
          .use(remarkMarkdownFileReferences, "codex")
          .parse(wrapped),
        tree,
      );
    }
  }
});

/** 不正な属性・非ローカルパス・live指定を除外し、ストリーム途中の参照も閉じるまではリンクにしない。 */
test("invalid nonlocal live and incomplete references never become file links", () => {
  const invalid = [
    "visualize{broken}",
    "visualize[]",
    'visualize{"title":"no path"}',
    'visualize{"path":"/a.html","mode":"live"}',
    ':codex-file-citation{path="/a.xlsx" mode="live"}',
    ':codex-file-citation{path="/a.xlsx" path="/b.xlsx"}',
    ':codex-file-citation{path="/a.xlsx"purpose="output"}',
    ":codex-file-citation{path=/a.xlsx}",
    ...[
      "",
      "relative.html",
      "https://example.com/a.html",
      "javascript:alert(1)",
      "//example.com/a.html",
      "artifact://book",
      "file://%",
      "/bad\u0000.html",
      "/bad\ud800.html",
      "/bad\udc00.html",
    ].flatMap((path) => [
      visualize(path),
      `:codex-file-citation{path="${path}"}`,
    ]),
  ];
  for (const source of invalid)
    assert.deepEqual(links(parse(source)), [], source);
  for (const reference of [
    visualize("/work/a.html"),
    ':codex-file-citation{path="/work/a.xlsx" purpose="output"}',
  ]) {
    for (let offset = 1; offset < reference.length; offset++) {
      assert.deepEqual(
        links(parse(`前 ${reference.slice(0, offset)}`)),
        [],
        `prefix ${offset}`,
      );
    }
    const completed = `前 ${reference} 後 **完了**`;
    assert.equal(links(parse(completed)).length, 1);
    assert.deepEqual(
      unified()
        .use(remarkParse)
        .use(remarkMarkdownFileReferences, "codex")
        .parse(completed),
      parse(completed),
    );
  }
});
