import assert from "node:assert/strict";
import path from "node:path";
import { it } from "node:test";
import {
  composeProviderInput,
  composeProviderPrompt,
} from "../../src-electron/providers/provider-prompt.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import type { RunSessionTurnInput } from "../../src-electron/providers/provider-runtime.js";
import { CodexAdapter } from "../../src-electron/providers/codex/codex-adapter.js";
import { CopilotAdapter } from "../../src-electron/providers/copilot/copilot-adapter.js";
import { ClaudeAdapter } from "../../src-electron/providers/claude/claude-adapter.js";
import { OpenCodeAdapter } from "../../src-electron/providers/opencode/opencode-adapter.js";
import {
  formatLocalPrReviewNotice,
  type LocalPrReviewNotice,
} from "../../src-shared/local-pr/local-pr-review-notice.js";

/** 人格スナップショットと通常の実行Roleを持つ、新規Sessionの共通プロンプト素材を組み立てる。 */
function input(): RunSessionTurnInput {
  const session = buildNewSession({
    id: "sample",
    taskTitle: "Task",
    workspacePath: "C:/work",
    workspaceLabel: "Workspace",
    branch: "",
    characterId: "azki",
    character: "AZKi",
    characterIconPath: "",
    characterThemeColors: { main: "#fff", sub: "#000" },
    approvalMode: "on-request",
  });
  session.sessionRole = "executor";
  session.characterRuntimeSnapshot = {
    characterId: "azki",
    name: "AZKi",
    description: "公開紹介",
    iconFilePath: "",
    theme: session.characterThemeColors,
    definitionMarkdown:
      "---\nschema: withmate.character.v1\nname: AZKi\n---\n# Kernel\n人格の正本文。",
    definitionSha256: "definition",
    definitionByteSize: 100,
    snapshotAt: "2026-11-01T00:00:00Z",
  };
  return {
    session,
    executionOptions: captureSessionExecutionOptions(session),
    providerCatalog: {
      id: "codex",
      label: "Codex",
      defaultModelId: session.model,
      defaultReasoningEffort: session.reasoningEffort,
      models: [],
    },
    appSettings: createDefaultAppSettings(),
    userMessage: "依頼本文",
    attachments: [],
    currentDateTime: "2026-11-01T12:00:00.000+09:00",
    sessionFolderPath: "C:/session-files/sample",
    crewFolderPath: "C:/crew-files/sample",
  };
}

/** 空でない固定指示は前後の空白を除かずシステム側に置き、空文字列の場合はセクション自体を取り除く。 */
it("composes verbatim Session Instructions or omits the section", () => {
  const base = input();
  const baseline = composeProviderPrompt(base);
  for (const body of [" \r\n手順 🧪\n  ", " \n "]) {
    const prompt = composeProviderPrompt({
      ...base,
      sessionInstructions: body,
    });
    assert.equal(
      prompt.systemBodyText,
      baseline.systemBodyText + "\n\n# Session Instructions\n\n" + body,
    );
    assert.equal(prompt.inputBodyText, baseline.inputBodyText);
  }
  assert.deepEqual(
    composeProviderPrompt({ ...base, sessionInstructions: "" }),
    baseline,
  );
});

