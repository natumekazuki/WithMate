# ローカル Pull Requests

Homeの **Pull Requests** から、リポジトリごとのPRを確認できます。リポジトリを横断してタイトルやPR IDを探すときや、最初のPRを作るときは **Open Pull Requests** を使います。ここで扱うPRはWithMate内のもので、GitHubには投稿されません。

Windowsで提出の通知を受け取るには **Session Turn Notification** をオンにします。通知から対象PRを開けます。

## 提出とレビュー

1. **New Pull Request** で対象のローカルGitリポジトリの絶対パスを入力し、**Load Branches** でブランチを取得します。merge先と変更元のcommitを選びます。未コミットのファイルは提出されず、自動commitやstashも行いません。

   **Description** に画像を載せるには **Attach Files** で選ぶか、編集欄に貼り付けます。提出前に **Preview** で表示を確認できます。

2. **Changes** で差分を確認します。PR全体を見直すときは **Full Diff**、前回の提出から変わったところだけを見るときは **Since Previous** を使います。
3. **Overview** の **Comment** でPR全体に、**Changes** でファイルまたは実在する行にコメントできます。行番号で対象を選び、Shiftで同じ側の連続範囲に広げてから **Comment on Line(s)** を押します。行番号のダブルクリックでも入力を始められます。入力用の別Windowを開いた後も元の差分を閲覧でき、投稿先のPR・版・位置は入力開始時のままです。
4. **Post Comment** または **Post Reply** でPR内に公開します。PR全体・ファイル・行の新規コメントは **Save Draft** で保存できます。下書きは開き直して投稿するか、**Draft Actions → Publish** で公開できます。投稿結果が不明なときは **Retry Post** で同じ投稿を確認できます。過去のコメントと、記録済みの宛先へのリンクは引き続き閲覧できます。
5. 修正後は同じPRに新しいcommitを提出します。概要と証跡は最新のものを **Description** にまとめ、議論はコメントに残します。本文だけ直すときは、再提出せずに **Overview** の **Edit Description** を使います。

投稿元で経緯を確認するには、投稿者のSession名から会話を開きます。

## 承認とmerge

mergeを実行すると、Gitが対象ファイルに選んだ外部merge driverやfilterはWithMateのOS権限で動作します。mergeが始まらずに拒否された場合でも、実行前の確認でfilterによる変更が起きていることがあります。

mergeの実行中は、対象worktreeで並行して編集やブランチの切り替えをしないでください。直前の確認とGitの実行は一体の操作ではありません。競合などで途中状態が残った場合は、対象worktreeをGitで確認してから再試行してください。WithMate外で実行したGit操作に対しては承認を強制しません。

通常のGit mergeと同じく、追加されるファイルと同じ場所にあるignoredファイルは上書きされることがあります。残したいignoredファイルは、mergeの前に別の場所へ移してください。

## Agentの操作

Agentが統合を依頼する場合は、PRを提出し、ユーザーのGUI承認後に同じPRからmergeします。CLIの入力は `withmate-session schema` で確認できます。

呼び出し元のWorkspaceとは別のリポジトリを対象にする場合は、`pr_branches` と `pr_create` の `repositoryPath` に対象リポジトリの絶対パスを指定します。

本文に画像を載せるときは、レビュアーが参照できる場所へ画像を置き、絶対パスをMarkdown画像リンクに使ってください。対応を依頼するときは、PR ID、版、対象コメントの参照を添えて、相手のSessionへ通常送信してください。
