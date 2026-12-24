import assert from "node:assert/strict";
import test from "node:test";

import { SessionElicitationService } from "../../src-electron/session/session-elicitation-service.js";
import { normalizeMessage } from "../../src-shared/session/session-state.js";
import { placeElicitationRecords } from "../../src-shared/session/question-placement.js";
import type {
  LiveElicitationRequest,
  LiveSessionRunState,
} from "../../src-shared/session/runtime-state.js";

/** まだ質問も承認も保留していない状態から、実行中のセッションを用意する。 */
function createLiveRunState(): LiveSessionRunState {
  return {
    sessionId: "session-1",
    threadId: "thread-1",
    assistantText: "",
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest: null,
    elicitationRequest: null,
  };
}

/** 本文の範囲が消えたときは古い位置を捨て、確定範囲と tool の受信位置を保存用履歴へ反映する。 */
test("質問のsource範囲とtool受信位置を永続recordへ保持する", async () => {
  let state = {
    ...createLiveRunState(),
    assistantText: "before\n\nQuestion",
    assistantQuestionRanges: [{ itemId: "item", start: 8, end: 16 }],
  };
  const service = new SessionElicitationService({
    /** 本文と質問範囲を持つ実行状態に、サービスの変更を適用する。 */
    updateLiveSessionRun: (_id, recipe) => {
      state = recipe(state) as typeof state;
      return state;
    },
    /** 質問の位置だけを調べるため、通常メッセージは送らない。 */
    sendUserMessage: async () => {},
  });
  const request: LiveElicitationRequest = {
    requestId: "source",
    sourceItemId: "item",
    kind: "question",
    provider: "codex",
    mode: "form",
    message: "Question",
    fields: [{ type: "text", name: "q", title: "Question", required: true }],
  };
  const controller = new AbortController();
  const waits = [
    service.waitForLiveElicitationResponse("s", request, controller.signal),
    service.waitForLiveElicitationResponse(
      "s",
      {
        ...request,
        requestId: "tool",
        sourceItemId: undefined,
        textPosition: 27,
      },
      controller.signal,
    ),
  ];
  assert.deepEqual(
    state.elicitationRecords?.map((record) => record.textRange),
    [
      { start: 8, end: 16 },
      { start: 27, end: 27 },
    ],
  );
  controller.abort();
  await Promise.all(waits);
  const previewRecords = placeElicitationRecords(state.elicitationRecords, []);
  assert.deepEqual(
    previewRecords?.map((record) => record.textRange),
    [undefined, { start: 27, end: 27 }],
  );
  const records = placeElicitationRecords(previewRecords, [
    { itemId: "item", start: 20, end: 28 },
  ]);
  const stored = normalizeMessage(
    JSON.parse(
      JSON.stringify({
        role: "assistant",
        text: "longer source text\n\nQuestion",
        elicitationRecords: records,
      }),
    ),
  );
  assert.deepEqual(
    stored?.elicitationRecords?.map((record) => [
      record.kind,
      record.textRange,
      record.status,
    ]),
    [
      ["question", { start: 20, end: 28 }, "expired"],
      ["question", { start: 27, end: 27 }, "expired"],
    ],
  );
});

