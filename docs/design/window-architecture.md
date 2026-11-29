# Window Architecture

WithMateはHome、Session、Character Editor、Settings、Session Monitor、Diff、File Previewの各Windowを用途ごとに分ける。Windowの生成・再利用・配置はMain Processが所有し、rendererはpreloadの公開APIを通して必要な状態と操作を受け取る。実装境界は[Electron Window Runtime](electron-window-runtime.md)、画面ごとの表示は[Desktop UI](desktop-ui.md)を参照する。

| Window           | 責務                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Home             | Sessionの検索・再開・新規作成、Character catalog、Session別File Preview一覧とWindow操作、SettingsとSession Monitorへの入口   |
| Session          | Main／Auxiliaryの共通chat shell、承認・実行設定、file／Git preview、artifact Details、会話操作、Window所有の組み込みTerminal |
| Character Editor | Character profile、icon、theme、`character.md`、`character-notes.md`の編集                                                   |
| Settings         | app共通設定、provider設定、診断                                                                                              |
| Session Monitor  | 開いているSessionと、Windowの有無にかかわらず実行を開始して監視保持したSessionの状態をcompactに監視                          |
| Diff             | 広い面でGit差分を比較                                                                                                        |
| File Preview     | 対象fileを独立Windowで表示                                                                                                   |
| Pull Requests    | 全リポジトリの作成・閲覧。固定版のレビュー、Checks、GUI承認・mergeは各操作の既存の認可に従う                                 |

Homeは作業中のchatを抱えず、Sessionはcatalogやapp共通設定の編集面を持たない。Auxiliaryは専用Windowを作らず、親Session Windowの同じchat shell内でMainと切り替える。親配下の複数Auxiliaryはstable IDで保存し、表示中でないrunも継続・terminal保存する。詳細は[Auxiliary Session](auxiliary-session.md)を参照する。

## Pull Requestsのレビュー

PR詳細のヘッダーでは、選択版とレビュー状態の隣に、その時点で行える承認・マージ・再提出を表示する。マージ先が進んだときは、提出済みの変更を載せ直す操作と、提出元の新しい変更を出す操作を分ける。レビュー操作はOverview、Changes、Checksのどこからでも使える。

Mainの共通入口は `LocalPrWindowService.openFromApp(target?: LocalPrWindowTarget)`。Sessionを要求せず、引数なしで全体一覧、`{ prId }` で指定PRを開く。開始時の選択は認可ではなく、表示だけではSession起動・変更・CIを行わない。Session Windowから開く場合も同じ全体一覧を使用し、既存の変更操作の権限は元のSessionから取得する。

PR一覧は共通splitterで幅を調整・開閉でき、閉じても表示中のPRと版を保持する。OverviewはMarkdownのDescriptionと版番号つきの会話を表示する。選択・貼り付けした画像はWithMateの `local-pr-attachments` にコピーして保存し、本文にはコピーへの参照を加える。作成中はそのWindowで選んだ画像を、保存後はPRのDescriptionが参照する管理画像を表示する。コピーした画像は元ファイルを移動・削除しても表示できる。投稿元のCrew Folderにある画像を保存済みのDescriptionが直接参照している場合も、閲覧元のSessionに関係なく表示できる。この場合は共有フォルダーにある元画像を使う。

公開コメント内の画像は、そのコメント自体が参照する管理画像か、投稿者のCrew Folderにある画像だけを同じように表示する。コード中に書いた画像記法や他の文章は原文のまま表示する。

Changesは比較範囲とUnified／Splitを独立に選び、実在する比較側の行だけをコメント対象にする。PR一覧と変更ファイル一覧の共通スプリッターは互いに独立し、差分はツールバーの下から残りの高さを使う。コメント入力は独立した非モーダルWindowだけで行う。Mainが生成時のPR・版・位置を保持し、投稿時に照合するため、親で表示対象を切り替えても別の箇所へ投稿されない。Session宛てを明示したコメントだけ、本文と短い位置参照を通常のTurn queueへ渡す。Agentからの配送は通常の親子送信と同じ認可・実行設定・来歴を使う。PRコメントとキュー受付で同じ要求IDを使用し、保存後の受付失敗や不明は成功として扱わない。コメントの宛先リンクを操作した時だけ、保存したSessionを開く。Checks、Approval、Mergeの判断は固定版を基準とする。

## PDF readerの隔離境界

