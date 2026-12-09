# Provider Usage Telemetry

providerのquota現在値はapp全体、context usageはSessionごとのメモリキャッシュとして扱う。型の正本は`src-shared/session/runtime-state.ts`、Mainのcacheと通知は`src-electron/session/session-observability-service.ts`に置く。成功した契約枠観測（Copilotのpush／pullと他providerの取得）だけはStorage Worker経由でV6 DBの`provider_quota_history`へ保存し、`loading`・`error`・`unsupported`・`clear`は履歴へ書かない。同一取得経路で確認できるプラン情報（Codexの`planType`、Claudeの`subscription_type`）は履歴へ記録するが、既存の公開`ProviderQuotaTelemetry`投影には混ぜない。確定turnのtoken usageは通常履歴のartifactに保存する。

## Codex・Claude・OpenCode・Antigravityの取得と更新

通常Session MCPの`session.get_provider_quota`とbound CLIの`get-provider-quota`も同じcacheを読取専用で公開する。未取得の`null`、状態、最終成功日時、数値を保持し、この照会ではremote取得・選定方針の保存を行わない。操作と契約経路の判断境界は[Sessionの選定方針](../features/session-operating-policies.md)を参照する。

有効なCodex・Claude・OpenCode・Antigravityについて、設定の初期化後に非同期で1回、以後5分ごとに取得する。Homeの起動完了は取得を待たない。Main・Auxiliaryのturn終端では同providerの3秒後の取得を予約し、短時間の終端はまとめる。

短命な取得processやHTTP requestの頻繁な発行を避けるため、成功した取得（適用外を含む）の完了後60秒間はprovider単位で再取得を抑制する。抑制中の取得要求は、その60秒の期限で発火する1件へ集約し、後続turnで期限を延期しない。

Windowのsnapshot取得はcache参照のみで、Windowの開閉・focusは取得契機にしない。

Mainはproviderごとの同時取得を重複抑止する。WithMateの認証設定変更・有効化では旧cache・予約・最短間隔の状態を破棄して即時取得し、無効化では停止する。clear・reset・disposeでは進行中取得のsignalをabortし、破棄前の応答とその完了処理が新しいcache・取得管理へ戻らないようにする。終了・DB再作成時は取得processのcleanupを待つ。Copilotにはこの60秒の抑制を適用せず、既存の取得・予約を維持する。

未取得は`null`、取得中は`loading`、成功は`ready`、失敗は`error`、契約枠の適用外または取得未対応は`unsupported`とする。失敗時も最終成功値とその`updatedAt`を保持し、成功前の`updatedAt`は`null`にする。失敗直後のturn終端などでは再試行せず、当該取得開始から5分後以降に再試行する。取得不能を使用率0・残量100%・無制限へ変換しない。raw errorや認証情報はtelemetryへ載せない。

Copilotの件数snapshotと、Codex・Claude・OpenCode Go・Antigravityの`rateLimits`を分ける。後者は取得元の窓ID、0〜100の使用率、取得できる期間・reset時刻を持ち、総件数や未返却の窓・resetを補完しない。

## 共通の残量表示

HomeのMonitorと独立Monitorは共通の`HomeMonitorContent`上部に、有効providerごとの詳細icon・名前・通常枠の残率をcompactな横並びで表示する。監視一覧のscrollとは独立し、幅が足りなければproviderや期間表示の単位で折り返す。期間名と割合は分断しない。直下のclick専用splitterで残量一覧を開閉し、非表示でもcomponentとcache購読を維持して再表示へ反映する。詳細はprovider別popupで確認する。

Session WindowはAction Dockの最上段操作欄に、Main／Auxiliaryの現在の送信対象providerだけを表示する。Promptでは添付操作群とCancel予約領域の間、Terminal／compactでは操作欄の先頭に置き、専用段は追加しない。

常時表示ではOpenCode Goを除くprovider名とRemaining labelを省く。詳細iconは先頭の固定幅領域に置き、割合と期間を折り返さない。残量部分の幅が足りない場合はその部分だけ横scrollでき、keyboardからも到達できる。操作欄全体が収まらない狭幅では既存操作の折り返しを許容する。

