import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type {
  LiveApprovalRequest,
  LiveSessionRunState,
} from "../../src-shared/session/runtime-state.js";
import { SessionApprovalService } from "../../src-electron/session/session-approval-service.js";
import {
  ApprovalReviewInputFence,
  resolveApprovalReviewerSettings,
  saveApprovalReviewAppSettings,
  WithMateApprovalReviewTurn,
} from "../../src-electron/session/withmate-approval-review.js";
import type { ApprovalDecisionSource } from "../../src-electron/providers/provider-runtime.js";
import {
  createDefaultAppSettings,
  DEFAULT_PROVIDER_APP_SETTINGS,
} from "../../src-shared/settings/provider-settings-state.js";

const source = {
  kind: "main",
  sessionId: "source",
  incarnationId: "source-generation",
} as const;
const allow = {
  decision: "allow_once",
  reason: "The saved request authorizes this operation.",
};
const deny = {
  decision: "deny",
  reason: "The saved request prohibits this operation.",
};
const ask = {
  decision: "ask_user",
  reason: "The user must choose between two authorized options.",
};

/** 実承認サービスと審査Turnに制御可能なProviderを接続し、公開・通知・判定元・開閉を別々に観測する。 */
function fixture(
  review: (prompt: string, signal: AbortSignal) => unknown,
  timeoutMs?: number,
  provider: {
    /** 起動を任意に待機させ、開始中の取消signalを観測する。 */
    open?(signal: AbortSignal): Promise<void>;
    /** 審査セッションの終了確認を任意のタイミングまで保留できるようにする。 */
    close?(): Promise<void>;
    publish?: boolean;
  } = {},
) {
  const inputs = new ApprovalReviewInputFence();
  const stats = { opened: 0, closed: 0 };
  let state: LiveSessionRunState = {
    sessionId: source.sessionId,
    threadId: "",
    assistantText: "",
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest: null,
    elicitationRequest: null,
  };
  const publications: string[] = [];
  const notifications: string[] = [];
  const sources: Array<[string, ApprovalDecisionSource]> = [];
  const approvals = new SessionApprovalService({
    /** 手動承認の公開を記録し、ケースによっては状態を更新せず公開不可を再現する。 */
    updateLiveSessionRun(_id, update) {
      if (provider.publish === false) return null;
      const next = update(state);
      if (
        next.approvalRequest &&
        next.approvalRequest !== state.approvalRequest
      ) {
        publications.push(next.approvalRequest.requestId);
      }
      return (state = next);
    },
    /** 手動承認として通知した要求IDを公開とは別に記録する。 */
    notifyApproval: (_id, requestId) => {
      notifications.push(requestId);
    },
  });
  /** 共通Session内に、独立した取消・方針・操作鮮度を持つ審査Turnを作る。 */
  function run(turnId: string) {
    const owner = new AbortController();
    let policyCurrent = true;
    let operationCurrent = true;
    /** 元Turnの識別と鮮度を保持する実審査インスタンスを組み立てる。 */
    const turn = new WithMateApprovalReviewTurn({
      turnId,
      source,
      signal: owner.signal,
      workspacePath: "workspace",
      inputs,
      /** 判定待ちの間に保存された方針が失効した状態を返せるようにする。 */
      policyCurrent: () => policyCurrent,
      timeoutMs,
      /** 開始を記録して、停止前に起動完了が遅れるケースも再現できる会話を返す。 */
      open: async (signal) => {
        stats.opened++;
        await provider.open?.(signal);
        let stopped: { confirmed: Promise<void> | void } | undefined;
        /** signalでの取消と明示closeが重なっても、同じ終了確認を一度だけ開始する。 */
        const close = () => {
          if (!stopped) {
            stats.closed++;
            stopped = { confirmed: provider.close?.() };
          }
          return stopped.confirmed;
        };
        if (signal.aborted) close();
        else signal.addEventListener("abort", close, { once: true });
        return {
          /** 模擬Providerへ入力と会話の取消signalを渡す。 */
          review: async (prompt) => review(prompt, signal),
          close,
        };
      },
    });
    return {
      /** 実承認サービスに要求を渡し、自動審査・手動・経路不成立を切り替えて判定元を記録する。 */
      wait(
        id: string,
        signal?: AbortSignal,
        automatic: boolean | null = true,
        operation: unknown = { command: `echo ${id}`, target: "workspace" },
      ) {
        const request: LiveApprovalRequest = {
          requestId: id,
          kind: "shell",
          provider: "copilot",
          title: "Run",
          summary: "Test operation",
          decisionMode: "direct-decision",
        };
        const native = {
          operation,
          /** 判定前に元のProvider要求が無効になった状態を再現する。 */
          isCurrent: () => operationCurrent,
        };
        return approvals.waitForLiveApprovalDecision(
          source.sessionId,
          request,
          signal ? AbortSignal.any([owner.signal, signal]) : owner.signal,
          automatic
            ? turn.pending(request, native)
            : automatic === null
              ? null
              : undefined,
          (kind) => {
            sources.push([id, kind]);
          },
        );
      },
      /** 元Turn全体の中止を伝える。 */
      cancel: () => owner.abort(),
      /** Turnの終了時にReviewer会話を解放する。 */
      close: () => turn.close(),
      /** Reviewerが参照した承認方針を失効させる。 */
      changePolicy: () => {
        policyCurrent = false;
      },
      /** 元のProvider要求を差し替えた状態にする。 */
      supersedeNativeRequest: () => {
        operationCurrent = false;
      },
    };
  }
  return {
    run,
    stats,
    inputs,
    publications,
    notifications,
    sources,
    /** 現在ユーザーへ公開されている要求のIDを返す。 */
    head: () => state.approvalRequest?.requestId,
    /** 要求IDで手動応答を試み、公開された先頭にだけ返せることを観測する。 */
    manual: (id: string, decision: "approve" | "deny") =>
      approvals.resolveLiveApproval(source.sessionId, id, decision),
  };
}

