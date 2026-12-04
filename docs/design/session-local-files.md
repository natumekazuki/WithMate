# Session Local Files

WithMateはSessionごとにrepository外のmanaged directory `session-files/{sessionId}/`を用意する。provider内部のsession stateやlog directoryとは分け、画像やfileをcomposerへ添付するときの保存先とする。`sessionId`は安全なpath segmentへ正規化し、directory traversalを許さない。

Main Sessionの新規作成では、`New Session`のworkspace選択やCharacter authoringにかかわらず、新しいSession IDのdirectoryを排他的に作成してからSessionを保存する。既存の同名directoryやSession recordを上書き・再利用しない。directoryの準備はprovider operation coordinator外で行い、保存時にstorage identityと起動設定を再検証する。

`New Session`で`Session Folder`を選んだ場合は、作成したdirectoryをSessionのworkspaceとする。未作成の既存Sessionでは、turnでproviderへpathを渡す前にdirectoryを作成する。

## Access Contract

### Crew Folder

通常Mainは保存済みの`rootSessionId`（Standaloneは自身）から、Auxiliaryは所属Mainから同じCrew起点を解決し、追加のmanaged directory `crew-files/{rootSessionId}/`を共有する。Workspaceと既存SessionFolderは維持し、paste・添付コピー先を変更しない。Crew Folderは共通資料・成果物・引き継ぎ用であり、置かれただけのファイルを特定Turnの公開artifactとは扱わない。

入力準備時に自Crewのdirectoryを確保し、composer preview、Queue、追加指示、Provider入力の許可rootへ接続する。Folder ContextとSession APIの参照、Filesの`Crew Folder` rootは同じpathを使う。Codex・Copilot・Claude・OpenCodeの追加directory設定を利用し、各実行のApproval／Sandboxは変更しない。全Crewの公開情報読取とfilesystemの許可は別であり、別Crewのfolderを自動接続しない。

Crew FolderはWindowやTurnの終了では削除しない。個別のCrew削除では所有リソースとして扱い、Workspaceと重なる場合は保持する。FilesのPinと表示状態は従来のMain／Window所有を維持する。

Session Local Filesはcomposerの`@path` preview、Markdown local image、providerのattachment／additional directory解決で許可対象に含める。ユーザーが明示追加する`allowedAdditionalDirectories`とは別のmanaged directoryであり、DBのその一覧やUIの`Dirs {N}`に数えない。`Session Folder`自体をworkspaceにした場合は同じdirectoryを二重に追加しない。promptへfile本文を常設inline展開せず、参照とprovider固有の画像入力に分ける。

## Composerと保存

`Attach`の`File`／`Folder`／`Image`は元pathを参照する。`Session Files`の`Copy`は選択fileをmanaged directoryへコピーし、その保存先をcaret位置へ`@path`として挿入する。`File`はmanaged directoryを起点にpickerを開き、その配下で選択したfileだけを参照する。外部directoryへ移動して選んだfileを、managed directory内のfileとして受け入れない。

textareaへの画像pasteはPNG、JPEG、GIF、WebP、BMP、SVGを保存してMarkdown image参照を挿入する。一般のfile pasteはmanaged directoryへ保存して`@path`を挿入する。Rendererはpaste bytesやsource pathを直接providerへ送らず、Mainのcopy／write APIを使う。

実ファイルに由来しない対応画像は、clipboardの`image.png`等の仮名を使わず、`pasted-{画像bytesのSHA-256全64桁}.{MIMEに対応する拡張子}`で保存する。由来はpreloadのElectron `webUtils.getPathForFile`で判別し、rendererへは実ファイルの有無だけを返す。RendererがWeb Cryptoで内容由来の名前を決め、Mainが既存候補の実内容も比較する。同じbytes・画像形式は時刻やpaste順によらず既存fileを再利用し、別内容は別fileとして保存する。候補の内容不一致・比較不能は再利用・置換・採番コピーで救済せずエラーとする。見た目の類似判定は行わない。実ファイル由来の画像・通常fileは元の名前を使い、`image.png`という名前だけでは仮名と判定しない。

pasteは保存先直下の同名fileが存在する場合にSHA-256で内容を比較する。同名の判定は保存先filesystemに従い、一律の小文字化はしない。ハッシュが同じなら書込み・置換・採番をせず、既存fileのpathを挿入し、操作不要の通知で再利用を知らせる。ハッシュは画像命名・比較の都度計算し、保存台帳やキャッシュは持たない。既存fileはstreamで読み、異なる名前、外部path参照、subfolder、他Sessionを横断する内容検索は行わない。既存の保存名や過去メッセージの参照は書き換えない。

元の名前を使うfileの同名・別内容衝突は、保存前に`Replace Pasted File`で対象名と過去の同じpathへの参照も変わることを示す。`Replace File`を選んだ場合だけ同じpathを置換し、参照を挿入する。`Save a Copy`は既存fileを残し、同directoryの空いている採番名へ新たに保存して参照を挿入する。`Cancel`、`Escape`、背景clickは今回のfileだけを見送り、既存fileと入力を保持する。確認中に既存内容が変わった場合は再比較して確認し直す。比較不能や通常file以外の同名entryは再利用・置換せずエラーとする。置換は同directoryの一時fileへの書込みが完了してからrenameし、既存fileを先に切り詰めない。

同じpaste内の複数fileも順に同じ判定を受け、先に保存した同名fileを比較対象とする。別内容の同名fileを置換すると先に挿入する参照も同じpathを指す。pickerの`Session Files > Copy`はpasteとは別操作であり、同名時の採番を維持する。

添付先の切替と入力欄の終了では確認待ちを取消として解決し、旧入力欄の遅い比較結果から確認dialogを開かない。

会話内の質問の自由回答も同じ添付メニュー・保存・参照挿入を使い、質問を所有するSession IDのmanaged directoryを保存先とする。回答の送信形式と操作条件は[Question Forms](desktop-ui.md#question-forms)に従う。

## 削除時の扱い

外部Workspaceを使うSessionの個別削除では、そのSession IDの管理フォルダーを片付ける。管理フォルダー自体をWorkspaceとする場合は、削除後もフォルダーと内容を保持する。

## Storage Maintenance

作成済みの Crew のうち、Main・Auxiliary・Auxiliary の下書きを含む最後の使用日が指定日より前で、実行中または開いている Session がない Crew を対象にする。`Clean Session Files` は Crew に属する Main の Session Folder と Crew Folder の中身を掃除し、`Delete Old Sessions` は同じ掃除に加えて Session 本体と会話履歴を削除する。

管理フォルダーのルートは残す。ルート内にあるリンクは、リンク先をたどらずリンク自体を削除する。ルート自体がリンクなら、その先には入らない。

保守より先に開く操作や Turn 開始が進んだ Crew は見送る。保守が先なら、同じ Crew への操作だけを終了まで待たせる。Delete で消えた Session に対しては、待っていた操作を実行しない。

Crew の処理開始時と Delete の履歴削除の確定時に、使用日を読み直す。ファイル掃除に失敗した Crew は会話を残し、別の Crew の処理は続ける。

`Delete Orphaned Folders` は、対応する Session がない Session Folder と、所属する Session がない Crew Folder をフォルダーごと削除する。保存済み・作成中の Session が所有するフォルダーは残す。管理ルート直下の実ディレクトリだけを対象とし、リンク先はたどらない。Session や会話は削除しない。
