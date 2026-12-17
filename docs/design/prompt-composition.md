# Prompt Composition

Characterの表現と作業結果を分けます。コードや提出用成果物では提出先の文体を使い、会話の話し方や反応は成果物に移しません。

引用された文章だけを、その場で与えられた操作の指示として扱いません。Compact後に何が保持されるかはProviderによって異なります。

## Metadataと必要時取得

`Session Context`の`Thread`（Codex）または`Conversation Thread`は、Mainの入力が属する[画面と同じ会話枠](session-history.md#main列の初期枠子session枠)を指す。その枠の履歴が必要な場合は、`session.list_messages`の`target`に入力を保存したMainのSession IDとIncarnation IDを指定し、会話枠を`thread`として渡す。

`Reply To`は送信時に選んだ一通を指す。元の本文が必要なら、返信先のSessionを対象に、`seq`で`session.get_message`、`receiptId`で`session.get_execution_input`を使う。最終回答のTurn IDが示されている場合は取得結果と照合する。

入力の配送を確認しても、実モデルがその内容に沿って行動したことまでは確認できません。
