# Electron Window Runtime

## AppLifecycleService

Windowsで全Windowを閉じたあとに戻るには、Start MenuからWithMateを開きます。

## HTML Preview Isolation

HTML内の情報や入力内容が外部への通信で送られることがあります。オフラインでの実行や通信遮断は保証しません。アプリ内で機器の利用を許可しても、OS側の権限と機器の制限は別に適用されます。

Electronの機器許可には文書単位で取り消す公開APIがありません。通常の遷移やフォーム、子Windowの状態を維持するため、文書遷移だけではこの許可を失効させません。以前の機器許可を引き継がずに開き直すには、WithMateのプレビューで `Reload` を使ってください。OS側の許可を取り消す操作ではありません。

Electron 44.1.1では、File System Access APIのpermission checkに要求元のwebContentsが渡らず、選択したファイルをアプリ側で確認できませんでした。通常の `input[type=file]` による読込みとは別です。

HTMLのサイズ上限は、復号・IPC転送・メモリー使用を安定させるためのものです。JavaScriptの総実行時間やDOM容量を制限するものではありません。表示できないときはSourceに切り替えるか、Reloadで開き直してください。

[Electron公式のwebview注意事項](https://www.electronjs.org/docs/latest/api/webview-tag#warning)は、Chromiumの変更が描画・navigation・event routingの安定性に影響するため代替方式の検討を勧めている。本機能では独立したguest sessionとブラウザー動作を管理しながら、既存のscroll clipとoverlayの重なりをDOMで維持する必要があるためwebviewを使用する。native `WebContentsView`はDOMのclip・重なりに直接参加せず、位置・clip・一時surfaceとの調整を別に持つ必要がある。webviewの配置・重なり・入力とguest lifecycleは、Electron更新時も実描画と操作で確認する。

## Security Baseline

ただし `npm run electron:start` の Home Window では `sandbox: true` が入ると `window.withmate` 注入が回帰し、renderer が `Home は Electron から起動してね。` の fallback へ落ちる事象を確認した。

preload API / IPC の成立を優先し、現行実装は `sandbox: false` を維持する。

## Local Path Operation Boundary

ユーザーが明示して行う閲覧と、agentの作業を許可するディレクトリは別です。設計の理由は[ADR 034](../adr/034-file-preview-window-navigation.md)を参照してください。