/** 同じ turn の別方式の質問を個別に解決し、回答や秘密の既定値を履歴に残さない。 */
test("複数質問を独立に解決しフォーム入力値を履歴へ保存しない", async () => {
  let state = createLiveRunState();
  const service = new SessionElicitationService({
    /** 各要求による表示状態の変化を、単一の実行状態に反映する。 */
    updateLiveSessionRun: (_id, recipe) => {
      state = recipe(state);
      return state;
    },
    /** 通常メッセージへの配送経路は用意するが、このケースでは実際に送らない。 */
    sendUserMessage: async () => {},
  });
  const native: LiveElicitationRequest = {
    requestId: "native",
    provider: "codex",
    kind: "question",
    mode: "form",
    message: "Credentials",
    fields: [
      {
        name: "secret",
        title: "Token",
        type: "text",
        secret: true,
        defaultValue: "secret-default",
        required: true,
      },
    ],
  };
  const asyncQuestion: LiveElicitationRequest = {
    requestId: "async:turn-1:q",
    provider: "codex",
    kind: "question",
    delivery: "user-message",
    turnId: "turn-1",
    mode: "form",
    message: "Question",
    fields: [
      {
        name: "q",
        title: "Choose",
        type: "select",
        required: true,
        options: [{ value: "a", label: "Option A" }],
        allowFreeText: true,
      },
    ],
  };
  const controller = new AbortController();
  const nativeWait = service.waitForLiveElicitationResponse(
    "session-1",
    native,
    controller.signal,
  );
  const asyncWait = service.waitForLiveElicitationResponse(
    "session-1",
    asyncQuestion,
    controller.signal,
  );
  assert.equal(
    service.waitForLiveElicitationResponse(
      "session-1",
      asyncQuestion,
      controller.signal,
    ),
    asyncWait,
  );
  assert.deepEqual(
    state.elicitationRequests?.map((item) => item.requestId),
    ["native", asyncQuestion.requestId],
  );
  assert.equal(state.elicitationRecords?.length, 2);
  service.resolveLiveElicitation("session-1", "native", {
    action: "accept",
    content: { secret: "secret-answer" },
  });
  assert.deepEqual(await nativeWait, {
    action: "accept",
    content: { secret: "secret-answer" },
  });
  assert.equal(state.elicitationRequest?.requestId, asyncQuestion.requestId);
  controller.abort();
  assert.deepEqual(await asyncWait, { action: "cancel" });
  assert.deepEqual(
    state.elicitationRecords?.map((item) => item.status),
    ["answered", "expired"],
  );
  assert.throws(
    () =>
      service.resolveLiveElicitation("session-1", asyncQuestion.requestId, {
        action: "accept",
      }),
    /no longer exists/,
  );
  const stored = normalizeMessage(
    JSON.parse(
      JSON.stringify({
        role: "assistant",
        text: "done",
        elicitationRecords: state.elicitationRecords,
      }),
    ),
  );
  assert.deepEqual(stored?.elicitationRecords, state.elicitationRecords);
  assert.doesNotMatch(
    JSON.stringify(stored),
    /secret-default|secret-answer|defaultValue/,
  );
  assert.deepEqual(stored?.elicitationRecords?.[1]?.fields[0]?.options, [
    "Option A",
  ]);
});

/** 未受付が確定した場合を扱う。送達不明とは異なり、元のフォームから再試行できる。 */
test("非同期回答は受付後に確定し失敗時はフォームを維持する", async () => {
  let state = createLiveRunState();
  let release!: () => void;
  let fail!: (reason: Error) => void;
  let sent:
    | { sessionId: string; turnId: string; message: string; answer: string }
    | undefined;
  let notification!: AbortSignal;
  const service = new SessionElicitationService({
    /** 受付の前後で表示フォームと履歴の両方を照会できるよう状態を保存する。 */
    updateLiveSessionRun: (_id, recipe) => {
      state = recipe(state);
      return state;
    },
    /** 受付結果が確定したときに通知が失効するかを観測する。 */
    notifyQuestion: (_id, signal) => {
      notification = signal;
    },
    /** 送信内容と対象を記録し、受理と失敗をテスト側から制御する。 */
    sendUserMessage: async (sessionId, turnId, message, answer) => {
      sent = { sessionId, turnId, message, answer };
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        fail = reject;
      });
    },
  });
  const request: LiveElicitationRequest = {
    requestId: "async:q",
    provider: "codex",
    kind: "question",
    delivery: "user-message",
    turnId: "turn-one",
    mode: "form",
    message: "Question",
    fields: [
      { name: "q", title: "Which scope?", type: "text", required: true },
    ],
  };
  const pending = service.waitForLiveElicitationResponse(
    "session-1",
    request,
    new AbortController().signal,
  );
  assert.throws(
    () =>
      service.resolveLiveElicitation("session-1", request.requestId, {
        action: "accept",
        content: { q: "" },
      }),
    /answer is required/,
  );
  const first = service.resolveLiveElicitation("session-1", request.requestId, {
    action: "accept",
    content: { q: " Focused " },
  });
  const rejected = assert.rejects(Promise.resolve(first), /not accepted/);
  assert.throws(
    () =>
      service.resolveLiveElicitation("session-1", request.requestId, {
        action: "accept",
      }),
    /already being sent/,
  );
  await Promise.resolve();
  assert.deepEqual(sent, {
    sessionId: "session-1",
    turnId: "turn-one",
    message: "【質問】\nWhich scope?\n【回答】\nFocused",
    answer: "Focused",
  });
  assert.equal(state.elicitationRecords?.[0]?.status, "pending");
  assert.equal(notification.aborted, false);
  fail(new Error("not accepted"));
  await rejected;
  assert.equal(state.elicitationRequest?.requestId, request.requestId);
  const retry = service.resolveLiveElicitation("session-1", request.requestId, {
    action: "accept",
    content: { q: "Focused" },
  });
  await Promise.resolve();
  release();
  await retry;
  assert.equal((await pending).action, "accept");
  assert.equal(state.elicitationRecords?.[0]?.status, "answered");
  assert.equal(state.elicitationRequest, null);
  assert.equal(notification.aborted, true);
});

