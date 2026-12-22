import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import {
  useSentDeliveries,
  sentInstructionKey,
  type SentDelivery,
  type SentSteer,
} from "../../src/chat/conversation/use-sent-deliveries.js";
import type { TurnInputReadContext } from "../../src/chat/conversation/turn-input-details.js";
import type { Message } from "../../src-shared/session/session-state.js";
import {
  SENT_INSTRUCTION_CARD_PAGE_SIZE,
  type SentInstructionCard,
  type SentInstructionCardRequest,
} from "../../src-shared/session/session-execution-window-contract.js";

/** 読取所有者と Main の incarnation 付き対象を同一セッションから組み立てる。 */
const context = (sessionId: string): TurnInputReadContext => ({
  ownerSessionId: sessionId,
  target: { kind: "main", sessionId, incarnationId: `${sessionId}-inc` },
});
/** 同じ起点の Turn に属する受領票付き送信を、識別できる番号と配送状態で作る。 */
const delivery = (
  sequence: number,
  state: SentDelivery["state"] = "queued",
): Extract<SentInstructionCard, { receiptId: string }> => ({
  receiptId: `receipt-${sequence}`,
  sequence,
  sourceTurnId: "47",
  sourceMessageSeq: 1,
  target: context("recipient").target,
  state,
  origin: {
    kind: "session",
    actorKind: "main",
    actorSessionId: "sender",
    actorIncarnationId: "sender-inc",
    actorTurnId: "47",
    operation: "send",
    targetSessionId: "recipient",
    targetIncarnationId: "recipient-inc",
  },
});
/** 送信一覧の公開読取契約を fixture の要求型に使う。 */
type ReadRequest = SentInstructionCardRequest;
/** 送信カードと二系統の継続位置を含む成功応答の形。 */
type Page = {
  ok: true;
  items: SentInstructionCard[];
  cursors: NonNullable<ReadRequest["cursors"]>;
};
/** 受領票一覧と直接入力一覧の継続位置を独立して設定できるページを作る。 */
const page = (
  items: SentInstructionCard[],
  receipts: Page["cursors"]["receipts"] = null,
  steers: Page["cursors"]["steers"] = null,
): Page => ({ ok: true, items, cursors: { receipts, steers } });

