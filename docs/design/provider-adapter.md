# Provider Adapter

## Goal

Renderer が provider ごとの差異を知らずに、`Session Window` の送信と結果反映を扱えるようにする。

## Position

- provider 実行境界と current adapter 責務の正本はこの文書とする
- current capability の一覧は `docs/design/coding-agent-capability-matrix.md` を参照する

## Boundary

WithMate では provider 実行境界を Main Process に置く。

理由:

- CLI ログイン状態を安全に引き継ぎやすい
- Electron Renderer へ provider 実行権限を持ち込まなくてよい
- session store と thread id を同じ責務で管理できる

## Current Runtime

runtimeはshared contractの上に次のadapterを持つ。

- `CodexAdapter`
- `CopilotAdapter`
- `ClaudeAdapter`
- `OpenCodeAdapter`
- `AntigravityAdapter`

対応ProviderとAdapterの対応表は`src-electron/providers/provider-support.ts`を正本とし、capability、Coding Adapterの解決、Session launchで共有する。未知のProvider IDは実行前に明示的に拒否し、Codexへ置き換えない。AdapterのProvider指定を省略した場合だけCodexを既定とする。Sessionのproviderは作成時に固定し、model一覧の更新で変更しない。

保存済みSession内の未対応Provider定義は削除しない。新規Sessionで未対応Providerを明示した場合、または有効な対応Providerがない場合はlaunchを拒否する。

`ProviderCodingAdapter`はprompt composition、SDK model一覧の取得、quota取得、thread invalidation、live turn実行を担う。型と入力・出力の正本は`src-electron/providers/provider-runtime.ts`に置く。`listModels()`はmodel ID・表示名・任意の配信元・Depth候補・defaultを共通形式へ正規化する。取得とcacheの境界は[Provider Model Discovery](model-catalog.md)を参照する。

Provider 実行が失敗した場合、adapter は `ProviderTurnError` を投げる。`canceled` は既存の session phase / retry / invalidation 判定のため boolean として維持し、失敗分類は `reason` で渡す。

Provider 固有の error message 判定は adapter 側に閉じる。`SessionRuntimeService` は `reason` から失敗理由を生成し、最小turnのerrorとassistant messageの`runFailure`へ保存する。受信済み`text`は変更せず、失敗通知を本文へ追記しない。本文未取得でも空の`text`と失敗理由を保存する。provider 固有の英語 message を再 parse しない。

provider実行結果から取得済みassistant本文とartifactをMainへ返し、正常・失敗・取消の通常履歴へ保存する。操作の正本は`MessageArtifact.operationTimeline`とし、live stepと共通の操作型で実取得したID、status、exitCode、構造化error、truncationを保持する。未取得の値は省略し、turn全体のphaseや自由文から個別操作の成功・失敗を推定しない。

共通結果の`output`は通常messageにも保存し、本文は`Message.text`へ一度だけ置く。各unitはnative identityと順序、message／block参照、UTF-16本文範囲、`progress / answer / unclassified`、native phase（欠落はnull）、`complete / partial / streaming`、最終回答の判定と根拠を分ける。`finality`は`identified / none / unknown`で、空本文の成功と最終回答未確定を区別する。失敗・取消後も確定済みunitはそのまま保存し、実行成否を本文phaseから推測しない。

Codexはitem IDと`commentary / partial_answer / final_answer`を保持し、completed itemの明示final phaseだけを最終回答とする。Copilotはmessage IDで増分と確定snapshotを置換し、本文が同じ別messageも残す。native phaseをCodexと同義にせず、要求完了と`originatingMessageId`・native Turnが対応する終端message群を特定できた場合だけ最終回答とする。対応が欠ける場合はunknownである。Claudeは同じnative message IDを共有するblock単位通知を、通知UUIDと通知内位置で区別して保持する。同じ通知UUIDの再通知だけを訂正として置換し、別通知の取得済みblockは残す。partial eventのcontent block startからnative indexを対応付けた場合だけ`blockIndex`を保持し、そのblockの確定通知で対応する増分だけを置換する。通知内位置をnative indexに流用しない。対応resultの本文が終端native messageの本文と一致し、その終端blockがtextの場合だけそのblock群を最終回答とする。それ以外はresult独立unitとして保持し、古い同文messageを最終回答にしない。result後にも親の出力が続いた場合は古いresultを現在の最終回答へ昇格させない。OpenCodeはmessage ID・part ordinalを保持し、step finishとは別に`finish: stop`の確定messageと直前のlength継続messageを回答範囲にする。公開型にないphaseは補完しない。
Main Processでは`MainProviderFacade`が通常turnのadapterを提供し、`SessionRuntimeService`が実行する。

providerごとの差は次。

- `AntigravityAdapter`
  - 公式ACP TypeScript SDKのv1 bindingsで、公式CLIの`agy acp --process-per-session`（Sandbox は別途指定）へ接続する。接続は各Turnが所有し、Windows Job Object／POSIX process groupで起動する。個人Google AI契約のnative応答を検査し、別認証や別Providerへfallbackしない。利用者のCLI側設定・許可規則はWithMateで書き換えない
  - 一覧取得ではpromptを送らず、一覧専用Sessionだけでモデルを切り替えて各モデルのDepthを取得する。送信時も同じ設定APIの適用結果を照合する。既定モデルへの暗黙の置換はしない
  - `session/new`または保存済みIDの`session/resume`に、そのTurnのCharacter等を含む共通system本文を`_meta.antigravity.systemPrompt.append`で渡す。追加rootと管理HTTP MCPも同じ要求で渡し、CLIの実行認可は接続の環境変数に限定する。`session/close`は会話履歴を削除しない
  - `session/prompt`の終端と別に本文・思考・tool・plan更新を投影する。本文のACP chunkを最終回答だと推定しない。Cancelは現在の接続に送り、受信済み本文を保持する。`usage_update`のcontext情報、prompt応答のusage、公式`/usage`による契約枠は[それぞれ独立して扱う](provider-usage-telemetry.md)
  - 完了したnative toolが返したファイル差分は、WorkspaceまたはAdditional Directoriesにあるものを共通artifactへ投影する。再読取や全ファイルのsnapshotは行わないため、shell等の操作で通知されなかった変更はここに含まれない
  - `User`はnativeから届いた承認要求を本人に出す。`WithMate Auto Review`は、作業フォルダー内の読み取りを含むツール操作にも一回ごとの承認を要求し、agyではなくWithMateの審査へ回す。agyが承認要求を出さずに拒否した操作は対象外とする。`Auto Run`の許可は提示された一回限りの選択肢に限定し、`Safety Focused`はnativeの`plan`で追加承認を拒否する
  - `elicitation/create`のうち実行中のSessionを指定する表現可能なブロッキングform／URLを、承認と同じ待機列から共通UIへ渡す。別Session・取消済み要求には回答せず、未知のformは拒否する
  - `Steer`は通常`session/prompt`を重ねず、公式`PreInvocation`／`PostInvocation` hookから同じ実行へ`userMessage`を注入する。ユーザーのworkspaceやglobal設定は変更せず、Turnごとの一時rootのhookだけを追加する。hookの到達で入力受付を表示し、同じnative Sessionの`user_message_chunk`が固有の入力を通知した場合だけ本文の受付を確認する。画像付きでは、画像入力対応のnative Sessionに限り、添付したPNG／JPEG／GIF／WebP（1件10 MiB以下）だけをTurn専用rootへ複製し、元prompt内のnative `view_file`に渡す。本文通知に加え、全画像について専用pathのread開始と画像結果を照合して受付を確定する。未対応形式や準備失敗では入力全体を送らず、終端・取消前にhookが取得した後の通知欠落や画像未読は結果不明とする。別Turnへの振替・自動再送は行わない