/** turn 終端で操作欄は閉じても、送信中の回答の履歴は受付結果が出るまで確定しない。 */
test("終了時に送信中だった回答の受付結果を待って記録を確定する", async () => {
  for (const succeeds of [true, false]) {
    let state = createLiveRunState();
    let release!: () => void;
    let settled = false;
    const service = new SessionElicitationService({
      /** 終了直後のフォーム消去と、遅れて確定する履歴状態を同じ更新先で観測する。 */
      updateLiveSessionRun: (_id, recipe) => {
        state = recipe(state);
        return state;
      },
      /** 終了が先に起きるよう受付を止め、解放後にケースごとの成否を返す。 */
      sendUserMessage: async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        if (!succeeds) throw new Error("turn ended");
      },
    });
    const request: LiveElicitationRequest = {
      requestId: "async",
      provider: "codex",
      kind: "question",
      delivery: "user-message",
      turnId: "turn",
      mode: "form",
      message: "Question",
      fields: [{ name: "q", title: "Question", type: "text", required: true }],
    };
    const controller = new AbortController();
    const waiting = service.waitForLiveElicitationResponse(
      "session-1",
      request,
      controller.signal,
    );
    void waiting.then(() => {
      settled = true;
    });
    const sent = Promise.resolve(
      service.resolveLiveElicitation("session-1", "async", {
        action: "accept",
        content: { q: "Answer" },
      }),
    );
    const result = succeeds ? sent : assert.rejects(sent, /turn ended/);
    await Promise.resolve();
    controller.abort();
    assert.equal(state.elicitationRequest, null);
    assert.equal(settled, false);
    assert.throws(
      () =>
        service.resolveLiveElicitation("session-1", "async", {
          action: "accept",
        }),
      /no longer exists/,
    );
    release();
    await result;
    assert.equal((await waiting).action, succeeds ? "accept" : "cancel");
    assert.equal(
      state.elicitationRecords?.[0]?.status,
      succeeds ? "answered" : "expired",
    );
  }
});

