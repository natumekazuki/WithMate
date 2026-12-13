# Provider Usage Telemetry

利用枠の現在値はアプリ全体、コンテキスト使用状況は会話ごとの観測です。成功した利用枠の観測だけをローカルDBに履歴として保存し、取得中・失敗・取得対象外を残量ゼロとして記録しません。同じ取得で確認できた契約プランは履歴に保存しますが、現在値の公開結果には混ぜません。

## Codex・Claude・OpenCode・Antigravityの取得と更新

通常Session MCPの`session.get_provider_quota`とbound CLIの`get-provider-quota`も同じcacheを読取専用で公開する。未取得の`null`、状態、最終成功日時、数値を保持し、この照会ではremote取得・選定方針の保存を行わない。操作と契約経路の判断境界は[Sessionの選定方針](../features/session-operating-policies.md)を参照する。

有効なCodex・Claude・OpenCode・Antigravityについて、設定の初期化後に非同期で1回、以後5分ごとに取得する。Homeの起動完了は取得を待たない。Main・Auxiliaryのturn終端では同providerの3秒後の取得を予約し、短時間の終端はまとめる。

未取得は`null`、取得中は`loading`、成功は`ready`、失敗は`error`、契約枠の適用外または取得未対応は`unsupported`とする。失敗時も最終成功値とその`updatedAt`を保持し、成功前の`updatedAt`は`null`にする。失敗直後のturn終端などでは再試行せず、当該取得開始から5分後以降に再試行する。取得不能を使用率0・残量100%・無制限へ変換しない。raw errorや認証情報はtelemetryへ載せない。

## 共通の残量表示

常時表示ではOpenCode Goを除くprovider名とRemaining labelを省く。詳細iconは先頭の固定幅領域に置き、割合と期間を折り返さない。残量部分の幅が足りない場合はその部分だけ横scrollでき、keyboardからも到達できる。操作欄全体が収まらない狭幅では既存操作の折り返しを許容する。

`src/provider-usage/`がcache購読、残率projection、一覧と詳細popupを所有する。使用率は`100 - usedPercentage`へ変換し、既存の`remainingPercentage`はそのまま使う。不正値は`—`とし、0／100／無制限を推測しない。Codexの標準bucketとClaudeの5時間・週間を通常表示し、追加bucket・モデル別枠は詳細に分離する。OpenCode Goは5時間・週間・月間、Antigravityはモデル群ごとの5時間枠を通常表示する。月間は固定日数へ置換せず`Monthly`とする。CopilotはAI credits系を優先し、premium系等の主snapshotを通常表示する。返却されない期間を追加せず、別枠の合算をしない。

- `CODEX_API_KEY`で利用する場合、ChatGPTの契約枠は適用されない。[公式RPC仕様](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt)を参照する。
- Claudeの契約枠の取得にはSDKの実験APIを使う。固定版を更新するときは取得条件を確認する。
- OpenCodeの契約枠の取得には公式CLIとclientの実験APIを使う。固定版を更新するときは取得条件を確認する。
- Antigravityの[公式`/usage`コマンド](https://antigravity.google/docs/cli/commands/usage/)のJSON応答は、agy 1.5.19で実測した。

Codex・Claude・OpenCode・Antigravityの実行中の部分通知はapp-wide cacheへ接続しない。workspaceごとに認証先が異なり得ることや、部分窓・単位を保証できないことから、独立取得のsnapshotを正本とする。通知のためだけの常駐processは作らない。

## OpenCodeの実行経路と契約枠

WithMateの`opencode`は実行経路を表し、`opencode-go/...`、`opencode/...`、`openai/...`等のnative接続先を含む。OpenCode GoはConsoleのworkspace・memberに紐づく契約サービスであり、OpenCode経由の全接続先の使用量・残量ではない。[公式Go仕様](https://opencode.ai/v2/docs/console/go/)が示すGoの利用枠と、他接続先の契約残量を合算・相互代用しない。Goの5時間・週間・月間の`percent`は各窓のallowance使用率、`resetsAt`はreset時刻であり、残率やtoken数ではない（[上流schema](https://github.com/anomalyco/opencode/blob/3ebcf9a32c7b28f658cfee80775448929361727a/packages/schema/src/usage-limits.ts)）。

## Copilotの取得と更新

Copilotの`Context`を開くと、残量とは別に会話のコンテキスト使用状況を確認できる。

Copilotの残量とその履歴に使うのは、取得または実行中の通知で確認した契約枠の測定値だけです。実行可否、参考残高、トークン使用量から契約枠の残量は推定しません。

## Codex・Claudeと境界

Claude SDKのAPI換算額は本人契約の実請求額ではない。

Main・Auxiliaryも同じ経路で解決される場合は補助処理も同じ契約枠を消費するが、設定ファイルだけにある`apiKeyHelper`や認証・接続先の環境変数に依存する場合は、認証失敗や異なる利用先・消費枠となり得る。同一の認証・課金経路を無条件に保証せず、WithMateから認証情報をコピーしたり、失敗時に別の認証へ切り替えたりしない。
