# WithMate

WithMateは、Codex、GitHub Copilot、Claude Agent、OpenCode、Antigravityのcoding agentを、キャラクターと一緒に使うElectronデスクトップアプリです。ワークスペースを選んでセッションを開始し、チャット、コマンド実行の確認、ファイル参照、差分確認までを一つのアプリで扱います。

対応runtimeはElectronです。ブラウザー単体での利用はサポートしていません。

## 利用上の注意

### Codex

[公式のCodex CLI](https://github.com/openai/codex#quickstart)を別途導入してください。WithMateはCLIを同梱せず、モデル候補・利用枠・会話の開始と再開に、アプリの起動元のPATHで最初に見つかる`codex`を使います。先頭の導入が壊れている場合は別の版へ切り替えません。

macOSでPATHに候補がない場合は、公式インストーラーとHomebrewの標準導入先を探します。シェルの起動設定でだけPATHに追加した場合は、その端末からWithMateを起動してください。

### Antigravity

公式の[Antigravity CLI](https://antigravity.google/docs/cli/acp/)を別途導入し、`agy acp --login`で利用者本人のGoogleアカウントへサインインしてください。WithMateはPATH上の`agy`、またはWindowsの既定のユーザー導入先を探します。アプリにはCLIを同梱しません。

Settingsの`Coding Agent Providers`でAntigravityを有効にし、`Models`で取得状況を確認してください。WithMateは公式`agy acp`に接続し、個人Google AI契約を確認できない場合は実行を止めます。API keyや他のProviderへ切り替えません。Google AIクレジットの使用可否はAntigravity側の設定です。

### OpenCode

OpenCodeは、PCのPATH上にある公式CLI `2.2.5`と同梱client `2.2.5`を使います。既存のnative DB・設定・API key／OAuth認証は、公式standalone相当の専用processから利用します。起動済みの共有serviceは変更・停止しません。

- service専用のmanaged環境変数は適用されないため、必要な認証はstandalone側またはWithMateの起動元環境へ設定してください。
- CLI版が異なる場合、WithMateはDBを開かず停止します。新しい版で使用済みのDBをdowngradeしないでください。
- WithMate専用のGo key設定・認証UIはありません。WithMateにだけGo keyを登録していた場合は、利用者自身でOpenCode側へ登録してください。
- `opencode-go/...`、`opencode/...`、`openai/...`等のnative modelを同じOpenCode Sessionで扱います。ただし、一覧取得は認証成功の確認ではありません。利用前に自身の契約・設定・課金経路を確認してください。

起動元から `opencode --version` を実行できることを確認し、`opencode auth login --standalone` で認証を登録してから、WithMateのSettingsでOpenCodeを有効にしてください。既存会話の移行と認証を切り替える場合の注意は[Thread Management](docs/design/provider-adapter.md#thread-management)を参照してください。

### Claude Agent

Claude Agentは、公式Claude Agent SDKに付属する未改変の実行物を使います。利用者自身がClaude CLIでログインした認証状態をSDKが利用します。WithMateは認証情報を読み取り・コピーせず、独自OAuthも提供しません。

SDKが参照する環境変数・設定によって、認証先や課金経路が変わり得るため、利用前に自身の契約・設定・課金経路を確認してください。認証失敗や利用枠不足を、別の認証・モデル・providerへ自動切替しません。

ClaudeのSDK transcriptはWithMateの会話履歴とは別にClaude側へ保存されます。WithMateはそれを管理・削除しません。

### HTML

HTMLはアプリ権限から隔離して実行しますが、外部への通信を行う場合があります。利用条件・制約は[HTML Preview Isolation](docs/design/electron-window-runtime.md#html-preview-isolation)を参照してください。

## ソースから起動する

Node.jsとnpmが必要です。依存関係をインストールします。

```bash
npm install
```

最初のターミナルでVite rendererを起動します。

```bash
npm run dev
```

Viteが`http://localhost:4173`で起動したら、別のターミナルでElectronを起動します。

```bash
npm run electron:dev
```

PDF readerの変更には専用buildが必要です。[開発時の更新方法](docs/design/window-architecture.md#pdf-readerの隔離境界)を参照してください。

## 開発と検証

Windowsで作業branchのsmoke・目視確認を行う場合は、インストール版とデータを分離する[visual check手順](docs/runbooks/development-workflow.md#分離したvisual-check)を使用してください。testの絞り込み、shard、PowerShellの引数指定などは[Development Workflowの検証手順](docs/runbooks/development-workflow.md#検証)を参照してください。

## 配布物をbuildする

macOS向けの実buildにはmacOS環境またはmacOS CI runnerが必要です。packagingの詳細は[Distribution Packaging](docs/design/distribution-packaging.md)を参照してください。

## Repository構成

- `src/`: React renderer、UI state
- `src-shared/`: Main、preload、renderer、CLIで共有する契約・正規化・定数
- `src-electron/`: Electron main、preload、IPC、永続化、provider連携
- `src-cli/`: 配布物に含めるGlossary／Session CLIの入力ソース
- `scripts/`: build、生成、migration、検証用script
- `tests/`: Node test runner用test
- `docs/`: 機能ガイド、現行設計、運用手順、ADR、リリースノート
- `build/`: icon、installer、CLIなどのpackaging入力

## 開発への参加

開発用lintにはNode.js 22.18.0以降の22系、または24.11.0以降が必要です。毎回のコミット前に検査するには、[Git hookの有効化](docs/runbooks/development-workflow.md#git-hookの有効化)を参照してください。依存関係のインストールでは既存hookを変更しません。

コード変更・検証・Git操作は[Development Workflow](docs/runbooks/development-workflow.md)に従ってください。課題・不具合・レビュー残件・作業計画はGitHub Issue／PR、対応予定はGitHub Milestoneで管理します。[課題の対応予定と完了運用](docs/runbooks/development-workflow.md#課題の対応予定とmilestone)を参照してください。

## ドキュメント

- [Feature Guides](docs/features/README.md): 利用者向けの機能別ガイド
- [Documentation Map](docs/design/documentation-map.md): 現行設計・運用文書の一覧と保存規則
- [ADR](docs/adr/): 設計判断の背景、代替案、採否と適用状態
- [Release Notes](docs/releases/README.md): versionごとの変更と利用者への影響

## ライセンスと利用上の注意

WithMateのソースコードは[ISC License](LICENSE)で提供します。

本ソフトウェアは現状有姿で提供されます。機能、セキュリティ、機密性、可用性、特定目的への適合性、および本ソフトウェアに含まれるか本ソフトウェアが生成または保存する内容の完全性や正確性を保証しません。

導入前に、ソースコード、設定、依存関係、同梱物、および接続先サービスを自身で確認してください。本ソフトウェアの利用、改変、配布、外部サービスへの接続、およびデータの取り扱いは、利用者自身の判断と責任で行ってください。

この節は利用上の注意をまとめたものです。ライセンス条件は[LICENSE](LICENSE)を参照してください。