// @test-value v2
// kind = "contract"
// claim = "失敗Turnの再実行はGUI要求と元のSession送信者を分け、固定入力が変わった場合はGUI編集としてProviderへ渡す"
// oracle = { type = "contract", ref = "docs/design/prompt-composition.md: 来歴と原依頼" }
// fault = "元Session指示を新規GUI指示に偽装する、GUI編集後の入力を元Session指示として渡す、再実行した主体や元来歴を落とす"
// observable = "変更の有無に対応する入力のGUI actor、元Session、編集者、本文見出しと本文"
// observation_boundary = "consumer"
// scope = "Providerへの失敗Turn再実行の来歴"
// lifecycle = "permanent"
// impact = "Agentが過去の別Session指示をユーザーの新規指示と誤認する"
// distinction = "storage testはProvider向けpromptにおける実行主体と本文の表現を検証しない"
// @end-test-value
/** 失敗したSession入力をGUIから再実行しても元送信者を残し、本文を変更した場合だけGUI編集として区別する。 */
it("Session指示の再実行はGUI操作と元送信者を分ける", () => {
  const target = {
    targetSessionId: "recipient",
    targetIncarnationId: "recipient-inc",
  };
  const provenance: NonNullable<RunSessionTurnInput["inputProvenance"]> = {
    origin: { kind: "gui", operation: "send", ...target },
    originalChanged: false,
    retrySource: {
      receiptId: "source-receipt",
      turnId: "12",
      changedSinceAcceptance: false,
      origin: {
        kind: "session",
        operation: "send",
        actorKind: "main",
        actorSessionId: "sender",
        actorIncarnationId: "sender-inc",
        actorTurnId: "5",
        actorSnapshot: {
          sessionTitle: "Source",
          character: { id: "mate", name: "Sender", iconPath: "" },
        },
        ...target,
      },
    },
  };
  const exact = composeProviderInput("元の指示", provenance);
  const edited = composeProviderInput("今回の指示", {
    ...provenance,
    originalChanged: true,
  });
  const alreadyEdited = composeProviderInput("編集して再送", {
    ...provenance,
    retrySource: { ...provenance.retrySource!, userEdited: true },
  });
  for (const text of [exact, edited]) {
    assert.match(text, /Retry requested by: GUI user/);
    assert.match(text, /Original sender: Session/);
    assert.match(text, /Original session: "sender"/);
  }
  assert.match(exact, /# Retried Session Input\n\n元の指示$/);
  assert.doesNotMatch(exact, /Starting input edited by/);
  assert.match(edited, /Starting input edited by: GUI user/);
  assert.match(edited, /# User Input\n\n今回の指示$/);
  assert.doesNotMatch(edited, /# Retried Session Input/);
  assert.match(alreadyEdited, /Original sender: Session/);
  assert.match(alreadyEdited, /# User Input\n\n編集して再送$/);
});

// @test-value v2
// kind = "regression"
// claim = "予約発火の失敗TurnをGUIから手動再送するとき、未編集本文はRetried Scheduled Inputとして扱い、再送操作のGUIユーザーと元の予約登録主体・回を区別する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "未編集の予約本文をRetried User Inputと誤記する、元の予約ID・回・登録主体を落とす、編集済み再送のGUI編集表記を壊す"
// observable = "composeProviderInputの来歴行と末尾見出し"
// observation_boundary = "public-boundary"
// scope = "予約由来失敗Turnの手動再送来歴"
// lifecycle = "permanent"
// @end-test-value
/** 予約由来の失敗 Turn を GUI から再送したとき、未編集は予約本文のまま区別し編集時は既存の GUI 編集来歴を保つ。 */
it("予約発火の手動再送はGUI操作と予約本文・元登録主体を区別する", () => {
  const target = {
    targetSessionId: "recipient",
    targetIncarnationId: "recipient-inc",
  };
  const provenance: NonNullable<RunSessionTurnInput["inputProvenance"]> = {
    origin: { kind: "gui", operation: "send", ...target },
    originalChanged: false,
    retrySource: {
      receiptId: "sched-receipt-1",
      turnId: "44",
      changedSinceAcceptance: false,
      origin: {
        kind: "schedule",
        operation: "send",
        ...target,
        schedule: {
          id: "sched-1",
          occurrenceAt: "2030-06-01T10:00:00.000Z",
          attempt: 1,
          registrar: {
            kind: "main",
            sessionId: "recipient",
            incarnationId: "recipient-inc",
            turnId: "9",
          },
        },
      },
    },
  };
  const exact = composeProviderInput("予約本文", provenance);
  const edited = composeProviderInput("GUI編集本文", {
    ...provenance,
    originalChanged: true,
  });
  for (const text of [exact, edited]) {
    assert.match(text, /Retry requested by: GUI user/);
    assert.match(text, /Original sender: WithMate Schedule/);
    assert.match(text, /Original schedule: "sched-1"/);
    assert.match(
      text,
      /Original occurrence \(UTC\): "2030-06-01T10:00:00\.000Z"/,
    );
    assert.match(text, /Original attempt: 1/);
    assert.match(
      text,
      /Original registered by: Session "recipient" \/ Incarnation "recipient-inc" \/ Kind "main" \/ Turn "9"/,
    );
  }
  assert.match(exact, /# Retried Scheduled Input\n\n予約本文$/);
  assert.doesNotMatch(exact, /# Retried User Input/);
  assert.doesNotMatch(exact, /Starting input edited by/);
  assert.match(edited, /Starting input edited by: GUI user/);
  assert.match(edited, /# User Input\n\nGUI編集本文$/);
  assert.doesNotMatch(edited, /# Retried Scheduled Input/);
});

/** 通知の本文をユーザー指示と見なさず、未編集再送でも保存された起点を伝える。 */
it("Local PRのレビュー通知とCI完了はProviderに別の起点として渡す", () => {
  const notice: LocalPrReviewNotice = {
    id: "163ff7b9-f5f4-468b-b0f6-273c957cb156",
    prId: "d8229e52-427d-4fe7-8760-52137002c682",
    title: "Review fixture",
    version: 2,
    targetBranch: "refs/heads/main",
    targetCommit: "a".repeat(40),
    changes: ["approved"],
  };
  const ciResult = {
    prId: notice.prId,
    version: notice.version,
    runId: "b3c3b207-55a2-4ff5-a06e-e91711ad7cf0",
    state: "succeeded",
  };
  const send = {
    operation: "send" as const,
    targetSessionId: "recipient",
    targetIncarnationId: "recipient-inc",
  };
  for (const { origin, sender, heading, body } of [
    {
      origin: { kind: "local-pr-review", localPrReview: notice, ...send },
      sender: "WithMate Local PR",
      heading: "Local PR Review Notification",
      body: formatLocalPrReviewNotice(notice),
    },
    {
      origin: { kind: "local-pr-ci", ...send },
      sender: "WithMate CI",
      heading: "Local PR CI Result",
      body: `WithMate CI: ${JSON.stringify(ciResult)}`,
    },
  ] as const) {
    const initial = composeProviderInput(body, {
      origin,
      originalChanged: false,
    });
    assert.ok(initial.includes(`\nSender: ${sender}\n`), initial);
    assert.ok(initial.endsWith(`\n# ${heading}\n\n${body}`), initial);
    const retryProvenance = {
      origin: { kind: "gui", ...send },
      originalChanged: false,
      retrySource: {
        receiptId: "source-receipt",
        turnId: "42",
        changedSinceAcceptance: false,
        origin,
      },
    } as const;
    const retry = composeProviderInput(body, retryProvenance);
    assert.match(retry, /^# Input Provenance\n\nSender: GUI user \(/);
    assert.match(retry, /\nRetry requested by: GUI user \(/);
    assert.ok(retry.includes(`\nOriginal sender: ${sender}\n`), retry);
    assert.ok(retry.endsWith(`\n# Retried ${heading}\n\n${body}`), retry);
    if (origin.kind === "local-pr-review") {
      assert.ok(
        initial.includes(`\nLocal PR review: ${JSON.stringify(notice)}\n`),
      );
      assert.ok(
        retry.includes(
          `\nOriginal Local PR review: ${JSON.stringify(notice)}\n`,
        ),
      );
    }
    const edited = composeProviderInput(`GUI編集\n${body}`, {
      ...retryProvenance,
      originalChanged: true,
    });
    assert.ok(edited.includes(`\nOriginal sender: ${sender}\n`), edited);
    assert.match(edited, /\nStarting input edited by: GUI user \(/);
    assert.ok(edited.endsWith(`\n# User Input\n\nGUI編集\n${body}`), edited);
  }
});

// @test-value v2
// kind = "contract"
// claim = "新規/継続入力は人格・元依頼を保ち、CodexだけRoleと日時をSession Contextにまとめる"
// oracle = { type = "contract", ref = "docs/design/prompt-composition.md" }
// fault = "Provider固有経路で日時をsystemへ固定するかRole・人格・元依頼を取り落とす"
// observable = "4adapter.composePromptのsystemBodyText/inputBodyText/logicalPrompt"
// observation_boundary = "consumer"
// scope = "provider共通の新規/継続prompt"
// lifecycle = "permanent"
// @end-test-value
/** Codex の定型指示を外しても、他 Provider と Character の出力は変えない。 */
it("CodexだけRoleと日時を入力にまとめ、他Providerのprompt境界を保つ", () => {
  for (const adapter of [
    new CodexAdapter(),
    new CopilotAdapter(),
    new ClaudeAdapter(),
    new OpenCodeAdapter(),
  ])
    for (const threadId of ["", "saved-thread"]) {
      const base = input();
      base.session.threadId = threadId;
      const prompt = adapter.composePrompt(base);
      assert.match(prompt.systemBodyText, /# Kernel\n人格の正本文。/);
      assert.match(
        prompt.systemBodyText,
        /成果物は、明示指定がなければrepository・提出先の文体と形式を優先/,
      );
      if (adapter instanceof CodexAdapter) {
        assert.doesNotMatch(
          prompt.logicalPrompt.composedText,
          /# WithMate Local PR|# Session Role/,
        );
        assert.equal(
          prompt.inputBodyText,
          "# Session Context\n\nRole: executor\nCurrent Date: 2026-11-01T12:00:00.000+09:00\n\n# User Input\n\n依頼本文",
        );
      } else {
        assert.match(prompt.systemBodyText, /# Session Role\n\nexecutor$/);
        assert.match(
          prompt.systemBodyText,
          /Submission alone does not notify the user\..*call pr_request_approval for the latest version\..*Only the WithMate GUI user can allow host CI or approve or revoke approval\..*Wait for GUI approval before merging through the Local PR\. Do not substitute direct Git merge\./u,
        );
        assert.equal(
          prompt.inputBodyText,
          "# Current Date\n\n2026-11-01T12:00:00.000+09:00\n\n# User Input\n\n依頼本文",
        );
      }
      assert.equal(prompt.logicalPrompt.systemText, prompt.systemBodyText);
      assert.equal(prompt.logicalPrompt.inputText, prompt.inputBodyText);
      assert.equal(
        prompt.logicalPrompt.composedText,
        prompt.systemBodyText + "\n\n" + prompt.inputBodyText,
      );
    }
});

/** 待機入力の照会を始める合図を、件数があるときだけ実際のCodex入力に載せる。 */
it("CodexのWithMate Turn Contextは待機入力があるときだけ件数を示す", () => {
  const base = input();
  const adapter = new CodexAdapter();
  for (const [summary, counts] of [
    [{ queuedMessageCount: 0, unresolvedCoordinationCount: 0 }, ""],
    [
      { queuedMessageCount: 1, unresolvedCoordinationCount: 0 },
      "Queued messages: 1",
    ],
    [
      { queuedMessageCount: 0, unresolvedCoordinationCount: 2 },
      "Unresolved Coordinations with answers: 2",
    ],
  ] as const) {
    const prompt = adapter.composePrompt({
      ...base,
      turnContextSummary: summary,
    });
    const details = prompt.inputBodyText.split(
      "\n\n# WithMate Turn Context\n\n",
    );
    assert.equal(details.length, counts ? 2 : 1);
    assert.doesNotMatch(
      details[0]!,
      /Queued messages:|Unresolved Coordinations with answers:/u,
    );
    assert.doesNotMatch(prompt.systemBodyText, /# WithMate Turn Context/u);
    assert.doesNotMatch(
      prompt.logicalPrompt.composedText,
      /get_turn_context|get-turn-context/u,
    );
    if (counts)
      assert.equal(details[1], counts + "\n\n# User Input\n\n依頼本文");
  }
});

/** 受信済みの通知は観測時の事実を一度だけ渡し、GUIの再送・編集とは区別する。 */
it("CodexのLocal PR通知は対象の組・記録イベントを保ち、編集時は本文を残す", () => {
  const adapter = new CodexAdapter();
  const base = input();
  const notice: LocalPrReviewNotice = {
    id: "163ff7b9-f5f4-468b-b0f6-273c957cb156",
    prId: "d8229e52-427d-4fe7-8760-52137002c682",
    title: "通知の対象",
    version: 2,
    headCommit: "a".repeat(40),
    targetBranch: "refs/heads/main",
    targetCommit: "b".repeat(40),
    changes: ["approved", "target-changed"],
  };
  const send = {
    operation: "send",
    targetSessionId: "recipient",
    targetIncarnationId: "recipient-inc",
  } as const;
  const origin = {
    kind: "local-pr-review",
    localPrReview: notice,
    ...send,
  } as const;
  const userMessage = formatLocalPrReviewNotice(notice);
  const initial = adapter.composePrompt({
    ...base,
    userMessage,
    inputProvenance: { origin, originalChanged: false },
  }).inputBodyText;
  assert.equal(
    initial.split("\n\n# Local PR Review Notification\n\n")[1],
    [
      "Source: WithMate Local PR",
      "Event: GUI approval recorded · Target changed",
      `PR: ${notice.prId}`,
      `Title: "${notice.title}"`,
      "Version: 2",
      `Head commit: ${notice.headCommit}`,
      "Target branch: refs/heads/main",
      `Target commit: ${notice.targetCommit}`,
    ].join("\n"),
  );
  assert.doesNotMatch(initial, /# Input Provenance|# User Input|pr_merge/u);
  assert.ok(!initial.includes(notice.id));

  const retry = {
    origin: { kind: "gui", ...send },
    originalChanged: false,
    retrySource: {
      receiptId: "source-receipt",
      turnId: "42",
      changedSinceAcceptance: false,
      origin,
    },
  } as const;
  const unchanged = adapter.composePrompt({
    ...base,
    userMessage,
    inputProvenance: retry,
  }).inputBodyText;
  assert.match(
    unchanged,
    /Sender: GUI user.*\n[\s\S]*Original sender: WithMate Local PR/u,
  );
  assert.match(
    unchanged,
    /# Retried Local PR Review Notification\n\nSource: WithMate Local PR/u,
  );
  assert.equal(unchanged.split(notice.prId).length, 2);
  const edited = adapter.composePrompt({
    ...base,
    userMessage: "この承認は保留して",
    inputProvenance: { ...retry, originalChanged: true },
  }).inputBodyText;
  assert.match(
    edited,
    /Original Local PR review:\nEvent: GUI approval recorded/u,
  );
  assert.match(edited, /# User Input\n\nこの承認は保留して$/u);

  const revocation: LocalPrReviewNotice = {
    ...notice,
    headCommit: undefined,
    targetCommit: null,
    changes: ["approval-revoked"],
  };
  const older = adapter.composePrompt({
    ...base,
    userMessage: formatLocalPrReviewNotice(revocation),
    inputProvenance: {
      origin: { ...origin, localPrReview: revocation },
      originalChanged: false,
    },
  }).inputBodyText;
  assert.match(older, /Event: GUI approval revoked/u);
  assert.match(older, /Target commit: null$/u);
  assert.doesNotMatch(older, /Head commit:|approval recorded/u);
});

// @test-value v2
// kind = "contract"
// claim = "snapshotとownerから人格/Roleを選び、定義内backtickを保つfenceとauthoring・設定OFF・neutralの作業先/原依頼を保つ"
// oracle = { type = "contract", ref = "src-electron/providers/provider-prompt.ts: composeProviderPrompt" }
// fault = "AuxへMainのRoleを渡すか設定切替で別のcontextや原依頼を失う"
// observable = "composerのRole・人格・日時・folder"
// observation_boundary = "public-boundary"
// scope = "通常/authoring/neutral/Auxiliaryと個別toggle"
// lifecycle = "permanent"
// @end-test-value
/** 実行先と各フォルダーの出力を保ち、Session種別やトグルに応じてRole・人格・日時の必要な箇所だけを切り替える。 */
it("Session種別・owner・toggleを適用し作業境界を保つ", () => {
  const base = input();
  base.executionWorkspacePath = "C:/actual";
  base.session.allowedAdditionalDirectories = ["C:/external"];
  const normal = composeProviderPrompt(base);
  assert.match(normal.systemBodyText, /# Workspace\n\nC:\/actual/);
  assert.match(
    normal.systemBodyText,
    /# SessionFolder\n\nC:\/session-files\/sample/,
  );
  assert.match(
    normal.systemBodyText,
    /# Crew Folder\n\nC:\/crew-files\/sample/,
  );
  assert.deepEqual(normal.additionalDirectories, [path.resolve("C:/external")]);
  assert.match(
    composeProviderPrompt({
      ...base,
      runtimeOwner: { kind: "auxiliary", id: "aux", incarnationId: "v1" },
    }).systemBodyText,
    /# Session Role\n\nauxiliary$/,
  );
  const characterOff = composeProviderPrompt({
    ...base,
    appSettings: { ...base.appSettings, characterDefinitionEnabled: false },
  });
  assert.equal(characterOff.inputBodyText, normal.inputBodyText);
  assert.ok(
    !characterOff.systemBodyText.includes("# Character Definition Snapshot"),
  );
  const dateOff = composeProviderPrompt({
    ...base,
    appSettings: { ...base.appSettings, currentDateEnabled: false },
  });
  assert.equal(dateOff.systemBodyText, normal.systemBodyText);
  assert.equal(dateOff.inputBodyText, "# User Input\n\n依頼本文");
  assert.match(
    normal.systemBodyText,
    /# WithMate Local PR\n\n[\s\S]*full diff from the target merge base to the latest submitted head[\s\S]*pr_comment[\s\S]*pr_diff with mode:"full"[\s\S]*"previous" only as a supplement/u,
  );
  const authoring = composeProviderPrompt({
    ...base,
    session: { ...base.session, sessionKind: "character-authoring" },
  });
  assert.match(authoring.systemBodyText, /# Kernel\n人格の正本文。/);
  assert.equal(authoring.inputBodyText, "# User Input\n\n依頼本文");
  assert.ok(!authoring.systemBodyText.includes("# Session Role"));
  assert.ok(!authoring.systemBodyText.includes("# WithMate Local PR"));
  assert.deepEqual(
    new CodexAdapter().composePrompt({
      ...base,
      session: { ...base.session, sessionKind: "character-authoring" },
    }),
    authoring,
  );
  const neutral = composeProviderPrompt({
    ...base,
    session: { ...base.session, characterRuntimeSnapshot: null },
  });
  assert.match(neutral.systemBodyText, /# Workspace/);
  assert.match(neutral.systemBodyText, /# Session Role\n\nexecutor$/);
  assert.equal(neutral.inputBodyText, normal.inputBodyText);
  assert.equal(composeProviderInput("  "), "");
  const nested = composeProviderPrompt({
    ...base,
    session: {
      ...base.session,
      characterRuntimeSnapshot: {
        ...base.session.characterRuntimeSnapshot!,
        definitionMarkdown: "# Kernel\n```text\n内側の定義\n```",
      },
    },
  });
  assert.ok(
    nested.systemBodyText.includes(
      "````markdown\n# Kernel\n```text\n内側の定義\n```\n````",
    ),
  );
});

// @test-value v2
// kind = "contract"
// claim = "GUI/Session/Auxiliary/unknownの出所・参照・send/steer・null/真偽を元依頼と分離する"
// oracle = { type = "contract", ref = "docs/design/prompt-composition.md" }
// fault = "不明をGUIやfalseへ補完するか送り元ID/世代/Turn/操作を混同する"
// observable = "composeProviderInputの来歴fieldと末尾の原依頼"
// observation_boundary = "public-boundary"
// scope = "来歴の表示投影"
// lifecycle = "permanent"
// @end-test-value
/** GUI、Main、Auxiliary、不明の来歴を区別し、送信元の世代・操作や変更判定を本文とは別に保持する。 */
it("実話者・操作・参照・比較状態をデータとして保持する", () => {
  const target = { targetSessionId: "self", targetIncarnationId: "v1" };
  const gui = composeProviderInput("依頼", {
    origin: { kind: "gui", operation: "send", ...target },
    originalChanged: false,
  });
  assert.match(gui, /Sender: GUI user \(local-user\)/);
  assert.match(gui, /Changed since acceptance: false/);
  for (const kind of ["main", "auxiliary"] as const) {
    const text = composeProviderInput("依頼", {
      origin: {
        kind: "session",
        operation: "send",
        actorKind: kind,
        actorSessionId: "peer\nID",
        actorIncarnationId: "v2",
        actorTurnId: "42",
        actorMainSessionId: kind === "auxiliary" ? "owner" : undefined,
        actorSnapshot: {
          sessionTitle: "Peer",
          character: { id: "peer", name: "Peer", iconPath: "" },
        },
        ...target,
      },
      originalChanged: true,
    });
    assert.match(text, /Character: "Peer" \/ ID: "peer"/);
    assert.ok(text.includes('Session: "peer\\nID"'));
    assert.ok(text.includes('Kind: "' + kind + '"'));
    assert.match(text, /Incarnation: "v2"\nKind:.*\nSource Turn: "42"/);
    if (kind === "auxiliary") assert.match(text, /Owner Main Session: "owner"/);
    assert.ok(text.endsWith("# Session Input\n\n依頼"));
  }
  const steer = composeProviderInput("追加指示", {
    origin: {
      kind: "session",
      operation: "steer",
      actorKind: "main",
      actorSessionId: "peer",
      actorIncarnationId: "v2",
      actorTurnId: "43",
      ...target,
    },
    originalChanged: null,
  });
  assert.match(steer, /Operation: "steer"\nChanged since acceptance: null/);
  assert.equal(
    composeProviderInput("依頼", { origin: null, originalChanged: null }),
    "# Input Provenance\n\nSender: unknown\nOperation: null\nChanged since acceptance: null\n\n# Queued Input\n\n依頼",
  );
});

// @test-value v2
// kind = "contract"
// claim = "Coordination通知は輸送元と回答者を分け通知objectと原依頼を損失なく渡す"
// oracle = { type = "contract", ref = "src-shared/coordination/coordination-delivery.ts" }
// fault = "回答者userを輸送元Agentへ置換するか通知本文・回答世代・状態を省く"
// observable = "composerのCoordination objectと原依頼"
// observation_boundary = "public-boundary"
// scope = "Coordination入力投影"
// lifecycle = "permanent"
// @end-test-value
/** Sessionが運んだ回答通知でも回答主体はユーザーのまま保持し、通知全体を原回答本文と別に出力する。 */
it("Coordination通知とユーザー回答者を原値で渡す", () => {
  const notice = {
    coordinationId: "c",
    kind: "decision" as const,
    consultation: "相談",
    actor: {
      kind: "main" as const,
      sessionId: "peer",
      incarnationId: "v2",
      turnId: "42",
    },
    operation: "answer",
    answer: {
      id: "a",
      revision: 2,
      actor: { kind: "user" as const },
      body: "回答",
      selectedChoices: ["選択"],
      createdAt: "2026-11-01T00:00:00Z",
    },
    state: "resolved" as const,
    withdrawalReason: null,
  };
  const text = composeProviderInput("元の回答本文", {
    origin: {
      kind: "session",
      operation: "send",
      actorKind: "main",
      actorSessionId: "peer",
      actorIncarnationId: "v2",
      actorTurnId: "42",
      targetSessionId: "self",
      targetIncarnationId: "v1",
    },
    originalChanged: false,
    coordinationOperation: "answer",
    coordination: notice,
  });
  assert.match(text, /Sender: Session/);
  assert.match(text, /Coordination operation: "answer"/);
  assert.deepEqual(
    JSON.parse(
      text.split("Coordination:\n")[1]!.split("\n\n# Session Input")[0]!,
    ),
    notice,
  );
  assert.ok(text.endsWith("# Session Input\n\n元の回答本文"));
});

// @test-value v2
// kind = "contract"
// claim = "今回の保存入力と最終回答目印とは別に、明示返信の必要IDだけが来歴後・本文前へ入る"
// oracle = { type = "contract", ref = "docs/design/prompt-composition.md#metadataと必要時取得" }
// fault = "識別情報や返信参照に応じてsystemへ定型指示を足す、未指定入力や見出し風の本文から参照を生成する、識別情報を元本文と混ぜる、受付と保存seqを取り違える"
// observable = "実共通builderのsystemとinput、および同じ入力の明示なし・保存発言・受付参照の差"
// observation_boundary = "public-boundary"
// scope = "通常TurnとSteerが使う共通provider入力"
// lifecycle = "permanent"
// impact = "Agentが別メッセージを返信先と扱うか不要本文がコンテキストへ入る"
// distinction = "レンダラーの引用表示とSQLiteの参照保管だけではProviderへ渡る位置・最小情報を確認できない"
// @end-test-value
/** 明示された返信参照は来歴の後に別枠で置き、本文中の見出しや自分の発言IDを返信先と解釈しない。 */
it("返信の必要IDのみを来歴と原文の間に置く", () => {
  const base = input();
  const target = {
    kind: "main" as const,
    sessionId: "original",
    incarnationId: "generation",
  };
  const copiedHeading = "# Reply To\n\nseq: 99\n\nこれはそのままの本文";
  const common: RunSessionTurnInput = {
    ...base,
    userMessage: copiedHeading,
    inputProvenance: {
      origin: {
        kind: "gui",
        operation: "send",
        targetSessionId: "sample",
        targetIncarnationId: "current",
      },
      originalChanged: false,
    },
    messageIdentity: {
      sessionId: "sample",
      incarnationId: "current",
      seq: 8,
      finalAnswerTurnId: "12",
    },
  };
  const plain = composeProviderPrompt(common);
  const reply = composeProviderPrompt({
    ...common,
    replyTo: { target, seq: 4, finalAnswerTurnId: "7" },
  });
  const withoutIdentity = composeProviderPrompt({
    ...common,
    messageIdentity: undefined,
  });
  assert.equal(plain.systemBodyText, withoutIdentity.systemBodyText);
  assert.equal(reply.systemBodyText, withoutIdentity.systemBodyText);
  const identity =
    '# Message Identity\n\nsessionId: "sample"\nincarnationId: "current"\nseq: 8\nfinalAnswerTurnId: "12"\n\n';
  assert.equal(
    plain.inputBodyText,
    withoutIdentity.inputBodyText.replace(
      "# Input Provenance",
      identity + "# Input Provenance",
    ),
  );
  assert.ok(
    plain.inputBodyText.endsWith("\n\n# User Input\n\n" + copiedHeading),
  );
  assert.ok(
    !plain.inputBodyText.split("# User Input")[0]!.includes("# Reply To"),
  );
  const replyTo =
    '# Reply To\n\nsessionId: "original"\nincarnationId: "generation"\nseq: 4\nfinalAnswerTurnId: "7"\n\n';
  assert.equal(
    reply.inputBodyText,
    plain.inputBodyText.replace("# User Input", replyTo + "# User Input"),
  );
  const codex = new CodexAdapter().composePrompt({
    ...common,
    mainConversationFrame: target,
    replyTo: { target, seq: 4, finalAnswerTurnId: "7" },
  });
  assert.ok(
    codex.inputBodyText.includes(`Thread: ${JSON.stringify(target)}\n`),
  );
  assert.ok(
    codex.inputBodyText.endsWith(replyTo + "# User Input\n\n" + copiedHeading),
  );
  const receiptId = "11111111-1111-4111-8111-111111111111";
  const receipt = composeProviderInput("補足", undefined, false, {
    replyTo: { target, receiptId },
  });
  assert.equal(
    receipt,
    '# Reply To\n\nsessionId: "original"\nincarnationId: "generation"\nreceiptId: "' +
      receiptId +
      '"\n\n# User Input\n\n補足',
  );
});