中央・独立File Previewの`SessionFilePreview`と、Codexの`visualize` PDFを表示する本文の`MarkdownPdfPreview`は、認可済みのPDF bytesを共通の`PdfFilePreview`から別originの`withmate-pdf://reader/index.html` iframeへ渡す。本文用の読込はPDF専用の`inspectSessionPdf`／`readSessionPdfChunk`を使い、local画像と同じlink解決・Session／base resource認可を維持してPDF headerとrevisionを検査する。

iframeは`allow-scripts allow-same-origin`のsandboxで動作し、preloadとWithMate APIを持たない。Mainの`pdf-reader-protocol.ts`と`pdf-reader-assets.ts`は専用buildの同梱assetだけを配信し、CSPで通信・workerを同originへ限定し、frame navigationとform送信・入れ子frame・objectを制限する。PDF.jsのscripting managerは使用せず、文書内JavaScriptやLaunch、フォーム送信を有効化しない。

ホストとreaderの通信契約は`src-shared/file-explorer/pdf-reader-contract.ts`に置く。両側で送信元window、origin、frame instance IDを照合し、ready後に一度だけ転送用bytesをコピーして渡す。テーマとwheel刻みの更新、Find commandは文書の再転送とは分離する。resource切替・Reloadではiframeを作り直し、旧frameのmessageを無視する。reader内の文書とworker・描画資源の破棄はreaderが所有する。

readerからのselectionとlink messageだけではホストAPIを実行しない。`PdfFilePreview`は選択状態と操作を所有し、ホストheaderが渡す描画先へ`Copy Text`／`Quote`をportalで置く。ホストbuttonの明示操作で`get-selection`を送り、その要求IDと現在のframeが一致するselection応答を一度だけ既存callbackへ渡す。通常のselection通知は有効状態だけを更新し、本文外・非表示の文書・解除済みのrangeは操作に使わない。文書外linkはホストが対象を表示してユーザーがOpenした後にだけ、元resourceを基準として既存の`openSessionFilePreviewWindow`へ渡す。添付はreader内で対応形式を閲覧し、外部実行・保存経路を作らない。既存のfile認可、50MiB確認、Git snapshotのread-only境界は変更しない。利用者向け操作・制約は[Desktop UI](desktop-ui.md)を参照する。