// @test-value v2
// kind = "contract"
// claim = "要求元または審査役の参加OFFに関係なく初回と継続の仲介審査を同じ構成済みReviewerに渡す"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#審査会話と履歴の境界" }
// fault = "参加OFFのどれかで審査を起動または再利用できない、別Reviewerを使う、または利用不能時に自動許可・手動公開する"
// observable = "起動時に照合したReviewerの組、審査へ到達した要求、承認の結果と出所、手動公開の有無"
// observation_boundary = "public-boundary"
// scope = "本番の審査役設定解決、審査Turn、SessionApprovalService"
// lifecycle = "permanent"
// distinction = "個々の設定比較だけでは初回・継続で実際に結果が届くことを検証できない"
// @end-test-value
/** 参加設定の組を変え、別機能の利用不能と区別して審査Adapterへの到達・結果を観測する。 */
test("configured reviewer opens and is reused independently of orchestration", async () => {
  for (const mode of [
    "source-off",
    "reviewer-off",
    "both-off",
    "disabled",
    "model-disabled",
    "model-unavailable",
    "unconfigured",
  ] as const) {
    const settings = createDefaultAppSettings();
    const selection = {
      providerId: "codex",
      model: "review-fixture",
      reasoningEffort: "high",
    } as const;
    settings.withMateAutoReview = mode === "unconfigured" ? null : selection;
    if (mode === "model-disabled") {
      settings.modelAvailability.codex = {
        disabledServiceIds: [],
        disabledModelIds: [selection.model],
      };
    }
    settings.codingProviderSettings.copilot = {
      ...DEFAULT_PROVIDER_APP_SETTINGS,
      enabled: true,
      orchestrationAllowed: mode !== "both-off" && mode !== "source-off",
    };
    settings.codingProviderSettings.codex = {
      ...DEFAULT_PROVIDER_APP_SETTINGS,
      enabled: mode !== "disabled",
      orchestrationAllowed: mode !== "both-off" && mode !== "reviewer-off",
    };
    const requests: string[] = [];
    const reviewers: unknown[] = [];
    const run = fixture(
      (prompt) => {
        requests.push(JSON.parse(prompt).pendingOperation.requestId);
        return requests.length === 1 ? allow : deny;
      },
      undefined,
      {
        /** Main と同じ解決処理で許可された審査役の組だけを合成 Adapter に渡す。 */
        open: async () => {
          const current = await resolveApprovalReviewerSettings(selection, {
            /** 保存された選択と両 Provider の設定を返す。 */
            readSettings: async () => settings,
            /** 元の Workspace に対する合成カタログを返す。 */
            resolveCatalog: async () => ({
              id: "codex",
              label: "Codex",
              defaultModelId: selection.model,
              defaultReasoningEffort: "high",
              models:
                mode === "model-unavailable"
                  ? []
                  : [
                      {
                        id: selection.model,
                        label: "Review fixture",
                        reasoningEfforts: ["high"],
                      },
                    ],
            }),
            /** 別テストで扱う Turn の失効はここでは起こさない。 */
            policyCurrent: () => true,
          });
          reviewers.push(current.withMateAutoReview);
        },
      },
    );
    const turn = run.run(mode);
    try {
      const canReview =
        mode === "source-off" || mode === "reviewer-off" || mode === "both-off";
      assert.equal(
        await turn.wait("first"),
        canReview ? "approve" : "deny",
        mode,
      );
      if (canReview) assert.equal(await turn.wait("next"), "deny", mode);
      assert.deepEqual(reviewers, canReview ? [selection] : [], mode);
      assert.deepEqual(requests, canReview ? ["first", "next"] : [], mode);
      assert.equal(run.stats.opened, 1);
      assert.deepEqual(
        run.sources,
        canReview
          ? [
              ["first", "reviewer"],
              ["next", "reviewer"],
            ]
          : [["first", "blocked"]],
        mode,
      );
      assert.deepEqual(run.publications, []);
      const manual = turn.wait("user", undefined, false);
      assert.equal(run.head(), "user");
      run.manual("user", "approve");
      assert.equal(await manual, "approve");
    } finally {
      turn.close();
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "設定保存の受付後は旧審査の結果を早期採用せず、参加許可だけなら同じ審査結果を維持する"
// oracle = { type = "contract", ref = "GitHub Issue #988: review policy invalidation and execution-time participation" }
// fault = "保存の事前読込中に旧Reviewerの結果を採用する、または参加許可のみの保存で進行中の審査を拒否する"
// observable = "設定保存の事前読込を止めた間の未確定状態、再開後の判定と判定元、手動経路の非公開"
// observation_boundary = "public-boundary"
// scope = "Mainの設定保存分類、審査Turn、SessionApprovalService"
// lifecycle = "permanent"
// impact = "失効した審査条件での確定と、参加許可以外が変わらない進行中の審査の打ち切りを防ぐ"
// distinction = "同期世代や設定比較の単体testだけでは事前読込と実承認serviceへの確定順序を確認できない"
// @end-test-value
/** 新しい設定の比較前に旧結果が戻っても、比較結果が出るまでは実承認サービスへの採用を待つ。 */
test("mediated review waits for an admitted settings save and retains its result for participation-only changes", async () => {
  for (const mode of [
    "disabled",
    "reviewer",
    "participation",
    "read-failure",
  ] as const) {
    const previous = createDefaultAppSettings();
    previous.withMateAutoReview = {
      providerId: "codex",
      model: "synthetic",
      reasoningEffort: "",
    };
    const next = structuredClone(previous);
    if (mode === "disabled" || mode === "read-failure")
      next.withMateAutoReview = null;
    if (mode === "reviewer")
      next.withMateAutoReview = {
        ...previous.withMateAutoReview,
        providerId: "claude",
      };
    if (mode === "participation")
      next.codingProviderSettings.codex.orchestrationAllowed = false;

    const entered = Promise.withResolvers<void>();
    const result = Promise.withResolvers<typeof allow>();
    const read = Promise.withResolvers<typeof previous>();
    const f = fixture(() => {
      entered.resolve();
      return result.promise;
    });
    const turn = f.run("settings-race");
    try {
      const decision = turn.wait(mode);
      await entered.promise;
      let settled = false;
      void decision.then(() => {
        settled = true;
      });
      const saving = saveApprovalReviewAppSettings(
        f.inputs,
        next,
        () => read.promise,
        async (value) => value,
        turn.changePolicy,
      );
      result.resolve(allow);
      await setImmediate();
      assert.equal(settled, false, mode);
      if (mode === "read-failure") {
        read.reject(new Error("settings unavailable"));
        await assert.rejects(saving, /settings unavailable/);
      } else {
        read.resolve(previous);
        assert.equal(await saving, next);
      }
      assert.equal(
        await decision,
        mode === "participation" ? "approve" : "deny",
        mode,
      );
      assert.deepEqual(f.sources, [
        [mode, mode === "participation" ? "reviewer" : "blocked"],
      ]);
      assert.deepEqual(f.publications, []);
    } finally {
      turn.close();
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "実要求を受けてから初めて審査会話を開き、同じTurn内の次の操作は同じ会話で別判定し、次Turnとは共有しない"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#審査会話と履歴の境界" }
// fault = "審査会話を要求前か要求ごとに開く、判定を次の要求へ再利用する、またはTurn終端で会話を閉じない"
// observable = "保留要求の決定、Providerへ渡した操作と起点、会話の開閉回数"
// observation_boundary = "consumer"
// scope = "WithMate審査Turnと実承認キューの接続"
// lifecycle = "permanent"
// impact = "前の認可が別操作や別Turnへ適用される"
// distinction = "キューやProvider単体testではTurnに束縛した再利用・解放と最終決定を一緒に確認できない"
// risk_tags = ["authorization", "privacy"]
// @end-test-value
/** 最初の実要求までReviewerを開かず、同Turn内では会話だけを再利用し、判定と会話を後続Turnへ流用しないことを確かめる。 */
test("approval review reuses only conversation context inside a source turn", async () => {
  const prompts: string[] = [];
  const run = fixture((prompt) => {
    prompts.push(prompt);
    return prompts.length === 2 ? deny : allow;
  });
  const first = run.run("42");
  assert.equal(run.stats.opened, 0);
  assert.equal(await first.wait("a"), "approve");
  assert.equal(await first.wait("b"), "deny");
  assert.equal(run.stats.opened, 1);
  first.close();
  const second = run.run("43");
  assert.equal(await second.wait("c"), "approve");
  second.cancel();
  assert.deepEqual(run.stats, { opened: 2, closed: 2 });
  assert.deepEqual(
    prompts.map((prompt) => {
      const input = JSON.parse(prompt);
      return [
        input.source,
        input.turnId,
        input.pendingOperation.requestId,
        input.pendingOperation.operation.command,
      ];
    }),
    [
      [source, "42", "a", "echo a"],
      [source, "42", "b", "echo b"],
      [source, "43", "c", "echo c"],
    ],
  );
});

// @test-value v2
// kind = "contract"
// claim = "Provider利用不能・失敗・不正結果・根拠不足・期限切れでは公開せずblockedのdenyとなり、公開できないask_userにも手動応答の権限はない"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#一件の判定と手動承認" }
// fault = "審査中や失敗を手動経路に落とす、失敗を審査役の判定と識別しない、または根拠が欠けても審査役へ渡す"
// observable = "手動応答拒否、公開・通知履歴、decisionとsource、根拠不足時のreviewer起動不在、期限切れでのclose呼出"
// observation_boundary = "consumer"
// scope = "WithMate審査不能時と公開不成立時のfail-closed境界"
// lifecycle = "permanent"
// distinction = "結果schemaや終端のdecisionだけでは公開・通知を開始するタイミングと手動認可境界を確認できない"
// risk_tags = ["authorization"]
// @end-test-value
/** 審査不能や証拠不足を公開しない拒否として扱い、未公開の要求は手動で許可できないことを確認する。 */
test(
  "unusable review outcomes block without publishing the request",
  { timeout: 2000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const cases = [
      () => "allow_once",
      () => ({ ...allow, extra: "not in contract" }),
      () => ({ ...ask, reason: " " }),
      () => {
        throw new Error("Provider failed");
      },
    ];
    for (const review of cases) {
      const finish = Promise.withResolvers<void>();
      const run = fixture(async () => {
        await finish.promise;
        return review();
      });
      const turn = run.run("42");
      const decision = turn.wait("pending");
      await setImmediate();
      assert.deepEqual([run.publications, run.notifications], [[], []]);
      assert.throws(() => run.manual("pending", "approve"), /no longer exists/);
      finish.resolve();
      assert.equal(await decision, "deny");
      assert.deepEqual(
        [run.publications, run.notifications, run.sources],
        [[], [], [["pending", "blocked"]]],
      );
      turn.close();
    }
    const unavailable = fixture(
      () => assert.fail("Unavailable reviewer cannot review"),
      undefined,
      {
        /** Reviewerを起動できなかったときの拒否経路を再現する。 */
        open: async () => {
          throw new Error("Reviewer unavailable");
        },
      },
    );
    const unavailableTurn = unavailable.run("42");
    const unavailableDecision = unavailableTurn.wait("unavailable");
    assert.equal(await unavailableDecision, "deny");
    assert.deepEqual(
      [
        unavailable.publications,
        unavailable.notifications,
        unavailable.sources,
      ],
      [[], [], [["unavailable", "blocked"]]],
    );
    unavailableTurn.close();
    const missing = fixture(() =>
      assert.fail("Missing operation cannot be reviewed"),
    );
    const missingTurn = missing.run("42");
    assert.equal(
      await missingTurn.wait("missing", undefined, true, null),
      "deny",
    );
    assert.equal(missing.stats.opened, 0);
    assert.deepEqual(
      [missing.publications, missing.notifications, missing.sources],
      [[], [], [["missing", "blocked"]]],
    );
    missingTurn.close();
    const unpublishable = fixture(() => ask, undefined, { publish: false });
    const unpublishableTurn = unpublishable.run("42");
    assert.equal(await unpublishableTurn.wait("unpublishable"), "deny");
    assert.deepEqual(
      [
        unpublishable.publications,
        unpublishable.notifications,
        unpublishable.sources,
      ],
      [[], [], [["unpublishable", "blocked"]]],
    );
    unpublishableTurn.close();
    const closed = Promise.withResolvers<void>();
    const run = fixture(() => closed.promise, 100);
    const turn = run.run("42");
    const decision = turn.wait("timeout");
    await setImmediate();
    assert.deepEqual([run.publications, run.notifications], [[], []]);
    t.mock.timers.tick(100);
    assert.equal(await decision, "deny");
    assert.deepEqual(
      [run.publications, run.notifications, run.sources],
      [[], [], [["timeout", "blocked"]]],
    );
    assert.equal(run.stats.closed, 1);
    closed.resolve();
  },
);

// @test-value v2
// kind = "contract"
// claim = "元Turn取消で審査中と待機中の要求を公開せず全て拒否し、追加入力・設定変更・native要求の鮮度喪失後の許可とask_userも適用しない"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#一件の判定と手動承認" }
// fault = "進行中に対象や根拠が変化した判定を適用する、または別のpendingに付け替える"
// observable = "競合後の公開・通知履歴、元と待機中の決定とsource、元Turn取消での会話終了"
// observation_boundary = "consumer"
// scope = "WithMate審査と承認キューの競合"
// lifecycle = "permanent"
// risk_tags = ["authorization"]
// distinction = "承認キューの手動FIFO検査では審査結果が非同期で解決する順序を観測できない"
// @end-test-value
/** 取消や方針・入力・操作鮮度の変更後に届いた判定を、公開にも許可にも使わないことを確認する。 */
test(
  "stale verdicts block without exposing an invalidated request",
  { timeout: 2000 },
  async () => {
    for (const race of ["cancel", "input", "settings", "native"] as const) {
      const result = Promise.withResolvers<unknown>();
      const started = Promise.withResolvers<void>();
      const reviewed: string[] = [];
      const run = fixture((prompt) => {
        reviewed.push(JSON.parse(prompt).pendingOperation.requestId);
        started.resolve();
        return result.promise;
      });
      const turn = run.run("42");
      const first = turn.wait("a");
      await started.promise;
      if (race === "cancel") {
        const queuedAuto = turn.wait("b");
        const queuedManual = turn.wait("c", undefined, false);
        turn.cancel();
        assert.deepEqual(await Promise.all([first, queuedAuto, queuedManual]), [
          "deny",
          "deny",
          "deny",
        ]);
      }
      if (race === "input") await run.inputs.during(() => undefined);
      if (race === "settings") turn.changePolicy();
      if (race === "native") turn.supersedeNativeRequest();
      result.resolve(race === "input" || race === "cancel" ? ask : allow);
      assert.equal(await first, "deny");
      await setImmediate();
      assert.deepEqual(
        [run.publications, run.notifications, reviewed],
        [[], [], ["a"]],
      );
      assert.deepEqual(
        run.sources,
        race === "cancel"
          ? [
              ["a", "blocked"],
              ["b", "blocked"],
              ["c", "blocked"],
            ]
          : [["a", "blocked"]],
      );
      if (race === "cancel") assert.equal(run.stats.closed, 1);
      turn.close();
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "Aの審査中のB/C到着やBの取消だけではAの有効な許可・拒否を失効させず、手動公開・通知なしに保留先頭を順に審査する"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#一件の判定と手動承認; docs/design/withmate-auto-review.md#審査会話と履歴の境界" }
// fault = "後着でAの判定を捨てる、後続取消がAを停止する、後続を追い越す、または自動判断だけで公開・通知する"
// observable = "審査要求ID列、各承認callbackの決定とsource、審査会話の開閉回数、live承認公開と通知の履歴"
// observation_boundary = "consumer"
// scope = "WithMate仲介審査を使う同一Turnの承認FIFO"
// lifecycle = "permanent"
// distinction = "Aの終了後にBを新規追加する検査と異なり、Aの審査中にB/Cの両方をキューへ入れる"
// risk_tags = ["authorization"]
// @end-test-value
/** 後続要求の追加や取消で審査中の判定を失わず、残った要求を到着順に処理することを確認する。 */
test(
  "queued reviews retain the current decision despite later arrivals and queued cancellation",
  { timeout: 2000 },
  async () => {
    for (const [result, cancelB] of [
      [allow, false],
      [deny, true],
    ] as const) {
      const aResult = Promise.withResolvers<unknown>();
      const bResult = Promise.withResolvers<unknown>();
      const b = new AbortController();
      const calls: string[] = [];
      const run = fixture((prompt) => {
        const id = JSON.parse(prompt).pendingOperation.requestId as string;
        calls.push(id);
        return id === "a"
          ? aResult.promise
          : id === "b"
            ? bResult.promise
            : deny;
      });
      const turn = run.run("42");
      try {
        const first = turn.wait("a");
        const decisions: string[] = [];
        void first.then((decision) => {
          decisions.push(decision);
        });
        await setImmediate();
        assert.deepEqual(calls, ["a"]);
        const second = turn.wait("b", b.signal);
        const third = turn.wait("c");
        if (cancelB) {
          b.abort();
          assert.equal(await second, "deny");
        }
        await setImmediate();
        assert.deepEqual([...decisions], []);
        assert.deepEqual([...calls], ["a"]);
        assert.equal(run.stats.closed, 0);
        aResult.resolve(result);
        await setImmediate();
        assert.deepEqual(
          {
            decisions: [...decisions],
            calls: [...calls],
            publications: run.publications,
            notifications: run.notifications,
          },
          {
            decisions: [result === allow ? "approve" : "deny"],
            calls: cancelB ? ["a", "c"] : ["a", "b"],
            publications: [],
            notifications: [],
          },
        );
        bResult.resolve(allow);
        assert.equal(await second, cancelB ? "deny" : "approve");
        assert.equal(await third, "deny");
        assert.deepEqual(calls, cancelB ? ["a", "c"] : ["a", "b", "c"]);
        assert.deepEqual(
          run.sources,
          cancelB
            ? [
                ["b", "blocked"],
                ["a", "reviewer"],
                ["c", "reviewer"],
              ]
            : [
                ["a", "reviewer"],
                ["b", "reviewer"],
                ["c", "reviewer"],
              ],
        );
        assert.deepEqual(run.stats, { opened: 1, closed: 0 });
        assert.deepEqual(run.publications, []);
        assert.deepEqual(run.notifications, []);
      } finally {
        b.abort();
        turn.cancel();
      }
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "経路不成立・古い入力の先頭は公開せず拒否し、有効なask_userの先頭だけを一度公開する。その解決まで後続を審査しない"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#一件の判定と手動承認" }
// fault = "後続に先行の適格性を引き継ぐ、開始時に古い入力を使う、本人確認の結果を再試行する、または手動先頭を追い越す"
// observable = "審査入力の要求ID列、手動先頭の公開・通知履歴、各要求のdecisionとsource"
// observation_boundary = "consumer"
// scope = "WithMate仲介審査キューの昇格時の鮮度と有効なask_userの保留"
// lifecycle = "permanent"
// risk_tags = ["authorization"]
// @end-test-value
/** 有効な本人確認だけを先頭で公開し、解決まで後続の審査や手動応答を進めないことを確認する。 */
test(
  "only a valid ask_user holds the head for a human decision",
  { timeout: 2000 },
  async () => {
    for (const blocker of [
      "ineligible",
      "stale input",
      "ask_user",
      "ask_user canceled",
    ] as const) {
      const aResult = Promise.withResolvers<unknown>();
      const calls: string[] = [];
      const asks = blocker.startsWith("ask_user");
      const b = new AbortController();
      const run = fixture((prompt) => {
        const id = JSON.parse(prompt).pendingOperation.requestId as string;
        calls.push(id);
        return id === "a" ? aResult.promise : id === "b" ? ask : allow;
      });
      const turn = run.run("42");
      try {
        const manualPredecessor = blocker === "stale input";
        const first = turn.wait("a", undefined, !manualPredecessor);
        await setImmediate();
        const second = turn.wait(
          "b",
          b.signal,
          blocker === "ineligible" ? null : true,
        );
        if (blocker === "stale input") run.inputs.invalidate();
        const third = turn.wait("c");
        if (manualPredecessor) run.manual("a", "deny");
        else aResult.resolve(deny);
        assert.equal(await first, "deny");
        await setImmediate();
        const expectedCalls = asks
          ? ["a", "b"]
          : manualPredecessor
            ? []
            : ["a"];
        const expectedPublications = asks
          ? ["b"]
          : manualPredecessor
            ? ["a"]
            : [];
        if (asks) {
          assert.deepEqual(
            { head: run.head(), calls },
            { head: "b", calls: expectedCalls },
            blocker,
          );
          assert.deepEqual(
            [run.publications, run.notifications],
            [["b"], ["b"]],
          );
          assert.deepEqual(run.sources, [["a", "reviewer"]]);
          assert.throws(() => run.manual("c", "approve"), /no longer exists/);
          if (blocker === "ask_user canceled") b.abort();
          else run.manual("b", "approve");
        }
        assert.equal(await second, blocker === "ask_user" ? "approve" : "deny");
        assert.equal(await third, "approve");
        assert.deepEqual(calls, [...expectedCalls, "c"], blocker);
        assert.deepEqual(
          [run.publications, run.notifications],
          [expectedPublications, expectedPublications],
        );
        assert.deepEqual(run.sources, [
          ["a", manualPredecessor ? "manual" : "reviewer"],
          ["b", blocker === "ask_user" ? "manual" : "blocked"],
          ["c", "reviewer"],
        ]);
      } finally {
        turn.cancel();
      }
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "実審査の失敗・期限切れはその要求を公開せず拒否し、停止確認の後は同じTurnの次の適格な先頭を審査する"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#一件の判定と手動承認" }
// fault = "失敗や期限切れを手動に落とす、旧停止未確認で審査を重ねる、または残りの適格な要求を審査しない"
// observable = "公開・通知、Providerへの要求ID列、旧会話の停止と決定・source"
// observation_boundary = "consumer"
// scope = "WithMate仲介審査が失敗した同じTurnでの次の先頭"
// lifecycle = "permanent"
// distinction = "停止待ち中ではなく、実行中のProvider審査そのものの期限切れと失敗を検証する"
// @end-test-value
/** 審査失敗や期限切れを公開しない拒否で終え、旧会話が停止してから同Turn内の次の要求を審査する。 */
test(
  "review timeout and failure do not disable the next head in the same turn",
  { timeout: 2000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const failure of ["timeout", "provider error"] as const) {
      const aResult = Promise.withResolvers<unknown>();
      const stopped = Promise.withResolvers<void>();
      const calls: string[] = [];
      const run = fixture(
        (prompt) => {
          const id = JSON.parse(prompt).pendingOperation.requestId as string;
          calls.push(id);
          return id === "a" ? aResult.promise : allow;
        },
        100,
        {
          /** 旧会話の停止を確認するまで、後続審査を開始できないようにする。 */
          close: () => stopped.promise,
        },
      );
      const turn = run.run("42");
      try {
        const first = turn.wait("a");
        await setImmediate();
        const second = turn.wait("b");
        if (failure === "timeout") t.mock.timers.tick(100);
        else aResult.reject(new Error("Provider failed"));
        await setImmediate();
        assert.equal(await first, "deny");
        assert.deepEqual(
          { head: run.head(), calls, closed: run.stats.closed },
          { head: undefined, calls: ["a"], closed: 1 },
          failure,
        );
        assert.deepEqual(
          [run.publications, run.notifications, run.sources],
          [[], [], [["a", "blocked"]]],
        );
        stopped.resolve();
        await setImmediate();
        assert.deepEqual(calls, ["a", "b"], failure);
        assert.equal(await second, "approve");
      } finally {
        turn.cancel();
        stopped.resolve();
        aResult.resolve(deny);
      }
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "同じ会話の次Turnは旧審査の停止確認まで審査を起動せず、待機を取消または期限切れにしても古い結果を採用しない"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#一件の判定と手動承認" }
// fault = "Turn交代で停止待ちを捨てる、古い審査結果が現審査に干渉する、または待機の取消・期限切れ後に審査を開始する"
// observable = "旧要求のdecision、審査会話の開閉、Providerに渡る要求ID列、新Turnの公開・通知と決定・source"
// observation_boundary = "consumer"
// scope = "同一会話の審査停止確認のTurn境界"
// lifecycle = "permanent"
// risk_tags = ["authorization"]
// @end-test-value
/** 同一Session内でTurnが交代しても旧会話の停止待ちを維持し、待機の取消や期限切れを後から覆さないことを確認する。 */
test(
  "review shutdown remains a fence across turns in the same session",
  { timeout: 2000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const action of ["confirm", "timeout", "cancel"] as const) {
      const aResult = Promise.withResolvers<unknown>();
      const bResult = Promise.withResolvers<unknown>();
      const stopped = Promise.withResolvers<void>();
      const calls: string[] = [];
      let closes = 0;
      const run = fixture(
        (prompt) => {
          const id = JSON.parse(prompt).pendingOperation.requestId as string;
          calls.push(id);
          return id === "a"
            ? aResult.promise
            : id === "b"
              ? bResult.promise
              : deny;
        },
        100,
        {
          /** 先行Turnの会話だけ停止確認を保留し、後続Turnはすぐ解放できるようにする。 */
          close: () => (++closes === 1 ? stopped.promise : Promise.resolve()),
        },
      );
      const old = run.run("old");
      const current = run.run("current");
      const nextRequest = new AbortController();
      try {
        const first = old.wait("a");
        await setImmediate();
        old.cancel();
        assert.equal(await first, "deny");
        const second = current.wait("b", nextRequest.signal);
        const decisions: string[] = [];
        void second.then((decision) => {
          decisions.push(decision);
        });
        await setImmediate();
        assert.deepEqual(
          { head: run.head(), calls, ...run.stats },
          { head: undefined, calls: ["a"], opened: 1, closed: 1 },
          action,
        );
        if (action === "timeout") {
          t.mock.timers.tick(100);
          assert.equal(await second, "deny");
          assert.deepEqual([run.publications, run.notifications], [[], []]);
        } else if (action === "cancel") {
          nextRequest.abort();
          assert.equal(await second, "deny");
        }
        stopped.resolve();
        await setImmediate();
        aResult.resolve(allow);
        await setImmediate();
        if (action === "confirm") {
          assert.deepEqual(
            { head: run.head(), calls },
            { head: undefined, calls: ["a", "b"] },
          );
          assert.deepEqual([...decisions], []);
          bResult.resolve(deny);
          assert.equal(await second, "deny");
        } else {
          assert.deepEqual(calls, ["a"]);
          assert.equal(run.head(), undefined);
          assert.equal(await second, "deny");
        }
        assert.equal(await current.wait("c"), "deny");
        assert.deepEqual(
          calls,
          action === "confirm" ? ["a", "b", "c"] : ["a", "c"],
        );
        assert.deepEqual([run.publications, run.notifications], [[], []]);
        assert.deepEqual(run.sources, [
          ["a", "blocked"],
          ["b", action === "confirm" ? "reviewer" : "blocked"],
          ["c", "reviewer"],
        ]);
      } finally {
        old.cancel();
        current.cancel();
        nextRequest.abort();
        stopped.resolve();
        aResult.resolve(allow);
        bResult.resolve(deny);
      }
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "要求取消で実行中の審査を停止し、停止確認後は同じTurnの次の先頭要求を審査できる"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#一件の判定と手動承認" }
// fault = "要求の失効を審査Providerに伝えない、停止確認前に審査を重ねる、または古い審査が新しい要求やその会話を閉じる"
// observable = "Provider境界のabort、停止確認前後の審査呼出、遅延結果後の公開・通知、後続要求の決定・会話の再利用"
// observation_boundary = "consumer"
// scope = "WithMate仲介審査と承認サービスの要求寿命"
// lifecycle = "permanent"
// impact = "後続の対象要求が手動待ちに固定されるか、審査が重複する"
// distinction = "古い許可の不採用だけでは停止伝播と後続の審査開始を検出できない"
// @end-test-value
/** 要求の取消はその要求の会話を停止し、遅れて返る旧判定が新会話や後続要求に干渉しないことを確かめる。 */
test(
  "canceling a request stops its review and releases only its conversation",
  { timeout: 2000 },
  async () => {
    for (const lateResult of ["allow", "error"] as const) {
      const oldResult = Promise.withResolvers<unknown>();
      const newResult = Promise.withResolvers<unknown>();
      const oldStopped = Promise.withResolvers<void>();
      const calls: Array<{ id: string; signal: AbortSignal }> = [];
      let closes = 0;
      const run = fixture(
        (prompt, signal) => {
          const id = JSON.parse(prompt).pendingOperation.requestId as string;
          calls.push({ id, signal });
          return id === "a"
            ? oldResult.promise
            : id === "b"
              ? newResult.promise
              : allow;
        },
        undefined,
        {
          /** 取り消した要求の旧会話だけ終了確認を遅らせる。 */
          close: () =>
            ++closes === 1 ? oldStopped.promise : Promise.resolve(),
        },
      );
      const turn = run.run("42");
      try {
        const request = new AbortController();
        const first = turn.wait("a", request.signal);
        await setImmediate();
        assert.deepEqual(
          calls.map(({ id }) => id),
          ["a"],
        );

        const next = turn.wait("b");
        const decisions: string[] = [];
        void next.then((decision) => {
          decisions.push(decision);
        });
        request.abort();
        assert.equal(await first, "deny");
        await setImmediate();
        const beforeStop = {
          calls: calls.map(({ id }) => id),
          aborted: calls[0].signal.aborted,
        };
        oldStopped.resolve();
        await setImmediate();
        assert.deepEqual(
          { beforeStop, afterStop: calls.map(({ id }) => id) },
          {
            beforeStop: { calls: ["a"], aborted: true },
            afterStop: ["a", "b"],
          },
          lateResult,
        );
        assert.notEqual(calls[0].signal, calls[1].signal);
        if (lateResult === "error")
          oldResult.reject(
            new Error("Late failure from the canceled reviewer"),
          );
        else oldResult.resolve(allow);
        await setImmediate();
        assert.deepEqual([run.publications, run.notifications], [[], []]);
        assert.deepEqual([...decisions], []);
        assert.equal(calls[1].signal.aborted, false);
        newResult.resolve(deny);
        assert.equal(await next, "deny");
        assert.equal(await turn.wait("c"), "approve");
        assert.deepEqual(
          calls.map(({ id }) => id),
          ["a", "b", "c"],
        );
        assert.equal(calls[2].signal, calls[1].signal);
        assert.deepEqual(run.stats, { opened: 2, closed: 1 });
      } finally {
        turn.cancel();
        oldStopped.resolve();
        oldResult.resolve(allow);
        newResult.resolve(deny);
      }
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "要求取消は審査Providerの起動にも届き、遅れて開いた審査会話は閉じるまで後続要求と重ならない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/980 (対応方針・必要な判断)" }
// fault = "起動中の要求を取り消しても古いProviderを停止しない、または起動中のProviderが後続要求を処理する"
// observable = "起動signal、起動・終了回数、Providerに渡った要求と後続の決定"
// observation_boundary = "consumer"
// scope = "WithMate仲介審査の遅延起動と要求取消"
// lifecycle = "permanent"
// distinction = "審査入力到達後の取消だけでは、起動途中で失効する経路を検出できない"
// @end-test-value
/** Reviewer起動中の取消を伝え、遅れて起動した旧会話の終了を待ってから次の要求を処理する。 */
test(
  "cancellation during reviewer startup cannot leak the stale conversation into the next request",
  { timeout: 2000 },
  async () => {
    const oldOpened = Promise.withResolvers<void>();
    const oldStopped = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const calls: string[] = [];
    const run = fixture(
      (prompt) => {
        calls.push(JSON.parse(prompt).pendingOperation.requestId);
        return allow;
      },
      undefined,
      {
        /** 起動時に受け取ったsignalを収集し、最初の会話だけ起動完了を保留する。 */
        open: async (signal) => {
          signals.push(signal);
          if (signals.length === 1) await oldOpened.promise;
        },
        /** 取消済みの旧会話が閉じたと確認できる時点をテストから決める。 */
        close: () => oldStopped.promise,
      },
    );
    const turn = run.run("42");
    try {
      const request = new AbortController();
      const first = turn.wait("a", request.signal);
      await setImmediate();
      request.abort();
      const next = turn.wait("b");
      assert.equal(await first, "deny");
      await setImmediate();
      assert.deepEqual(
        { opened: signals.length, aborted: signals[0]?.aborted },
        { opened: 1, aborted: true },
      );
      assert.deepEqual(calls, []);
      oldOpened.resolve();
      await setImmediate();
      assert.deepEqual(run.stats, { opened: 1, closed: 1 });
      assert.deepEqual(calls, []);
      oldStopped.resolve();
      await setImmediate();
      assert.deepEqual(calls, ["b"]);
      assert.equal(await next, "approve");
      assert.deepEqual(run.stats, { opened: 2, closed: 1 });
      assert.equal(signals[1].aborted, false);
    } finally {
      turn.cancel();
      oldOpened.resolve();
      oldStopped.resolve();
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "停止確認待ちが期限切れの要求は公開なしの拒否で決着し、停止確認後に来た要求の審査は再開できる"
// oracle = { type = "contract", ref = "docs/design/withmate-auto-review.md#一件の判定と手動承認" }
// fault = "未停止の審査と重ねて判定する、または停止待ちの期限切れで元Turnの残りの審査を無効にする"
// observable = "停止待ちの期限前後の審査入力、公開・通知、保留要求の決定とsource、停止確認後の審査入力"
// observation_boundary = "consumer"
// scope = "WithMate仲介審査の停止未確認時のfail-closed"
// lifecycle = "permanent"
// distinction = "停止が期限内に確認される場合だけでは、未確認時の拒否と後続の回復を観測できない"
// @end-test-value
/** 停止確認を待って期限切れになった要求は公開せず、その後の新しい要求では審査を再開できることを確かめる。 */
test(
  "unconfirmed reviewer shutdown blocks the expired request but not later reviews",
  { timeout: 2000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const oldResult = Promise.withResolvers<unknown>();
    const oldStopped = Promise.withResolvers<void>();
    const calls: string[] = [];
    const run = fixture(
      (prompt) => {
        const id = JSON.parse(prompt).pendingOperation.requestId as string;
        calls.push(id);
        return id === "a" ? oldResult.promise : allow;
      },
      100,
      {
        /** 後続要求の期限と旧会話の実際の停止時点を分けて再現する。 */
        close: () => oldStopped.promise,
      },
    );
    const turn = run.run("42");
    const request = new AbortController();
    try {
      const first = turn.wait("a", request.signal);
      await setImmediate();
      request.abort();
      assert.equal(await first, "deny");
      const next = turn.wait("b");
      const decisions: string[] = [];
      void next.then((decision) => {
        decisions.push(decision);
      });
      await setImmediate();
      assert.deepEqual(
        [decisions, calls, run.publications, run.notifications, run.sources],
        [[], ["a"], [], [], [["a", "blocked"]]],
      );
      t.mock.timers.tick(100);
      assert.equal(await next, "deny");
      assert.equal(run.head(), undefined);
      assert.deepEqual(calls, ["a"]);
      assert.deepEqual(
        [run.publications, run.notifications, run.sources],
        [
          [],
          [],
          [
            ["a", "blocked"],
            ["b", "blocked"],
          ],
        ],
      );
      oldStopped.resolve();
      await setImmediate();
      assert.deepEqual(calls, ["a"]);
      assert.equal(run.head(), undefined);
      assert.deepEqual(
        [run.publications, run.notifications, run.sources],
        [
          [],
          [],
          [
            ["a", "blocked"],
            ["b", "blocked"],
          ],
        ],
      );

      const later = turn.wait("c");
      await setImmediate();
      assert.deepEqual(calls, ["a", "c"]);
      assert.equal(await later, "approve");
    } finally {
      request.abort();
      turn.cancel();
      oldResult.resolve(allow);
      oldStopped.resolve();
    }
  },
);
