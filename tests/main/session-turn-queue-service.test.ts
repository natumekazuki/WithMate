import assert from "node:assert/strict";
import { ProviderOrchestrationDeniedError } from "../../src-electron/settings/provider-orchestration.js";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  QueuedInputPreDispatchError,
  SessionTurnQueueService,
} from "../../src-electron/session/session-turn-queue-service.js";
import type {
  SessionTurnQueueCapturedInput,
  SessionTurnQueueReceipt,
  SessionTurnQueueStore,
} from "../../src-shared/session/session-turn-queue.js";

const owner = { sessionId: "session", incarnationId: "incarnation" };
/** 要求IDを本文にも使い、同じ実行設定を持つ比較用の受付入力を作る。 */
function captured(id: string): SessionTurnQueueCapturedInput {
  return {
    request: {
      clientRequestId: id,
      userMessage: id,
      executionOptions: {
        model: "model",
        reasoningEffort: "medium",
        approvalMode: "on-request",
        codexSandboxMode: "workspace-write",
        codexSpeed: "standard",
        codexReviewer: "user",
        customAgentName: "",
      },
    },
    attachments: [],
    provider: "codex",
    workspacePath: "workspace",
  };
}
/** 保存やdispatchの完了を任意の時点まで止めるため、Promiseとその解決関数を対で返す。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** スケジュール済みのキュー処理に実行機会を渡す。 */
async function flush() {
  await setImmediate();
}

/** 子の結果を現Turnに送り、次Turnに使うのは未送達と確定した同じ受付だけにする。 */
test("managed Subagent automatic delivery falls back only before dispatch", async () => {
  for (const sent of ["confirmed", "not-sent", "unknown"] as const) {
    const { store, rows } = boundary();
    let running = true;
    let steers = 0;
    const started: string[] = [];
    const service = new SessionTurnQueueService({
      store,
      /** 呼出元が実行中なら、既存Turnで受け取る。 */
      isRunInFlight: () => running,
      /** 自動配送が対象としたProvider Turnを返す。 */
      getCoordinationInputTurnId: async () => "native-parent",
      /** 未送信だけは次の通常Turnに進む。 */
      dispatch: async (receipt) => {
        started.push(receipt.id);
        return { state: "completed" };
      },
      /** Providerへの送出境界ごとに結果を切り替える。 */
      sendInput: async (receipt, nativeTurnId) => {
        steers++;
        assert.equal(nativeTurnId, "native-parent");
        if (sent === "not-sent") throw new QueuedInputPreDispatchError("busy");
        if (sent === "unknown") throw new Error("ACK lost");
        await store.settle(owner, receipt.id, "completed");
      },
    });
    try {
      const receipt = await store.enqueue(owner, {
        ...captured("subagent result"),
        origin: {
          kind: "session",
          operation: "send",
          actorKind: "auxiliary",
          targetSessionId: owner.sessionId,
          targetIncarnationId: owner.incarnationId,
          subagentResults: [
            {
              childSessionId: "child",
              childIncarnationId: "child-v1",
              turnId: "42",
              requestId: "initial",
              provider: "codex",
            },
          ],
        },
      });
      service.acceptCommittedReceipt(receipt);
      await service.waitForPending();
      assert.equal(steers, 1);
      assert.deepEqual(started, []);
      assert.equal(
        rows[0].state,
        sent === "confirmed"
          ? "completed"
          : sent === "not-sent"
            ? "queued"
            : "interrupted",
      );
      running = false;
      service.wake(owner.sessionId);
      await service.waitForPending();
      assert.deepEqual(started, sent === "not-sent" ? [receipt.id] : []);
      assert.equal(steers, 1);
    } finally {
      await service.close();
    }
  }
});

/** 通常受付、外部コミット済み受付、取消、追加入力の通知で、保存された送信元の来歴を変えない。 */
test("queue changes retain accepted source origin for sender invalidation", async () => {
  const { store, rows } = boundary();
  const origin = {
    kind: "session" as const,
    actorKind: "main" as const,
    actorSessionId: "sender",
    actorIncarnationId: "sender-inc",
    actorTurnId: "7",
    operation: "send" as const,
    targetSessionId: owner.sessionId,
    targetIncarnationId: owner.incarnationId,
  };
  const notices: Array<{ owner: typeof owner; origin: unknown }> = [];
  const service = new SessionTurnQueueService({
    store,
    /** 次ターンを開始させず、実行中の追加送信経路だけを使用する。 */
    isRunInFlight: () => true,
    /** 実行中なのに新しいターンが開始されたら検証を失敗させる。 */
    dispatch: async () => {
      throw new Error("Unexpected dispatch");
    },
    /** 変更通知ごとに所有者と送信元を照合できるよう記録する。 */
    onChanged: (owner, origin) => notices.push({ owner, origin }),
    /** 追加入力を受理し、受付に対応する実行中ターンを返す。 */
    sendInput: async (receipt) => {
      await store.settle(owner, receipt.id, "completed");
    },
  });
  /** 直前から増えた通知がすべて同じownerと受付時のoriginを持つことを照合する。 */
  const assertNewSourceNotices = (before: number) => {
    const added = notices.slice(before);
    assert.ok(
      added.length > 0,
      "The operation must publish a new source invalidation.",
    );
    for (const notice of added) assert.deepEqual(notice, { owner, origin });
  };
  try {
    const beforeEnqueue = notices.length;
    const receipt = await service.enqueue(owner, {
      ...captured("first"),
      origin,
    });
    assertNewSourceNotices(beforeEnqueue);
    rows[0].accepted = structuredClone(rows[0].captured);
    rows[0].captured.origin = { ...origin, actorSessionId: "not-the-original" };
    const beforeCancel = notices.length;
    await service.cancelQueued(owner, receipt.id);
    assertNewSourceNotices(beforeCancel);
    const external = await store.enqueue(owner, {
      ...captured("external"),
      origin,
    });
    const beforeExternalAcceptance = notices.length;
    service.acceptCommittedReceipt(external);
    assertNewSourceNotices(beforeExternalAcceptance);
    const beforeQueuedInput = notices.length;
    const result = await service.sendQueuedInput(owner, external.id, "native");
    assert.equal(result.state, "completed");
    assertNewSourceNotices(beforeQueuedInput);
  } finally {
    await service.close();
  }
});