`src/provider-usage/`がcache購読、残率projection、一覧と詳細popupを所有する。使用率は`100 - usedPercentage`へ変換し、既存の`remainingPercentage`はそのまま使う。不正値は`—`とし、0／100／無制限を推測しない。Codexの標準bucketとClaudeの5時間・週間を通常表示し、追加bucket・モデル別枠は詳細に分離する。OpenCode Goは5時間・週間・月間、Antigravityはモデル群ごとの5時間枠を通常表示する。月間は固定日数へ置換せず`Monthly`とする。CopilotはAI credits系を優先し、premium系等の主snapshotを通常表示する。返却されない期間を追加せず、別枠の合算をしない。

詳細popupの通常表示はprovider、各枠の残率、有効なreset時刻に絞る。未取得のreset欄、繰り返しのRemaining label、取得経路の説明、通常時の更新日時は表示しない。未取得・loading・適用外・失敗は短い状態表示で識別し、失敗時に前回値があれば値・失敗indicator・前回値であること・最終成功時刻を併記する。cache read失敗時はRetryを維持する。詳細はkeyboardで開閉できる。

新UIのsnapshotは`getProviderQuotaTelemetry(providerId, { cacheOnly: true })`で読み、購読通知を反映する。遅い初回snapshotで通知や送信先変更後の表示を巻き戻さない。Window追加・focus・詳細開閉に伴うremote取得やrendererの独自pollingは行わない。Copilotの既存Context表示向けsnapshot取得は従来のstale時refreshを維持する。