- `CodexAdapter`
  - turnごとに公式Codex CLIの`app-server --listen stdio://`を起動し、`initialize` / `initialized`後に`thread/start`または保存済みIDの`thread/resume`、`turn/start`を実行する。native item / delta / usage通知からlive state、workspace snapshotを含むartifactを組み立てる
  - `imageView`、`sleep`、`contextCompaction`、`subAgentActivity`はitemの開始・完了をlive stepへ、画像確認・待機・会話圧縮・子Agent活動を通常のOperationsへ投影する。画像確認はファイル名とpathを保持し、画像実体の複製・本文への自動挿入を行わない。子Agent活動は操作履歴であり、Tasks UIの実行管理には接続しない。未知itemはbounded rawと未対応診断を保持する。WithMate自身の受理済みsteer診断は未対応警告と分けてinfoで記録する
  - command / file approval、permissions、user-input、MCP elicitationのserver requestを元のrequest IDとの対応を保持して共通GUIへ直列中継し、応答は元のIDへ返す。GUIのrequest IDは独立したopaque IDとする。`serverRequest/resolved`、turn終了、取消でpendingと待機列を解放し、二重回答・別turnへの回答を拒否する
  - 質問はnative `item/tool/requestUserInput`のblocking／nonblockingと、`agentMessage.delivery = async`の構造化`questions`を識別し、共通`LiveElicitationRequest.kind = question`へ投影する。本文から質問を推測しない。asyncはitem IDで重複を除き、providerの進行を待機させず複数のformを表示する。native requestの応答先とasyncの通常入力配送は分離する。質問表示時のWindows通知条件とactivationは[Desktop UI](desktop-ui.md#windows-session-notifications)を参照する
  - async質問はsource item IDと秘匿化後の本文範囲をlive/final投影へ保持する。表示前に受信済み本文を配送し、質問本文の差し替えと本文のない要求の受信位置を共通runtimeへ渡す。preview外へ移動したsourceの古い範囲は破棄し、確定全文のfinal範囲で補正する。本文のない要求の挿入位置は受信時の秘匿化後全文の末尾とし、live previewの切断位置を使わない
  - async質問回答は`delivery = user-message`として共通serviceで扱い、`【質問】\n質問原文\n【回答】\n回答`を現在turn IDに固定した通常の`turn/steer`へ渡す。複数組は空行で連結する。user messageの保存と添付解決には回答部分だけを使い、provider向け文と表示本文は内部runtimeで分ける。対応ACKと保存後だけ回答済みにする。受付失敗時は有効なformを維持し、次turnへ振り替えない。終了と送信が競合した場合も送信結果を待って終端履歴を確定する。通常チャット割り込みは質問回答とは別入力であり、pendingを解決しない
  - native質問のCloseは`{ answers: {} }`を元RPCへ返し、質問だけを終了する。turn全体のabort・serverRequest/resolvedとは分離し、解放済みrequestへの応答やfatal errorへ変換しない
  - asyncの待機signalはturn終了・取消で失効する。共通runtimeは正常・失敗・取消の終端で全formを解放し、質問文・選択肢・form回答状態・本文内の位置だけをassistant messageへ保存する。form操作と履歴表示は[Question Forms](desktop-ui.md#question-forms)を参照する
  - 実行中追加入力は現在のthread IDと`expectedTurnId`を使う`turn/steer`へ送る。terminal後は入力を受け付けない。dispatch済みsteerの応答はRPC timeoutの有界範囲で待ってからtransportを閉じ、terminalより遅れた成功ACKも受理結果として保持する。一致するACKで受理された入力だけを通常会話へ保存し、拒否された入力を受理済みとして扱わない
  - terminalはnative `turn/completed`のstatusを正本とし、受信済み通知は後続EOFでも到着順に処理する。EOF自体は成功の根拠にしない。終了・取消時は所有processと子孫をboundedに終了する。Windowsは起動前にJob Objectへsupervisorを割り当て、POSIXは専用process groupを使う。cleanup失敗は診断として独立して報告し、native terminal outcomeを上書きしない。所有processの終了確認まで同一Session・workspace・threadへの再実行を拒否し、Session runtimeの終了中guardを維持する
  - `file / folder / image` 添付を shipped
  - workspace 外 access は session metadata `allowedAdditionalDirectories` を正本にして制御する
  - binary pathは`src-electron/providers/provider-binary-paths.ts`を正本とし、開発時は固定版`@openai/codex`のnative package、配布時は`resources/provider-binaries/`配下のstaged binaryを直接起動する。App Serverのenvironmentへcredentialとturnのruntime bindingを明示し、global `process.env`は書き換えない
- `CopilotAdapter`
  - `session.send()` と session event stream を使い、最小 turn 実行、assistant text streaming、通常履歴用artifactを返す
  - 開始済みturnの取消ではsend応答とcompletionを並行して観測し、abort応答・`session.idle`・send応答の収束を取消専用の猶予内で確認する。取消受付時に当turnのsession/client cacheを同期的に切り離し、捕捉した旧sessionのdisconnectと旧clientのstop、必要時のforceStopへ進む。SDKのstdio clientには公開exit hookがないため、cleanupが破棄する前の`cliProcess`をreadonlyで捕捉する。forceStopのresolveを停止証明にせず、必要時はその旧childだけへSIGKILLを送り、実exitとsend/abort RPC終了までadapter Promiseと共通runtimeの再送guardを保持する。kill失敗も期限だけで解放せずexitを待つ。SDK childを捕捉できない場合は切断を停止証明にせず、元turnのidleとRPC終了を待つ
  - 取消後は旧SDK Sessionを再利用せず、保存済みthread IDからresumeする。disconnectはCopilot側の会話履歴を削除せず、新接続や無関係Sessionのclientを停止しない。正常turnには取消用の期限を適用しない。取消のpartial resultを保持し、停止確認・cleanupの失敗はprovider metadataとapp logへ残す。共通runtimeの取消猶予で先にterminal保存した場合は、その後の停止失敗をapp logで確認する
  - top-level `assistant.message` が複数回来た場合は、arrival 順に空行区切りで連結した本文を `assistantText` として返す
  - character prompt は `SessionConfig.systemMessage` `mode: "append"` に載せ、`session.send()` には user input 本文を送る
  - `file / folder` は Copilot SDK `attachments` (`file` / `directory`) へ変換して送る
  - `image` も `attachments` の `file` として送り、専用 UI 分岐は持たない
  - custom agent は `~/.copilot/agents` と workspace `.github/agents` を探索し、picker には `user-invocable: true` の定義だけを出す。turn の送信値は `customAgents` / `agent` に変換する
  - rich command timeline は未対応
  - `on-request` の承認は Main Process の `onApprovalRequest` bridge を通す。実 `promptRequest` に対する SDK Assisted Permissions の `completed: requireApproval` は明示判断要求であり、それだけで本人専用にはならない。通常の分類 Read（実 prompt・本人必須・明示判断要求なし）はこの仲介を通らない
  - [WithMate Auto Review](withmate-auto-review.md)に渡すのは、操作対象を特定できる完全な native 要求と実行 workspace、SDK から届いた prompt・判定文脈（仲介の認証情報は除去済み）。raw／prompt の `managedApprovalRequired`、sandbox 昇格、SDK 除外・失敗、判断根拠が不足する要求は審査に渡さない。Auto Review 中は本人必須の要求を実行せず、通常手動では人が実際に決着した場合だけ人間の応答とする。審査結果 `ask_user` の後の実回答も手動に属する
  - SDK に返す一回限りの許可は `approve-once`。人間の許可・拒否だけを `human_response` として、拒否には `reject` を返す。WithMate の審査結果は SDK 内蔵 Assisted Permissions の判定ではなく `host_policy`。自動の拒否・応答不能は `user-not-available` で、人間が拒否したと扱わない。取消や出所不明も許可しない
  - turn送信前に`user_input.requested`と`elicitation.requested`のconsumer interestを登録し、通常終了時に解放する。取消時は専用CLI processの停止で破棄する。SDKのhandler callbackは併用せず、eventのrequest IDを回答まで保持する
  - `user_input.requested`は`kind: "question"`として共通質問UIへ中継する。選択肢は単一選択、`allowFreeform`省略時は自由回答可、選択肢なしはtext入力とし、`handlePendingUserInput`へ回答と`wasFreeform`を返す。Close／UI不在は空の回答で質問を終了し、turn自体は中断しない
  - `elicitation.requested`は同じ`onElicitationRequest` bridgeからform / URL UIへ中継し、`handlePendingElicitation`へ`accept / decline / cancel`を返す。変換できないfieldが1つでもあれば全体を`decline`し診断を残す。UI不在は`cancel`とし、不完全なformを受理しない。質問・elicitationの回答RPCの拒否・失敗はturn失敗として扱うが、取消cleanup開始後の切断は新たな回答失敗へ昇格させない。取消より先に発生した回答失敗は維持する
  - Electron main process では `src-electron/providers/provider-binary-paths.ts` を正本にして staged native Copilot CLI binary を明示して起動する
  - `LatestCommand` と artifact `operationTimeline` には、`shell / powershell / bash` に加えて `create / edit / replace / move / delete` のような mutating tool も `command_execution` として正規化して返す
  - `artifact` は snapshot diff fallback を使って `changedFiles / runChecks / operationTimeline` を最小構成で返す
  - `Premium Requests` は `client.rpc.account.getQuota()` と `assistant.usage.quotaSnapshots` から app-wide telemetry として更新する
  - `Context Usage` は `session.usage_info` を session local telemetry として Main Process memory に保持する
  - background task は `session.idle.backgroundTasks` と `system.notification` を `LiveSessionRunState.backgroundTasks` へ正規化し、Session 右ペインの Copilot 専用 `Tasks` tab へ流す
  - current sliceはCopilot-onlyで、taskのcreate/list/control RPCまでは吸収しない。Codex adapterは同等のTasks UIへ接続していない
- `ClaudeAdapter`
  - 公式SDK `0.3.285`と未改変の公式native実行物 `2.1.285`を使い、Windows / macOSの対象architecture向け実行物を配布物へ同梱する。CLIの既存ログインをSDKに任せ、WithMateはcredentialを読取・コピーせず、独自OAuthを行わない。SDKの認証・課金に関わる環境変数や設定の優先順位を上書きしない
  - 認証失敗や利用枠不足を、別の認証・モデル・providerへの自動切替で回避しない
  - `query()`で1 turnを実行し、保存済みの明示session IDを`resume`へ渡す。履歴全件の再送、暗黙の最新会話`continue`は行わない。取消時はSDKの公開spawn hookで子プロセスの実終了を追跡し、実終了までprovider Promiseを保持してruntimeの再送guardにつなぐ。正常なterminal result後のcleanupは[ADR 002](../adr/002-provider-turn-terminal-and-cancellation.md)のbounded graceに従う
  - coding入力は画像の有無によらずUUID付き`SDKUserMessage`のasync streamで送る。正常終端には、そのUUIDに対応する`user_message_uuid`／`user_message_uuids`のresultと、SDKの`session_state_changed: idle`の両方を必要とし、到着順は固定しない。queryの環境変数`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`と`CLAUDE_CODE_BG_TASKS_REPORT_RUNNING`を`1`にして、バックグラウンドagentの報告配送と親の取りまとめまでquery・入力stream・実行processを保持する。`running`／`requires_action`では承認・質問channelを維持する
  - 再開時の内部通知など別入力のresultでは終了せず、その本文・usageを入力対応resultとして採用しない。子の通知処理で続く親assistant本文は通常の受信経路で保持する。`background_tasks_changed`の非ambientなlive集合と`task_notification`を既存のbackground progressへ投影するが、snapshotからの消失を報告配送済み・親の完了とはみなさない。ambient監視や常駐shellを含む完了待ちの範囲はSDKのsession state契約に従う
  - 送信に紐づかないsession全体の失敗、子の失敗・停止、入力対応result後の子報告回収turnの失敗、正常終端前のEOFは失敗として扱い、取得済み本文・操作をpartial resultへ保持する。子の失敗・停止は親の取りまとめを回収してから失敗を返す。取消は既存の取消経路で停止する。空本文だけで正常結果を失敗へ変更しない
  - modelとDepth候補はSDKから取得する。WithMateのApprovalとReviewerの組合せをSDKの6 permission modeへ写像し、Speedは`Standard / Fast`へ対応する
  - 共通promptのsystem本文を`claude_code` presetの`append`へ渡し、`snapshot: false`でturnごとのCharacter snapshotを反映する。既存のuser / project / local設定、repositoryの`CLAUDE.md`と`.claude/skills`、MCP設定をSDKのnative経路で読み込む
  - `Provider Controlled + User`ではSDKの`PreToolUse`でread-only以外をaskにし、native設定が自動許可する場合も`canUseTool`からWithMateの共通承認UIへ中継する。`Auto Run`と`Auto Review`では通常toolの強制askを行わず、選択したnative modeの制御へ任せる。いずれもSDKから届く承認要求は共通UIへ中継する。`AskUserQuestion`は選択肢と自由入力を保持した共通質問UIへ、MCP elicitationも共通UIへ中継する。同一turnの承認・質問は直列化し、未回答のpending要求を上書きしない。MCPのfield変換はCopilotと共有し、選択肢のlabel、既定値、入力制約を保持する。応答・tool操作・usageを共通live state、artifactへ投影し、Bashだけをraw command付きの`command_execution`として扱う
  - quotaはモデルを実行しないcontrol APIで取得し、Mainの非永続cacheへ保持する。取得用の非永続sessionはtools / MCP / hooksを無効化し、`resolveSettings({ cwd, settingSources: [] })`でmanaged sourceまたは設定検査失敗を検出した場合は実行物を起動せず拒否する。user / project / local設定は読まず、親プロセスの環境変数とSDKが参照する既存CLIログインを利用する。設定ファイルだけにある認証helperや認証・接続先設定は共有しない
  - SDK transcriptはWithMateの履歴・workspaceとは別にClaude側が管理し、WithMateのsession削除で消さない。token / cache usageは通常turn単位で扱う。API換算USDは実請求額として表示しない。認証先と利用枠の対応は[Provider Usage Telemetry](provider-usage-telemetry.md)に従う

- `OpenCodeAdapter`
  - PATH上の公式CLIと同梱`@opencode/client`の対応版は厳密に`2.2.5`とする。`--version`をDBを開く前に照合し、不一致では停止する。既存DBをdowngradeせず、同梱CLIへの自動fallbackもしない。一覧・quota取得・turn実行は公式standalone相当の`serve --stdio --hostname 127.0.0.1 --port 0`を起動し、stdioの起動通知でloopback URLを検証する。Mainが生成したpasswordによるHTTP認証後にもserver版を照合する。共有serviceへ接続・変更・停止は行わない。Codexと共通の`providers/owned-process.ts`がWindows Job Object／POSIX process groupを所有し、cleanup未確認中は同一Session・workspace・threadの再実行を止める
  - native DBは同じCLI・起動元環境の`debug paths db`で解決し、Main内でbootstrapを直列化する。DBの所有者はOpenCodeであり、adapterから直接SQLを実行しない。PATH／HOME、native global／project設定、AGENTS、skills、第三者MCPと既存のAPI key／OAuth認証を読み込む。service専用のmanaged環境変数はstandaloneには適用されず、必要な認証は起動元環境またはstandalone側へ利用者が設定する
  - 共通promptの`logicalPrompt.composedText`を毎turn送る。保存済みの明示thread IDを取得し、root・workspace・既存incarnation由来のownerを照合する。未配送inboxは同ownerとrequest IDを確認できる旧入力だけをcancelし、未知ownerや取消未確認はエラーにする。入力の自動再送やstale threadの自動resetはしない
  - event接続を確認してからpromptを1回だけ送る。admissionを完了とせず、当該入力の配送、root execution終端とmessageのidle outcomeを照合する。text deltaは確定messageで補正し、tool・usageはnative IDで重複を除く。失敗・取消では取得済み本文・操作・threadをpartial resultとして返す
  - 選択済みの`providerID/modelID`をnative model Refへ分解し、Depthを同名variantへ渡す。native model一覧で有効性・variant・添付modalityを確認し、不一致は明示エラーにする。Depth未指定はvariantを渡さない。添付はfile URIへ変換し、Additional Directoryは`external_directory` grantへ変換する。workspace移動の`opencode_session_move`はdenyする。WithMateのOpenCode実行ではnativeの`subagent`による新規起動・継続を禁止する。新規Sessionの作成時と、既存threadを含む各Turnのprompt送信前にSession単位の拒否を適用する。OpenCodeのglobal／project設定や、WithMateの通常子Sessionの作成には影響しない
  - `on-request`は[WithMate Auto Review](withmate-auto-review.md)または手動承認で判断し、approveを`once`、denyを`reject`へ変換する。native承認応答は到着順で、解決先は同じnative要求IDとSessionに限る。別要求の到着・解決では先頭を失効させず、対象IDの`permission.replied`またはTurn終端・取消で未回答の要求を失効させる。`never`はnative askへ`once`を返し、永続許可`always`は発行しない
  - formは共通質問UIへ変換し、選択肢の説明をlabelへ併記する。string／multiselectの`custom`は自由入力として扱い、単一回答は文字列、複数回答は選択値と自由入力を含む文字列配列で返す。`metadata.kind = question`で`required`が未指定のfieldは必須とし、その他はnativeの指定を維持する。`external`／`hidden`／`when`／`pattern`の未対応fieldや帰属不明requestはcancel／rejectして失敗にする。実行中steerとturnを越えるbackground taskは接続しない
  - stringの選択肢と自由入力でも`minLength`／`maxLength`／`format`を共通fieldへ保持し、送信値をSubmit前に検証する。文字数はnativeと同じ未加工文字列のUTF-16長で判定する。optionalの未回答は送信しない。選択肢外の既定値の表示・変更は[Question Forms](desktop-ui.md#question-forms)に従い、nativeへ返す既定値と文字列配列を失わない
  - token／contextは実取得値を投影する。quotaは公式`experimental.usage.limits`のGo枠だけを取得し、Mainの非永続cacheへ保持する。Go枠なしの正常応答は`null`から`unsupported`へ投影し、取得失敗とは区別する。独自Go HTTP APIやcredential読出しは行わない。詳細は[Provider Usage Telemetry](provider-usage-telemetry.md)に従う。差分は受付を照合したuser messageを`from`に指定してnative`session.diff`から取得する。許可済みのWorkspace／Additional Directories内だけをartifactへ保存し、結果の欠落・上限・範囲外を差分なしとは区別する。失敗・取消でもnativeが返せる場合は保持し、全ファイルの独自snapshotは行わない

## Provider実行とManaged MCP

`Allow Orchestration` はWithMateによるAgent間操作の参加設定。新しい統括Roleへの変更・作成、子の作成、Agent配送とSteer、CoordinationのAgent間操作で実行時の参加元・宛先に適用する。Session MCP／CLIの `get_catalog` は `catalog.actorOrchestrationAllowed` と `catalog.providers[].orchestrationAllowed` を返すが、候補の取得やキュー受付は実行許可を確定しない。キューのAgent入力は開始／送出時に一度だけ判定し、拒否した受付は入力と理由を保持した失敗として残し、設定を戻しても自動再試行しない。GUIから既存の相談を配送した場合も保存済みの起票者を使用する。本人宛ての質問・本人の回答、直接のSteer・承認、通常のLocal PRや非委譲MCP／CLI、[WithMate仲介審査](withmate-auto-review.md)、Providerのネイティブ機能には適用しない。

Agentが未受領のAgent回答を取得するときは双方の参加許可を照合し、拒否時は本文を返さず受領日時も更新しない。受領済みの回答の再読と本人の回答にはこの取得制限を適用しない。GUIの統括Session作成は、作成操作を復旧する場合もSession本体を新規保存する直前に解決済みProviderで判定する。保存済みSessionの再取得は新規作成とみなさず、参加OFFで拒否した作成操作は復旧対象にしない。

### Managed HTTP MCP

Coding planeのGlossary、[Session操作](session-run-lifecycle.md#bound-session-api)は、Mainが所有する1つのlocalhost Streamable HTTP listenerへ接続する。通常Turnのendpointは`/mcp/glossary`、`/mcp/session`である。tool schemaは`src-electron/platform/mcp/`、runtime clientは`src-electron/platform/agent-runtime/`に置き、対応するbound CLIと共有する。内側のruntime exchangeとapplication serviceを通し、DBへ直結しない。

Antigravityに投影する名前だけは`session_pr_get`、`glossary_search`のように、namespaceと操作名をアンダースコアで区切る。agy 1.5.19はドット付きのtoolを取得してもモデルへ宣言しないためで、既存MCP／CLIの操作、引数、認可、Turn境界は変更しない。

共有runtimeの正本は`src-electron/platform/agent-runtime/`の`runtime-api.ts`、`runtime-client.ts`、`runtime-exchange.ts`、`runtime-turn-admission.ts`、`managed-http-mcp-host.ts`である。既存registryの`runtimeKind: agent-runtime`と`runtimeOwner: RuntimeOwnerSelector`を使い、application instance／generationは`WITHMATE_AGENT_RUNTIME_APPLICATION_INSTANCE_ID`／`WITHMATE_AGENT_RUNTIME_GENERATION_ID`で渡す。Memory legacy discoveryやfallback admissionは使わず、通常Session／Glossaryで同じexact owner・短命binding・失効確認を維持する。

- Mainはactor、provider、runtime owner、binding generation、captured logical turnへ固定した短命tokenをmemory内で発行する。全requestを`x-withmate-mcp-token`で認証し、MCP session IDはprotocol stateの選択にだけ使う。
- Codexはtokenをprivate envへ渡し、processとthreadの一時configに`env_http_headers`を設定する。native `config/read`で存在を確認したmanaged名だけを当threadで無効化し、通常Turnでは`withmate-glossary-http`／`withmate-session-http`を登録する。第三者MCPと永続configは変更しない。
- CopilotとClaudeは当turnのnative session／query optionsへ標準managed名のHTTP設定を渡す。既存native設定の探索と保存済みthreadのresumeは維持する。
- OpenCodeは確定workspaceのlocationへ`mcp.add`で当turnのHTTP設定を登録し、必要なmanaged MCPの接続を`mcp.list`で確認してからpromptを送る。第三者MCPと永続設定は変更しない。
- tokenはprompt、通常log、通常履歴、artifactへ投影せず、bindingと同じredactorで除去する。
- 取消受付、turn終了、binding失効、runtime停止でtokenとcaptured turnを失効させる。queued Workerにも共有失効stateを渡し、SQLite transactionとfilesystem副作用の境界で再確認する。確定済み副作用はpartial／unknownとして維持する。
- HTTP hostが利用不能ならprovider起動を明示失敗にし、stdio自動fallbackや無認証設定へ切り替えない。CLIは同じ公開操作・認可の明示入口として利用できる。

内側のextension exchangeはContent-Lengthが通常body上限以内なら共通枠（既定8件・各256KiB）、大きい／長さ不明なら既存34MiB・1件枠で受信する。宣言が小さくても実byte上限は拡張しない。小さいGlossaryも認証後に大要求と同じ1件枠を取得してからdispatchする。Sessionの小さい通常readは並列に実行でき、既存総受信容量とGlossary同時数は増やさない。Content-Lengthだけを先送りし、credentialと本文は103によるexact owner確認後に送る。

provider adapterは共通のnative実行を所有し、用途別の背景SDK engineは持たない。Copilotの通常turnに属するbackground task監視はlive stateとして維持する。

### Coding Plane

- Session の通常 turn 実行
- prompt composition
- live state / approval / elicitation / quota / context telemetry
- thread invalidation

利用側:

- `SessionRuntimeService`
- `MainObservabilityFacade`
- `MainProviderFacade#getProviderCodingAdapter()`

## Session Flow

1. Renderer が送信時の表示選択を `executionOptions` に固定し、`runSessionTurn(sessionId, { userMessage, executionOptions })` を IPC で Main Process に送る。Main Session と Auxiliary Session は同じ実行契約を使う
2. Main Process が session store から thread、workspace、Character などの session context を引く。保存済みの実行設定はこの turn の実行値にしない
3. 保存済みCharacter snapshotとturn contextを解決する
4. Main Process が textarea 内の `@path` を解決し、file / folder / image を正規化する
   - workspace 外 path は `allowedAdditionalDirectories` 配下だけを許可する
5. prompt composer がCharacter context、user inputと添付referenceをproviderへ渡す形式に正規化する
6. Main Process がsessionの固定providerと送信されたmodel、reasoning depth、実行optionの入力形式・権限設定を検証する。非空modelを必須とするが、SDK一覧への掲載やcatalog revisionを実行の条件にしない。不正な入力はturn開始保存・Provider起動前に拒否し、defaultや保存値へ置換しない
7. 検証済み`executionOptions`を独立したturn snapshotとしてprompt、coding plane adapter、最小turn記録へ渡し、provider-native実行へ変換する
   - `CodexAdapter`: file / folderのworkspace外accessはsession metadata `allowedAdditionalDirectories`からsandbox policyの`writableRoots`へ変換し、画像は`localImage` inputとして`turn/start`へ渡す。model、effort、approval、sandbox、service tier、reviewerは送信時の検証済み値を使う
   - `CopilotAdapter`: prompt composerの結果とattachmentを送る。file / folderは`session.send({ attachments })`の`file` / `directory`へ変換し、imageも`file` attachmentとして渡す。workspace外pathはWithMate側の`allowedAdditionalDirectories`判定を正本にする。`on-request`ではpermission requestをMain Processへ返し、Session UIのapproval cardと往復する。Electronではnative CLI binaryを明示して起動し、bootstrap failure時は診断ログに必要なerror metadataを残す
   - `ClaudeAdapter`: 共通prompt、検証済み添付、実行optionをSDK `query()`へ渡す。`resume`は保存済みの明示session IDだけを使い、承認・質問を共通pending UIへ返す
   - `OpenCodeAdapter`: 共通promptとfile URI、検証済みmodel／variantをnative Sessionへ渡す。明示threadと所有metadataを照合し、承認を共通の承認キュー、formを共通質問UIへ渡す
8. provider ownerがstream eventからsanitized live stateとprovider telemetryを組み立て、Main ProcessがIPCでSession Windowへ中継する。Codexのprojectionは共有Workerが所有し、transportと制御requestはMain Processに残す
   - live state には `approvalRequest` と `elicitationRequest` を含められる
   - quota telemetry は provider 単位、context telemetry は session 単位で memory cache する
   - Codexはnative `turn/completed`の`completed / failed / interrupted`をterminal outcomeの正本とする。`error`通知はdiagnosticとして扱い、terminal前の切断は失敗とする。transport終了はbounded cleanupとして扱う
9. turn 完了後に Main Process が `threadId` と assistant message を session store に反映する
10. Main Processが開始・終端の最小turnをSQLiteへ保存し、終端では通常本文・artifactと関連するmessage位置を確定する。stream中の累積snapshotを永続化しない
11. Renderer は Session summary invalidation と live state 購読を使って再描画する

## Prompt Composition Constraint

添付はproviderごとのtransportへ変換する。

- `Codex`
  - file / folder: session metadata `allowedAdditionalDirectories`をsandbox policyの`writableRoots`へ変換
  - image: structured input (`localImage`)
- `Copilot`
  - SDK native には `attachments` として `file` / `directory` attachment がある
  - `CopilotAdapter` はfile / folderに加えてimageも`file` attachmentとして扱う
- `Claude`
  - file / folderは検証済みpathを入力へ渡し、imageはSDKの画像入力へ変換する
- `OpenCode`
  - file / folder / imageをfile URIへ変換する。image／PDF／textの入力modalityをnative model能力と照合し、非対応添付を拒否する

workspace 外 path の access control は provider 任せにせず、WithMate が session metadata `allowedAdditionalDirectories` を正本にして先に判定する。

picker で選んだ file / folder / image も renderer 側では textarea に `@path` を挿入するだけで、実行直前の解決対象は textarea の `@path` のみとする。

共通promptは`composeProviderPrompt`で論理system本文とinput本文に分け、providerごとのtransportへ渡す。

詳細は `docs/design/prompt-composition.md` を参照する。

## Thread Management

- sessionごとにprovider固有の会話IDを保持する。Codexはturnごとの新しいApp Serverで保存済み`threadId`を`thread/resume`へ渡し、未作成時は`thread/start`する。Claudeは同じ保存fieldの明示IDをSDK `resume`へ渡し、未作成時は新規`query()`を使う。OpenCodeは明示IDの`session.get()`、未作成時は`session.create()`を使う
- Codexの`thread/resume`には`excludeTurns: true`を指定し、WithMateが利用しない過去turnの一括返送を省く。Codex側の会話履歴と保存済みIDは維持し、再開後の通知を処理する。新規`thread/start`には指定しない
- 実行後にproviderが返した会話IDをsession storeへ保存する
- OpenCodeはnative DB上のthread参照を`native:<ID>`として保存し、再開時に同じnative ID・workspace・incarnation由来のownerを照合する。公開済み`v6.3.29-preview.20`／`v6.3.29-preview.21`のWithMate専用DBにあるraw IDは、同梱CLI `2.2.5`で旧DBを開き、rootと全childを公式export／importでnative DBへ移す。ID、親子関係、owner、履歴を保持し、成功後にnative参照を保存する。旧DBとWithMateの会話は保持し、credentialを移さない。source／targetのowner・workspace・ID不一致、未解消pending、active thread、移行・再開失敗では送信せず明示エラーにし、新規threadを作って成功に置換しない
- model または reasoning depth を変更した場合も、その session の `threadId` は維持し、次回 turn は送信された runtime parameter で既存 thread / session の resume を試す
- Codexは毎turnの`thread/start` / `thread/resume`と`turn/start`へ送信時の実行optionを渡す
- Codex / Copilotのcoding credentialは`AppSettings.codingProviderSettings[providerId].apiKey`から解決する。Codexは設定値を優先し、未設定時は継承した`CODEX_API_KEY`を使う。キーがある場合だけApp Serverを`cli_auth_credentials_store="ephemeral"`で起動し、initialize後の`account/login/start`へ渡す。認証はprocess内に限定し、保存済みCLI認証を変更しない。キーがなければ既存CLI認証を使う。CopilotはSDK clientへ渡す。Claudeは既存CLI認証をSDKに任せ、WithMateのcredential設定へ取り込まない
- coding credential が変わった provider では既存 thread / adapter cache を再利用しないため、対象 session の `threadId` を空に戻す
- OpenCodeの認証はnative設定・既存credential・起動元環境へ任せ、WithMate専用keyを注入しない。保存済み`codingProviderSettings.opencode.apiKey`はstorage owner起動時に対象fieldだけ除去し、他providerのkey、provider設定、会話、threadを保持する。このcleanupは通常の設定変更によるthread invalidationを通さず、OpenCodeへkeyを自動コピーしない

理由:

- provider prompt は過去の `session.messages` を毎 turn 再送しない。会話継続は provider 側の `threadId` に依存する。そのため、model / reasoning depth 変更だけで `threadId` を消すと履歴が途切れる。
- Copilotはsettings key差分時にcacheを切り替えて`resumeSession(threadId, config)`を試す。Codexは新しいApp Serverへ明示IDと今回のruntime parameterを渡す。
- Codexの`thread/resume`が拒否された場合は保存済みIDを保持してエラーを返す。自動で新threadへ切り替えない。Copilotのstale session回復はError Handlingに従う。
- coding credential を切り替えたあとに旧 client / 旧 thread 文脈を引き継ぐと runtime 差し替えが不透明になる。
- そのため model / reasoning depth 変更は conversation continuity を優先し、credential 変更は security boundary として thread を切り替える。

## Session Metadata Dependency

adapter 実行に必要な保存済み session context:

- `session.id`
- `session.workspacePath`
- `session.provider`
- `session.allowedAdditionalDirectories`
- `session.characterId`
- `session.threadId`

実行値は保存済み session とは独立した送信時の `executionOptions` を正本にする。これは `model / reasoningEffort / approvalMode / codexSandboxMode / providerSandboxMode / codexSpeed / codexReviewer / customAgentName` を含む。

## Approval Modes

GUI・MCP・CLIでは `Auto Run / Auto Review / User / Safety Focused` の同じ4択を公開する。承認方針と確認時の判断担当は、内部で `approvalMode` と `codexReviewer` に分けて保存・捕捉する。通常のSession作成・送信APIに権限上書き引数は追加しない。Sandboxは対応Providerの独立設定であり、ApprovalによるOS隔離は保証しない。

| Approval       | Codex                                             | Claude                                                                  | Copilot                                                                             | OpenCode                                                         |
| -------------- | ------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Auto Run       | `never`。nativeのSandbox・禁止規則を上書きしない  | `bypassPermissions` ＋明示opt-in。SDKのdeny、hook、managed policyを維持 | 通常のpermission要求は `approve-once`。本人確認必須は手動へ、利用不能なら許可しない | native askへ `once`。native denyは上書きせず永続許可は発行しない |
| Auto Review    | `on-request` ＋native `auto_review`               | `auto` のnative審査                                                     | 適格な `on-request` を[WithMate仲介審査](withmate-auto-review.md)へ                 | 適格なnative askをWithMate仲介審査へ                             |
| User           | `on-request` ＋native `user`                      | `default`。現行どおりread-only以外を強制ask                             | SDKの確認要求を手動判断へ                                                           | native askを手動判断へ                                           |
| Safety Focused | `on-request` ＋native `user` で受けた実承認を拒否 | `default` でWithMateの強制askを追加せず、SDKの実承認を拒否              | SDKの通常read分類は通す。実ask、managed要求、readOnlyヒントだけのMCPは許可しない    | native `permission.asked` を拒否。事前許可とdenyはnativeのまま   |

Safety Focusedは承認不要の読取・nativeで既に許可された操作を止めず、実際に承認を求められれば読取／書込／shell等の種類にかかわらず拒否する。手動確認や自動審査は起動しない。一般の質問やその他の入力は承認と区別する。Copilot SDKの通常のpermission分類と、`promptRequest` や本人必須を示すmanaged／Assisted判定を区別する。Assisted通知の存在だけでは実確認ではなく、MCPの自己申告で実確認を許可しない。

Copilot／OpenCodeのAuto Reviewでは、委譲可能な承認要求を設定した審査Providerへ渡す。有効な `ask_user` の先頭だけを共通UIに公開して本人に確認する。委譲できない、審査先が未構成または利用不能、審査結果が得られない場合は手動に切り替えず不許可にする。選択は書き換えない。Codex／Claudeのネイティブ審査と通常の手動モードはこの扱いの対象外。Copilot／OpenCodeの明示UserとAuto Reviewには `withMateReviewerExplicit` を添えて保存し、未指定の旧値を明示Userとみなさない。通常の子Sessionは呼出元の明示Reviewerを継承する。Speed・Sandbox・Reviewerの実効性は別々に検証する。

既存の `untrusted` は従来の制限のまま（Codexのnative untrusted、Copilotのread-only分類）。新しい `safety-focused` に自動変換しない。Claudeの保存済み `accept-edits / dont-ask / plan` は対応する `acceptEdits / dontAsk / plan` を維持し、新規選択肢には出さない。旧 `allow-all / safety / provider-controlled` の読取時正規化と、保存履歴・捕捉済み受付、新規の初期値は変更しない。Claudeで使用中のnative permission modeが要求と異なる場合は失敗を通知する。

### 子Sessionへの承認設定の継承

新規の通常子（MCP／CLIの `create_child`）は、親の保存値や作成引数ではなく、呼出元の実行中Turnに捕捉された方針を使う。同一Providerの子には従来のApproval・Reviewer・Sandbox値を引き継ぐ。異なるProviderの子には、明示された4択の**承認要求への応答方針**を渡し、上表の宛先adapterで実行する。Codex・Claude・Copilot・OpenCode間の全12方向で同じ規則を使う。

| 呼出元Turnの設定・条件                                                             | 新規の異種子                                                                                                                                                                 |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auto Run／Safety Focused                                                           | それぞれ同じ方針を保存する。通常の実行や実承認は宛先のnativeルールに従い、権限を追加しない。                                                                                 |
| 明示User／Auto Review                                                              | Codex・Claudeならnative User／Auto Review。Copilot・OpenCodeなら明示マーカー付きで手動／WithMate仲介。仲介で審査できない場合は不許可にし、保存値は変えない。                 |
| 旧Copilot・OpenCodeの `on-request` でReviewer未指定                                | 共通SettingsのOn/Offにかかわらず、Codex・Claudeの子は従来どおりnative User、仲介対応の子は未指定のまま。親を明示Userに変換しない。                                           |
| Sandbox                                                                            | 制限付きの選択は異種の子に引き継がず、作成を拒否する。制限の指定がない場合も、非CodexからCodexへは従来どおり `read-only` で開始する。                                        |
| Copilotの選択済みCustom Agent                                                      | 捕捉した `customAgentName` が空白以外を含む場合、ツール制限を宛先で維持できるか確認できないため拒否する。名前から制限を推定せず、作成時の再探索・同名Agentへの置換はしない。 |
| Provider固有の旧Approval（`untrusted`、Claudeの `accept-edits / dont-ask / plan`） | 共通方針に置き換えず拒否する。                                                                                                                                               |

子の初期値は、作成元の Turn にアプリ共通の権限固定を適用する前の Approval と Sandbox を使って解決する。固定設定が有効なら、子も Turn 開始時に固定値で実行する。子の保存値には固定値を残さない。

子の作成はOS権限、native事前許可・禁止、管理者ルールや別Workspaceの設定を複製する操作ではない。宛先の強制deny・本人必須を上書きせず、OpenCode固有のSession移動・native subagent禁止も変えない。明示4択に写像できても上表の制限は独立して適用する。拒否時には子もlifecycle操作も作らない。作成済みの同一requestの再試行は受付済み設定を使う。通常送信（`enqueue`）は継承せず、宛先の保存設定を受付時に固定する。

## Speed

SessionのSpeedメニューから選ぶ。表示された候補は契約上の利用資格、追加料金の有無、実際の速度を保証しない。

- Codexは対応モデルでUltraFastを選べる。スレッドの既定値やSteer先の速度を変えないよう、新しいTurnだけに指定する。StandardとFastは旧版のCodexでも使えるよう従来の方式を維持する。
- ClaudeでFastが使えないと表示された場合はStandardを選び直す。`Fast (Requested)`は要求した速度で、実際に適用されたかは未確認。
- CopilotのFastはアカウントが対応する場合にAutoで選べる。切替に失敗した場合は実行中または履歴の操作欄を確認する。

## Sandbox Modes

Main と Auxiliary の composer は Approval とは別に Sandbox を表示する。選択は Session ごとに保存し、送信受付時に固定する。選択後に実行中の Turn の設定は変わらない。

| Provider    | 選べるモードと実行時の指定                                                                                                                                                                                                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | 従来の4択。Workspace Write With Network は App Server の `workspaceWrite` に `networkAccess: true` を渡す。                                                                                                                                                                                          |
| Antigravity | Workspace Write (Requested) は ACP 起動時に `--sandbox` を渡す。未指定時も同じ動作。非対応ホストでは [agy が隔離を有効にできない](https://antigravity.google/docs/sandbox/#if-the-sandbox-isnt-available) ため、表示は隔離の成立を表さない。Danger Full Access は `--sandbox=false` を渡す。         |
| Copilot     | Workspace Write With Network は SDK 1.0.34 の `sandboxConfig` で隔離を有効にし、外部・ローカル通信を許可する。Danger Full Access は隔離を無効にする。同じ指定を新規接続と再開に渡す。                                                                                                                |
| Claude      | Workspace Write は Agent SDK の `SandboxSettings` でコマンド隔離を有効にする。native Windows では隔離に対応していないため、新たに選べない。選択済みで隔離が使えない場合は隔離なしで実行せず失敗を返す。Danger Full Access はコマンド隔離を無効にする。いずれも Approval や管理ポリシーとは別の設定。 |
| OpenCode    | ツールの allow/deny は OS の隔離ではないため、Sandbox は表示しない。                                                                                                                                                                                                                                 |

Copilot と Claude は、未指定なら SDK に Sandbox を指定せず従来の動作を維持する。

Copilot の明示選択にはアプリ同梱か開発用 SDK の runtime が必要で、外部 CLI へは切り替えない。ローカル通信を制限して管理 HTTP MCP に接続できなくなる Read Only とネットワークなしの Workspace Write は選択できない。

応答の Details と実行読取には、送信時に記録された Sandbox の指定を表示する。隔離の実効状態や、記録から区別できない旧 Turn の非 Codex 選択は推定しない。

## Model Resolution Policy

- session metadata は選択状態を保存するが、turn の Provider 実行値は Main / Auxiliary の送信要求に含まれる `executionOptions` を使う
- Main ProcessはSessionの固定provider、非空model、Depthと実行optionの入力形式・権限設定を検証する。SDK model一覧は選択肢であり、実行の許可表にはしない
- 一覧更新は保存済み・現在選択、draft、thread、実行中turn、受付済みqueueの捕捉値を変更しない
- Depthは任意文字列または未指定を表現し、provider-native optionへ変換する。provider側の対応外値を別のDepthへclampしない
- 保存済みの値、provider defaultへの暗黙の置換はしない
- provider 実行時に拒否された場合も、そのまま session error として扱う

詳細は `docs/design/model-catalog.md` を参照する。

## Artifact Summary Policy

Codex App Serverのnative itemsとworkspace snapshot差分からsummaryを組み立てる。

- `fileChange` + snapshot diff -> changed files
- `commandExecution` -> activity summary
- `mcpToolCall` / `webSearch` / `plan` / `reasoning` -> activity summary
- approval -> run checks の provider-neutral canonical value
- usage -> run checks
- model / reasoning -> run checks

diff 本文は turn items からは直接取れないため、Main Process 側で `before / after` スナップショットを補完取得する。

CodexAdapter は `workspacePath + allowedAdditionalDirectories` ごとに process memory の `WorkspaceSnapshotIndex` を持つ。初回または invalidation 時は full rebuild し、全 session thread の invalidation 時は index cache も破棄する。その後の turn 開始時・終了時は index refresh を通して snapshot を取得する。

既存 file の mtime / size だけが変わった場合は、全 file 本文を読み直さず、変化した file だけ再読込する。

turn 終了後の snapshot は provider outcome に対する enrichment である。取得が deadline を超えても turn 自体を失敗へ変更しない。取得済み item から result を確定し、diff が不完全になり得ることを provider metadata と app log に残す。

`fileChange`だけで変更候補を確定でき、`commandExecution` / `mcpToolCall`のような副作用範囲が不明なoperationが無い場合は、候補ファイルだけをtrusted candidateとしてrefreshする。副作用範囲が不明な場合でも、directory構造とignore sourceが変わっていなければ、known fileのstat差分からincremental refreshする。directory mtime変化、ignore source変化、snapshot limit超過またはlimit hit状態、不確定なignore状態がある場合はfull rebuildへfallbackする。

- 実行前に `workspacePath + allowedAdditionalDirectories` 全体の text file snapshot を取る
- 初回以降は `WorkspaceSnapshotIndex` の snapshot を before として使い、turn 前に index refresh で外部変更を反映する
- 実行後はcompleted `fileChange`の候補ファイルだけをtrusted candidateとしてrefreshできる場合がある
- `commandExecution` / `mcpToolCall`がある場合も、directory構造とignore sourceが変わっていなければknown fileのstat差分だけでrefreshする
- directory 構造変化、ignore source 変化、limit 超過または limit hit 状態、不確定な ignore 状態では full rebuild へ戻す
- snapshot の除外判定は、workspace から親方向へ探索した `.gitignore` を使う
- `.git` は `.gitignore` に関係なく常に除外する
- Git 管理下なら Git root までの `.gitignore` を上から順に積む
- Git 管理下なら `.git/info/exclude` も Git root 基準の ignore source として使う
- Git 管理下でない場合は、workspace 直下と最初に見つかった親の `.gitignore` までを使う
- workspace 配下で見つかった nested `.gitignore` は、そのディレクトリ以下にだけ適用する
- snapshot は 1 file あたり 1 MiB、全体で 4,000 files / 16 MiB を上限にする
- skipped / limit hit がある場合は artifact `runChecks` に warning を残し、`Changed Files 0 件 = 変更なし` と断定しない
- `add`: `before = null`, `after = 実行後本文`
- `edit`: `before = 実行前 snapshot`, `after = 実行後本文`
- `delete`: `before = 実行前 snapshot`, `after = null`
- `ChangedFile.diffRows` は split diff viewer 向けに `add / edit / delete / modify / context` を持つ

## Streaming Policy

- provider固有のstreaming APIを使い、turn完了前の一時状態をRendererへ中継する
- providerの正常データを受信・配送する経路では、件数・容量だけでturnを拒否しない。不要なデータは後段へ渡す前に除き、処理済みの受信情報や余分な複製を早期に解放する。必要な本文・ツール結果・未解決の対話は保持し、実際の資源不足、通信・protocol・consumerの失敗は成功へ置き換えない
- Claude／Copilotのprogress配送は容量計測用のJSON複製や完了後のmacrotask待ちを行わず、consumerの実完了と実失敗を追跡する。Copilotはnative完了後に受付済みcallbackをdrainし、取消はそのdrainを待たない。Claudeは32 messageごとにmacrotaskへyieldして制御処理へ戻る
- live state には少なくとも次を含める
  - 最新の assistant text
  - 実行中 / 完了 / 失敗の step 一覧
  - usage
  - stream 中の error
  - 必要なら pending approval request
- Codex native itemsに`agentMessage`が複数ある場合、Session UIに表示するassistant textはarrival順に空行区切りで連結する
- Codexの一時的なstream errorは同一thread / turnの有効なitem activityで解除する。別scopeや未知itemへのdeltaでは解除せず、terminal後は確定した失敗理由を保持する
- live state は Main Process の memory 上だけに持ち、session DB へは保存しない
- Session Window を開き直した場合は、Main Process が保持している live state を再購読して復元する
- Session Window から `Cancel` を押した場合は、Main Process が保持している `AbortController` で provider 実行を中断する
- Claudeの個別approval / elicitation要求はSDKのrequest signalとturn signalを共通pending serviceまで渡す。要求取消ではresolverとlive表示を解除してから直列待機列の次要求を表示し、取消済みrequestIdへの回答は拒否する。待機列内の取消済み要求は表示せず、turn全体の取消・子プロセス実終了待ちとは区別する
- Copilot の approval request は Main Process が pending resolver を保持し、Session UI の `今回だけ許可 / 拒否` を受けて permission handler を再開する
- turn終端で通常履歴と最小turnを確定値で保存する
- canceled / failedでも、取得済みassistant textとnative itemsはpartial resultとして回収し、通常履歴の`Details`に残す

### Codex projection owner

CodexAdapterは同時turnで1つのprojection Workerを共有し、最後のturnを解放した時に停止する。Workerはopaque run IDごとにnative items、増分text cache、step projection、turn固有のredactorを保持する。次turnや別runへ本文・binding・API keyのcacheを流用しない。binding registry、logical turn、lease、transport、承認・取消、個別process cleanupのownerはMain Processに残す。

assistant／reasoningはitem単位で更新し、arrival順の全量連結とbounded previewを必要時だけ生成する。command deltaは全reasoningを走査せず、terminalの一括item適用後に集約する。変更していないstepは再projection・再redactionしない。表示に影響しない通知ではsnapshotを生成しないが、取得済みnative itemsと未知itemのraw情報は保持する。

scope内で専用分岐のない正常なnotificationは、受信ごとに`codex.run.unhandled-notification`をinfoで既存app logへ記録する。Workerはturn固有のredactorでAPI keyと既知binding情報を除去してから、session/thread/turn ID、methodとparamsを[app logの診断上限](app-log-base.md#provider-diagnostic-log-policy)に収め、Mainのloggerへ渡す。任意の秘密、会話、tool結果、path等の除去は保証しない。扱い済み通知（状態変更のない通知を含む）、scope外、Mainで処理する`serverRequest/resolved`、server requestはこの診断の対象ではない。診断はUI・通常履歴へ追加せず、terminal結果・順序・RPC処理を変更しない。

live更新は33msを目安に生成し、未完了のlive要求は1件とdirty flagだけを持つ。WorkerからMainへのstep配送は既存changesのupserts/removesだけとし、無変更operationのDetailsを再送しない。

Codex progressは`changes.snapshot = false`、stateのcollectionsは空配列とし、制御通知も同じ契約を使う。`SessionRuntimeService`はchangesを既存のMain live stateへ統合し、同ID更新の位置と追加順を維持する。

完全状態は`SessionObservabilityService`が保持し、Window再接続・snapshot取得・取消partialのconsumerへ返す。adapterに完全状態のMapを重複保持しない。他providerのsnapshot付きprogressはstateを利用する。

最後のdeltaの後にもtimerで最新表示へ追いつき、終了・取消時は最終changesをflushする。承認・取消・terminalの入力入口閉鎖とerror通知はlive timerを待たない。progressは一時的な表示の更新であり、保存queueを持たない。

stdio transportは正常な受信frame、未消費event、送信frameを件数・容量だけで拒否しない。通知・server requestは到着順に保持し、`nextEvent`で取り出した参照は直ちに解放する。FIFOは毎回配列全体を移動せず、消費済み領域をまとめて除去する。RPC応答はeventキューを経由せずIDで解決し、承認・質問・取消・追加入力の応答を塞がないためにstdout全体の読取を停止しない。不正UTF-8／JSON／envelope、通信断、実際のwrite失敗は引き続き失敗とする。

Worker clientは未応答commandの件数・容量だけで受付を拒否せず、容量計測用のJSON化も行わない。adapterは各turnの通知を最大32 eventまたは次のmacrotaskでまとめて配送し、未完了8 batchでは完了を待って次の配送へ進む。

通知の順序と各投影変更を保持し、32 event読取ごとにもyieldする。別threadの通知と不要な別turn通知はWorkerへ転送しないが、usage baselineに必要な過去turnのtokenUsageは保持する。

承認・質問・取消・terminalの制御はMainに残し、終了・取消・失敗時にも受信済みbatchを反映してpartialを回収する。5秒以内に応答しないWorkerやWorker異常では要求をrejectし、Mainでの全量projection fallbackや自動再実行をしない。

runの解放は先行commandの後に配送し、Workerのowner削除応答かWorker異常終了なしにclient登録だけを失わない。native itemsとredactorを孤立したownerとして保持し続けない。

最終assistant本文、operations、必要なprovider metadataはWorkerで集約・秘匿化する。artifactのfilesystem snapshot／diffはMainで補完する。live previewの長さでfinal本文を切らず、取消・失敗時も取得済みpartialを回収する。正常なWorker入力へ容量上限を適用しない。通常turnのraw JSONを独立して永続化しない。

## Error Handling

- provider 実行失敗時は Main Process が session を `runState=error` へ更新する
- Renderer に raw stack trace は出さず、UI 向けの失敗メッセージへ整形する
- Codex／OpenCode／Antigravityの失敗時は保存済み`threadId`を保持し、resume拒否を新threadの成功へ置き換えない。AntigravityのMainとAuxiliaryは、後続入力でも同じIDへ`session/resume`する。他providerのstale session回復は各adapterの契約に従う
- ユーザーキャンセル時は最小turnに `phase=canceled` を記録する
- setup 中の cancel intent も保持し、setup dependency または provider が abort 後に settle しない場合は cancel grace 後に呼び出しを収束させる。元処理が実際に終了するまでは同一 session の再送を拒否する
- Main は取消受付を live run の `cancellationState = requested`、cancel grace 後も未終了の処理を `terminating` として投影する。terminal Session の保存が `idle` を返しても取消待ちを解除せず、元処理と終端保存が終了して admission guard が解放された時に live 取消状態を解除・通知する。重複取消は同一 turn の要求として扱う
- 失敗時は最小turnに `phase=failed` とerror summaryを記録する
- canceled / failed のどちらでも、取得済みの `assistant text` / operations / artifact があれば捨てずに残す
- adapter は送出済み、または送出・実行結果が不明な入力を自動再送しない。応答ACK・本文・tool結果の欠落は未送出の根拠としない
- `CopilotAdapter` は `session.send()` の未呼出が確実で、取消でない場合に限り、`SessionNotFound` や stale connection による接続準備を同一turn内で一度だけ回復できる。cached Sessionとclient cacheを破棄し、保存済みthread IDの `resumeSession(threadId)` を試す。resume時にmissing sessionが確定した場合の `createSession()` は送出前のSession準備として扱う
- `CopilotAdapter` は `session.send()` の呼出後、ACKのrejectもeventの接続失敗も同一入力の再試行条件にしない。元の失敗と取得済みpartial resultを通常の終端処理へ返す
- DB reset は running session がある間は拒否し、そのエラーメッセージを renderer にそのまま返す

## 通常履歴と最小turn

- assistant本文と操作結果は通常履歴・artifactへ保存し、`Details`で閲覧する。操作の配列順を保持し、独立した順序台帳を設けない
- prompt、transport payload、raw event、本文tokenやstdout chunkごとの累積snapshotを別に保存しない
- 最小turnはphase、実行設定、message位置、thread、時刻、error summaryを保存し、取消・retry・実行履歴の関連付けに使う
- 保存失敗、結果不明、owner不一致を正常emptyや成功に変換せず、旧storage generationや削除済みownerへ書き戻さない

## Slash Command Routing

- slash commandはproviderへそのまま渡さない
- Renderer / Main Process が先に app command または session setting command として解釈する
- adapter は slash command 自体を parse せず、送信時に固定された実行 option を provider-native option へ変換する

## Agent / Skill Mapping

- skill 探索元は次を使う
  - `codingProviderSettings[providerId].skillRootPath` と任意の `skillRelativePath` から解決した provider skill root
  - workspace 標準 skill roots (`skills`, `.github/skills`, `.copilot/skills`, `.codex/skills`, `.claude/skills`, `.opencode/skills`)
- `codingProviderSettings[providerId].instructionRelativePath` は provider ごとの instruction file 設定として保持するが、skill 探索やprompt compositionでは参照しない
- 同名 skill は workspace 優先で dedupe する
- adapter は選択済み skill を provider ごとの prompt / option へ変換する
  - Codex: `$skill-name` mention
  - Copilot: explicit skill directive を prompt へ付加
  - Claude: 選択済みskillのpathを明示するdirectiveをpromptへ付加する。設定したskill root全体をSDKのnative Skill探索元として追加しない
  - OpenCode: skill名のdirectiveをpromptへ付加する。nativeのSkill探索はOpenCodeの設定に従い、任意同期先を自動登録しない
- `agent` は provider 専用 command とする
  - Codex: 未対応
  - Copilot: custom agent selection を session metadata に保存し、送信時に固定した選択値と `~/.copilot/agents`・workspace `.github/agents` から探索した agent catalog を adapter が `customAgents` / `agent` に変換する

## References

- `docs/design/prompt-composition.md`
- `docs/design/electron-session-store.md`
- `docs/design/model-catalog.md`
- `docs/design/coding-agent-capability-matrix.md`