/** 実サービスの受付、claim、回収を試せるメモリ上の保存境界を作り、保存行を観測できるようにする。 */
function boundary() {
  const rows: SessionTurnQueueReceipt[] = [];
  /** 対象受付行の状態と理由を更新し、保存行から分離した結果を返す。 */
  const update = (
    id: string,
    state: SessionTurnQueueReceipt["state"],
    reason?: string,
  ) => {
    const row = rows.find((entry) => entry.id === id)!;
    row.state = state;
    row.reason = reason ?? null;
    return structuredClone(row);
  };
  /** 受付に連番を割り振り、実行情報未確定のqueuedとして入力を保存する。 */
  const enqueue = async (
    owned: typeof owner,
    input: SessionTurnQueueCapturedInput,
  ): Promise<SessionTurnQueueReceipt> => {
    const row: SessionTurnQueueReceipt = {
      ...owned,
      id: input.request.clientRequestId,
      requestId: input.request.clientRequestId,
      sequence: rows.length + 1,
      queuePosition: rows.length + 1,
      state: "queued",
      captured: structuredClone(input),
      turnId: null,
      userMessageSeq: null,
      reason: null,
      releasedAt: null,
      createdAt: "now",
      updatedAt: "now",
    };
    rows.push(row);
    return structuredClone(row);
  };
  const store: SessionTurnQueueStore & { enqueue: typeof enqueue } = {
    /** この共通fixtureにない編集を呼んだテストは意図せず成功させない。 */
    updateQueued: async () => {
      throw new Error("Unexpected edit");
    },
    /** 並び替えが必要なケースには別実装が必要なため、ここでは失敗させる。 */
    reorderQueued: async () => {
      throw new Error("Unexpected reorder");
    },
    enqueue,
    /** 入力を受理し、指定があれば同じ保存操作の結果として先頭のclaimも返す。 */
    admit: async (owner, input, claim) => {
      const receipt = await enqueue(owner, input);
      const claimed = claim
        ? await store.claimNext(owner, claim.unreleasedSourceTurnIds)
        : null;
      return {
        receipt: claimed?.id === receipt.id ? claimed : receipt,
        claimed,
      };
    },
    /** 指定世代に属する受付をクライアント要求IDで照会する。 */
    getReceipt: async (owned, requestId) =>
      rows.find(
        (row) =>
          row.incarnationId === owned.incarnationId &&
          row.requestId === requestId,
      ) ?? null,
    /** 指定世代の永続受付IDを照会する。 */
    getReceiptById: async (owned, id) =>
      rows.find(
        (row) => row.incarnationId === owned.incarnationId && row.id === id,
      ) ?? null,
    /** 終端済みの行を除き、保留・実行中・中断した受付を返す。 */
    listActive: async () =>
      rows.filter((row) =>
        ["queued", "starting", "running", "interrupted"].includes(row.state),
      ),
    /** テスト用の履歴一覧をページ分割せず、保存配列と独立した値として返す。 */
    listReceipts: async () => ({
      receipts: structuredClone(rows),
      nextCursor: null,
    }),
    /** 保存行がある場合は起動時に点検する所有者を1件返す。 */
    listPendingOwners: async () => (rows.length ? [owner] : []),
    /** 同一所有者・世代に実行中または開始中がなければ、最初のqueuedをstartingへ移す。 */
    claimNext: async (owned) => {
      const ownedRows = rows.filter(
        (row) =>
          row.incarnationId === owned.incarnationId &&
          row.sessionId === owned.sessionId,
      );
      if (
        ownedRows.some(
          (row) => row.state === "starting" || row.state === "running",
        )
      )
        return null;
      const row = ownedRows.find((row) => row.state === "queued");
      return row ? update(row.id, "starting") : null;
    },
    /** queued受付だけを実行中ターンへの追加入力としてclaimし、対応ターンIDを残す。 */
    claimForInput: async (_, id, inputTurnId) => {
      const row = rows.find((entry) => entry.id === id)!;
      assert.equal(row.state, "queued");
      row.inputTurnId = inputTurnId;
      return update(id, "starting");
    },
    /** 追加入力としてclaimしたターンの一致を確認し、ターンへの関連づけを消してqueuedへ戻す。 */
    restoreQueuedInput: async (_, id, inputTurnId) => {
      const row = rows.find((entry) => entry.id === id)!;
      assert.equal(row.inputTurnId, inputTurnId);
      row.inputTurnId = null;
      return update(id, "queued");
    },
    /** 実行開始情報を受付へ反映し、runningに移す。 */
    markStarted: async (_, id, input) => {
      Object.assign(
        rows.find((row) => row.id === id)!,
        input,
      );
      return update(id, "running");
    },
    /** 保存済み受付を決着状態へ更新し、呼び出し元の理由も反映する。 */
    settle: async (_, id, state, reason) => update(id, state, reason),
    /** 未実行のqueued受付だけをcanceledへ移す。 */
    cancelQueued: async (_, id) => {
      assert.equal(rows.find((row) => row.id === id)!.state, "queued");
      return update(id, "canceled");
    },
    /** 起動回収で残ったclaim済みの追加入力はinterrupted、通常起動はfailedにする。 */
    recoverInterrupted: async () => {
      const claimed = rows.filter(
        (row) => row.state === "starting" || row.state === "running",
      );
      claimed.forEach((row) =>
        update(row.id, row.inputTurnId ? "interrupted" : "failed"),
      );
      return claimed.length;
    },
  };
  return { rows, store };
}

