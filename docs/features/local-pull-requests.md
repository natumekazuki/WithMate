# ローカル Pull Requests

Pull Requestsウィンドウでは全リポジトリの保存済みPRを表示できます。左一覧ではタイトル・PR IDの検索と、リポジトリ・状態の絞り込みを組み合わせられます。開き直したときは既存のウィンドウを再表示し、通知やHomeでPRを指定した場合はそのPRを開きます。GitHubへのpush、PR作成、レビュー投稿は行いません。

Homeの **Pull Requests** では、リポジトリごとに **Open**、**Merged**、**Closed** の総件数を確認できます。リポジトリを選ぶとPR一覧が開き、初期表示の **Open** を **Merged**、**Closed**、**All** に切り替えられます。行を選ぶとそのPRが開き、戻る操作でリポジトリ一覧へ戻れます。**Open Pull Requests** のアイコンからは、まだPRがないときも全体一覧と作成画面へ進めます。元のSessionを開く必要はありません。

Windowsでは **Session Turn Notification** がオンのとき、作成または新しい版の保存が成功すると一度通知します。クリックすると対象PRが開きます。再取得、コメント、下書きでは通知しません。

## 提出とレビュー

1. **New Pull Request** で対象のローカルGitリポジトリの絶対パスを入力し、**Load Branches** でブランチを取得します。merge先と変更元のcommitを選びます。未コミットのファイルは提出されず、自動commitやstashも行いません。

   説明に選択・貼り付けで添付した画像は、PRの添付置き場に保存され、**Preview** と保存後の **Overview** に表示されます。保存済みの説明やコメントでは、Markdownに記載したローカル画像の絶対パスからも表示できます。

2. **Changes** で提出版とファイルを選びます。**Full Diff** は提出時のmerge base、**Since Previous** は前回の提出commitとの差分です。比較範囲を変えずに **Unified** と **Split** を切り替えられます。PR一覧とファイル一覧は個別に幅を調整・開閉でき、ファイル一覧を閉じても選択ファイルは変わりません。
3. **Overview** の **Comment** でPR全体に、**Changes** でファイルまたは実在する行にコメントできます。行番号で対象を選び、Shiftで同じ側の連続範囲に広げてから **Comment on Line(s)** を押します。行番号のダブルクリックでも入力を始められます。入力用の別Windowを開いた後も元の差分を閲覧でき、投稿先のPR・版・位置は入力開始時のままです。
4. **Post Comment** または **Post Reply** でPR内に公開します。PR全体・ファイル・行の新規コメントは **Save Draft** で保存できます。下書きは開き直して投稿するか、**Draft Actions → Publish** で公開できます。投稿結果が不明なときは **Retry Post** で同じ投稿を確認できます。過去のコメントと、記録済みの宛先へのリンクは引き続き閲覧できます。
5. 修正後は同じPRに新しいcommitを提出します。merge先が進んだ場合も、新しい比較対象で提出し直してからレビュー・承認します。再提出の画面では、概要と証跡を **Description** にまとめて更新できます。本文だけ変える場合は **Overview** の **Edit Description** を使います。提出版や承認は変わりません。

PRの作成者とコメント・返信の投稿者には、キャラクターのアイコンとSession名が表示されます。Session名を押すと、元のMainまたはAuxiliaryの会話を開けます。GUIで自分が作成・投稿したものは **You** と表示されます。

## 承認とmerge

**Approve** を押すと、PR名、提出版、リポジトリ名、提出元とmerge先ブランチをアプリ内の確認画面に表示します。そこで **Approve** を選んだときだけ、表示した版の提出commitとmerge先commitの組を承認します。**Cancel** または **Esc** で閉じても承認は変わりません。承認を取り消したとき、新しい版を提出したとき、merge先が進んだときは、以前の承認ではmergeできません。Homeから開いても通知から開いても、選んだPRの保存先リポジトリを操作します。

承認後の **Merge** は、GUI・MCP・CLIのどの入口からも同じ判定を通ります。merge先をcheckoutしているworktreeで、ブランチとcommitを再確認し、提出commitを指定して通常のGit mergeを実行します。merge先がどのworktreeにもcheckoutされていない場合は、Gitでcheckoutしてから同じPRで再実行してください。WithMateがブランチを切り替えることはありません。提出元の未コミット変更はmergeに含まれません。

Gitが対象ファイルに選ぶ外部merge driverやfilterは、WithMateのOS権限で実行されます。Gitが作業ツリーを確認する際にもfilterが実行されることがあるため、mergeが始まらずに拒否された場合でも、filterによる変更がないとは限りません。

merge先のworktreeに未コミットのtracked変更があれば開始しません。実行中は同じworktreeをほかの操作で編集したり、ブランチを切り替えたりしないでください。直前の確認とGitの実行は一体の操作ではありません。競合やGitの失敗で途中状態が残る場合は、対象worktreeをGitで確認してから再試行してください。WithMateは自動stash、強制reset、失敗時の自動巻き戻しを行いません。WithMate外で実行したGit操作に対しては承認を強制しません。

通常のGit mergeと同じく、追加されるファイルと同じ場所にあるignoredファイルは上書きされることがあります。残したいignoredファイルは、mergeの前に別の場所へ移してください。

## Agentの操作

既存のWithMate認証情報を使い、MCPの `session.pr_*` または同梱CLIの `withmate-session pr-*` を利用できます。CLIの `schema` で入力を確認できます。`pr_list` は既定で全repoを検索し、戻り値の `repositoryId` で絞り込めます。既存PRの閲覧・再提出・クローズ・コメント・マージでは、PR IDから保存済みのリポジトリを特定します。呼び出したSessionのWorkspaceを対象には使いません。GitでないWorkspaceや別cloneからでも、`pr_branches` と `pr_create` の `repositoryPath` で対象Git repoの絶対パスを指定できます。対象repoにSessionがなくても作成・閲覧できます。MCPとCLIでは、有効なWithMateの認証情報に紐付いたSessionを操作者として扱います。

Agentは提出・差分確認・コメントと返信・承認済みPRのmergeを行えます。承認や取消の代理操作はありません。WithMateで行った作業を統合するときは、PRを提出し、ユーザーのGUI承認を待ってからWithMate PR経由でmergeします。

`session.pr_submit` と `withmate-session pr-submit` は、`description` を指定すると新版と一緒に本文を置き換え、省略すると従来の本文を維持します。本文だけ更新する場合は `session.pr_update_description` または `withmate-session pr-update-description` に `prId`、`expectedVersion`、`description` を渡します。新しい本文には最新の概要と証跡を置き、議論はコメントに残します。

MCPの `session.pr_merge` とCLIの `withmate-session pr-merge` は、`prId` と期待する `version` だけを受け取ります。CLIの例: `withmate-session pr-merge --json '{"prId":"a2673e5d-de9e-4d1e-a290-2c3b84645d71","version":2}'`。WithMateは保存した版のコミットとGUI承認の組が一致することを確認し、現在のマージ先を再照合します。

`pr_comment` はPR内の投稿・返信だけを行います。`replyTo` は返信元のコメントを指定します。エージェントに対応を依頼するときは、対象Sessionの通常の送信でPR ID、版、対象コメントの参照を添えてください。
