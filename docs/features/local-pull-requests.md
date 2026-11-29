# ローカル Pull Requests

Session Windowの **Pull Requests** では、GitでないWorkspaceからも全リポジトリの保存済みPRを表示できます。**Repository** で対象を絞り込みます。各PRはリポジトリ、提出版、投稿済みコメント、差分を表示します。リポジトリは検索条件であり、作成・閲覧の認可には用いません。GitHubへのpush、PR作成、レビュー投稿は行いません。

Homeの **Pull Requests** では、リポジトリごとに **Open**、**Merged**、**Closed** の総件数を確認できます。リポジトリを選ぶとPR一覧が開き、初期表示の **Open** を **Merged**、**Closed**、**All** に切り替えられます。行を選ぶとそのPRが開き、戻る操作でリポジトリ一覧へ戻れます。**Open Pull Requests** のアイコンからは、まだPRがないときも全体一覧と作成画面へ進めます。元のSessionを開く必要はありません。

Windowsでは **Session Turn Notification** がオンのとき、作成または新しい版の保存が成功すると一度通知します。クリックすると対象PRが開きます。再取得、コメント、下書き、Checksの更新では通知しません。

## 提出とレビュー

1. **New Pull Request** で対象のローカルGitリポジトリの絶対パスを入力し、**Load Branches** でブランチを取得します。merge先と変更元のcommitを選びます。現在のWorkspaceがGitなら、パスを空欄にしてそのリポジトリを使うこともできます。未コミットのファイルは提出されず、自動commitやstashも行いません。

   説明に選択・貼り付けで添付した画像は、PRの添付置き場に保存され、**Preview** と保存後の **Overview** に表示されます。Sessionのない画面では、以前の説明に直接書かれた添付置き場以外のローカル画像パスは読み込みません。

2. **Changes** で提出版とファイルを選びます。**Full Diff** は提出時のmerge base、**Since Previous** は前回の提出commitとの差分です。比較範囲を変えずに **Unified** と **Split** を切り替えられます。PR一覧とファイル一覧は個別に幅を調整・開閉でき、ファイル一覧を閉じても選択ファイルは変わりません。
3. **Overview** の **Comment** でPR全体に、**Changes** でファイルまたは実在する行にコメントできます。行番号で対象を選び、Shiftで同じ側の連続範囲に広げてから **Comment on Line(s)** を押します。行番号のダブルクリックでも入力を始められます。入力用の別Windowを開いた後も元の差分を閲覧でき、投稿先のPR・版・位置は入力開始時のままです。
4. 同じリポジトリの宛先Sessionを選び、**Post Comment** で公開と通常の会話への送信を行います。PR全体・ファイル・行の新規コメントは **Save Draft** で保存できます。下書きを開き直して宛先付きで投稿するか、**Draft Actions → Publish** で宛先なしで公開します。下書きの保存・宛先なしでの公開や、旧コメントの閲覧は配送しません。送るのは本文、PRのIDと版、対象箇所です。宛先Windowは投稿時には開かず、投稿済みコメントの宛先名から開けます。保存前に宛先が拒否された場合は、本文を残して選び直せます。保存済みまたは結果不明の場合、**Retry Post** は元の投稿と配送を同じ要求で確認・再試行します。AgentからSessionに送るには、後述の方法で宛先を明示します。
5. 修正後は同じPRに新しいcommitを提出します。merge先が進んだ場合も、新しい比較対象で提出し直してからレビュー・承認します。

## Checks

CI定義は、選択した提出commitに含まれる `.withmate/ci.yml` を自動検出します。作業ツリーで編集中のファイルや、アプリ側の別定義は使用しません。

```yaml
version: 1
commands:
  - node --version
  - node --run typecheck
```

`commands` はリポジトリのルートで順に実行します。Windowsは `cmd.exe`、macOSとLinuxは `/bin/sh` です。サンプルの `typecheck` は、対象リポジトリに同名のpackage scriptと検証に必要な依存関係がある場合の例です。

