# Provider Adapter

providerの実行をMainに置くことで、既存CLIの認証を利用しながら、Rendererへ実行権限を渡さずに、会話の実行と保存の管理元を揃えます。

## Copilot

Custom Agentを使う場合は、Copilotが読むリポジトリまたは利用者の設定にAgentを置きます。手動選択に出したくない定義は `user-invocable: false` を使います。

## Antigravity

`Steer` は公式フックに応答して指示を引き渡した時点で受理します。会話への再表示や添付画像の読取結果は待ちません。引き渡し前にTurnが終われば未送信、応答途中で切断すれば結果不明とし、別Turnへの振替や自動再送はしません。

## Thread Management

公開済みのOpenCode SessionでWithMate専用DBにあった会話は、旧DBと履歴を維持して移行します。移行できなかった場合は新規会話で続けるのではなく、エラーを確認してください。

OpenCode側で認証先を変えても、同じnative DBの保存済み会話は自動で分かれません。以前の会話の文脈を引き継がせたくない場合は、切り替え後にWithMateで別のSessionを作成してください。

ClaudeのSDK transcriptはClaude側の保存です。WithMateの会話履歴を削除しても、Claude側の履歴は別に確認してください。

## Orchestration

`Allow Orchestration` はWithMateによるAgent間操作の参加設定であり、候補の取得やキュー受付は実行許可を確定しない。本人への質問や本人の回答・承認、Providerのネイティブ機能には適用しない。

## Approval Modes

Sandboxは対応Providerの独立設定であり、ApprovalによるOS隔離は保証しない。

Safety Focusedは承認不要の読取・nativeで既に許可された操作を止めず、実際に承認を求められれば拒否する。一般の質問やその他の入力は承認と区別する。

子の作成は、OS権限やProvider側の事前許可・禁止、管理者ルール、別Workspaceの設定を複製する操作ではない。子の作業に必要な許可は宛先の環境で確認する。

## Speed

SessionのSpeedメニューから選ぶ。表示された候補は契約上の利用資格、追加料金の有無、実際の速度を保証しない。

- ClaudeでFastが使えないと表示された場合はStandardを選び直す。`Fast (Requested)`は要求した速度で、実際に適用されたかは未確認。
- CopilotのFastはアカウントが対応する場合にAutoで選べる。切替に失敗した場合は実行中または履歴の操作欄を確認する。
- agy 1.5.19の個人契約では、モデルとDepthを固定したFast切替を公式経路で確認できなかった。他のモデル分類や別契約をFastの代わりにしない。

## Sandbox Modes

- Antigravityの `Workspace Write (Requested)` は隔離の成立を示しません。[非対応ホストでのagyの動作](https://antigravity.google/docs/sandbox/#if-the-sandbox-isnt-available)を確認してください。
- Claudeのnative Windowsではコマンドの隔離を利用できません。Approvalや管理ポリシーとは別です。
- Copilotでローカル通信を制限すると管理HTTP MCPに接続できないため、ネットワークなしのSandboxは選択肢に含めていません。
