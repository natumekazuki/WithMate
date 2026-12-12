import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { installFailedTurnRetryFixture } from "./failed-turn-retry-fixture.js";
import {
  createSessionWindowDom,
  loadBenchmarkWindowApi,
  loadSessionWindowApp,
} from "../support/session-window-fixture.js";

// @test-value v2
// kind = "contract"
// claim = "MainとAuxiliaryでBの実行と下書きを保ったまま確定失敗Aを再送できる。編集再送の受付が不明なら同じ要求で回復し、確定拒否ではその編集だけに理由を表示する"
// oracle = { type = "contract", ref = "https://app.notion.com/p/4339d4b6f26280be90edcb2d2f26890f; docs/design/desktop-ui.md: Action Dock・回復操作、pending 中の live activity / streaming response" }
// fault = "実行中に再送を止める、旧結果不明を確定失敗として再送する、履歴やownerを取り違える、応答や下書きを失う、不明受付を新IDで作り直す、確定拒否後も照会を促す、拒否理由を別編集へ持ち越す"
// observable = "SessionWindowの応答行・下書き・再送と照会の操作・確定拒否の理由、preloadに渡る元入力と編集済み要求、Stop/Steer/通常送信の呼出有無"
// observation_boundary = "component-behavior"
// scope = "SessionWindowAppの実行中の履歴Resend。読み取り・受付IPCのみ合成"
// lifecycle = "permanent"
// impact = "必要な再試行を予約できない、別依頼を並行実行する、または下書き・現在実行を失う"
// distinction = "Facadeの成功だけでは実画面が実行中に操作を無効化する不具合を検出できない"
// @end-test-value
/** 実行中の別入力を保護し、Main/Aux の再送を同じ要求 ID で確定する。 */
test(
  "実行中でもMain/Auxの確定失敗Resendを受け付け、未知の受付は同じIDで回復する",
  { timeout: 10_000 },
  async () => {
    const { dom, closeDom } = createSessionWindowDom("https");
    Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
      /** 履歴内のスクロール要求を副作用なしで受け付け、JSDOM が持たない動作を補う。 */ value() {},
    });
    const measure = dom.window.HTMLElement.prototype.getBoundingClientRect;
    dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList.contains("session-message-list"))
        return dom.window.DOMRect.fromRect({ width: 800, height: 720 });
      return measure.call(this);
    };
    for (const property of ["offsetHeight", "clientHeight"])
      Object.defineProperty(dom.window.HTMLElement.prototype, property, {
        configurable: true,
        /** 履歴リストの高さを固定し、生成中の応答が仮想化で非表示にならないようにする。 */ get(
          this: HTMLElement,
        ) {
          return this.classList.contains("session-message-list") ? 720 : 0;
        },
      });
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    const api = loadBenchmarkWindowApi();
    const f = await installFailedTurnRetryFixture(api, {
      loseFirstAuxReply: true,
      preStartAux: true,
      retiredMainAgent: "Retired Agent",
    });
    Object.defineProperty(dom.window, "withmate", { value: api });
    const { createRoot } = await import("react-dom/client");
    const App = await loadSessionWindowApp();
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    /** 送信対象を切り替えた後の Composer から、現在の入力欄を取得する。 */
    const composer = () =>
      container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    /** Main と Auxiliary の応答を混同しないよう、表示名に対応するペインに絞る。 */
    const pane = (label: string) =>
      container.querySelector(`#session-${label.toLowerCase()}-chat-pane`)!;
    /** 実行中の B を含む応答行を取得し、再送操作の前後で同じ DOM 行か比較できるようにする。 */
    const displayedB = (label: string) =>
      [...pane(label).querySelectorAll(".message-row.assistant")].find((row) =>
        row
          .querySelector('[data-message-body="true"]')
          ?.textContent?.includes("B: Still generating"),
      );
    /** A の再送に先立ち、B の応答行が実際に表示されたことを短い期限付きで待つ。 */
    const waitForDisplayedB = async (label: string) => {
      const deadline = performance.now() + 2_000;
      let row = displayedB(label);
      while (!row && performance.now() < deadline) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        row = displayedB(label);
      }
      assert.ok(row, `${label} must present B before retrying A`);
      return row;
    };
    /** 指定ペインで、結果不明な旧失敗を除く確定失敗の再送操作が一つだけあることを確認する。 */
    const resend = (label: string) => {
      const buttons = pane(label).querySelectorAll<HTMLButtonElement>(
        `button[aria-label="${label}: Resend Failed Turn"]`,
      );
      assert.equal(
        buttons.length,
        1,
        `only the confirmed failed start is eligible in ${label}`,
      );
      return buttons[0]!;
    };
    /** クリックに伴う React の状態更新を反映するまで待つ。 */
    const click = async (button: HTMLButtonElement) =>
      act(async () => {
        button.click();
      });
    /** 対象ペインの元の失敗行から編集を開く。 */
    const edit = (label: string) =>
      pane(label).querySelector<HTMLButtonElement>(
        'button[aria-label="Edit and Resend"]',
      )!;
    /** 入力欄の再送・取消操作を表示名で取得する。 */
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find(
        (item) =>
          item.getAttribute("aria-label") === label ||
          item.textContent?.trim() === label,
      )!;
    /** テストは実際の入力イベントを通して Composer の下書きを変える。 */
    const changeDraft = async (text: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLTextAreaElement.prototype,
          "value",
        )!.set!.call(composer(), text);
        composer().dispatchEvent(
          new dom.window.Event("input", { bubbles: true }),
        );
      });
    try {
      await act(async () => root.render(<App />));
      const mainB = await waitForDisplayedB("Main");
      await changeDraft("Keep Main draft");
      await click(edit("Main"));
      assert.equal(composer().value, "A: Saved failed instruction");
      assert.equal(
        container.querySelector(".composer-reply-target blockquote")
          ?.textContent,
        "Older partial response",
      );
      await click(button("Cancel Edit"));
      assert.equal(composer().value, "Keep Main draft");
      const mainResend = resend("Main");
      assert.equal(
        mainResend.disabled,
        false,
        "B must not block acceptance of saved A",
      );
      await act(async () => {
        mainResend.click();
        mainResend.click();
      });
      assert.equal(f.requests.length, 1);
      const main = f.requests[0]!;
      assert.deepEqual(
        [
          main.id,
          main.request.target,
          main.request.receiptId,
          main.request.turnId,
        ],
        [f.main.id, f.targets[f.main.id], `${f.main.id}:A`, "42"],
      );
      assert.equal(composer().value, "Keep Main draft");
      assert.equal(displayedB("Main"), mainB);
      await click(
        container.querySelector<HTMLButtonElement>(
          'button.concurrent-chat-splitter[aria-label="Open Auxiliary"]',
        )!,
      );
      await click(
        container.querySelector<HTMLButtonElement>(
          '.concurrent-chat-target-dock button[title="Auxiliary"]',
        )!,
      );
      assert.equal(composer().value, "Keep Auxiliary draft");
      const auxB = await waitForDisplayedB("Auxiliary");
      const auxConversation = pane("Auxiliary").querySelector(
        ".session-message-list",
      )!.textContent!;
      assert.ok(
        auxConversation.indexOf(
          "The captured runtime turn is no longer active.",
        ) < auxConversation.indexOf("B: Active instruction"),
      );
      assert.equal(resend("Auxiliary").disabled, false);
      await click(edit("Auxiliary"));
      assert.equal(composer().value, "A: Auxiliary input stopped before start");
      assert.equal(
        container.querySelector(".composer-reply-target blockquote")
          ?.textContent,
        "Older partial response",
      );
      await click(button("Clear reply target"));
      assert.equal(container.querySelector(".composer-reply-target"), null);
      await changeDraft("Edited Auxiliary input");
      await click(button("Resend"));
      assert.equal(displayedB("Auxiliary"), auxB);
      assert.equal(
        resend("Auxiliary").disabled,
        true,
        "an unknown acceptance must block a new request ID",
      );
      assert.equal(f.requests.length, 2);
      const aux = f.requests[1]!;
      assert.deepEqual(
        [aux.id, aux.request.target, aux.request.receiptId, aux.request.turnId],
        [f.aux.id, f.targets[f.aux.id], `${f.aux.id}:A`, null],
      );
      assert.equal(aux.request.edit?.userMessage, "Edited Auxiliary input");
      assert.equal(aux.request.edit?.replyTo, null);
      assert.equal(aux.request.edit?.executionOptions.model, f.aux.model);
      assert.deepEqual(f.receiptLookups, [
        { id: f.aux.id, requestId: aux.request.clientRequestId },
      ]);
      const retryOriginal = [
        ...container.querySelectorAll<HTMLButtonElement>("button"),
      ].find((button) => button.textContent?.trim() === "Retry Original Turn");
      assert.ok(retryOriginal);
      await changeDraft("Auxiliary follow-up not sent yet");
      const newReply = [
        ...pane("Auxiliary").querySelectorAll<HTMLButtonElement>(
          'button[aria-label="Reply to message"]',
        ),
      ].find((control) =>
        control
          .closest(".message-row")
          ?.textContent?.includes("A: Partial response"),
      );
      assert.ok(newReply);
      await click(newReply);
      await click(retryOriginal);
      assert.deepEqual(f.requests.slice(1), [aux, aux]);
      assert.equal(button("Check Receipt"), undefined);
      assert.equal(composer().value, "Auxiliary follow-up not sent yet");
      await click(button("Resend"));
      const followUp = f.requests.at(-1)!;
      assert.notEqual(
        followUp.request.clientRequestId,
        aux.request.clientRequestId,
      );
      assert.equal(
        followUp.request.edit?.userMessage,
        "Auxiliary follow-up not sent yet",
      );
      assert.deepEqual(followUp.request.edit?.replyTo, {
        target: f.targets[f.aux.id],
        seq: 1,
      });
      assert.equal(composer().value, "Keep Auxiliary draft");
      assert.equal(displayedB("Auxiliary"), auxB);
      assert.deepEqual(f.unexpected, []);
      await click(
        container.querySelector<HTMLButtonElement>(
          '.concurrent-chat-target-dock button[title="Main"]',
        )!,
      );
      assert.equal(composer().value, "Keep Main draft");

      for (const [label, session] of [
        ["Main", f.main],
        ["Auxiliary", f.aux],
      ] as const) {
        await click(
          container.querySelector<HTMLButtonElement>(
            `.concurrent-chat-target-dock button[title="${label}"]`,
          )!,
        );
        const draft = `Keep ${label} draft`;
        assert.equal(composer().value, draft);
        const rejection = `Path not found: ${label}.txt`;
        f.retryRejections.set(session.id, rejection);
        await click(edit(label));
        if (label === "Main") {
          const retiredAgent = button("Custom Agent: Retired Agent");
          assert.equal(retiredAgent?.disabled, false);
          await click(retiredAgent);
          const defaultAgent =
            dom.window.document.querySelector<HTMLButtonElement>(
              '.composer-agent-list button[title="Do not use a custom agent"]',
            );
          assert.ok(defaultAgent);
          await click(defaultAgent);
          assert.ok(button("Custom Agent: Default Agent"));
        }
        const sourceText = composer().value;
        const editedText = `${sourceText} @${label}.txt`;
        await changeDraft(editedText);
        const before: number = f.requests.length;
        assert.ok(
          button("Resend"),
          `${label}: an edited retry can be submitted`,
        );
        await click(button("Resend"));
        assert.ok(button("Check Receipt"));
        await click(button("Retry Original Turn"));
        const [initial, retried] = f.requests.slice(before);
        assert.ok(initial && retried);
        assert.equal(f.requests.length, before + 2);
        assert.deepEqual(retried, initial);
        assert.equal(initial.id, session.id);
        assert.equal(initial.request.edit?.userMessage, editedText);
        assert.equal(
          initial.request.edit?.executionOptions.customAgentName,
          "",
        );
        assert.equal(composer().value, editedText);
        assert.equal(button("Check Receipt"), undefined);
        assert.equal(button("Retry Original Turn"), undefined);
        /** 受付確定後に入力欄へ表示される理由を取得する。 */
        const feedback = () =>
          container.querySelector(".composer .composer-save-feedback")
            ?.textContent ?? "";
        assert.ok(feedback().includes(rejection), feedback());
        assert.doesNotMatch(
          feedback(),
          /Check Receipt|acceptance could not be confirmed/i,
        );
        await click(button("Cancel Edit"));
        assert.equal(composer().value, draft);
        assert.doesNotMatch(feedback(), /Path not found/);
        await click(edit(label));
        assert.equal(composer().value, sourceText);
        assert.doesNotMatch(feedback(), /Path not found/);
        await click(button("Cancel Edit"));
      }
      assert.deepEqual(f.unexpected, []);
    } finally {
      await act(async () => root.unmount());
      closeDom();
    }
  },
);