/** 外部トランザクションで保存済みの受付は即時通知し、キュー編集と実行ガードが解けた後に再受付せず一度だけ配送する。 */
test("外部commit受付は実行中とqueue編集中にも通知し既存受付を一度だけ配送する", async () => {
  for (const mode of ["running", "editing"] as const) {
    const { store, rows } = boundary();
    let guarded = true;
    const dispatched: string[] = [];
    const observed: string[][] = [];
    const service = new SessionTurnQueueService({
      store,
      /** 外部受理後も実ターンのガード状態を任意に保持・解除する。 */
      isRunInFlight: () => guarded,
      /** 通知された所有者を照合し、通知時に観測できた保存受付IDを記録する。 */
      onChanged: (notified) => {
        assert.deepEqual(notified, owner);
        observed.push(
          rows.filter((row) => row.state === "queued").map((row) => row.id),
        );
      },
      /** ガード解除後に渡された受付IDを配送順に保持する。 */
      dispatch: async (receipt) => {
        dispatched.push(receipt.id);
        return { state: "completed" };
      },
    });
    try {
      if (mode === "editing") {
        await service.enqueue(owner, captured("editable"));
        await service.waitForPending();
        await service.beginQueuedEdit(owner, "editable", async () => {});
        guarded = false;
      }
      const input = captured("coordination");
      input.coordination = {
        id: "consultation",
        operation: "deliver",
        actor: { kind: "user" },
      };
      const receipt = await store.enqueue(owner, input);
      observed.length = 0;
      service.acceptCommittedReceipt(receipt);
      await service.waitForPending();
      const expectedIds =
        mode === "editing" ? ["editable", "coordination"] : ["coordination"];
      assert.deepEqual(observed, [expectedIds]);
      assert.deepEqual(dispatched, []);
      service.reconcileKnownReceipt(receipt);
      await service.waitForPending();
      assert.deepEqual(
        observed,
        [expectedIds],
        "receipt reads do not invalidate subscribers",
      );
      assert.deepEqual(
        rows.map((row) => row.id),
        expectedIds,
      );
      if (mode === "editing") await service.cancelQueuedEdit(owner, "editable");
      else {
        guarded = false;
        service.wake(owner.sessionId);
      }
      await service.waitForPending();
      assert.deepEqual(dispatched, expectedIds);
      assert.deepEqual(
        rows.map((row) => row.state),
        expectedIds.map(() => "completed"),
      );
    } finally {
      await service.close();
    }
  }
});

/** 受付と取消が同じロックを待つ間に権限が失効したら、ロック取得時に再認可して両方を拒否する。 */
test("queue lock取得後にactorの受付と取消権限を再検証する", async () => {
  const { store, rows } = boundary();
  const held = deferred<void>();
  const entered = deferred<void>();
  const admit = store.admit;
  store.admit = async (...args) => {
    entered.resolve();
    await held.promise;
    return admit(...args);
  };
  let valid = true;
  /** ケースの有効フラグを読み、権限失効をbindingエラーとして通知する。 */
  const assertActor = () => {
    if (!valid) throw new Error("Actor binding expired");
  };
  const service = new SessionTurnQueueService({
    store,
    /** 権限検証中はターンを実行中とし、受付が即時開始されないようにする。 */
    isRunInFlight: () => true,
    /** このケースの配送は状態変更の検証対象外なので、呼ばれれば完了を返す。 */
    dispatch: async () => ({ state: "completed" }),
  });
  try {
    const first = service.enqueue(owner, captured("first"));
    await entered.promise;
    const second = service.enqueue(owner, captured("second"), assertActor);
    const canceled = service.cancelQueued(owner, "first", assertActor);
    const rejectedSecond = assert.rejects(second, /binding expired/);
    const rejectedCancel = assert.rejects(canceled, /binding expired/);
    valid = false;
    held.resolve();
    await first;
    await rejectedSecond;
    await rejectedCancel;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.state, "queued");
  } finally {
    held.resolve();
    await service.close();
  }
});

