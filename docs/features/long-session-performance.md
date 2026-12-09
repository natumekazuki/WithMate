# 長いSessionの性能改善

## 会話読込みの計測

`scripts/benchmarks/benchmark-conversation-storage.mjs`は一時DBへMainと20個のAuxiliaryを各6,000件・本文1KiBで作成し、productionのstorage Worker経由で取得件数・本文bytes・JSON応答bytes・所要時間・メモリを記録します。保存先は検証用の空ディレクトリーを明示します。

```powershell
node --import tsx scripts/benchmarks/benchmark-conversation-storage.mjs --mode view --label current --output-dir <検証用ディレクトリー>
```

`scripts/benchmarks/benchmark-conversation-loading.cjs`は合成API fixtureと実Electron IPC・rendererを使い、非表示Windowで初回読込み、Auxiliary反復切替、processメモリ、描画・操作を記録します。通常アプリのuserDataは使いません。`npm run build:renderer`後に実行します。

```powershell
npx --no-install electron scripts/benchmarks/benchmark-conversation-loading.cjs --page-size 60 --label current --output-dir <検証用ディレクトリー> --verify-ui
```

JSON応答bytesはIPC framingを含まない見積りです。メモリは強制GCを行わない観測値で、Workerは別processではなくthreadです。単回の時間・メモリ値を実利用環境の改善保証として扱いません。保存境界の計測とrenderer fixtureの操作確認を分けて評価します。

## 関連文書

- [Electron Session Store](../design/electron-session-store.md)
