# Desktop UI

UIの設計・変更・レビューでは[UI Design Guidelines](ui-design-guidelines.md)を参照してください。

## Auxiliary Session (Issue #710)

MainとAuxiliaryの末尾へ個別に移動したい場合は、Settingsの `Keyboard Shortcuts` で `Scroll Main To Bottom` と `Scroll Auxiliary To Bottom` にキーを割り当てます。既存の割当と重ならないよう、これらには初めからキーを割り当てていません。

## Windows Session Notifications

通知から承認を直接操作することはできません。Windowが閉じていても、承認通知またはHomeのMonitorにある `Attention` から会話を開いて要求を確認できます。

## Question Forms

Providerの質問には会話に出るフォームで回答します。通常のチャット送信はフォームの回答になりません。フォームを閉じても実行は止まりません。再起動すると未送信の回答は戻りません。

自由回答の添付も[Session Files](session-local-files.md#composerと保存)と同じ手順です。添付した参照をエージェントが読めるかは、権限と機能によります。

## UI Implementation Boundary

- 画面のファイルは表示入口ではなく責務ごとのdomainに置きます。Homeはdashboardと管理ハブを持ち、Character catalogとEditorはCharacterのdomainで扱います。
- 新しい会話機能のために別のchat layoutを作らず、既存Session UIにmodeを追加します。Provider固有の処理はadapterへ分離します。

## Home Window

- Home左端のナビゲーションから `Monitor` や `Schedules` などの一覧を切り替えます。
- 一覧の絞り込みを解除するには `Clear Search` を使います。
- `New Session` のWorkspaceは、既存フォルダーを使う `Browse` と新しい管理フォルダーを使う `Session Folder` から選べます。入力途中の意図しない閉鎖を避けるため、閉じるときは `Cancel` を使います。
- ダイアログを閉じた後も、Home の下部から復旧できます。作成されたか分からないときは再試行の前に `Recent Sessions` を確認し、作成済みでウィンドウを開けなかったときは `Open Session` で既存の Session を開きます。

### Monitor

履歴から作業を探して開くときはRecent Sessionsを、実行や対応待ちを追うときはMonitorを使います。Windowが閉じていてもMonitorから対象を開けます。実行中にWindowを閉じたりMonitorで `Close` を選んだりしても、Sessionは実行終了後も監視一覧に残ります。待機中に閉じると一覧から外れます。子孫Windowをまとめて閉じる場合は、Mainのメニューで `Close Descendant Windows` を選びます。

## Character Editor Window

`Preview` で編集中の定義を送信せずに確認できます。修復や改善を頼む手順は[Character Authoring And Improvement](character-authoring-growth.md#product-flow)を参照してください。

## Session Window

### 会話の検索と移動

Findで `Source Match` と出た結果の原文はSourceに切り替えて確認します。印を付けた発言は `Messages` の `Bookmark` から探し、結果の行を選ぶかEnterを押して本文に移動します。読み返したあと最新の発言へ戻るときは `Jump to latest` を使います。

### Terminal

Workspaceの `Terminal` で内蔵端末を、`Open External Terminal` で外部端末を開きます。端末入力からタブに戻るには `Ctrl+Shift+Tab` を使います。文字を選択していない `Ctrl+C` はシェルへの入力です。明示的にコピーや貼り付けをするには `Ctrl+Shift+C/V` を使います。端末のWebリンクをブラウザーで開くには `Ctrl+左クリック` を使います。

ローカルシェルはアプリのOS権限で動きます。Workspaceは開始ディレクトリであってアクセス制限ではなく、ProviderのApprovalやSandboxとは別です。入力待ちの判定は、独立プロセスが動いていないことまで保証しません。[Windowを閉じたときの扱い](session-run-lifecycle.md#session-window-close)も確認してください。

### File Explorer

- 外部の編集内容や読めなかった一覧を取り直すには `Refresh` を使います。Pinを付けた対象だけを見るには `Pinned Only` を使います。通常のツリーに戻るには、同じ設定を解除します。
- ファイルを中央で開くにはクリックし、別Windowで開くには `Ctrl+クリック` または `Cmd+クリック` を使います。変更やcommit時点の比較は[Git履歴とcommit preview](../features/git-history-and-commit-preview.md)を参照してください。
- PDFの文を引用するときは本文を選んで `Quote` を使い、元ファイルを渡すときは `Copy File` を使います。PDF画像にOCRはかかりません。署名の外観は電子署名の検証結果ではありません。パスワード入力を取り消したあとで読み直すには `Reload` を使います。
- HTMLは外部通信を行う場合があります。原文を検索するときはSourceへ切り替えます。[HTML Preview Isolation](electron-window-runtime.md#html-preview-isolation)を参照してください。
- 画像や図は `Ctrl+wheel` で拡大・縮小し、`Ctrl+左ドラッグ` で表示位置を動かせます。元のファイルと画像自体のコピーは[WindowsのCopy File](../features/windows-file-object-copy.md)を参照してください。

### Coordination

相談は `For You` から探し、起票元の会話へ戻るには `Open Origin` を選びます。確定した回答は `Save And Send Answer` で送ります。回答が受け付けられたこと、相手に届いたこと、相手が使ったことは別です。

### Composer

- 固定指示を変えるには、送信先を確認して `Instructions` を開きます。保存した内容は次のTurnから使われます。空にして保存すると解除できます。
- 表示できるファイルでも、エージェントへの添付が許可されているとは限りません。必要なフォルダーは `Add Directory` か `Add Directory By Path` から指定します。登録を外してもファイルは削除されません。
- 失敗が確定した入力は、その入力の `Resend Failed Turn` で再送します。内容を変える場合は `Edit and Resend` を使います。
- 送信の受付結果が不明な場合は新規送信せず、`Check Receipt` か `Retry Original Turn` で同じ要求を確認・再試行します。

### Queued Message Edit

予約の内容を変えるときは、その予約の編集を開きます。通常Composerの下書きを置き換える操作ではありません。

### Main Conversation Switcher

保存発言を読み返すには対象の会話枠を選びます。`ALL` はこのMainの会話をまとめて閲覧する枠です。閲覧枠の選択だけでは[送信先やProviderの会話](session-history.md#main列の初期枠子session枠)は変わりません。

### Turn Input Details

保存された実行設定は応答のDetailsで確認できます。送信時に記録された設定がProviderで実際に適用されたとは限りません。配送が分からないときは送信側の `Delivery Details` を確認します。
