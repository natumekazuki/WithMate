# Documentation Map

現在の利用・開発・保守に必要な文書と、設計判断・リリースの履歴への入口です。現行の手順や制約を調べるために過去のADRをたどる必要がない構成にします。

## 文書の保存区分

- 一般文書は、対象branchの現行実装・設定・呼び出し経路について正しく、現在の利用・開発・保守に必要な情報だけを残します。現在有効な開発規則、互換性・データ保護契約、サポート中の移行・復旧手順は維持します。旧仕様、未実装の構想、作業計画・記録は、新しさ・進行中・採用済み・参照の有無を理由に保存しません。
- 設計・作業文書の履歴保持を認める例外はADRです。背景、代替案、採否、結果、置換関係を保持でき、古いことや現行実装との違いだけを理由に削除・上書きしません。決定の記録と現在の適用状態は区別します。
- リリースノートと索引は、ADRとは別枠でrepository内に恒久保存します。公開済みノートの当時の記載を現在の仕様へ書き換えません。

それ以外の情報は、次の場所で扱います。

- 過去情報: Git履歴
- 課題・不具合・review残件・作業計画: GitHub Issue／PR
- 一時的な棚卸し・検証記録: SessionFolder等のrepository外

追跡が必要な未解決事項だけを対応するIssue／PRへ集約します。対応先がなければ、追跡先未確定として依頼元へ報告します。不要な一般文書をArchive、移転案内、完了サマリーとして残したり、ADR・リリースノートへ詰め替えたりしません。

仕様・実装を変更する時は、次の3つを同じ論理変更で行います。

- 対応する一般文書の現行化
- 不要になった情報の削除
- 必要なADRの適用状態・置換関係の更新

元の作業文書や旧正本は削除します。ADR・リリースノートに必要な当時の資料・画像への参照は、実在する適切な版へ固定します。参照されているだけの一般文書や専用assetsは残しません。リリースノート固有の規則は[保存と参照](../releases/README.md#保存と参照)を参照してください。

## 現在の利用・運用

| 文書                                                              | 内容                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------- |
| [README](../../README.md)                                         | 製品概要、主要機能、起動・検証・buildの基本手順と文書への入口 |
| [Feature Guides](../features/README.md)                           | 利用者向けの機能別ガイド                                      |
| [Repository Glossary Runbook](../runbooks/repository-glossary.md) | 用語集の運用・診断                                            |

## 設計・実装の入口

### 製品・Window・UI

| 文書                                                  | 内容                                                  |
| ----------------------------------------------------- | ----------------------------------------------------- |
| [Product Direction](product-direction.md)             | 製品の目的と判断基準                                  |
| [UI Design Guidelines](ui-design-guidelines.md)       | 画面横断のデザイン原則と共通パターン                  |
| [Window Architecture](window-architecture.md)         | PDF Readerの再buildとHome rendererの設計方針          |
| [Desktop UI](desktop-ui.md)                           | Session画面の操作とUI設計上の注意                     |
| [Settings UI](settings-ui.md)                         | 独立したSettings Windowの設計と操作                   |
| [Electron Window Runtime](electron-window-runtime.md) | HTML Previewの権限、アプリの再表示、preloadの隔離方針 |
| [Message Rich Text](message-rich-text.md)             | リンク、画像、添付プレビューの利用上の注意            |

### Session・provider

| 文書                                                    | 内容                                                  |
| ------------------------------------------------------- | ----------------------------------------------------- |
| [Session Run Lifecycle](session-run-lifecycle.md)       | 予約・再送・取消と、Windowやアプリを閉じるときの注意  |
| [Auxiliary Session](auxiliary-session.md)               | 会話を開く・送信先を切り替える手順と終了時の下書き    |
| [Electron Session Store](electron-session-store.md)     | 実行設定の復元用保存を待たない理由                    |
| [Session History](session-history.md)                   | 保存済み会話の取得手順と返信先の指定                  |
| [Provider Adapter](provider-adapter.md)                 | 認証・会話の移行、承認や隔離の制約                    |
| [Provider Usage Telemetry](provider-usage-telemetry.md) | usage、quota、context情報                             |
| [Prompt Composition](prompt-composition.md)             | Characterの表現と成果物の区別、会話枠と返信元の調べ方 |

### Character・永続化

| 文書                                                                 | 内容                                          |
| -------------------------------------------------------------------- | --------------------------------------------- |
| [Character Storage](character-storage.md)                            | DB互換性と再作成時に削除されるCharacterデータ |
| [Character Authoring And Improvement](character-authoring-growth.md) | 通常Sessionを使うCharacter作成・改善          |
| [Database Schema](database-schema.md)                                | 起動時の移行とデータ保護                      |
| [Session Local Files](session-local-files.md)                        | 専用Workspace、添付、削除前のファイル退避     |

### 開発・検証・配布

| 文書                                                        | 内容                                                               |
| ----------------------------------------------------------- | ------------------------------------------------------------------ |
| [Agent Guide](../../AGENTS.md)                              | 作業内容に応じた参照先と、課題管理・互換性の入口                   |
| [Development Workflow](../runbooks/development-workflow.md) | 回答・実装境界・検証手順・課題とMilestoneの完了運用・Git操作の規則 |
| [App Log Base](app-log-base.md)                             | クラッシュ・フリーズ調査用の診断ログとcrash dump                   |
| [Distribution Packaging](distribution-packaging.md)         | macOSでのCLI起動、署名方針、配布物の確認手順                       |

## 設計判断とリリースの履歴

| 文書                                   | 役割                                                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [ADR](../adr/)                         | 設計判断の背景、代替案、採否、結果、置換関係。各ADRの適用状態を確認し、判断の採用と実装済みの状態を区別する |
| [Release Notes](../releases/README.md) | versionごとの変更内容と利用者への影響を恒久保存する                                                         |
