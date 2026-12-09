# Git履歴とcommit preview

## Historyタブ

`History`タブでcommitを選ぶと、変更ファイルと差分を確認できます。ログなどの別の記録と時刻を照合するときは、一覧の経過時間ではなくcommit詳細の作成日時を参照してください。

詳細の取得に失敗したら、エラーアイコンで理由を開き、必要に応じて `Retry Commit Detail` を使います。Diffの取得に失敗した場合は、理由を確認してから失敗したDiff操作をやり直します。

## Compare

Historyのツールバーまたはcommitの項目から `Compare` を開きます。指定した2点の差を見るには `Direct comparison`、分岐してから比較先に入った変更を見るには `Branch changes` を選びます。refの更新後に最新の差分を見たいときは、`Compare` をやり直してください。

## commit時点のFile Preview

差分で確認している版のファイルを開くには、`Open Preview` を使います。

## 関連文書

- [Desktop UI](../design/desktop-ui.md)
- [ADR 034: File Preview Window Navigation](../adr/034-file-preview-window-navigation.md)
