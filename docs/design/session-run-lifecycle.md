# Session Run Lifecycle

## GUI Turn Queue

### Failed Turn Retry

失敗が確定した実行は、その応答の `Resend` から再試行します。追加入力や付随操作までは再実行しません。受付結果が不明なときは新規入力を送らず、同じ要求の受付を確認します。

### Queue Editing

送信前の予約と通常Composerの下書きは別に編集します。

## Bound Session API

コマンドの入力は `withmate-session schema` で確認してください。子Sessionの作業領域と実行条件は[Sessionの選定方針とWorktree配置](../features/session-operating-policies.md)に沿って、起動前に親が準備します。

### Coordinationの関連Turn配送

相談の受付、回答の取得、回答の利用、解決は別の状態です。回答が届いていても実行に使われたとは判断しません。返事がないことだけを理由に同じ相談を送り直さず、受付か相談記録を確認してください。

## Close Behavior

### Session Window Close

Session Windowを閉じてもAIの実行は止まりません。内蔵TerminalはWindowと一緒に終了するため、端末の作業が残っている場合は閉じる前に確認してください。Windowを閉じると未保存の入力が失われる場合があります。

### Session Run Cancel

AI実行を止めるには `Cancel` を使います。Windowを閉じる操作や、まだ始まっていない予約を取り消す操作とは別です。

## Quit Behavior

### App Quit

アプリ自体を終了すると実行を止めます。終了に必要な保存に失敗すると終了を中止します。強制終了では保存していない入力を失う場合があります。

## Persistence Expectations

強制終了後に前の実行が必ず再開するわけではありません。開き直したら、再送の前に会話履歴と受付を確認してください。