**Checks** では、別リポジトリやSessionのない画面でも、提出版ごとの定義、実行状態、結果、ログを確認できます。開くだけでは開始・取消・再実行は行いません。これらの操作には従来どおり対象リポジトリのSessionが必要です。コマンドはWithMateのOS権限で実行し、提出commitの独立したcheckoutはProviderのsandboxではありません。以前の提出版の成功はその版の履歴です。

Windowsでは、アプリのデータ保存先が深くてもGitがcheckoutを準備できるよう、作業にはOSの一時フォルダーを使います。実行履歴とログの保存先は変わりません。

## 承認とmerge

**Approve** は、表示した提出commitとmerge先commitの組をGUIで承認します。承認を取り消したとき、新しい版を提出したとき、merge先が進んだときは、以前の承認ではmergeできません。CI結果は判断材料ですが、CIの成功は強制条件ではありません。

承認後の **Merge** は、GUI・MCP・CLIのどの入口からも同じ判定を通ります。merge先をcheckoutしているworktreeで、ブランチとcommitを再確認し、提出commitを指定して通常のGit mergeを実行します。merge先がどのworktreeにもcheckoutされていない場合は、Gitでcheckoutしてから同じPRで再実行してください。WithMateがブランチを切り替えることはありません。提出元の未コミット変更はmergeに含まれません。

Gitが対象ファイルに選ぶ外部merge driverやfilterは、WithMateのOS権限で実行されます。Gitが作業ツリーを確認する際にもfilterが実行されることがあるため、mergeが始まらずに拒否された場合でも、filterによる変更がないとは限りません。

merge先のworktreeに未コミットのtracked変更があれば開始しません。実行中は同じworktreeをほかの操作で編集したり、ブランチを切り替えたりしないでください。直前の確認とGitの実行は一体の操作ではありません。競合やGitの失敗で途中状態が残る場合は、対象worktreeをGitで確認してから再試行してください。WithMateは自動stash、強制reset、失敗時の自動巻き戻しを行いません。WithMate外で実行したGit操作に対しては承認を強制しません。

通常のGit mergeと同じく、追加されるファイルと同じ場所にあるignoredファイルは上書きされることがあります。残したいignoredファイルは、mergeの前に別の場所へ移してください。

## Agentの操作

既存のWithMate認証情報を使い、MCPの `session.pr_*` または同梱CLIの `withmate-session pr-*` を利用できます。CLIの `schema` で入力を確認できます。`pr_list` は既定で全repoを検索し、戻り値の `repositoryId` で絞り込めます。`pr_get` と `pr_diff` はPR IDを使い、結果に対象repoの識別子を返します。`pr_ci_validate`・`pr_ci_list`・`pr_ci_log` もPR IDと提出版で読み取れます。GitでないWorkspaceや別cloneからでも、`pr_branches` と `pr_create` の `repositoryPath` で対象Git repoの絶対パスを指定できます。対象repoにSessionがなくても作成・閲覧できます。認証と来歴は従来どおりで、Sessionへの配送、既存PRの変更、CIの実行・取消・再実行、GUI承認とmergeの権限は広がりません。

Agentは提出・差分確認・コメントと返信・Checks・承認済みPRのmergeを行えます。承認や取消の代理操作はありません。WithMateで行った作業を統合するときは、PRを提出し、ユーザーのGUI承認を待ってからWithMate PR経由でmergeします。

`pr_comment` の `replyTo` は返信元のコメントを指定するだけです。宛先を省略した新規返信はユーザー宛てと表示し、旧履歴は書き換えません。宛先なしの投稿や `recipient: {kind: "user"}` はPR内に残ります。Session宛ての場合は `recipient: {kind: "session", target, model?, reasoningEffort?}` を明示します。同じPRリポジトリにある、通常のSession送信で許される正確な世代の直接親子だけに、Agent由来の入力として届きます。親から子には `model` と `reasoningEffort` が必要です。宛先を指定する投稿では `requestId` を付け、失敗や応答喪失での再試行には同じ要求を使います。PRのコメントでは発言者と明示した宛先を区別して表示し、返信や受信だけでは送り返しません。
