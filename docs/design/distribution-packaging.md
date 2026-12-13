# Distribution Packaging

## macOSでCLIを呼ぶ

macOSでGlossary／Session CLIを直接呼ぶときは、`ELECTRON_RUN_AS_NODE=1`を付けて、アプリの実行ファイルへ対応する `.mjs` と引数を渡します。Sessionのhelpを確認する例です。

```sh
ELECTRON_RUN_AS_NODE=1 /Applications/WithMate.app/Contents/MacOS/WithMate \
  /Applications/WithMate.app/Contents/Resources/resources/cli/withmate-session.mjs help
```

Glossaryの場合は、`/Applications/WithMate.app/Contents/Resources/resources/skills/withmate-glossary/bin/withmate-glossary.mjs` を渡します。

## Signing Policy

- Windows code signingとmacOS signing／notarizationは未導入とする

## Manual Verification

1. `npm run dist:dir` で展開済みの配布物を作ります。installerも確認する場合は、`npm run dist:win` で作成・導入し、Start Menuの検索からWithMateを起動します。
2. 展開したWindows配布物のSession WindowでTerminalを開き、入力・出力、サイズの変更、タブやWindowを閉じたときのPTY解放を確認します。
3. 同じ配布物にCodex CLIが同梱されていないことを確認します。[別途導入したCLI](../../README.md#codex)でCodexを起動し、Turnの終了・取消時に子孫プロセスも終了することを確認します。開発環境の単体テストだけで配布物を確認済みにしません。

macOS artifact の実確認は macOS 環境で次を行う。

1. `npm run dist:mac`
2. `.dmg` から app を展開
3. `/Applications` へ配置する
4. Spotlight で `WithMate` を検索して起動できることを確認する
