# Message Rich Text

## Link Handling

detached previewのnavigationとroot authorizationの判断は[ADR 034](../adr/034-file-preview-window-navigation.md)、明示directory openの判断は[ADR 025](../adr/025-explicit-directory-link-open.md)を参照する。

## Assistant File References

会話内でローカルのHTMLやPDFを表示するようAgentに依頼するときは、ファイルの絶対パスを伝えます。Agentが本文に書く形式は `:withmate-preview{path="絶対ローカルパス" title="任意の題名"}` です。HTMLの利用上の注意は[HTML Preview Isolation](electron-window-runtime.md#html-preview-isolation)を参照してください。

## Image Handling

画像やHTMLを表示すると外部への通信が発生する場合があります。会話を共有する前に、私的な画像や埋め込み内容が意図せず表示されないか確認してください。外部通信とローカル画像の境界を選んだ理由は[ADR 012](../adr/012-markdown-resource-loading-policy.md)と[ADR 026](../adr/026-shared-image-resource-loading.md)にあります。

画像を貼り付けるには、拡大表示の右クリックメニューから `Copy Image` を使います。元ファイルを渡す操作とは別です。

## Mermaid Images

- `.mmd`、Markdown file内と会話内のMermaid flowchartは、標準のimage node記法とlabel内のHTML `img`で画像を表示する。HTML画像はnode、edge、subgraph見出しで使用できる。

```mermaid
flowchart LR
  A@{ img: "./画像 サンプル.png", label: "入力画像", h: 160, constraint: "on" }
  B@{ img: "./result.svg", label: "処理結果", w: 240, h: 160, pos: "t" }
  A --> B
```

- HTML画像は `A["<img src='file:///C:/work/icon.png' width='64' height='64' alt='画像'>"]` のように記述します。空白や日本語を含むパスは引用符で囲んでください。
- 標準のimage nodeで縦横比を保つ場合は、`h` と `constraint: "on"` を指定します。

## 性能上の注意

長いメッセージや参照の多い本文では、表示を分けてもMarkdown全体を処理する負荷が残る場合があります。
