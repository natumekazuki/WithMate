import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { useConversationQueryPages } from "../../src/chat/conversation/use-conversation-query-pages.js";
import type {
  ConversationQueryOutcome,
  ConversationQueryRequest,
} from "../../src-shared/session/conversation-page.js";

/** フックをマウントするためDOM環境を用意し、試験後に以前のグローバルを復元する。 */
async function withDom(run: (element: HTMLElement) => Promise<void>) {
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='root'></div></body></html>",
  );
  const keys = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
  ] as const;
  const previous = keys.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  const previousAct = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  keys.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await run(dom.window.document.getElementById("root")!);
  } finally {
    dom.window.close();
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    });
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
}

/** 通し番号を検査値にした全1万件の履歴から、要求された位置以降の最大64件を返す。 */
function page(
  request: ConversationQueryRequest,
): ConversationQueryOutcome<number> {
  const offset = request.offset ?? 0;
  return {
    status: "complete",
    stamp: {
      generationId: "generation",
      ownerIdentity: "owner",
      contentRevision: 1,
      requestId: request.requestId,
    },
    incarnationId: "incarnation",
    messageCount: 10000,
    totalCount: 10000,
    offset,
    items: Array.from(
      { length: Math.min(64, 10000 - offset) },
      (_, index) => offset + index,
    ),
  };
}

/** 遠方へ移動しても通し番号と総件数を保ち、同じスナップショットから現位置と隣接ページだけを保持する。 */
test("query pages retain bounded neighbours and global ordinals", async () =>
  withDom(async (element) => {
    const requests: ConversationQueryRequest[] = [];
    let latest:
      ReturnType<typeof useConversationQueryPages<number>> | undefined;
    /** 指定した位置でフックを実行し、現在のページ投影を観測できるようにする。 */
    function Probe({ ordinal }: { ordinal: number }) {
      latest = useConversationQueryPages({
        identity: "owner:query",
        enabled: true,
        ordinal,
        /** ページの要求位置に加え、継続読み込み時の要求IDとスタンプを記録する。 */ read: async (
          request,
        ) => {
          requests.push(request);
          return page(request);
        },
      });
      return null;
    }
    const root = createRoot(element);
    try {
      await act(async () => root.render(<Probe ordinal={0} />));
      assert.equal(latest?.totalCount, 10000);
      for (const ordinal of [64, 128, 5000, 9920, 9999, 0]) {
        await act(async () => root.render(<Probe ordinal={ordinal} />));
        assert.equal(latest?.itemAt(ordinal), ordinal);
        assert.equal(latest?.totalCount, 10000);
        assert.ok(latest && latest.items.length <= 192);
        assert.ok(
          latest.items.every((item, index) => item === latest!.offset + index),
        );
      }
      const first = page(requests[0]);
      assert.equal(first.status, "complete");
      for (const request of requests.slice(1)) {
        assert.deepEqual(request.stamp, first.stamp);
        assert.equal(request.requestId, requests[0].requestId);
      }
    } finally {
      await act(async () => root.unmount());
    }
  }));

/** 会話の切替や非表示で旧要求を取り消し、失効の再試行を別要求として扱う。 */
test("query cancellation fences stale responses and retries invalidation", async () =>
  withDom(async (element) => {
    const pending: Array<{
      request: ConversationQueryRequest;
      resolve: (outcome: ConversationQueryOutcome<number>) => void;
      reject: (error: Error) => void;
    }> = [];
    const cancelled: Array<{ requestId: string; producerId: string }> = [];
    let latest:
      ReturnType<typeof useConversationQueryPages<number>> | undefined;
    /** 所有者と表示有無を変え、現在の結果・読込・エラーを観測する。 */
    function Probe({
      owner,
      enabled = true,
    }: {
      owner: string;
      enabled?: boolean;
    }) {
      latest = useConversationQueryPages({
        identity: owner,
        enabled,
        ordinal: 0,
        /** 旧所有者の要求の成功と失敗を切替後に届けられるよう、応答を保留する。 */ read: (
          request,
        ) =>
          new Promise((resolve, reject) =>
            pending.push({ request, resolve, reject }),
          ),
        /** フックから取り消された要求とその発行元を控える。 */ cancel: async (
          request,
        ) => {
          cancelled.push(request);
        },
      });
      return null;
    }
    const root = createRoot(element);
    try {
      await act(async () => root.render(<Probe owner="one" />));
      assert.equal(latest?.loading, true);
      await act(async () => root.render(<Probe owner="two" />));
      assert.equal(cancelled[0]?.requestId, pending[0].request.requestId);
      await act(async () => pending[0].resolve(page(pending[0].request)));
      assert.equal(latest?.totalCount, 0);
      assert.equal(latest?.loading, true);
      await act(async () => pending[1].resolve({ status: "invalidated" }));
      assert.match(latest?.error ?? "", /Retry/);
      assert.equal(latest?.loading, false);
      await act(async () => latest?.retry());
      assert.notEqual(
        pending[2].request.requestId,
        pending[1].request.requestId,
      );
      assert.equal(
        pending[2].request.producerId,
        pending[1].request.producerId,
      );
      await act(async () => root.render(<Probe owner="two" enabled={false} />));
      assert.equal(cancelled.at(-1)?.requestId, pending[2].request.requestId);
      await act(async () =>
        pending[2].reject(new Error("obsolete hidden failure")),
      );
      assert.equal(latest?.totalCount, 0);
      assert.equal(latest?.error, "");
    } finally {
      await act(async () => root.unmount());
    }
  }));

/**
 * 未完了のページ読み込みを最大三件に抑え、解放後に最新位置へ追いつくことを確かめる。
 * 同じクエリで処理中と待機中のページが計三件に達すると、バックエンドは別のページへの要求を取り消す。
 */
test("rapid ordinal changes respect the pending page budget", async () =>
  withDom(async (element) => {
    const pending: Array<() => void> = [];
    let active = 0;
    let maximum = 0;
    let latest:
      ReturnType<typeof useConversationQueryPages<number>> | undefined;
    /** 高速に移動するカーソル位置を同じ発行元のフックへ渡す。 */
    function Probe({ ordinal }: { ordinal: number }) {
      latest = useConversationQueryPages({
        identity: "owner",
        enabled: true,
        ordinal,
        /** 読み込みの同時数を数え、各ページをテストが解放するまで返さない。 */ read: (
          request,
        ) =>
          new Promise((resolve) => {
            active++;
            maximum = Math.max(maximum, active);
            pending.push(() => {
              active--;
              resolve(page(request));
            });
          }),
      });
      return null;
    }
    const root = createRoot(element);
    try {
      await act(async () => root.render(<Probe ordinal={0} />));
      await act(async () => pending.shift()!());
      for (const ordinal of [1024, 4096, 8192])
        await act(async () => root.render(<Probe ordinal={ordinal} />));
      assert.ok(maximum <= 3);
      for (let cycle = 0; pending.length && cycle < 10; cycle++)
        await act(async () =>
          pending.splice(0).forEach((resolve) => resolve()),
        );
      assert.equal(pending.length, 0);
      assert.equal(latest?.itemAt(8192), 8192);
      assert.equal(latest?.error, "");
      assert.ok(maximum <= 3);
      assert.ok(latest!.items.length <= 192);
    } finally {
      await act(async () => root.unmount());
    }
  }));