/** 追加入力の結果不明を通常のdispatchと分け、保存正本の完了を優先しつつ後続は実ガード解除まで待たせる。 */
test("queued inputはdispatch境界を区別し正本completedを優先する", async () => {
  for (const mode of [
    "preflight",
    "orchestration-off",
    "orchestration-off-lost-committed",
    "orchestration-off-lost-unknown",
    "unknown",
    "committed",
    "success",
  ] as const) {
    const { store, rows } = boundary();
    let guarded = true;
    let dispatched = 0;
    let inputs = 0;
    let deniedSettlements = 0;
    const denied = mode.startsWith("orchestration-off");
    const observed: Array<SessionTurnQueueReceipt["state"]> = [];
    const service = new SessionTurnQueueService({
      store: {
        ...store,
        /** 拒否の書き込みだけ、コミット前後で応答を失う経路を切り替える。 */
        async settle(queueOwner, id, state, reason) {
          if (reason === "Orchestration is off") {
            deniedSettlements++;
            if (mode === "orchestration-off-lost-unknown")
              throw new Error("settle reply lost");
            if (mode === "orchestration-off-lost-committed") {
              await store.settle(queueOwner, id, state, reason);
              throw new Error("settle reply lost");
            }
          }
          return store.settle(queueOwner, id, state, reason);
        },
      },
      /** 非同期の実行ガード読込にも対応する経路で、現在の状態を返す。 */
      isRunInFlight: async () => guarded,
      /** 通知を受け取ったタイミングで保存行の状態を観測する。 */
      onChanged: () => {
        if (rows[0]) observed.push(rows[0].state);
      },
      /** 後続の通常ターンが開始された回数を記録する。 */
      dispatch: async () => {
        dispatched += 1;
        return { state: "completed" };
      },
      /** 対象ケースの保存済み終端または入力送信の結果不明を再現する。 */
      sendInput: async (receipt) => {
        inputs += 1;
        if (mode === "preflight")
          throw new QueuedInputPreDispatchError("not dispatched");
        if (denied)
          throw new ProviderOrchestrationDeniedError("Orchestration is off");
        if (mode === "committed" || mode === "success")
          await store.settle(receipt, receipt.id, "completed");
        if (mode === "success") return;
        throw new Error("reply lost");
      },
    });
    await service.enqueue(owner, captured("input"));
    await service.enqueue(owner, captured("follower"));
    if (mode === "committed" || mode === "success") {
      assert.equal(
        (await service.sendQueuedInput(owner, "input", "provider-turn")).state,
        "completed",
      );
      assert.equal(observed.at(-1), "completed");
    } else
      await assert.rejects(
        service.sendQueuedInput(owner, "input", "provider-turn"),
        mode === "preflight"
          ? /not dispatched/
          : denied
            ? /Orchestration is off/
            : /reply lost/,
      );
    assert.equal(
      rows[0]!.state,
      mode === "preflight"
        ? "queued"
        : mode === "unknown"
          ? "interrupted"
          : denied
            ? mode === "orchestration-off-lost-unknown"
              ? "starting"
              : "failed"
            : "completed",
    );
    assert.equal(inputs, 1);
    if (mode === "unknown") {
      service.wake(owner.sessionId);
      await service.waitForPending();
      assert.equal(dispatched, 0);
      assert.equal(rows[1]!.state, "queued");
      guarded = false;
      service.wake(owner.sessionId);
      await service.waitForPending();
      assert.equal(dispatched, 1);
      assert.equal(rows[1]!.state, "completed");
      assert.equal(rows[0]!.state, "interrupted");
    }
    if (denied) {
      // 現行 Turn の終了後にも、拒否した入力を新しい Turn として送らない。
      const refused = rows[0]!;
      const unknown = mode === "orchestration-off-lost-unknown";
      assert.equal(deniedSettlements, 1);
      if (unknown) assert.ok(!observed.includes("failed"));
      else {
        assert.equal(refused.reason, "Orchestration is off");
        assert.equal(observed.at(-1), "failed");
      }
      guarded = false;
      service.wake(owner.sessionId);
      await service.waitForPending();
      assert.equal(dispatched, unknown ? 0 : 1);
      assert.equal(rows[0]!.state, unknown ? "starting" : "failed");
      assert.equal(rows[1]!.state, unknown ? "queued" : "completed");
      assert.equal(inputs, 1);
    }
    await service.close();
  }
});

