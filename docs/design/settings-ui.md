# Settings UI

画面横断の原則と操作部品の表現は[UI Design Guidelines](ui-design-guidelines.md)に従う。この文書はSettings Window固有の構成と操作条件を扱う。

## Goal

設定系の要素を `Home Window` から分離し、独立した `Settings Window` に集約する。
`Home Window` は session / character 管理ハブへ寄せ、設定編集は別 window で落ち着いて扱えるようにする。

## Decision

- 設定は `Home Window` から開く独立 `Settings Window` とする
- Character定義は`Characters` editorで管理し、Session開始時の`CharacterRuntimeSnapshot`をruntime promptへ渡す
- current 実装では `App`、`Prompt Context`、`Coding Agent Providers`、`Diagnostics`、`Repository Glossary`、`Storage Maintenance` を置く。microcopy catalogの編集面や保存設定は提供せず、残存するmicrocopy設定キーは起動時に削除してcurrent `AppSettings`へ読み戻さない
- Settings のsectionとprovider rowは意味上のgroupを保つが、入れ子の装飾card、重複するsection見出し、説明だけの空行は置かない
- Settings本文のApp、Prompt Context、Coding Agent Providers、Diagnostics、Repository Glossary、Storage Maintenance、Helpは、native disclosureで個別に開閉する。初期状態は開き、複数sectionを同時に開ける。閉じても子の編集面をunmountせず、draft・入力途中の値・既存の失敗情報を保持する。開閉だけでは設定を保存せず、開閉状態の永続化は行わない。Save Settingsと保存結果はsectionの外へ置く
- section内部では、AppのNotifications、Providerごとの設定とProvider File Settings、DiagnosticsのApplication Logsを独立したnative disclosureにする。親を閉じても子の開閉・入力途中・処理結果は維持する。
- `Settings Window` はfieldsetの内外でsection間の余白を24pxに揃え、直前の入力欄やfocus枠と区切り線を離す。内容が増えた場合は window 内スクロールで末尾まで操作できるようにする
- `Session Turn Notification`はturn完了・失敗、Codexの構造化質問、ローカルPRの作成・新版の通知に共通で適用する。`Notification Response Preview`は成功したturnの完了通知だけを対象とし、質問文や入力値は表示しない。通知の条件と復帰先は[Desktop UI](desktop-ui.md#windows-session-notifications)を参照する
- `Session Approval Notification`はMain／AuxiliaryのCodex・Copilot・Claude・OpenCodeの承認待ち通知を独立して切り替える。既定値は有効で、通知内容はSession名と承認待ちだけとし、承認内容やwarning、pathは表示しない
- file picker / save dialog は Main Process 側で開く
- Main Process側のsettings更新は`src-electron/settings/settings-catalog-service.ts`、SDK model取得は`src-electron/settings/provider-model-discovery-service.ts`が担当する。renderer側のprovider row組み立ては`src/settings/settings-view-model.ts`に寄せる

## Interaction

1. ユーザーが Home toolbar の `Settings` を押す
2. 独立した `Settings Window` が開く
3. App 表示設定、Prompt Context の2項目、coding provider の enable / disable と provider file settingsを編集して保存する。window が小さいときは内部スクロールで下端まで移動する
4. 結果は window 内の短いフィードバックで返す

設定編集で保存中に新しい変更が入った場合、保存済みの値だけを同期し、新しいdraftはdirtyのまま保持する。

操作結果は操作ごとに扱い、並行した別操作の成功で未解消の失敗理由を消さない。再操作の結果はその操作の失敗理由だけを更新・解消する。失敗は元の操作buttonの横のiconで示し、そのbuttonから再操作できる。診断原文はiconから非modal popoverで開き、元の操作を覆わずに画面内へ配置する。長文は内部scroll・選択でき、Escape・閉じるbuttonでは入口へfocusを戻し、入口の再操作・外側clickでも閉じる。入力修正が必要な案内はフィードバック領域へ直接表示する。未解消の失敗がある間は通常の結果通知を出さない。ユーザーによるdraft編集では結果通知をクリアする。

## Model Management

各 `Coding Agent Providers` の `Allow Orchestration` は、既存の `app_settings.coding_provider_settings_json` に `orchestrationAllowed` として保存する。`Enabled` およびモデルの有効状態とは独立し、新規・未設定のProviderではAntigravityを含めて既定でON。OFFでもProvider自体は無効にならず、本人のStandalone／Auxiliary会話に使える。OFFのProviderでは新しい統括Roleを選択できないが、審査役の選択は制限しない。既存のSession・Role・履歴・保存済み審査設定はそのまま残る。

`Coding Agent Providers`の各providerに`Models`入口を置き、同じSettings Windowの本文を共通の管理画面へ切り替える。検索とModel単位のcheckboxは4 provider共通とし、OpenCodeだけnativeサービスごとのcheckboxと配下のModel一覧を持つ。サービスOFFは個別設定を上書きせず、サービスONで元の個別設定へ戻る。

OpenCodeの接続先は、名前とModel件数を示す開閉buttonで配下一覧を折りたたむ。初期状態は閉とし、有効化checkboxは別の操作として配置する。開閉だけでは有効設定、draftのdirty状態、保存値を変更しない。検索中は一致する接続先を展開し、手動で閉じることもできる。検索語を変えると一致結果を再展開し、検索を解除すると通常時の開閉状態へ戻す。開閉状態は画面内だけで保持し、永続化しない。

Model一覧の先頭に`Enable All`／`Disable All`を置く。OpenCodeでは展開した接続先ごと、非階層Providerでは検索欄の下に配置し、画面内の表示範囲だけでなく対象一覧の全Modelを一括変更する。検索中は`Enable Matches`／`Disable Matches`とし、その接続先またはProvider内の検索一致Modelだけを対象とする。接続先の有効設定は変更せず、Providerまたは接続先がOFFの間は個別checkboxと同様に一括操作も無効にする。全対象が変更済みの場合も対応するbuttonを無効にし、不要なdraft更新を行わない。

一括変更の直後は管理画面headerに`Undo`を示し、直前の一括変更前の混在した個別設定へ戻せる。検索・折りたたみや対象一覧の消失では取り消せる状態を維持し、次の一括変更は取り消し対象を置き換える。個別Model／接続先の編集、保存などによる管理画面外からの無効化設定の置換、管理画面を離れる操作で取り消し対象を破棄する。一括変更も既存draftへ反映し、既存の`Save Settings`で確定する。

現在のSDK cacheから一覧を作り、cacheから消えた保存済みの無効IDも再有効化できる形で表示する。検索・自然順は通常のModel pickerと共有し、管理画面のcheckbox操作とは分離する。cache更新で編集中draftや検索文字列、操作中の行のfocusを失わない。取得中・失敗は対象領域で表示する。

`Back`はproviderの`Models`入口へfocusを戻し、編集内容を単一の`AppSettings draft`へ保持する。既存の`Save Settings` footerとdirty判定を共用し、独立した保存、Window、設定storeは追加しない。

## Runtime Policy

### Settings Runtime

- Main Process側の`app settings`更新、rollback、関連session／telemetry invalidationは`SettingsCatalogService`が担当する
- renderer 側では `HomeApp.tsx` が storage 正規化を直接持たず、`home-settings-view-model` の derived data を使って provider row を描画する
- renderer 側の provider settings draft 更新は `home-settings-draft` の pure function を経由する
- provider file settings の directory / file picker は、`Root Directory` 配下で選ばれた path だけを相対 path として draft へ反映する
- `HomeApp.tsx` は provider settings を別 state で持たず、単一の `AppSettings draft` を編集する
- save時のpayloadは`settings-view-model`が設定draftから組み立てる。SDK model一覧の取得を待たず、設定保存でSessionのmodel／Depthを変更しない
- Settings Windowはapp settingsを取得し、失敗は対象領域で再試行する。無関係な取得の完了や再試行で編集中draftを初期化しない。表示は共通spinnerとaccessible status/busyへ集約し、正常な読込中にLoading文字列を重ねない
- App Versionは起動中のMain Processから取得し、設定の読込・保存とは独立して表示する。取得失敗時は表示箇所で再試行できる。
- Settings Windowのsaveの文言組み立てと戻り値解釈は`settings-actions`が担当する
- Settings 保存成功時は renderer 側で戻り値の `appSettings` を draft に同期し、dirty 状態を解消する。完了後に常設の成功説明を残さない
- Settings の save が成功しても、その待機中に加えられた変更は上書きせず、`Unsaved Changes` として draft に残す
- 未保存の変更がある Settings ウィンドウを閉じると、破棄の確認を表示する。`Cancel` では変更を保持し、`Discard And Close` で破棄して閉じる。未編集、または保存後に変更していなければ確認なしで閉じる。
- Keyboard Shortcuts の登録待ちでは、修飾キーなしの `Escape` で割当を変えず一覧へ戻る。
- Session Windowから変更するHeader・Action Dock・Side Paneの復元設定は即時適用する。Mainは変更項目の現在値を保持して設定再取得へ反映し、DBへの任意checkpointは別ラインで行う。保存失敗は診断ログへ残し、表示や操作は巻き戻さない。Settings Windowの明示的なSaveとは保存保証を分ける
- Settings Window の Diagnostics 表示は`SettingsContent.tsx`が担当し、操作導線はfolder openとSettings saveに限定する
- Character editor は Settings Window から分離し、Home の `Characters` panel から開く独立 `Character Editor Window` で扱う。
- `character.md` の validation error は `Character Editor Window` の raw editor 操作結果として表示する。
