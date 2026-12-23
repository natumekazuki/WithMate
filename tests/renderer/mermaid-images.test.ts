import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { JSDOM } from "jsdom";
import type { Mermaid } from "mermaid";
import {
  initializePreviewMermaid,
  renderMermaidWithImages,
} from "../../src/ui/markdown/mermaid-images.js";

let mermaid: Mermaid;
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  pretendToBeVisual: true,
});
const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
const revoked: string[] = [];
const previousRevoke = URL.revokeObjectURL;

// ブラウザーでのリソース読み込みと位置・寸法だけを模擬する。Mermaid の
// パーサー、組み込みの画像レンダラー、厳格なサニタイザーはインストール済みの実装をそのまま使う。
/** 実ネットワークを使わず、Mermaid の画像寸法とロード成否を再現する。 */
class LoadedImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 320;
  naturalHeight = 180;
  private resource = "";
  /** SVG data URL の寸法を反映し、画像のロード通知を非同期で送る。 */
  set src(value: string) {
    this.resource = value;
    if (value.startsWith("data:image/svg+xml,")) {
      const svg = new dom.window.DOMParser().parseFromString(
        decodeURIComponent(value.split(",").slice(1).join(",")),
        "image/svg+xml",
      );
      this.naturalWidth = Number(svg.documentElement.getAttribute("width"));
      this.naturalHeight = Number(svg.documentElement.getAttribute("height"));
    }
    queueMicrotask(() =>
      value === "blob:bad-image" ? this.onerror?.() : this.onload?.(),
    );
  }
  /** 現在読み込んでいる画像 URL を返す。 */
  get src() {
    return this.resource;
  }
  /** キャンセル時にブラウザーが src を取り除く挙動を模擬する。 */
  removeAttribute() {
    this.resource = "";
  }
  /** 破損 fixture だけデコード失敗として扱う。 */
  async decode() {
    if (this.resource === "blob:bad-image") throw new Error("decode failed");
  }
}

/** DOM と寸法計測を差し替えた後、実 Mermaid を strict モードで初期化する。 */
before(async () => {
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    DOMParser: dom.window.DOMParser,
    XMLSerializer: dom.window.XMLSerializer,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
    CSSStyleSheet: dom.window.CSSStyleSheet,
    Image: LoadedImage,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  };
  for (const [key, value] of Object.entries(globals)) {
    previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  Object.defineProperty(dom.window.SVGElement.prototype, "getBBox", {
    /** JSDOM でも SVG ノードを配置できるよう固定サイズの境界を供給する。 */
    value: () => ({ x: 0, y: 0, width: 80, height: 20 }),
  });
  Object.defineProperty(
    dom.window.SVGElement.prototype,
    "getComputedTextLength",
    {
      /** SVG のテキスト幅を固定し、ブラウザーレイアウトへの依存を外す。 */
      value: () => 80,
    },
  );
  // JSDOM は HTML ラベルの画像を読み込まない。ブラウザーでの画像のライフサイクルは
  // 描画確認用の fixture で確認する。ここでは Mermaid 本来のラベルとレイアウトの処理を動かす。
  Object.defineProperty(dom.window.HTMLImageElement.prototype, "complete", {
    /** JSDOM が行わない HTML ラベル画像のロード完了を通知する。 */
    get: () => true,
  });
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
  mermaid = (await import("mermaid")).default;
  initializePreviewMermaid(mermaid);
});

