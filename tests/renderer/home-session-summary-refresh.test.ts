import assert from "node:assert/strict";
import test from "node:test";

import {
  createHomeSessionSummaryRefresher,
  type HomeSessionSummaryRefreshRequest,
} from "../../src/home/home-session-summary-refresh.js";

/** 最初の再取得を任意の時点まで保留し、通知と適用の順序をテストから制御する。 */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 初回の再取得を止めて同じ通知を1000回送っても、処理が直列の2回にまとまり、最終要求が両方のIDを含んで新しいcontextだけを適用することを確認する。 */
test("refreshは1件＋最新pendingへ集約し、scopeと最新contextを引き継ぐ", async () => {
  const gate = deferred();
  const requests: HomeSessionSummaryRefreshRequest[] = [];
  const applied: string[] = [];
  let context = "old";
  let active = 0;
  let maxActive = 0;
  const refresher = createHomeSessionSummaryRefresher(
    async (request, isCurrent) => {
      const capturedContext = context;
      requests.push(request);
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (requests.length === 1) await gate.promise;
      if (isCurrent()) applied.push(capturedContext);
      active -= 1;
    },
  );
  const completion = refresher.refresh({
    mode: "replace",
    invalidation: { scope: "ids", sessionIds: ["first"] },
  });
  await Promise.resolve();
  context = "latest";
  for (let index = 0; index < 1000; index += 1) {
    assert.equal(
      refresher.refresh({
        mode: "preserve",
        invalidation: { scope: "ids", sessionIds: ["second"] },
      }),
      completion,
    );
  }
  assert.equal(requests.length, 1);
  gate.resolve();
  await completion;
  assert.equal(maxActive, 1);
  assert.deepEqual(requests, [
    { mode: "replace", invalidation: { scope: "ids", sessionIds: ["first"] } },
    {
      mode: "replace",
      invalidation: { scope: "ids", sessionIds: ["first", "second"] },
    },
  ]);
  assert.deepEqual(applied, ["latest"]);
  refresher.dispose();
});

/** 保留中の通知IDが100件なら列挙を維持し、101件では超過分を捨てずに全体再取得へ切り替える。 */
test("pending ID集合は100件の境界を超えるとallに昇格する", async () => {
  for (const count of [100, 101]) {
    const gate = deferred();
    const requests: HomeSessionSummaryRefreshRequest[] = [];
    const refresher = createHomeSessionSummaryRefresher(async (request) => {
      requests.push(request);
      if (requests.length === 1) await gate.promise;
    });
    const completion = refresher.refresh({
      mode: "preserve",
      invalidation: { scope: "ids", sessionIds: ["0"] },
    });
    await Promise.resolve();
    for (let index = 1; index < count; index += 1) {
      void refresher.refresh({
        mode: "preserve",
        invalidation: { scope: "ids", sessionIds: [String(index)] },
      });
    }
    gate.resolve();
    await completion;
    assert.deepEqual(
      requests[1]?.invalidation,
      count === 100
        ? {
            scope: "ids",
            sessionIds: Array.from({ length: 100 }, (_, index) =>
              String(index),
            ),
          }
        : { scope: "all" },
    );
    refresher.dispose();
  }
});

/** 検索条件で実行中の取得を失効させても、実行中と保留中の通知IDが新条件での先頭ページ置換へ引き継がれることを確認する。 */
test("検索失効は実行中とpendingの通知scopeをdebounce前にも保持する", async () => {
  for (const hasPending of [false, true]) {
    const gate = deferred();
    const requests: HomeSessionSummaryRefreshRequest[] = [];
    const applied: HomeSessionSummaryRefreshRequest[] = [];
    const refresher = createHomeSessionSummaryRefresher(
      async (request, isCurrent) => {
        requests.push(request);
        if (requests.length === 1) await gate.promise;
        if (isCurrent()) applied.push(request);
      },
    );
    const completion = refresher.refresh({
      mode: "preserve",
      invalidation: { scope: "ids", sessionIds: ["running"] },
    });
    await Promise.resolve();
    if (hasPending)
      void refresher.refresh({
        mode: "preserve",
        invalidation: { scope: "ids", sessionIds: ["pending"] },
      });
    refresher.invalidate("replace");
    if (hasPending)
      void refresher.refresh({ mode: "replace", invalidation: null });
    gate.resolve();
    await completion;
    assert.deepEqual(applied, [
      {
        mode: "replace",
        invalidation: {
          scope: "ids",
          sessionIds: hasPending ? ["running", "pending"] : ["running"],
        },
      },
    ]);
    await refresher.refresh({ mode: "replace", invalidation: null });
    assert.deepEqual(requests.at(-1), { mode: "replace", invalidation: null });
    refresher.dispose();
  }
});

/** 検索条件の失効で古い結果の適用を止め、破棄後は保留中および新規の再取得も開始しないことを確認する。 */
test("context失効とdisposeは旧結果とpending実行を停止する", async () => {
  const gate = deferred();
  let current!: () => boolean;
  let runs = 0;
  let applied = 0;
  const refresher = createHomeSessionSummaryRefresher(
    async (_request, isCurrent) => {
      current = isCurrent;
      runs += 1;
      await gate.promise;
      if (isCurrent()) applied += 1;
    },
  );
  const request = { mode: "preserve", invalidation: { scope: "all" } } as const;
  const completion = refresher.refresh(request);
  await Promise.resolve();
  assert.equal(current(), true);
  refresher.invalidate();
  assert.equal(current(), false);
  void refresher.refresh(request);
  refresher.dispose();
  gate.resolve();
  await completion;
  await refresher.refresh(request);
  assert.equal(runs, 1);
  assert.equal(applied, 0);
});
