# Database Schema

## Local Pull Requests

データベースを再作成する全対象ResetではローカルPRの記録も消えます。Gitオブジェクトを同時に削除する操作ではありません。

## 起動時の移行とデータ保護

起動時は`withmate.sqlite`だけを使い、存在しない場合は新規作成します。旧DBは読み込まず、旧DBに保存されたSession履歴は表示されません。