/** 一時的な globals と URL 解放処理を復元し、試験用 DOM を閉じる。 */
after(() => {
  for (const [key, descriptor] of previousGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  URL.revokeObjectURL = previousRevoke;
  dom.window.close();
});

/** SVG 内の HTML ラベルも取得できるよう HTML として読み、図のルートを確認する。 */
function svgDocument(svg: string) {
  // プレビューは、HTML の `foreignObject` ラベルを含む Mermaid の SVG を HTML として扱う。
  const document = new dom.window.DOMParser().parseFromString(svg, "text/html");
  assert.equal(document.body.firstElementChild?.localName, "svg");
  return document;
}

/** 同じ原文を暗色と通常の画面で同時に描画しても、後続の図へ配色を持ち越さないことを確かめる。 */
test("Mermaid dark preview does not change other diagrams", async () => {
  const source = "flowchart TD\n  A --> B";
  /** 生成された SVG の配色を、図ごとの識別子を除いて比較する。 */
  const render = async (id: string, dark = false) => {
    const { svg } = await renderMermaidWithImages(
      mermaid,
      id,
      source,
      undefined,
      new AbortController().signal,
      dark ? "dark" : undefined,
    );
    return svgDocument(svg)
      .querySelector("style")!
      .textContent!.replaceAll(id, "diagram");
  };
  const before = await render("before-theme");
  const [dark, light] = await Promise.all([
    render("themed-dark", true),
    render("themed-light"),
  ]);
  assert.notEqual(dark, before);
  assert.equal(light, before);
});

/** 空白と日本語を含むパスをそのまま解決し、標準ノードの寸法・位置・制約、アクセシブル名と辺を保つことを確認する。 */
test("standard image nodes resolve Japanese paths with spaces and retain graph metadata", async () => {
  const targets: string[] = [];
  const controller = new AbortController();
  let renderSource = "";
  const observedMermaid: Mermaid = {
    ...mermaid,
    /** 実描画へ委譲しつつ、標準画像ノードの metadata を照合するため変換後のソースを保存する。 */
    render: async (id, source, container) => {
      renderSource = source;
      return mermaid.render(id, source, container);
    },
  };
  const result = await renderMermaidWithImages(
    observedMermaid,
    "images-standard",
    [
      "flowchart LR",
      'A@{ img: "./図 素材/一枚.png", label: "A", w: 120, h: 70, pos: "t", constraint: "on" }',
      'B@{ img: "./図 素材/二枚.png", label: "二枚", w: 90, h: 50, pos: "b", constraint: "off" }',
      "A --> B",
    ].join("\n"),
    async (target) => {
      targets.push(target);
      return `blob:resolved-${targets.length}`;
    },
    controller.signal,
  );
  assert.deepEqual(targets, ["./図 素材/一枚.png", "./図 素材/二枚.png"]);
  assert.deepEqual(result.imageErrors, []);
  const document = svgDocument(result.svg);
  assert.deepEqual(
    [...document.querySelectorAll("image")].map((image) => [
      image.getAttribute("href"),
      image.getAttribute("aria-label"),
      image.getAttribute("role"),
    ]),
    [
      ["blob:resolved-1", "A", "img"],
      ["blob:resolved-2", "二枚", "img"],
    ],
  );
  assert.equal(document.querySelector(".nodeLabel")?.textContent, "A");
  assert.match(document.documentElement.textContent ?? "", /二枚/);
  assert.equal(document.querySelectorAll("path.flowchart-link").length, 1);
  const parsed = await mermaid.mermaidAPI.getDiagramFromText(renderSource);
  const vertices = (
    parsed.db as {
      getVertices: () => Map<
        string,
        {
          assetWidth: number;
          assetHeight: number;
          pos: string;
          constraint: string;
        }
      >;
    }
  ).getVertices();
  assert.deepEqual(
    ["A", "B"].map((id) => {
      const vertex = vertices.get(id)!;
      return [
        vertex.assetWidth,
        vertex.assetHeight,
        vertex.pos,
        vertex.constraint,
      ];
    }),
    [
      [120, 70, "t", "on"],
      [90, 50, "b", "off"],
    ],
  );
  assert.equal(revoked.includes("blob:resolved-1"), false);
  controller.abort();
  assert.equal(revoked.filter((url) => url === "blob:resolved-1").length, 1);
  assert.equal(revoked.filter((url) => url === "blob:resolved-2").length, 1);
});

/**
 * 標準画像ノードとサブグラフが共存しても、HTML の改行や名前空間と相対リンクを失わないことを確認する。
 * Mermaid のラベルには HTML の改行が含まれるため、画像の差し替え時に SVG を XML として読み直すと図全体が表示できなくなる。
 */
test("image diagrams preserve subgraphs, HTML line breaks and relative links", async () => {
  const controller = new AbortController();
  try {
    const result = await renderMermaidWithImages(
      mermaid,
      "images-html-label",
      [
        "flowchart TB",
        'subgraph GROUP[" "]',
        'A@{ img: "./icon.png", label: "入力画像", h: 64, constraint: "on" }',
        'B["仕様<br/>確認 &amp; 実装&nbsp;完了"]',
        "A --> B",
        "end",
        'click B "./details.md" "詳細"',
      ].join("\n"),
      async () => "blob:html-label-image",
      controller.signal,
    );
    assert.deepEqual(result.imageErrors, []);
    const document = svgDocument(result.svg);
    assert.equal(
      document.querySelector("svg")?.namespaceURI,
      "http://www.w3.org/2000/svg",
    );
    assert.equal(document.querySelectorAll(".cluster").length, 1);
    assert.equal(
      document.querySelector("image")?.getAttribute("href"),
      "blob:html-label-image",
    );
    assert.equal(
      document.querySelector("image")?.getAttribute("aria-label"),
      "入力画像",
    );
    assert.equal(
      document.querySelector("foreignObject br")?.namespaceURI,
      "http://www.w3.org/1999/xhtml",
    );
    assert.match(
      document.documentElement.textContent ?? "",
      /仕様確認 & 実装\u00a0完了/,
    );
    const anchor = document.querySelector("a");
    assert.equal(
      anchor?.getAttribute("href") ?? anchor?.getAttribute("xlink:href"),
      "./details.md",
    );
    assert.equal(document.querySelectorAll("path.flowchart-link").length, 1);
  } finally {
    controller.abort();
  }
});

/** 解決先なし・解決時例外・デコード失敗を対象別に返し、図の辺と失敗画像の代替ラベルを保つことを確認する。 */
test("resolution and decode failures identify each target without discarding the graph", async () => {
  const controller = new AbortController();
  const result = await renderMermaidWithImages(
    mermaid,
    "images-failed",
    [
      "flowchart LR",
      'A@{ img: "missing.png", label: "Missing" }',
      'B@{ img: "denied.png", label: "Denied" }',
      'C@{ img: "broken.png", label: "Broken" }',
      "A --> B --> C",
    ].join("\n"),
    async (target) => {
      if (target === "missing.png") return null;
      if (target === "denied.png")
        throw new Error(
          "Error invoking remote method 'fixture:inspect': Error: File Preview navigation must use the current Preview resource as its base.",
        );
      return "blob:bad-image";
    },
    controller.signal,
  );
  assert.deepEqual(
    result.imageErrors.map(({ nodeId, target }) => [nodeId, target]).sort(),
    [
      ["A", "missing.png"],
      ["B", "denied.png"],
      ["C", "broken.png"],
    ],
  );
  assert.match(
    result.imageErrors.find(({ nodeId }) => nodeId === "B")!.message,
    /^The linked file is not authorized for this window\.$/,
  );
  assert.match(
    result.imageErrors.find(({ nodeId }) => nodeId === "C")!.message,
    /decoded|loaded/,
  );
  const document = svgDocument(result.svg);
  assert.equal(document.querySelectorAll("path.flowchart-link").length, 2);
  assert.deepEqual(
    [...document.querySelectorAll("image")].map((image) =>
      image.getAttribute("aria-label"),
    ),
    [
      "Missing (image unavailable)",
      "Denied (image unavailable)",
      "Broken (image unavailable)",
    ],
  );
  controller.abort();
});

/** サブグラフ・ノード・辺の HTML ラベル画像と標準ノードを同じ解決経路に通し、解決対象・寸法・代替テキスト・図の関係を照合する。 */
test("HTML label images share resolution and retain dimensions and graph relationships", async () => {
  const controller = new AbortController();
  const targets: string[] = [];
  try {
    const result = await renderMermaidWithImages(
      mermaid,
      "html-images",
      [
        "flowchart TB",
        `subgraph GROUP["<div style='width:200px;height:64px'><img src='file:///C:/図 素材/a&amp;b.png' width='64' alt='枠画像'/></div>"]`,
        `A["<img src="C:/図 素材/node.png" height="45" alt="node画像">説明<br/>続き"]`,
        'B@{ img: "./native.png", label: "標準画像" }',
        `A -->|"<img src='./edge.png' alt='接続画像'>"| B`,
        "end",
        `%% <img src='comment.png'>`,
      ].join("\n"),
      async (target) => {
        targets.push(target);
        return `blob:html-${targets.length}`;
      },
      controller.signal,
    );
    assert.deepEqual(
      targets.slice().sort(),
      [
        "file:///C:/図 素材/a&b.png",
        "C:/図 素材/node.png",
        "./edge.png",
        "./native.png",
      ].sort(),
    );
    assert.deepEqual(result.imageErrors, []);
    const document = svgDocument(result.svg);
    const images = [...document.querySelectorAll("img")];
    assert.equal(images.length, 3);
    /** ラベル画像の位置に依存せず、固有の代替テキストから寸法照合の対象を探す。 */
    const byAlt = (alt: string) =>
      images.find((image) => image.getAttribute("alt") === alt)!;
    assert.deepEqual(
      [
        byAlt("枠画像").getAttribute("width"),
        byAlt("枠画像").getAttribute("height"),
      ],
      ["64", "36"],
    );
    assert.deepEqual(
      [
        byAlt("node画像").getAttribute("width"),
        byAlt("node画像").getAttribute("height"),
      ],
      ["80", "45"],
    );
    assert.deepEqual(
      [
        byAlt("接続画像").getAttribute("width"),
        byAlt("接続画像").getAttribute("height"),
      ],
      ["320", "180"],
    );
    for (const image of images) {
      assert.match(image.getAttribute("src") ?? "", /^blob:html-/);
      assert.equal(image.getAttribute("aria-label"), image.getAttribute("alt"));
      assert.equal(image.style.objectFit, "contain");
    }
    assert.match(
      document.querySelector("image")?.getAttribute("href") ?? "",
      /^blob:html-/,
    );
    assert.equal(document.querySelectorAll(".cluster").length, 1);
    assert.equal(document.querySelectorAll("path.flowchart-link").length, 1);
    assert.match(document.documentElement.textContent ?? "", /説明続き/);
  } finally {
    controller.abort();
  }
});

/**
 * HTML 画像の取得失敗を代替画像で示しつつ、正常画像と辺を保ち、画像復元時も除去された属性を戻さないことを確認する。
 * srcset を戻すと、ブラウザーが共通の画像取得処理を通さずに別の候補を読み込めてしまう。
 */
test("HTML image failures retain the graph without restoring unsafe attributes", async () => {
  const controller = new AbortController();
  try {
    const result = await renderMermaidWithImages(
      mermaid,
      "html-images-hostile",
      [
        '%%{init: {"securityLevel": "loose"}}%%',
        "flowchart LR",
        `A["<img src='javascript:alert(1)' onerror='alert(1)' srcset='file:///secret.png 2x' alt='失敗'>"]`,
        `B["<img src='./good.png' onload='alert(1)' alt='正常'><img srcset='https://example.invalid/alternate.png 2x' alt='srcなし'><script>alert(1)</script>"]`,
        "A --> B",
        'click B "javascript:alert(1)"',
      ].join("\n"),
      async (target) => (target === "./good.png" ? "blob:html-good" : null),
      controller.signal,
    );
    assert.deepEqual(
      result.imageErrors.map(({ nodeId, target }) => [nodeId, target]),
      [["A", "javascript:alert(1)"]],
    );
    const document = svgDocument(result.svg);
    assert.equal(
      document.querySelectorAll("script, [onerror], [onload], [srcset]").length,
      0,
    );
    assert.match(
      document.querySelector('img[alt="失敗"]')?.getAttribute("src") ?? "",
      /^data:image\/svg\+xml,/,
    );
    assert.equal(
      document.querySelector('img[alt="失敗"]')?.getAttribute("aria-label"),
      "失敗 (image unavailable)",
    );
    assert.equal(
      document.querySelector('img[alt="正常"]')?.getAttribute("src"),
      "blob:html-good",
    );
    assert.equal(document.querySelectorAll("path.flowchart-link").length, 1);
    for (const element of document.querySelectorAll("[href], [xlink\\:href]")) {
      assert.doesNotMatch(
        element.getAttribute("href") ??
          element.getAttribute("xlink:href") ??
          "",
        /^javascript:/i,
      );
    }
  } finally {
    controller.abort();
  }
});

/** HTML ラベル画像の解決中に中断すると、図を返さず遅れて届いた blob を一度だけ解放することを確認する。 */
test("HTML image cancellation disposes a late resource without returning a stale diagram", async () => {
  const controller = new AbortController();
  let complete!: (value: string) => void;
  let started!: () => void;
  const resolving = new Promise<void>((resolve) => {
    started = resolve;
  });
  const result = renderMermaidWithImages(
    mermaid,
    "html-images-stale",
    `flowchart TD\nA["<img src='late.png'>"]`,
    () => {
      started();
      return new Promise<string>((resolve) => {
        complete = resolve;
      });
    },
    controller.signal,
  );
  await resolving;
  controller.abort();
  complete("blob:html-late-result");
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(
    revoked.filter((url) => url === "blob:html-late-result").length,
    1,
  );
});

/** 標準画像ノードの解決中に中断しても、旧図を返さず遅れて得た blob を一度だけ破棄することを確認する。 */
test("cancellation disposes a late resolved blob and rejects stale rendering", async () => {
  const controller = new AbortController();
  let complete!: (value: string) => void;
  let started!: () => void;
  const resolving = new Promise<void>((resolve) => {
    started = resolve;
  });
  const result = renderMermaidWithImages(
    mermaid,
    "images-stale",
    'flowchart TD\nA@{ img: "late.png" }',
    () => {
      started();
      return new Promise<string>((resolve) => {
        complete = resolve;
      });
    },
    controller.signal,
  );
  await resolving;
  controller.abort();
  complete("blob:late-result");
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(revoked.filter((url) => url === "blob:late-result").length, 1);
});

/** 正常画像を解決した図でも strict のサニタイズが働き、実行可能な要素・属性やリンクを出力しないことを確認する。 */
test("image rendering retains strict sanitization of hostile source", async () => {
  const controller = new AbortController();
  const result = await renderMermaidWithImages(
    mermaid,
    "images-hostile",
    [
      '%%{init: {"securityLevel": "loose"}}%%',
      "flowchart TD",
      'A@{ img: "safe.png", label: "<span onclick=alert(1)>Image</span>" }',
      'B["<script>alert(1)</script>"]',
      "A --> B",
      'click B "javascript:alert(1)"',
    ].join("\n"),
    async () => "blob:safe-image",
    controller.signal,
  );
  const document = svgDocument(result.svg);
  assert.equal(
    document.querySelectorAll("script, [onerror], [onclick], [onload]").length,
    0,
  );
  for (const element of document.querySelectorAll("[href], [xlink\\:href]")) {
    assert.doesNotMatch(
      element.getAttribute("href") ?? element.getAttribute("xlink:href") ?? "",
      /^javascript:/i,
    );
  }
  assert.equal(
    document.querySelector("image")?.getAttribute("href"),
    "blob:safe-image",
  );
  controller.abort();
});