/** claim応答喪失や送信前拒否では未送信の受付を戻し、確認できないまま中断した場合は元の入力を再送しない。 */
test("queued inputのclaim ACK喪失と準備拒否は未送信のまま回復する", async () => {
  for (const origin of ["claim", "preflight"] as const) {
    for (const mode of [
      "restored",
      "restore-reply-lost",
      "restore-failed",
    ] as const) {
      const { store, rows } = boundary();
      const claim = store.claimForInput;
      const restore = store.restoreQueuedInput;
      let restores = 0;
      let inputs = 0;
      let guarded = true;
      const dispatched: string[] = [];
      if (origin === "claim")
        store.claimForInput = async (...args) => {
          await claim(...args);
          throw new Error("claim reply lost");
        };
      store.restoreQueuedInput = async (...args) => {
        restores += 1;
        if (mode === "restore-failed") throw new Error("restore unavailable");
        const receipt = await restore(...args);
        if (mode === "restore-reply-lost")
          throw new Error("restore reply lost");
        return receipt;
      };
      const service = new SessionTurnQueueService({
        store,
        /** 回復処理中も実行ガードが掛かっている状態を維持する。 */
        isRunInFlight: () => guarded,
        /** 送信準備到達を数え、Providerに送信する前の拒否を返す。 */
        sendInput: async () => {
          inputs += 1;
          throw new QueuedInputPreDispatchError("not dispatched");
        },
        /** 回復後に開始された通常要求だけを順序付きで記録する。 */
        dispatch: async (receipt) => {
          dispatched.push(receipt.id);
          return { state: "completed" };
        },
      });
      await service.enqueue(owner, captured("input"));
      await service.enqueue(owner, captured("follower"));
      await assert.rejects(
        service.sendQueuedInput(owner, "input", "provider-turn"),
        origin === "claim" ? /claim reply lost/ : /not dispatched/,
      );
      assert.equal(inputs, origin === "claim" ? 0 : 1);
      assert.equal(restores, 1);
      assert.equal(
        rows[0]!.state,
        mode === "restore-failed" ? "interrupted" : "queued",
      );
      guarded = false;
      service.wake(owner.sessionId);
      await flush();
      assert.deepEqual(
        dispatched,
        mode === "restore-failed" ? ["follower"] : ["input", "follower"],
      );
      await service.close();
    }
  }
});

/** 終端の保存だけでは後続を出さず、実ガードの解放通知後にFIFO順で開始する。 */
test("FIFOは実guard解放まで後続を保留する", async () => {
  const { store, rows } = boundary();
  let guarded = true;
  const ids: string[] = [];
  const service = new SessionTurnQueueService({
    store,
    /** 終端応答とは別に、実ターンがまだ生存しているかを返す。 */
    isRunInFlight: () => guarded,
    /** 先頭の開始状態と終端を分け、後続の配送順を記録する。 */
    dispatch: async (receipt, started) => {
      ids.push(receipt.id);
      await started({
        turnId: `turn-${receipt.id}`,
        userMessageSeq: receipt.sequence,
      });
      guarded = true;
      return { state: "canceled" };
    },
  });
  await Promise.all([
    service.enqueue(owner, captured("first")),
    service.enqueue(owner, captured("second")),
  ]);
  await flush();
  assert.deepEqual(ids, []);
  guarded = false;
  service.wake(owner.sessionId);
  await flush();
  assert.deepEqual(ids, ["first"]);
  assert.equal(rows[0]!.state, "canceled");
  assert.equal(rows[0]!.turnId, "turn-first");
  guarded = false;
  service.wake(owner.sessionId);
  await flush();
  assert.deepEqual(ids, ["first", "second"]);
  await service.close();
});

/** 保留中の個別項目を取り消しても実行中の項目に転送せず、後続で取消対象だけを飛ばす。 */
test("queuedの取消は現在runを継続させる", async () => {
  const { store, rows } = boundary();
  const terminal = deferred<{ state: "completed" }>();
  const ids: string[] = [];
  const service = new SessionTurnQueueService({
    store,
    /** このケースはサービス自身の実行順序だけを検証し、外部の実行ガードは設けない。 */
    isRunInFlight: () => false,
    /** 配送IDを保持し、先頭の完了だけを保留して後続の取消を試せるようにする。 */
    dispatch: async (receipt) => {
      ids.push(receipt.id);
      return receipt.id === "first" ? terminal.promise : { state: "completed" };
    },
  });
  await service.enqueue(owner, captured("first"));
  await service.enqueue(owner, captured("second"));
  await service.enqueue(owner, captured("third"));
  await service.cancelQueued(owner, "second");
  assert.deepEqual(ids, ["first"]);
  terminal.resolve({ state: "completed" });
  await flush();
  assert.deepEqual(ids, ["first", "third"]);
  assert.deepEqual(
    rows.map((row) => row.state),
    ["completed", "canceled", "completed"],
  );
  await service.close();
});

/** 永久closeは新規受付と後続開始を止め、受付済み保存と実行中の終端保存を両方待つ。 */
test("closeは受付済みmutationと実行終端を待ち後続を開始しない", async () => {
  for (const firstCommit of ["admission", "terminal"]) {
    const { store, rows } = boundary();
    const terminal = deferred<{ state: "completed" }>();
    const terminalCommit = deferred<void>();
    const settling = deferred<void>();
    const settle = store.settle;
    store.settle = async (...args) => {
      settling.resolve();
      await terminalCommit.promise;
      return settle(...args);
    };
    const ids: string[] = [];
    const service = new SessionTurnQueueService({
      store,
      /** shutdown前に先頭要求を開始できるよう外部ガードなしとする。 */
      isRunInFlight: () => false,
      /** 先頭の実行を任意の時点まで保留し、後続が配送されないことをIDで照合する。 */
      dispatch: async (receipt) => {
        ids.push(receipt.id);
        return terminal.promise;
      },
    });
    await service.enqueue(owner, captured("first"));
    const commit = deferred<void>();
    const admit = store.admit;
    store.admit = async (...args) => {
      await commit.promise;
      return admit(...args);
    };
    const accepted = service.enqueue(owner, captured("second"));
    let closed = false;
    const closing = service.close().then(() => {
      closed = true;
    });
    try {
      assert.throws(
        () => service.enqueue(owner, captured("third")),
        /shutting down/,
      );
      terminal.resolve({ state: "completed" });
      await settling.promise;
      if (firstCommit === "admission") {
        commit.resolve();
        assert.equal((await accepted).state, "queued");
        assert.equal(rows[0]!.state, "starting");
      } else {
        terminalCommit.resolve();
      }
      await flush();
      if (firstCommit === "terminal")
        assert.deepEqual(
          rows.map((row) => row.state),
          ["completed"],
        );
      assert.equal(
        closed,
        false,
        `close returned after only the ${firstCommit} commit`,
      );
    } finally {
      terminal.resolve({ state: "completed" });
      terminalCommit.resolve();
      commit.resolve();
      await closing;
    }
    assert.equal((await accepted).state, "queued");
    assert.deepEqual(ids, ["first"]);
    assert.deepEqual(
      rows.map((row) => row.state),
      ["completed", "queued"],
    );
  }
});