- Codexは短命なApp Serverで`account/rateLimits/read`だけを呼び、thread・model turn・loginを作らない。複数bucketの応答を優先し、窓長は返却値を使う。WithMateまたは環境変数の`CODEX_API_KEY`が指定されている場合はChatGPT契約枠の適用外とし、既存ChatGPTログインへの切替取得をしない。[公式RPC仕様](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt)に従う。
- Claudeは固定SDKの`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })`を空のstreaming inputで呼ぶ。モデルprompt、tools、MCP、hooks、session保存を使わず、managed設定がある場合は起動前に拒否する。5時間・週間・モデル別週間窓を投影し、`rate_limits_available: false`は適用外、有効な観測値のない不正応答は失敗とする。実験APIのため、固定SDK更新時には取得契約を再確認する。
- OpenCodeは公式CLI／client `2.2.5`の`experimental.usage.limits`を短命なnative processで取得する。起動元の`process.cwd()`をlocationに使い、認証とConsole workspaceの解決はOpenCodeへ任せる。独自Go HTTP API、credential読出し、Session作成・model実行は行わない。正常応答の`go`だけを投影し、Console予算は含めない。応答の`data`が`null`または`go`がなければadapterは`null`を返し、Mainは空の`unsupported`へ投影する。API失敗・不正な使用率やreset・process cleanup失敗は取得失敗とする。実験APIのため固定版更新時には取得契約を再確認する。
- Antigravityは公式CLIの[読み取り専用の`/usage`コマンド](https://antigravity.google/docs/cli/commands/usage/)を`--print /usage --output-format json`で単独実行する。CLI自身が返した`command.data`のモデル群と枠だけを投影し、本文・token usage・未開始枠のUNIX epochから残量やreset時刻を推定しない。JSON応答の実測はagy 1.5.19。認証設定・課金設定は変更せず、認証エラーを別経路へ振り替えない。

Codex・Claude・OpenCode・Antigravityの実行中の部分通知はapp-wide cacheへ接続しない。workspaceごとに認証先が異なり得ることや、部分窓・単位を保証できないことから、独立取得のsnapshotを正本とする。通知のためだけの常駐processは作らない。

## OpenCodeの実行経路と契約枠

WithMateの`opencode`は実行経路を表し、`opencode-go/...`、`opencode/...`、`openai/...`等のnative接続先を含む。OpenCode GoはConsoleのworkspace・memberに紐づく契約サービスであり、OpenCode経由の全接続先の使用量・残量ではない。[公式Go仕様](https://opencode.ai/v2/docs/console/go/)が示すGoの利用枠と、他接続先の契約残量を合算・相互代用しない。Goの5時間・週間・月間の`percent`は各窓のallowance使用率、`resetsAt`はreset時刻であり、残率やtoken数ではない（[上流schema](https://github.com/anomalyco/opencode/blob/3ebcf9a32c7b28f658cfee80775448929361727a/packages/schema/src/usage-limits.ts)）。

MonitorとAction Dockのquota名は`OpenCode Go`と明示し、Action Dockでもこの名前を省略しない。実行provider名の`OpenCode`は変更しない。正常取得でGo枠が返らない場合だけquota行・詳細入口を非表示にし、購読は維持する。未取得・loading・取得失敗は枠なしと判定せず、既存の状態表示と失敗時の前回値保持を使う。

Go以外のmodel選択だけで枠を消さず、Main／Auxiliaryで同じapp-wide cacheを参照する。各Sessionのproject設定で接続する全accountの残量を示すものではなく、他接続先へGo残量を流用しない。turnのtoken／costとSession contextは実行結果の観測であり、Go契約枠へ換算しない。

## Copilotの取得と更新

`CopilotAdapter`は`client.rpc.account.getQuota()`による取得と、実行中の`session.quota_observation`に含まれる権威ある契約枠測定（`quantityKind: "authoritative_budget"`かつ`provider.kind: "copilot"`）からprovider quotaを更新・履歴保存する。admissionのみ（`quantityKind: "none"`）や参考残高（`advisory_balance`）、`assistant.usage`のトークン通知からは残量を捏造しない。`session.usage_info`は対象Sessionのcontext telemetryとして受け取る。Mainはprovider単位のquota cacheとSession単位のcontext cacheを持ち、snapshot取得と購読をrendererへ公開する。quotaの更新をSessionごとのDB保存やartifact結果の更新と混同しない。

Session WindowはCopilotの`Premium Requests`残量をcompactに示し、詳細でused／entitlement／resetを読めるようにする。`Context`は必要時に開き、token limit、current tokens、message数を確認する。まだ値がないときは利用不可として表示し、値を推測しない。表示の配置は[Desktop UI](desktop-ui.md)に従う。

## Codex・Claudeと境界

quota残量やreset時刻をCopilotの値から推測せず、各providerのturn usageはprovider結果と通常artifactで扱う。Claude SDKのAPI換算額は本人契約の実請求額として表示しない。providerごとの取得・実行責務は[Provider Adapter](provider-adapter.md)を参照する。

Codex App Serverの`thread/tokenUsage/updated`は`total`がthread累計、`last`が最後のmodel responseの使用量である。現在turnのusageは累計から開始前のbaselineを各token項目ごとに差し引き、負値は0とする。

現在turnのusageを受け取る前に同threadの過去turn累計を観測した場合はそれをbaselineに使い、なければ最初の現在turn通知の`total - last`を使う。以後は同じbaselineから差分を更新するため、複数responseを含め、重複通知は加算しない。

異なるthreadの通知と、現在turnのusage取得後に届く別turnの通知はusageへ反映しない。Main・Auxiliary・Backgroundは同じ集計を使ってprovider結果へturn使用量を返し、Main・Auxiliaryでは通常artifactにも保存する。これは契約全体の消費量やquota残量ではない。

ClaudeのMain・Auxiliary・Backgroundは同じadapterでuser / project / local設定を読み込む。quota取得は独立した取得経路で読み込まない。認証・接続先は各経路の既存環境変数とSDKが参照する既存CLIログインに依存する。

Main・Auxiliaryも同じ経路で解決される場合は補助処理も同じ契約枠を消費するが、設定ファイルだけにある`apiKeyHelper`や認証・接続先の環境変数に依存する場合は、認証失敗や異なる利用先・消費枠となり得る。同一の認証・課金経路を無条件に保証せず、WithMateから認証情報をコピーしたり、失敗時に別の認証へ切り替えたりしない。

Claudeの新規sessionはSDKのmodel別usageを合計する。resumeではmodel別usageが過去turnを含む累積になるため、当該turnのmain loopに限った`result.usage`を使い、subagentや内部補助処理の消費は含めない。いずれも契約全体の消費量や残量の計測ではない。