/** 一覧取得の応答を差し替え、送信元通知とフックの表示範囲を制御できる DOM を用意する。 */
async function harness(
  read: (request: ReadRequest, operation: string) => Promise<Page>,
  action: (h: {
    render: (
      owner: string,
      liveTurnId?: string | null,
      enabled?: boolean,
      messages?: Message[],
    ) => Promise<void>;
    current: () => ReturnType<typeof useSentDeliveries>;
    notify: (id?: string) => void;
  }) => Promise<void>,
) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const keys = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  Object.defineProperty(globalThis, "window", {
    value: dom.window,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: dom.window.document,
    configurable: true,
  });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    value: true,
    configurable: true,
  });
  const listeners = new Set<(id: string) => void>();
  Object.defineProperty(dom.window, "withmate", {
    value: {
      /** 送信カードの一覧操作だけを受け付け、要求の内容をテストへ渡す。 */
      readSessionExecution: async (
        _owner: string,
        operation: string,
        request: ReadRequest,
      ) => {
        assert.equal(operation, "list_sent_instruction_cards");
        return read(request, operation);
      },
      /** 一覧更新のリスナーを登録し、購読終了で削除する。 */
      onSessionSentDeliveriesChanged: (listener: (id: string) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  });
  let currentOwner = "";
  let current!: ReturnType<typeof useSentDeliveries>;
  /** 指定された owner、会話履歴、実行中 Turn、表示可否をフックへ渡す。 */
  function Probe({
    owner,
    liveTurnId,
    enabled,
    messages,
  }: {
    owner: string;
    liveTurnId?: string | null;
    enabled: boolean;
    messages: Message[];
  }) {
    current = useSentDeliveries(context(owner), messages, liveTurnId, enabled);
    return null;
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await action({
      /** 最新の描画で取得したフックの状態を読む。 */
      current: () => current,
      /** 既定では現在の owner に対する送信元更新を通知し、別の ID も指定できる。 */
      notify: (id = currentOwner) => {
        for (const listener of listeners) listener(id);
      },
      /** 表示条件と会話の入力を変えて、React の更新を待つ。 */
      render: async (
        owner,
        liveTurnId,
        enabled = true,
        messages = [{ role: "assistant", text: "answer", historyIndex: 1 }],
      ) => {
        currentOwner = owner;
        await act(async () =>
          root.render(
            <Probe
              owner={owner}
              liveTurnId={liveTurnId}
              enabled={enabled}
              messages={messages}
            />,
          ),
        );
      },
    });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

// @test-value v2
// kind = "contract"
// claim = "送信一覧は表示範囲の全送信を自動取得し、送信元通知後も更新状態を反映して削除済みreceiptを残さない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#turn-input-details" }
// fault = "先頭pageだけを表示する、古いpageを残す、または通知後の配送状態を表示しない"
// observable = "hook consumerのreceipt列と状態"
// observation_boundary = "consumer"
// scope = "送信一覧hookの自動page読取と通知後refresh。storageは決定的page応答で代替"
// lifecycle = "permanent"
// impact = "読み返し中の送信が消えたり、削除済み・古い配送状態を利用者が誤認することを防ぐ"
// distinction = "storage paging testと型検査ではrendererの通知と追加閲覧状態の結合を検証できない"
// @end-test-value
/** 範囲内の送信を最後のページまで取得し、送信元の通知後は新しい状態を反映して削除された受領票を除くことを確認する。 */
test("sent deliveries load all bounded pages and refresh automatically", async () => {
  const length = 2 * SENT_INSTRUCTION_CARD_PAGE_SIZE + 3;
  let values = Array.from({ length }, (_, index) => delivery(index + 1));
  await harness(
    async ({ cursors }) => {
      const remaining = values.filter(
        (item) => item.sequence > (cursors?.receipts?.sequence ?? 0),
      );
      const items = remaining.slice(0, SENT_INSTRUCTION_CARD_PAGE_SIZE);
      const last = items.at(-1);
      return page(
        items,
        last && remaining.length > items.length
          ? { sourceTurnId: last.sourceTurnId, sequence: last.sequence }
          : null,
      );
    },
    async (h) => {
      await h.render("sender");
      assert.equal(h.current().items.length, length);
      values = values
        .filter((item) => item.sequence < 3 || item.sequence > 7)
        .map((item) => ({ ...item, state: "completed" }));
      await act(async () => h.notify());
      assert.deepEqual(
        h.current().items.map((item) => item.sequence),
        values.map((item) => item.sequence),
      );
      assert.ok(h.current().items.every((item) => item.state === "completed"));
    },
  );
});

// @test-value v2
// kind = "contract"
// claim = "送信記録は後続pageの完了を待たずに表示し、途中失敗した目録で既知のカードを削除せず再試行できる"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#turn-input-details" }
// fault = "最終pageまでカードを隠す、途中pageにない既知のカードを消す、または再試行で続きを取得できない"
// observable = "後続page待機・失敗・再試行後のreceipt ID列とエラー"
// observation_boundary = "consumer"
// scope = "表示範囲の自動page取得と失敗・再試行、APIを制御したhook consumer"
// lifecycle = "permanent"
// impact = "利用者が送信内容の欠落や取得失敗に気付けず、内容を確認できなくなる"
// distinction = "storageのpaging testは画面側の段階表示と失敗時の回復を観測しない"
// @end-test-value
/** 後続ページの待機中も最初のカードを表示し、途中失敗からの再試行で既知のカードを失わずに読み直すことを確認する。 */
test("sent deliveries appear before later pages and recover from a read failure", async () => {
  let initial = true;
  let fail = false;
  let retryRead: ReturnType<typeof Promise.withResolvers<Page>> | undefined;
  let resolveInitial!: (response: Page) => void;
  let rejectSecond!: (error: Error) => void;
  await harness(
    async ({ cursors }) => {
      if (!cursors)
        return page(initial ? [delivery(1)] : [delivery(2)], {
          sourceTurnId: "47",
          sequence: initial ? 1 : 2,
        });
      if (initial)
        return new Promise((resolve) => {
          resolveInitial = resolve;
        });
      if (fail)
        return new Promise((_, reject) => {
          rejectSecond = reject;
        });
      if (retryRead) return retryRead.promise;
      return page([delivery(4)]);
    },
    async (h) => {
      await h.render("sender");
      assert.deepEqual(h.current().items.map(sentInstructionKey), [
        "receipt-1",
      ]);
      await act(async () => resolveInitial(page([delivery(3)])));
      initial = false;
      fail = true;
      await act(async () => h.notify());
      assert.deepEqual(h.current().items.map(sentInstructionKey), [
        "receipt-1",
        "receipt-2",
        "receipt-3",
      ]);
      await act(async () => rejectSecond(new Error("page unavailable")));
      assert.deepEqual(h.current().items.map(sentInstructionKey), [
        "receipt-1",
        "receipt-2",
        "receipt-3",
      ]);
      assert.match(h.current().error, /page unavailable/);
      fail = false;
      retryRead = Promise.withResolvers<Page>();
      await act(async () => h.current().retry());
      assert.equal(h.current().busy, true);
      assert.equal(h.current().error, "page unavailable");
      assert.deepEqual(h.current().items.map(sentInstructionKey), [
        "receipt-1",
        "receipt-2",
        "receipt-3",
      ]);
      await act(async () => retryRead!.resolve(page([delivery(4)])));
      assert.deepEqual(h.current().items.map(sentInstructionKey), [
        "receipt-2",
        "receipt-4",
      ]);
      assert.equal(h.current().error, "");
    },
  );
});

// @test-value v2
// kind = "contract"
// claim = "receiptのない実行も明示WithMate Turnで送信を取得し、owner切替と非表示後の古い応答を新しい会話へ反映しない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#turn-input-details" }
// fault = "保存seqなしでは明示WithMate Turnから読まない、または切替前・非表示前の遅延応答を適用する"
// observable = "共通読取へ渡るliveTurnIds/messageSeqsとowner切替・非表示後のhook receipt列"
// observation_boundary = "consumer"
// scope = "送信一覧hookの明示WithMate Turnと非同期応答寿命"
// lifecycle = "permanent"
// impact = "進行中送信の欠落と別Sessionの送信内容の誤表示を防ぐ"
// distinction = "storageの正確なowner照合だけではrendererが旧応答を別表示へ採用しないことを検証できない"
// @end-test-value
/** 履歴にない実行も明示された WithMate Turn で取得し、owner 切替や非表示後に古い応答が混入しないことを確認する。 */
test("sent delivery reads accept an explicit WithMate live Turn and discard obsolete responses", async () => {
  const requests: ReadRequest[] = [];
  let resolveOld!: (value: Page) => void;
  let resolveHidden!: (value: Page) => void;
  let waitForHidden = false;
  /** 履歴メッセージ番号を持たず、指定された送信元と実行中 Turn に対応するページを作る。 */
  const livePage = (sequence: number, owner: string, turn: string) => {
    const card = delivery(sequence);
    return page([
      {
        ...card,
        sourceTurnId: turn,
        sourceMessageSeq: null,
        origin: {
          ...card.origin,
          actorSessionId: owner,
          actorIncarnationId: `${owner}-inc`,
          actorTurnId: turn,
        },
      },
    ]);
  };
  await harness(
    async (request) => {
      requests.push(request);
      if (request.target.sessionId === "old")
        return new Promise((resolve) => {
          resolveOld = resolve;
        });
      if (waitForHidden)
        return new Promise((resolve) => {
          resolveHidden = resolve;
        });
      return livePage(2, "current", "48");
    },
    async (h) => {
      await h.render("old", "47", true, []);
      await h.render("current", "48", true, []);
      assert.deepEqual(
        requests.map((request) => [
          request.target.sessionId,
          request.messageSeqs,
          request.liveTurnIds,
        ]),
        [
          ["old", [], ["47"]],
          ["current", [], ["48"]],
        ],
      );
      await act(async () => resolveOld(livePage(1, "old", "47")));
      assert.deepEqual(h.current().items.map(sentInstructionKey), [
        "receipt-2",
      ]);
      waitForHidden = true;
      await act(async () => h.current().retry());
      await h.render("current", "48", false, []);
      await act(async () => resolveHidden(livePage(3, "current", "48")));
      assert.ok(
        !h.current().items.map(sentInstructionKey).includes("receipt-3"),
      );
    },
  );
});

// @test-value v2
// kind = "contract"
// claim = "同じ送信元Turnのreceiptと直接Steerを別keyで保持し、送信元通知で直接入力の4状態と全pageを更新する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/966; docs/design/desktop-ui.md#turn-input-details" }
// fault = "receiptとmessageの数値sequence衝突または片方のcursor消失で入力を落とす、直接Steerだけが更新されない、または無関係な送信元通知で再読する"
// observable = "hook consumerの安定keyとstate、別送信元通知後のrequest件数"
// observation_boundary = "consumer"
// scope = "送信元hookの2 evidence sourceの独立keysetとsource限定invalidation。IPCは決定的page fixture"
// lifecycle = "permanent"
// impact = "同じTurnの複数指示が欠落する、または未確定入力が古い状態のままになる"
// distinction = "storage testではrendererの2一覧合成と自動pageの再取得、通知filterを確認できない"
// @end-test-value
/** 受領票と直接 Steer が番号を共有しても全ページで別々のキーを維持し、正しい送信元の通知だけで入力状態を読み直すことを確認する。 */
test("receipts and direct Steers retain separate keys, paging and source invalidation", async () => {
  const states = ["pending", "confirmed", "unknown", "not-sent"] as const;
  let values: Omit<SentSteer, "text">[] = Array.from(
    { length: 25 },
    (_, index) => ({
      sequence: index + 1,
      sourceTurnId: "47",
      sourceMessageSeq: 1,
      target: context("recipient").target,
      messageSeq: index + 5,
      state: states[index % 4],
      origin: {
        kind: "session",
        operation: "steer",
        actorKind: "main",
        actorSessionId: "sender",
        actorIncarnationId: "sender-inc",
        actorTurnId: "47",
        targetSessionId: "recipient",
        targetIncarnationId: "recipient-inc",
      },
    }),
  );
  const requests: string[] = [];
  const receiptCards = [delivery(1), delivery(2), delivery(3)];
  const keys = [...receiptCards, ...values].map(sentInstructionKey);
  await harness(
    async (request, operation) => {
      requests.push(operation);
      const receipts =
        request.cursors?.receipts === null
          ? []
          : receiptCards
              .filter(
                (item) =>
                  item.sequence > (request.cursors?.receipts?.sequence ?? 0),
              )
              .slice(0, 1);
      const steers =
        request.cursors?.steers === null
          ? []
          : values
              .filter(
                (item) =>
                  item.sequence > (request.cursors?.steers?.sequence ?? 0),
              )
              .slice(0, 20);
      /** その系列に後続データがある場合だけ、現在ページの末尾を次回要求のカーソルにする。 */
      const continuation = (
        items: SentInstructionCard[],
        all: SentInstructionCard[],
      ) => {
        const last = items.at(-1);
        return last && last.sequence !== all.at(-1)?.sequence
          ? { sourceTurnId: last.sourceTurnId, sequence: last.sequence }
          : null;
      };
      return page(
        [...receipts, ...steers],
        continuation(receipts, receiptCards),
        continuation(steers, values),
      );
    },
    async (h) => {
      await h.render("sender");
      assert.deepEqual(h.current().items.map(sentInstructionKey), keys);
      assert.deepEqual(
        h
          .current()
          .items.slice(3, 7)
          .map((item) => item.state),
        states,
      );
      const count = requests.length;
      await act(async () => h.notify("another-source"));
      assert.equal(requests.length, count);
      values = values.map((item) => ({ ...item, state: "confirmed" }));
      await act(async () => h.notify());
      assert.deepEqual(h.current().items.map(sentInstructionKey), keys);
      assert.ok(
        h
          .current()
          .items.slice(3)
          .every((item) => item.state === "confirmed"),
      );
    },
  );
});