PDF readerは`src/pdf-reader/`を`vite.pdf-reader.config.ts`で独立buildし、PDF.js worker、cMap、font、WASM、ICC、画像を同梱する。開発時も同じ配信経路を使う。`electron:dev`は起動前に`build:pdf-reader`を実行し、`build:renderer`は通常rendererとPDF readerの両方をbuildする。`src/pdf-reader/`の変更はHMRでは反映されないため、`npm run build:pdf-reader`で再buildし、File Previewの`Reload`で読み直す。基本の起動・build手順は[README](../../README.md#ソースから起動する)を参照する。

## Home rendererの実装方針

Home関連の追加・修正では、`HomeApp`への責務集中を抑えるため、変更対象の責務を独立して保守できるまとまりで分離する。`HomeApp`は画面の組立てと機能間の接続を中心とする。

機能固有の状態・取得・購読・副作用は専用hook、表示はcomponent、純粋処理はhelperなど、責務に適した単位へまとめる。既存の仕組みを利用し、状態の所有とlifecycleを明確にして、既存の動作契約を維持する。

分離は変更対象と、その責務を成立させるために必要な既存の結線に限定する。軽微な修正ごとの分割を必須にせず、行数だけによる細分化、汎用基盤や無関係な全面整理を増やさない。

## Home CrewのデータとWindow操作

Crewの掲載条件は、配下に実際のMain Session Windowが一つ以上あること。Recent Sessions、実行後にMonitorが保持するID、Auxiliary、Preview Windowは起点にしない。MainはWindow registryの開いているIDと、SQLite storage Workerの保存済みroot／parent・incarnationを照合する。掲載されたCrewは閉じたroot・中間親・葉を含む。ページは軽量summaryと対応するAuxiliary summaryに限定し、会話本文を読まない。Window一覧・Session要約の無効化またはstorage世代変更で古いcursorを拒否する。Rendererは同じ取得世代の全ページが揃ってから一覧を差し替える。

一覧とネイティブメニューのIPCはHomeのmain frameに限定する。メニューを選ぶときも、閉じたメンバーを含め現在のSession incarnationを照合する。`Copy Session Title`はその時点の保存タイトル全文を使う。単体の`Close`は既存の個別確認・draft flushを通る。

`Close Descendant Windows`は、メニュー選択時に本人・兄弟・Auxiliaryを除外し、開いている子孫MainのWindow実体とincarnation、実行・端末の個体と影響を固定する。実行中（Auxiliaryのみでも一Window）または既存の端末保護条件に該当すれば、何も閉じる前に一度だけ確認する。確認には対象名、該当時だけ実行が継続するWindow数と停止する端末の全数、`Cancel`と総数付きの`Close`ボタンを表示する。保護該当数・推測・助言は表示せず、取消は0件。実行も保護端末もなければ確認を省略する。

最初のClose前、各Closeの直前、draft flushを待った場合は実際にWindowを閉じる直前にも、Mainが選択と対象・影響を同期的に再照合する。Windowの追加・再作成、同数の実行や端末の差替え、新たな保護該当では対象を広げず、残りを閉じない。すでに閉じたものは閉じ直さず、途中失敗時は閉じた数と残った数、未試行数を区別する。一括確認の範囲内だけ個別確認を重ねず、通常のdraft flush・応答不能時の扱い・端末解放を維持する。会話runは停止しない。

## Sessionの起動と継続

HomeのNew Sessionでtitle、起点Role（Standalone／Overall Coordinator）、workspace、provider、Characterを選び、保存済みSessionを作成してSession Windowを開く。同じ作成試行の再試行は同じclientRequestIdと作成入力を使う。Recent Sessionsからの再開では、同じSessionのWindowが開いていれば再利用・focusする。

親Agentが作成する通常子は、作成時・作成の復旧時・Turn開始時にSession Windowを生成しない。開いていない未実行の子はMonitorに加えず、実行を開始するとWindowなしでもHomeと独立Monitorで監視する。Recent SessionsやMonitorで利用者が子を開くとSession Windowを生成し、応答可能な既存Windowがあれば再利用する。利用者が選ぶ`Restore Sessions`によるWindowの最小化復元は、子Sessionの作成復旧とは別の操作である。

通常Sessionはstable Character ownerと表示metadataを維持し、active Characterの定義変更だけを送信開始時に反映する。詳細は[Character Storage](character-storage.md#runtime-snapshot)を参照する。Character authoringでは専用のSession種別とworkspaceを使い、Windowの基本lifecycleは通常Sessionと共有する。

Sessionの実行状態はMainが所有する。Windowを閉じてもSession recordは残り、実行中のcloseでは確認を経て継続または中止を選ぶ。close時のAuxiliary draft flush、アプリ終了、取消の詳細は[Session Run Lifecycle](session-run-lifecycle.md)に従う。

組み込みTerminalはWindowの生存期間に属し、会話のrunとは独立する。通常のWindow closeでは個別タブと同じ入力待ち判定を使い、実行中・起動中・判別不能な端末があれば非同期で一括確認する。入力待ち・終了済み端末だけなら端末理由の確認を省略するが、会話のrunに対する確認と下書き保存は維持する。実際の破棄、Session削除、アプリ終了ではそのownerのPTYを解放する。dockの折りたたみ、タブ切り替え、最小化では終了しない。再起動やWindow再作成でシェルを復元しない。

## Windowの再利用と配置

Homeはapp起動時の管理Windowとして扱う。Sessionは同じSession IDの二重Windowを作らない。SettingsとSession Monitor、Character Editorの同じ編集対象は既存Windowを再利用する。新規の補助WindowはcursorがあるdisplayのworkArea内へ配置し、既存Windowをfocusするときは位置を変えない。Session Monitorを閉じてもrunは止まらない。

共有するSession metadata、Character catalogとWindow registryはMain側の正本から投影し、各Windowの入力途中状態はそのWindowが保持する。Character metadataと定義file、runtime snapshotの境界は[Character Storage](character-storage.md)を参照する。

HomeのPreviewsはMainのSession Window mapとFile PreviewのWindow registryを親Session単位に投影する。Main／Auxiliaryから開いたpreviewを同じ親へまとめる。Mainの投影は開いているSessionをWindow map順に置き、previewが0件でも残す。

その後ろへSession Windowが閉じていてpreviewが残る親を加える。Home専用hookはこの投影を現在のPreview Window数の降順に並べ、同数では投影の順序を維持する。previewの開閉通知による再取得でも件数と表示順を更新する。Recent Sessionsの取得範囲では一覧を制限しない。

Homeからの前面化は既存Windowの表示内容を変更せず、個別Closeと親単位Closeはpreviewだけを閉じる。通常のCloseでSessionを終了済みにせず、後から同じresourceを再度開ける。Session削除等によるpreviewの終了・再open拒否とは区別する。