/** Codex の該当質問だけ通知し、回答・中止・リセットのどの経路でも通知を失効させる。 */
test("Codex質問の表示から解決までを通知signalの有効期間とする", async () => {
  for (const settlement of ["answer", "abort", "reset"] as const) {
    let state = createLiveRunState();
    const notifications: AbortSignal[] = [];
    const service = new SessionElicitationService({
      /** 通知された時点で質問が表示状態に入っているか確認できるようにする。 */
      updateLiveSessionRun: (_id, recipe) => {
        state = recipe(state);
        return state;
      },
      /** 通知時に会話と表示中の質問を照合し、後から失効も調べられるようにする。 */
      notifyQuestion: (id, signal) => {
        assert.equal(id, "session-1");
        assert.equal(state.elicitationRequest?.requestId, "native");
        notifications.push(signal);
      },
    });
    const base: LiveElicitationRequest = {
      requestId: "mcp",
      provider: "codex",
      mode: "form",
      message: "Input",
      fields: [],
    };
    for (const request of [
      base,
      {
        ...base,
        requestId: "copilot",
        provider: "copilot",
        kind: "question" as const,
      },
    ]) {
      const pending = service.waitForLiveElicitationResponse(
        "session-1",
        request,
        new AbortController().signal,
      );
      service.resolveLiveElicitation("session-1", request.requestId, {
        action: "accept",
      });
      await pending;
    }
    const canceled = new AbortController();
    canceled.abort();
    assert.deepEqual(
      await service.waitForLiveElicitationResponse(
        "session-1",
        { ...base, kind: "question" },
        canceled.signal,
      ),
      { action: "cancel" },
    );
    assert.equal(notifications.length, 0);
    const controller = new AbortController();
    const pending = service.waitForLiveElicitationResponse(
      "session-1",
      {
        ...base,
        requestId: "native",
        kind: "question",
        fields: [
          { name: "q", title: "Question", type: "text", required: true },
        ],
      },
      controller.signal,
    );
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.aborted, false);
    if (settlement === "answer")
      service.resolveLiveElicitation("session-1", "native", {
        action: "accept",
        content: { q: "answer" },
      });
    else if (settlement === "abort") controller.abort();
    else service.reset();
    assert.deepEqual(
      await pending,
      settlement === "answer"
        ? { action: "accept", content: { q: "answer" } }
        : { action: "cancel" },
    );
    assert.equal(notifications[0]?.aborted, true);
    assert.equal(state.elicitationRequest, null);
  }
});

/** 回答待ちのフォームを公開し、回答を待機側へ渡してから表示を消す。 */
test("SessionElicitationService は入力待ちを live run に反映し、resolve 後に片付ける", async () => {
  let state = createLiveRunState();
  const service = new SessionElicitationService({
    /** フォームの表示と解決後の消去を、直前の状態に適用する。 */
    updateLiveSessionRun: (_sessionId, recipe) => {
      state = recipe(state);
      return state;
    },
  });

  const waitPromise = service.waitForLiveElicitationResponse(
    "session-1",
    {
      requestId: "req-1",
      provider: "copilot",
      mode: "form",
      message: "project name を入力してね",
      fields: [
        {
          type: "text",
          name: "projectName",
          title: "Project Name",
          required: true,
        },
      ],
    },
    new AbortController().signal,
  );

  assert.equal(state.elicitationRequest?.requestId, "req-1");
  service.resolveLiveElicitation("session-1", "req-1", {
    action: "accept",
    content: { projectName: "WithMate" },
  });
  assert.deepEqual(await waitPromise, {
    action: "accept",
    content: { projectName: "WithMate" },
  });
  assert.equal(state.elicitationRequest, null);
});

/** 回答前に中止を通知すると、待機がキャンセルで解け、フォームが残らない。 */
test("SessionElicitationService は abort 時に cancel を返す", async () => {
  let state = createLiveRunState();
  const controller = new AbortController();
  const service = new SessionElicitationService({
    /** 中止時に表示状態が消えることを、更新した状態から観測する。 */
    updateLiveSessionRun: (_sessionId, recipe) => {
      state = recipe(state);
      return state;
    },
  });

  const waitPromise = service.waitForLiveElicitationResponse(
    "session-1",
    {
      requestId: "req-2",
      provider: "copilot",
      mode: "form",
      message: "project name を入力してね",
      fields: [],
    },
    controller.signal,
  );

  controller.abort();
  assert.deepEqual(await waitPromise, { action: "cancel" });
  assert.equal(state.elicitationRequest, null);
});
