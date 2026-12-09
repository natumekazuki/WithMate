# Session Local Files

Session専用の場所で作業を始めるには、`New Session`でWorkspaceに`Session Folder`を選びます。

## Access Contract

### Crew Folder

Crew Folderは共通資料・成果物・引き継ぎ用であり、置かれただけのファイルを特定Turnの公開artifactとは扱わない。

## Composerと保存

`Attach`の`File`／`Folder`／`Image`は元pathを参照する。`Session Files`の`Copy`は選択fileをmanaged directoryへコピーし、その保存先をcaret位置へ`@path`として挿入する。

同じ名前で内容の異なるファイルを貼り付けたとき、`Replace File`を選ぶと、過去のメッセージにある同じパスの参照も置換後のファイルを指します。元のファイルと両方を残すには`Save a Copy`を選びます。

## 削除時の扱い

Crewを個別に削除するときは、Workspaceとして使っていた管理フォルダーとその内容は残ります。

Settingsの `Clean Session Files` と `Delete Old Sessions` は、対象CrewのSession FolderとCrew Folderを空にします。管理フォルダーをWorkspaceにしていても対象です。残したいファイルは、実行前に管理フォルダーの外へ移してください。
