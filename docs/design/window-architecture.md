# Window Architecture

## PDF readerの隔離境界

`src/pdf-reader/`の変更はHMRでは反映されません。`npm run build:pdf-reader`で再buildし、File Previewの`Reload`で読み直してください。

## Home rendererの実装方針

Home関連の追加・修正では、`HomeApp`への責務集中を抑えるため、変更対象の責務を独立して保守できるまとまりで分離する。`HomeApp`は画面の組立てと機能間の接続を中心とする。

機能固有の状態・取得・購読・副作用は専用hook、表示はcomponent、純粋処理はhelperなど、責務に適した単位へまとめる。既存の仕組みを利用し、状態の所有とlifecycleを明確にして、既存の動作契約を維持する。

分離は変更対象と、その責務を成立させるために必要な既存の結線に限定する。軽微な修正ごとの分割を必須にせず、行数だけによる細分化、汎用基盤や無関係な全面整理を増やさない。