/** 受付の応答を保存コミットより早く返さず、購読者が例外を投げても後続配送を止めない。 */
test("受理ACKはcommitを待ちobserver失敗でもdrainする", async () => {
  const { store } = boundary();
  const commit = deferred<void>();
  const admit = store.admit;
  store.admit = async (...args) => {
    await commit.promise;
    return admit(...args);
  };
  const ids: string[] = [];
  let notifications = 0;
  const service = new SessionTurnQueueService({
    store,
    /** 保存コミット以外には受付を待たせる実行ガードを設けない。 */
    isRunInFlight: () => false,
    /** 購読者の例外後も配送された受付IDを順に数える。 */
    dispatch: async (receipt) => {
      ids.push(receipt.id);
      return { state: "completed" };
    },
    /** 受付通知の回数を記録し、その後に購読者の例外を模擬する。 */
    onChanged: () => {
      notifications += 1;
      throw new Error("observer");
    },
  });
  let acknowledged = false;
  const accepting = service
    .enqueue(owner, captured("first"))
    .then((receipt) => {
      acknowledged = true;
      return receipt;
    });
  await flush();
  assert.equal(acknowledged, false);
  assert.deepEqual(ids, []);
  assert.equal(notifications, 0);
  commit.resolve();
  assert.equal((await accepting).id, "first");
  assert.ok(notifications > 0);
  await service.enqueue(owner, captured("second"));
  await flush();
  assert.deepEqual(ids, ["first", "second"]);
  await service.close();
});

/** 起動時の回収・一覧更新が済んでから未claimを再開し、claim済みだった入力を再実行しない。 */
test("startは未claimを再開しclaim済みは再実行しない", async () => {
  const { store, rows } = boundary();
  await store.enqueue(owner, captured("first"));
  const ids: string[] = [];
  const first = new SessionTurnQueueService({
    store,
    /** 最初の起動で既存の未claimを止める外部ガードを設けない。 */
    isRunInFlight: () => false,
    /** 初回起動から自動開始した受付のIDを共通記録へ追加する。 */
    dispatch: async (receipt) => {
      ids.push(receipt.id);
      return { state: "completed" };
    },
  });
  await first.start();
  await flush();
  assert.deepEqual(ids, ["first"]);
  await first.close();
  await store.enqueue(owner, captured("claimed"));
  await store.claimNext(owner);
  await store.enqueue(owner, captured("follower"));
  const second = new SessionTurnQueueService({
    store,
    /** 再起動時はガードではなく回収に伴う一覧更新だけが後続を待たせる。 */
    isRunInFlight: () => false,
    /** 再起動で回収済みの旧要求が再配送されないかを、初回と同じID列に記録する。 */
    dispatch: async (receipt) => {
      ids.push(receipt.id);
      return { state: "completed" };
    },
  });
  const refreshEntered = deferred<void>();
  const refreshComplete = deferred<void>();
  const starting = second.start(async () => {
    refreshEntered.resolve();
    await refreshComplete.promise;
  });
  await refreshEntered.promise;
  assert.deepEqual(ids, ["first"]);
  assert.deepEqual(
    rows.map((row) => row.state),
    ["completed", "failed", "queued"],
  );
  refreshComplete.resolve();
  await starting;
  await second.waitForPending();
  assert.deepEqual(ids, ["first", "follower"]);
  assert.deepEqual(
    rows.map((row) => row.state),
    ["completed", "failed", "completed"],
  );
  await second.close();
});

