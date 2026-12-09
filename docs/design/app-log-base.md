# App Log Base

## Goal

WithMate のクラッシュやフリーズを調査するため、アプリ起動から終了までの重要イベントを追跡できるようにする。Main/Renderer の未捕捉例外、Renderer / child process の異常終了、IPC 失敗、ロード失敗も対象とし、JSONL とクラッシュダンプ保存先で確認する。

## Log Format

調査で特定のイベントを取り出すときは、JSONLを1行ずつ読みます。項目の定義は[App Log Types](../../src-shared/window/app-log-types.ts)を参照してください。

## Storage

Settingsから開けない場合は、`userData`の`logs`で`withmate.jsonl`を探してください。

## Event Policy

通常の `ipc.request` / `ipc.response`、画面ロード成功、API request / response は記録しない。量と機密情報漏えいリスクが高く、クラッシュ調査の価値に対してノイズが多いため。

## Storage Diagnostic Log Policy

異常終了では最後の集計区間が残っていないことがあります。集計が見つからないだけで、終了直前に処理がなかったとは判断しないでください。

## Provider Diagnostic Log Policy

provider 実行ログは、通常運用では turn 単位の summary を残す。例外として、Codexのscope内で専用分岐のない正常なnotificationは、UI投影要否の調査用に受信ごとに記録する。

## Privacy And Redaction

Codexの未対応通知を調べる診断ログには、会話やツール結果、パスなどが含まれることがあります。既知の秘匿対象以外は除去される保証がないため、共有前に内容を確認してください。

## User Access

Settingsの `Diagnostics` → `Application Logs` から `Open Logs` または `Open Crash Dumps` を選びます。
