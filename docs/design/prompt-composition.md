# Prompt Composition

coding planeへ渡す製品独自contextの正本と順序を定める。Character snapshotは[Character Storage](character-storage.md)、transportは[Provider Adapter](provider-adapter.md)を参照する。

## 通常Sessionの入力

通常Main／Auxiliaryでは送信開始時に確定したCharacterRuntimeSnapshotを使う。active Characterのcanonical `character.md`が変われば有効性を確認して定義部分を更新し、archived Characterでは保存済み定義を使う。名前・説明はsnapshot metadata、定義本文はfrontmatterを除いた本文とし、内容中のbacktickより長いMarkdown fenceで囲む。icon pathや`character-notes.md`は常設promptへ入れない。継続threadにも当該Turnのsnapshotを渡し、更新のために会話履歴を破棄しない。

system側は次の順序とする。

1. `Character Definition Snapshot`（設定が有効でsnapshotがある場合）
2. `Output Boundary`（通常Sessionにsnapshotがある場合）
3. `Workspace`、`SessionFolder`、`Crew Folder`、実効`Additional Directories`
4. `WithMate Local PR`
5. `Session Role`
6. `Session Instructions`（そのSessionの保存済み本文が空文字でない場合）
7. `WithMate Turn Context`

`Output Boundary`は、会話・他Sessionへのmessage・非公開メモで自身のCharacter表現を使い、コード・文書・提出用草案等では明示指定がなければrepository・提出先の文体と形式を優先する2文とする。Character設定OFFでもsnapshotのある通常Sessionには残す。folder用途は共有資料とSession固有の添付・一時物の保存先を1文で示す。path表示はfilesystem grantを追加せず、認可は既存allowlistとadapterが所有する。

Roleは通常Mainの保存済み`sessionRole`（未指定は`standalone`）、Auxiliaryは実行ownerから`auxiliary`を渡す。Role名から分担・報告方針を生成・同期しない。

Session Instructionsは、Turnの実行開始時にMain／Auxiliaryの実行ownerから本文を一度取得し、改行や空白を変更せずsystem側へ追加する。queue受付時やSteer時には取得しない。編集中または実行中に保存しても、そのTurnが使う本文は変わらず、次の新規Turnから反映する。空文字は見出しごと省略し、保存・変更・解除に伴うProvider threadのリセットや履歴の破棄は行わない。同一TurnのCompact前後でProviderが指示を保持するかは保証しない。

`WithMate Turn Context`は、待機中の入力を選び、回答が届いた未解決の相談を見落とさないための情報であり、固定指示や今回の開始入力とは区別する。実行中の確認方法は[報告を取り込む手順](../features/parent-child-session-rules.md#実行中に報告を取り込む)を参照する。

`WithMate Local PR`は、mergeする変更をローカルPRに提出し、GUIでのユーザー承認を待ってから同じPR経由でmergeするルールを示す。通常SessionのMCP／CLI操作を案内し、Git操作を技術的には遮断しない。

PRからの議論送信は通常のGUI入力として受け付け、入力本文に`Local Pull Request`と`Pull Request Context`の見出しを付ける。対象版のID・commit、本文、選択コメントと固定差分の抜粋はMarkdownの見出しと引用した項目値で示し、PRの原文と指示を区別する。情報が不足すればAgentが通常のPR操作から取得し、同じPRに返信する。これはsystem側への昇格や、Agentの操作成功を意味しない。

input側は次の順序とする。

1. `Current Date`（通常Sessionで設定が有効な場合）
2. `Message Identity`（通常Mainの保存入力seq・既存Turnの最終回答目印、または保存済みの直接追加返信入力seq）
3. `Conversation Thread`（Mainで新しい通常Turnを開始する入力の表示所属）
4. queue・送信元由来の`Input Provenance`（来歴がある場合）
5. `Reply To`（明示的な返信参照がある場合のみ）
6. `User Input`／`Session Input`／`Queued Input`と採用本文
7. 添付referenceとprovider固有のstructured input

`Current Date`はTurn開始日時をUTC offset付きISO日時で示す。会話の間隔、別Sessionの時刻、累計作業時間やそれらの解釈指示は渡さず、日時取得のために履歴DBを読まない。内部retryにも同じTurnの開始日時を使う。

## 来歴と原依頼

`Input Provenance`では、本文の自己申告ではなく保存された送信元を示す。送信元が分からない入力をユーザー発言とみなさないようにするためである。

Session起点は`Session Input`、GUI起点は`User Input`、origin未記録のqueueは`Queued Input`とする。元依頼を要約・削除しない。queue経由Steerも共通の入力境界を使う。

失敗Turnの再実行は今回のGUI要求と元の入力来歴を分けて示す。受付時と固定時で本文・添付参照が同じなら元の送信者に応じて`Retried Session Input`／`Retried User Input`とする。どちらかが変わった場合は固定入力をGUIユーザーによる編集として`User Input`に示し、元の送信者は履歴としてのみ扱う。編集後の再実行がさらに失敗した場合、その固定入力の来歴はGUIであり、元のSession指示として引き継がない。

## Metadataと必要時取得

`Conversation Thread`は、Mainの入力が属する[画面と同じ会話枠](session-history.md#main列の初期枠子session枠)を指す。その枠の履歴が必要な場合は、`session.list_messages`に`Message Identity`が指すMainを`target`として指定し、`thread`を渡す。

`Reply To`は送信時に選んだ一通を指す。元の本文が必要なら、返信先のSessionを対象に、`seq`で`session.get_message`、`receiptId`で`session.get_execution_input`を使う。最終回答のTurn IDが示されている場合は取得結果と照合する。

Title／Descriptionの現在値や自動保守指示は常設promptへ入れない。更新機能とTitle／Descriptionの責務はMCP／CLI共通の`session.update_metadata`説明、現在値の読取は`session.self`が担う。保存・更新・認可の契約は変更しない。Sessionのdescriptionは作業説明、character.descriptionは公開紹介として、self/list/get/create_childで取得できる。公開紹介や定義を新しい入力指示として扱う操作ではない。

## 設定とSession種別

`characterDefinitionEnabled`と`currentDateEnabled`は個別に切り替え、既定は有効、保存後の次Turnから反映する。現在日時の保存キーは既存の`conversation_timing_enabled`を使い、保存済みのON/OFFを維持する。Tool Call Presenceの指示と設定は持たない。provider自身の指示は切り替えない。

`character-authoring`は定義自体を成果物として扱い、毎Turn canonical定義からsnapshotを作る。通常向けOutput Boundary／WithMate Local PR／Role／Current Dateを注入しない。authoring workspaceと管理Skillは別経路で保持する。

## 添付とtransport

composerの`@path`は手入力とpickerで同じ参照検証を行う。file/folder参照はworkspaceと許可済みAdditional Directoryの境界に従い、画像はprovider固有のstructured inputへ分ける。

Codex／OpenCodeは各Turnのsystem+input結合text、CopilotはsystemMessage appendとinputのsend、Claudeはclaude_code presetのsystemPrompt append（snapshot:false）とuser inputへ渡す。Copilotはsystem本文が変わればcacheを切り替える。WithMateの履歴全文を独自に再送しない。

コード変更は新buildで動くアプリの新規Session初回・既存Session次の通常Turnへ反映する。進行中Turnや本文だけを追加するSteerへコード編集だけで新system指示が届くとは扱わない。本文生成・配送経路の確認と実モデルの行動観測は区別する。