/** 終端書き込みと正本照会が不明な間は配送を止め、確認後も元を再実行せず実ガードの解除を待つ。 */
test("terminal保存返信が不明なら後続を保留し後の正本確認で回復する", async () => {
  const { store, rows } = boundary();
  const settle = store.settle;
  store.settle = async (...args) => {
    await settle(...args);
    throw new Error("commit reply lost");
  };
  const getReceipt = store.getReceipt;
  let readFails = true;
  store.getReceipt = async (...args) => {
    if (readFails) throw new Error("canonical read unavailable");
    return getReceipt(...args);
  };
  const ids: string[] = [];
  let guarded = false;
  const service = new SessionTurnQueueService({
    store,
    /** 永続状態の確定後も外部の実行が続く条件を再現する。 */
    isRunInFlight: () => guarded,
    /** 曖昧な終端保存を戻った後に同じ受付が再実行されたかをID列へ残す。 */
    dispatch: async (receipt) => {
      ids.push(receipt.id);
      return { state: "completed" };
    },
  });
  await service.enqueue(owner, captured("first"));
  await flush();
  await service.enqueue(owner, captured("second"));
  service.wake(owner.sessionId);
  await flush();
  assert.deepEqual(ids, ["first"]);
  assert.equal(rows[1]!.state, "queued");
  readFails = false;
  guarded = true;
  const terminal = await store.getReceipt(owner, "first");
  assert.equal(terminal?.state, "completed");
  service.reconcileKnownReceipt(terminal!);
  service.reconcileKnownReceipt(terminal!);
  await service.waitForPending();
  assert.deepEqual(
    ids,
    ["first"],
    "canonical completion does not release the runtime guard",
  );
  guarded = false;
  service.wake(owner.sessionId);
  await service.waitForPending();
  assert.deepEqual(ids, ["first", "second"]);
  assert.deepEqual(
    rows.map((row) => row.state),
    ["completed", "completed"],
  );
  await service.close();
});

/** quitを取り消したときは受付と未claimキューを再開し、永久closeを経た後は再び受付しない。 */
test("quit中止のresumeはキューを再開するがcloseは永久停止する", async () => {
  const { store } = boundary();
  let guarded = true;
  const ids: string[] = [];
  const service = new SessionTurnQueueService({
    store,
    /** quit取消後のガード解除を任意の時点で再現する。 */
    isRunInFlight: () => guarded,
    /** resume前後に始まる要求を記録し、それぞれを完了させる。 */
    dispatch: async (receipt) => {
      ids.push(receipt.id);
      return { state: "completed" };
    },
  });
  await service.enqueue(owner, captured("first"));
  await flush();
  service.beginShutdown();
  await service.waitForPending();
  guarded = false;
  service.wake(owner.sessionId);
  assert.throws(
    () => service.enqueue(owner, captured("second")),
    /shutting down/,
  );
  await flush();
  assert.deepEqual(ids, []);
  service.resume();
  await service.enqueue(owner, captured("second"));
  await flush();
  assert.deepEqual(ids, ["first", "second"]);
  await service.close();
  service.resume();
  assert.throws(
    () => service.enqueue(owner, captured("third")),
    /shutting down/,
  );
});

/** 保存応答の喪失は正本の終端照会で解決し、終端変異やProvider呼び出しを再実行しない。 */
test("保存返信喪失は正本の終端照会で解決し再実行しない", async () => {
  const { store, rows } = boundary();
  const settle = store.settle;
  let settles = 0;
  store.settle = async (...args) => {
    settles += 1;
    await settle(...args);
    throw new Error("reply lost");
  };
  const ids: string[] = [];
  const service = new SessionTurnQueueService({
    store,
    /** 保存応答の回復以外の要因で後続が止まらないようガードなしとする。 */
    isRunInFlight: () => false,
    /** 正本照会で回復する前後に実行した受付を同じ記録へ追加する。 */
    dispatch: async (receipt) => {
      ids.push(receipt.id);
      return { state: "completed" };
    },
  });
  await service.enqueue(owner, captured("first"));
  await service.enqueue(owner, captured("second"));
  await flush();
  assert.deepEqual(ids, ["first", "second"]);
  assert.equal(settles, 2);
  assert.deepEqual(
    rows.map((row) => row.state),
    ["completed", "completed"],
  );
  await service.close();
});

/** 古い世代のclaim・dispatch・照会が遅れて失敗しても、新世代の受付に引き継がず実ガードだけを維持する。 */
test("旧ownerの遅延失敗は再作成ownerを保留しない", async () => {
  for (const stage of ["claim", "dispatch", "terminal-read"] as const) {
    const { store, rows } = boundary();
    const started = deferred<void>();
    const finish = deferred<void>();
    const replacement = { ...owner, incarnationId: "replacement" };
    const claim = store.claimNext;
    const settle = store.settle;
    if (stage === "claim") {
      store.claimNext = async (owned) => {
        if (owned.incarnationId !== owner.incarnationId) return claim(owned);
        started.resolve();
        await finish.promise;
        throw new Error("old claim reply lost");
      };
    }
    if (stage === "terminal-read") {
      store.settle = async (...args) => {
        if (args[0].incarnationId === owner.incarnationId)
          throw new Error("old terminal reply lost");
        return settle(...args);
      };
      store.getReceipt = async () => {
        started.resolve();
        await finish.promise;
        throw new Error("old canonical read failed");
      };
    }
    let guarded = false;
    const ids: string[] = [];
    const service = new SessionTurnQueueService({
      store,
      /** 対象世代が変わった場合も本物の実行ガード状態を返す。 */
      isRunInFlight: () => guarded,
      /** 旧世代のdispatchだけを遅延失敗させ、新世代が同じ失敗経路に入らないことを観測する。 */
      dispatch: async (receipt) => {
        ids.push(receipt.id);
        if (
          receipt.incarnationId === owner.incarnationId &&
          stage === "dispatch"
        ) {
          started.resolve();
          await finish.promise;
          throw new Error("old dispatch unknown");
        }
        return { state: "completed" };
      },
    });
    if (stage === "claim")
      service.acceptCommittedReceipt(
        await store.enqueue(owner, captured("old-request")),
      );
    else await service.enqueue(owner, captured("old-request"));
    await started.promise;
    guarded = true;
    const accepting = service.enqueue(replacement, captured("new-request"));
    // claim は応答まで短時間の Session ロックを保持する。他の失敗箇所の待機は
    // そのロックの外にあり、新しい所有者での受付が完了した後に終了できる。
    if (stage === "claim") finish.resolve();
    assert.equal((await accepting).incarnationId, replacement.incarnationId);
    if (stage !== "claim") finish.resolve();
    await service.waitForPending();
    assert.deepEqual(ids, stage === "claim" ? [] : ["old-request"]);
    guarded = false;
    service.wake(owner.sessionId);
    await service.waitForPending();
    assert.deepEqual(
      ids,
      stage === "claim" ? ["new-request"] : ["old-request", "new-request"],
    );
    assert.equal(
      rows.find((row) => row.id === "new-request")!.state,
      "completed",
    );
    await service.close();
  }
});

