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

PRの作成者とコメント・返信の投稿者には、キャラクターのアイコンとSession名が表示されます。Session名を押すと、元のMainまたはAuxiliaryの会話を開けます。GUIで自分が作成・投稿したものは **You** と表示されます。

## CI

リポジトリに `.withmate/ci.yml` を置いて、検証したいコミットを提出します。

```yaml
version: 1
commands:
  - npm ci
  - npm test
```

**CI** タブで信頼できるリポジトリだけ **Run CI with Your OS Permissions** をオンにします。この許可はそのリポジトリの今後の提出版にも適用されます。CIはWithMateを起動したOSユーザーとして動き、Providerのサンドボックスには入りません。許可を解除すると新しい実行を止められます。実行中の処理には **Stop** を使います。

コマンドは提出したheadの専用Git worktreeを起点に、WindowsではCMD、macOSとLinuxではshで非対話実行されます。実行全体の制限時間は既定で10分です。変更する場合は定義に `timeoutSeconds` を指定します。結果は提出版ごとに **Run History** で確認でき、merge後の結果やGUIでのmerge承認の代わりにはなりません。

AgentからはMCPの `session.pr_ci_status`、`session.pr_ci_run`、`session.pr_ci_cancel`、`session.pr_ci_log`、または同梱CLIの `withmate-session pr-ci-*` を使えます。Agentは実行許可を変更できません。

## 承認とmerge

mergeを実行すると、Gitが対象ファイルに選んだ外部merge driverやfilterはWithMateのOS権限で動作します。mergeが始まらずに拒否された場合でも、実行前の確認でfilterによる変更が起きていることがあります。

mergeの実行中は、対象worktreeで並行して編集やブランチの切り替えをしないでください。直前の確認とGitの実行は一体の操作ではありません。競合などで途中状態が残った場合は、対象worktreeをGitで確認してから再試行してください。WithMate外で実行したGit操作に対しては承認を強制しません。

通常のGit mergeと同じく、追加されるファイルと同じ場所にあるignoredファイルは上書きされることがあります。残したいignoredファイルは、mergeの前に別の場所へ移してください。

## Agentの操作

既存のWithMate認証情報を使い、MCPの `session.pr_*` または同梱CLIの `withmate-session pr-*` を利用できます。CLIの `schema` で入力を確認できます。`pr_list` は既定で全repoを検索し、戻り値の `repositoryId` で絞り込めます。既存PRの閲覧・再提出・クローズ・コメント・マージでは、PR IDから保存済みのリポジトリを特定します。呼び出したSessionのWorkspaceを対象には使いません。GitでないWorkspaceや別cloneからでも、`pr_branches` と `pr_create` の `repositoryPath` で対象Git repoの絶対パスを指定できます。対象repoにSessionがなくても作成・閲覧できます。MCPとCLIでは、有効なWithMateの認証情報に紐付いたSessionを操作者として扱います。

Agentは提出・差分確認・コメントと返信を行えます。WithMateで行った作業を統合するときは、PRを提出し、ユーザーのGUI承認を待ってからWithMate PR経由でmergeします。

新版と一緒に本文を直す場合は `session.pr_submit` または `withmate-session pr-submit` を使います。本文だけ直す場合は `session.pr_update_description` または `withmate-session pr-update-description` を使います。画像はレビュアーが参照できる場所に置き、その絶対パスを本文のMarkdown画像リンクに使います。

`pr_comment` はPR内の投稿・返信だけを行います。`replyTo` は返信元のコメントを指定します。エージェントに対応を依頼するときは、対象Sessionの通常の送信でPR ID、版、対象コメントの参照を添えてください。
