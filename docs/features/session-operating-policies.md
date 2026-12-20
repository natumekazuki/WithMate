# Sessionの選定方針とWorktree配置

端末共通のProvider／Model選定基準、実行設定の目安、契約経路の利用方針と、Git Worktreeの配置ルールを保存します。Codex・Copilot・Claude・OpenCodeの通常Sessionから、Session MCPとbound CLIで同じ内容を扱えます。GUIの設定画面はありません。

Worktreeを新しく用意する直前には`session.resolve_worktree`へ対象repositoryのWorkspaceとbranch名を渡します。既存Worktreeの利用と新規作成候補を区別し、Git操作・base branch・作成先の占有・Workspaceの適否を別途確認します。照会自体はGitや設定を変更しません。

## 操作

操作ごとのCLI入力形式・説明を調べるには、通常Sessionから `withmate-session schema` を実行します。

## 恒久設定と単発指示の境界

設定操作は、ユーザーが恒久的な方針の登録・変更・解除を指示した場合だけ使います。「今回だけ深い推論を使う」「この作業だけ別の配置先を使う」、作業結果、評価やAgentの改善提案を恒久設定へ自動反映しません。通常のルールでは参照タイミングを案内し、登録・更新を促しません。外部のProvider管理ルールファイルもWithMateから書き換えません。

### 選定方針の入力例

以下は設定内容の形式例で、同梱の推奨値や利用可能性の保証ではありません。

```json
{
  "policy": {
    "selectionCriteria": "期待する成果と判断の難しさからProviderとModelを選ぶ。Roleだけでは固定しない。",
    "executionGuidelines": "不確実な判断には深いDepthを検討する。対話で素早い応答が必要なら、利用枠の消費や費用に見合うかを考えてSpeedを選ぶ。ApprovalとSandboxは依頼の許可範囲に従う。",
    "contractRoutes": [
      {
        "name": "Codex subscription",
        "provider": "codex",
        "conditions": "対象の契約枠と取得状態を確認して使う。"
      },
      {
        "name": "OpenAI API through OpenCode",
        "provider": "opencode",
        "nativeProviderId": "openai",
        "conditions": "従量課金経路の利用を許可された場合のみ。Modelは実catalogから選ぶ。"
      }
    ]
  }
}
```

catalogへの掲載、名前の`Free`表記、別経路の残量だけから、無料・利用可能・利用許可済みと判断しません。

古い成功値と`error`は最新成功ではありません。不明・空・未対応を使用量ゼロ、残量100%、無制限へ読み替えません。OpenCodeの観測はOpenCode Go枠であり、他native接続先の残量へ流用しません。契約と実行経路の違いは[Provider Usage Telemetry](../design/provider-usage-telemetry.md)を参照してください。

## Worktreeの配置

端末rootの例は`{"rootPath":"C:/user/GitWorktree"}`、repository別ルールの例は次のとおりです。

```json
{
  "rule": {
    "categoryPath": "Electron",
    "repositoryName": "WithMate",
    "layout": "{repository}/{branch}"
  }
}
```

この例で `feat/issue-938` の新規候補は `C:/user/GitWorktree/Electron/WithMate/feat/issue-938` です。

リポジトリを移動した後は、`session.repository_move` または `withmate-session repository-move` で既存IDの登録先を変更できます。配置ルールは同じIDに残るため、設定し直す必要はありません。この操作はファイルを移動しません。