/** dispatch応答を失っても保存済み終端を優先し、元の再実行を省いて実ガード解除後にFIFOを進める。 */
test("dispatch返信喪失はcanonical terminalへ収束し実guardを維持する", async () => {
  const { store, rows } = boundary();
  const settle = store.settle;
  store.settle = async (...args) => {
    const current = rows.find((row) => row.id === args[1])!;
    if (["completed", "failed", "canceled"].includes(current.state))
      return structuredClone(current);
    return settle(...args);
  };
  let guarded = false;
  const ids: string[] = [];
  const service = new SessionTurnQueueService({
    store,
    /** 保存結果の確認で上書きされない外部ガードの状態を返す。 */
    isRunInFlight: () => guarded,
    /** 先頭の正本を終端へ進めてから応答喪失を再現し、後続が渡った時点もIDで記録する。 */
    dispatch: async (receipt) => {
      ids.push(receipt.id);
      if (receipt.id === "first") {
        await settle(receipt, receipt.id, "completed");
        guarded = true;
        throw new Error("terminal reply lost");
      }
      return { state: "completed" };
    },
  });
  await service.enqueue(owner, captured("first"));
  await service.enqueue(owner, captured("second"));
  await service.waitForPending();
  assert.deepEqual(ids, ["first"]);
  assert.deepEqual(
    rows.map((row) => row.state),
    ["completed", "queued"],
  );
  guarded = false;
  service.wake(owner.sessionId);
  await service.waitForPending();
  assert.deepEqual(ids, ["first", "second"]);
  assert.deepEqual(
    rows.map((row) => row.state),
    ["completed", "completed"],
  );
  await service.close();
});

/** 稼働中の照合が不明なら停止し、永続したinterruptedが確認できてから元を再送せず後続と新規入力を開始する。 */
test("稼働中の照合不明は止め、永続したinterruptedの確認後は元入力を再送せず進める", async () => {
  for (const fault of ["read", "write"] as const) {
    const { store, rows } = boundary();
    const dispatches: string[] = [];
    const recoveries: Array<Parameters<typeof store.recoverInterrupted>[0]> =
      [];
    const getReceipt = store.getReceipt;
    let guarded = false;
    let unavailable = false;
    store.getReceipt = async (...args) => {
      if (fault === "read" && unavailable)
        throw new Error("Cannot read the saved receipt.");
      return getReceipt(...args);
    };
    store.recoverInterrupted = async (target) => {
      recoveries.push(target);
      if (fault === "write" && unavailable)
        throw new Error("Recovery reply lost.");
      return 0; // 中断されたこの受付記録に対応する Turn は特定できない。
    };
    const service = new SessionTurnQueueService({
      store,
      /** 元のdispatch後に実行ガードが上がる状態を返す。 */
      isRunInFlight: () => guarded,
      /** 最初の配送だけ応答を失わせ、確認復旧前後の実行IDを順に観測する。 */
      dispatch: async (receipt) => {
        dispatches.push(receipt.id);
        if (receipt.id === "first") {
          guarded = true;
          throw new Error("Dispatch reply lost.");
        }
        return { state: "completed" };
      },
    });
    try {
      await service.enqueue(owner, captured("first"));
      await service.waitForPending();
      const interrupted = structuredClone(rows[0]!);
      assert.equal(interrupted.state, "interrupted");
      await service.enqueue(owner, captured("second"));
      await service.waitForPending();
      assert.equal(recoveries.length, 0);
      assert.deepEqual(dispatches, ["first"]);
      unavailable = true;
      guarded = false;
      service.wake(owner.sessionId);
      await service.waitForPending();
      assert.deepEqual(dispatches, ["first"]);
      assert.equal(rows[1]?.state, "queued");
      unavailable = false;
      await service.enqueue(owner, captured("new"));
      await service.waitForPending();
      assert.deepEqual(dispatches, ["first", "second", "new"]);
      assert.deepEqual(
        recoveries,
        Array(fault === "read" ? 1 : 2).fill({ ...owner, receiptId: "first" }),
      );
      assert.deepEqual(await store.getReceipt(owner, "first"), interrupted);
    } finally {
      await service.close();
    }
  }
});
