import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type {
  LiveSessionRunState,
  SteerSessionTurnRequest,
} from "../../src-shared/session/runtime-state.js";
import type { AuxiliaryDraftRecord } from "../../src-shared/auxiliary/auxiliary-draft-contract.js";

// @test-value v2
// kind = "invariant"
// claim = "受付可能な現在turnだけにMain/Auxiliary composerから追加入力し、確認後に送った本文だけを消す。受付待ちの末尾追記は残し、本文の置換や受付不明では現在のdraftを保つ。Auxiliaryは消費後のdurable revisionへ保存する。対象切替ではdraftを保持し、nonblocking質問でも生成を継続表示する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md: 独立した追加入力shortcutとdraft revision" }
// fault = "追加入力の結果を送信失敗や親応答の失敗と混同する、受付不明の表示を重複する、入力を新turnへ振り替える、二重送信する、拒否や編集後のdraftを消す、会話切替後に送る、Auxiliaryの古いdurable revisionで保存・再送する、またはnonblocking質問を承認待ちと表示する"
// observable = "実SessionWindowの追加入力shortcut/Cancel、textarea、受付状態とエラーの件数、preload steer/queue呼出とrequest、CAS付きdraft record"
// observation_boundary = "component-behavior"
// scope = "SessionWindowApp mid-turn composer input"
// lifecycle = "permanent"
// impact = "追加入力の消失、別会話への送信、新turnの誤開始を防ぐ"
// distinction = "型やprovider単体testでは実composerのguard、shortcut、非同期preview、Main/Auxiliary切替とrevision clearingの接続を検証できない"
// @end-test-value
/** 実 Session Window で Main と Auxiliary の現在 Turn への追加入力が、受付可能な対象に限られることを確かめる。未確認・切替・受付待ち中の編集で下書きを失わず、通常送信へも振り替えないことを検証する。 */
test(
  "Session Windowは現在turnへ入力しdraft revisionと対象を保護する",
  { timeout: 30_000 },
  async () => {
    const dom = new JSDOM("<!doctype html><div id='root'></div>", {
      url: "http://withmate.test/session.html?sessionId=benchmark-main",
      pretendToBeVisual: true,
    });
    const globals = {
      window: dom.window,
      document: dom.window.document,
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      localStorage: dom.window.localStorage,
      IS_REACT_ACT_ENVIRONMENT: true,
      /** JSDOM で描画待ちの処理をタイマーに予約する。 */
      requestAnimationFrame: (callback: FrameRequestCallback) =>
        setTimeout(() => callback(performance.now()), 0),
      /** 保留中の描画タイマーを取り消す。 */
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
        clearTimeout(id),
      ResizeObserver: class {
        observe /** サイズ通知を発生させずに監視登録を受け付ける。 */() {}
        disconnect /** サイズ監視の一括解除を受け付ける。 */() {}
        unobserve /** 要素単位のサイズ監視解除を受け付ける。 */() {}
      },
      IntersectionObserver: class {
        observe /** 交差の通知は送らず監視登録を受け付ける。 */() {}
        disconnect /** 交差監視の終了を受け付ける。 */() {}
        unobserve /** 特定要素のみの交差監視解除を受け付ける。 */() {}
      },
    };
    const originals = new Map(
      Object.keys(globals).map((key) => [
        key,
        Object.getOwnPropertyDescriptor(globalThis, key),
      ]),
    );
    for (const [key, value] of Object.entries(globals))
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value,
      });
    Object.defineProperty(dom.window, "matchMedia", {
      /** 一致なしの固定メディア条件を返す。 */ value: () => ({
        matches: false,
        /** 画面条件の変更購読を受け付け、通知は発生させない。 */ addEventListener() {},
        /** 固定した画面条件の変更監視を解除できるようにする。 */ removeEventListener() {},
      }),
    });
    Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
      /** 要素を表示範囲へ移す要求を受け付けるが、位置は変更しない。 */ value() {},
    });
    const boundingClientRect =
      dom.window.HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(
      dom.window.HTMLElement.prototype,
      "getBoundingClientRect",
      {
        configurable: true,
        /** 会話のメッセージ一覧だけに固定の表示領域を与え、それ以外は JSDOM の測定を使う。 */ value:
          function (this: HTMLElement) {
            return this.classList.contains("session-message-list")
              ? {
                  x: 0,
                  y: 0,
                  left: 0,
                  top: 0,
                  right: 800,
                  bottom: 720,
                  width: 800,
                  height: 720,
                  /** 表示領域の寸法は直接参照するため、JSON 変換の処理は行わない。 */ toJSON() {},
                }
              : boundingClientRect.call(this);
          },
      },
    );
    for (const property of ["offsetHeight", "clientHeight"])
      Object.defineProperty(dom.window.HTMLElement.prototype, property, {
        configurable: true,
        /** 会話一覧の高さを固定するとともに、他の要素の高さはゼロとする。 */ get(
          this: HTMLElement,
        ) {
          return this.classList.contains("session-message-list") ? 720 : 0;
        },
      });
    dom.window.HTMLElement.prototype.scrollTo = function (
      options?: ScrollToOptions | number,
    ) {
      this.scrollTop = typeof options === "object" ? (options.top ?? 0) : 0;
    };
    let api!: WithMateWindowApi;
    runInNewContext(
      readFileSync(
        new URL(
          "../../scripts/benchmarks/benchmark-composer-input-preload.cjs",
          import.meta.url,
        ),
        "utf8",
      ),
      {
        /** 一つの Auxiliary を含む preload fixture に公開用ブリッジを渡す。 */
        require: () => ({
          contextBridge: {
            /** テストが公開 API を捕捉し、追加入力と下書き永続化の動作を操作できるようにする。 */ exposeInMainWorld:
              (_key: string, value: WithMateWindowApi) => {
                api = value;
              },
          },
        }),
        process: { argv: ["--benchmark-auxiliary-count=1"] },
        Buffer,
      },
    );

    const getModelCatalog = api.getModelCatalog;
    api.getModelCatalog = async (request) => {
      const snapshot = await getModelCatalog(request);
      return snapshot
        ? { ...snapshot, workspacePath: request?.workspacePath }
        : snapshot;
    };
    const listeners = new Set<
      Parameters<WithMateWindowApi["subscribeLiveSessionRun"]>[0]
    >();
    api.subscribeLiveSessionRun = (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    api.getLiveSessionRun = async () => null;
    api.listSessionFileRoots = async () => [];
    const getSession = api.getSession;
    api.getSession = async (id) => {
      const session = await getSession(id);
      return session ? { ...session, runState: "running" } : null;
    };
    const getAuxiliary = api.getAuxiliarySession;
    let auxiliaryId = "";
    api.getAuxiliarySession = async (id) => {
      auxiliaryId = id;
      const session = await getAuxiliary(id);
      return session ? { ...session, runState: "running" } : null;
    };
    const getAuxiliaryStatus = api.getAuxiliarySessionStatus;
    api.getAuxiliarySessionStatus = async (id) => {
      const status = await getAuxiliaryStatus(id);
      return status ? { ...status, runState: "running" } : null;
    };
    const records = new Map<string, AuxiliaryDraftRecord>();
    const getDraft = api.getAuxiliaryDraft;
    api.getAuxiliaryDraft = async (id) => {
      const record = records.get(id) ?? (await getDraft(id));
      if (record) records.set(id, record);
      return record ? { ...record } : null;
    };
    api.saveAuxiliaryDraft = async (request) => {
      const record = await api.getAuxiliaryDraft(request.auxiliarySessionId);
      if (
        !record ||
        record.incarnation !== request.incarnation ||
        record.durableRevision !== request.expectedDurableRevision
      )
        return { outcome: "stale" };
      const saved = {
        ...record,
        text: request.text,
        durableRevision: record.durableRevision + 1,
        updatedAt: request.updatedAt,
      };
      records.set(saved.auxiliarySessionId, saved);
      return {
        outcome: "saved",
        ack: {
          auxiliarySessionId: saved.auxiliarySessionId,
          incarnation: saved.incarnation,
          durableRevision: saved.durableRevision,
          updatedAt: saved.updatedAt,
        },
      };
    };
    let runCalls = 0;
    api.runSessionTurn = async () => {
      runCalls++;
      throw new Error("unexpected new turn");
    };
    api.runAuxiliarySessionTurn = async () => {
      runCalls++;
      throw new Error("unexpected auxiliary new turn");
    };
    let queueCalls = 0;
    api.enqueueSessionTurn = async () => {
      queueCalls++;
      throw new Error("unexpected queued turn");
    };
    const calls: Array<{ id: string; request: SteerSessionTurnRequest }> = [];
    let accept!: () => void;
    let reject!: (error: Error) => void;
    /** 現在 Turn への要求を記録し、Auxiliary の版付き下書きの消費と拒否時の復元を模しながら、受付結果の確定を保留する。 */
    const steer = (id: string, request: SteerSessionTurnRequest) => {
      calls.push({ id, request });
      const auxiliaryDraft = id === auxiliaryId ? records.get(id) : undefined;
      if (
        auxiliaryDraft &&
        auxiliaryDraft.durableRevision !== request.auxiliaryDraftDurableRevision
      )
        return Promise.reject(new Error("draft changed"));
      if (auxiliaryDraft)
        records.set(id, {
          ...auxiliaryDraft,
          text: "",
          durableRevision: auxiliaryDraft.durableRevision + 1,
        });
      return new Promise<{ turnId: string }>((resolve, rejectResult) => {
        accept = () => resolve({ turnId: request.expectedTurnId });
        reject = (error) => {
          if (auxiliaryDraft)
            records.set(id, {
              ...auxiliaryDraft,
              durableRevision: auxiliaryDraft.durableRevision + 2,
            });
          rejectResult(error);
        };
      });
    };
    api.steerSessionTurn = steer;
    api.steerAuxiliarySessionTurn = steer;
    Object.defineProperty(dom.window, "withmate", { value: api });
    const { createRoot } = await import("react-dom/client");
    const cssImports = registerHooks({
      /** ブラウザー向け CSS の読み込みだけを空のモジュールへ置き換える。 */ load(
        url,
        context,
        next,
      ) {
        return url.endsWith(".css")
          ? { format: "module", shortCircuit: true, source: "" }
          : next(url, context);
      },
    });
    const { default: App } =
      await import("../../src/app/SessionWindowApp.js").finally(() =>
        cssImports.deregister(),
      );
    const root = createRoot(dom.window.document.getElementById("root")!);
    /** 指定した会話の現在 Turn の入力可否と任意の状態を、購読者へ配信する。 */
    const emit = async (
      id: string,
      inputAvailable: boolean,
      cancellationState?: "requested",
      extra?: Partial<LiveSessionRunState>,
    ) => {
      const state: LiveSessionRunState = {
        sessionId: id,
        threadId: "thread",
        turnId: "current-turn",
        inputAvailable,
        cancellationState,
        assistantText: "",
        steps: [],
        backgroundTasks: [],
        usage: null,
        errorMessage: "",
        approvalRequest: null,
        elicitationRequest: null,
        ...extra,
      };
      await act(async () => {
        listeners.forEach((listener) => listener(id, state));
      });
    };
    /** 現在表示されている Composer の入力欄を取得する。 */
    const textarea = () =>
      dom.window.document.querySelector<HTMLTextAreaElement>(
        ".composer textarea",
      )!;
    /** 画面に表示されているボタンをラベルから探す。 */
    const button = (text: string) =>
      Array.from(
        dom.window.document.querySelectorAll<HTMLButtonElement>("button"),
      ).find((item) => item.textContent?.trim() === text)!;
    /** Composer に入力イベントを送り、選択中の会話の下書きを編集する。 */
    const draft = async (value: string, selectionStart?: number) =>
      act(async () => {
        const field = textarea();
        if (selectionStart !== undefined) {
          field.setSelectionRange(selectionStart, field.value.length);
          field.dispatchEvent(
            new dom.window.InputEvent("beforeinput", { bubbles: true }),
          );
        }
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLTextAreaElement.prototype,
          "value",
        )!.set!.call(field, value);
        field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
    /** Composer に追加入力専用のショートカットを送る。 */
    const sendInput = async () =>
      act(async () => {
        textarea().dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Enter",
            ctrlKey: true,
            shiftKey: true,
            bubbles: true,
          }),
        );
      });
    try {
      await act(async () => {
        root.render(<App />);
      });
      await emit("benchmark-main", false);
      await draft("input before ready");
      await sendInput();
      assert.equal(calls.length, 0);
      assert.equal(textarea().value, "input before ready");
      await emit("benchmark-main", true);
      assert.ok(button("Cancel"));
      assert.equal(textarea().disabled, false);
      await emit("benchmark-main", true, undefined, {
        assistantText: "Generating current response",
        elicitationRequest: {
          requestId: "nonblocking-question",
          provider: "codex",
          mode: "form",
          blocking: false,
          message: "Optional direction",
          fields: [],
        },
      });
      const questionCard = dom.window.document.querySelector(
        ".live-elicitation-card",
      );
      assert.ok(questionCard);
      assert.match(questionCard.textContent!, /Optional direction/);
      assert.ok(
        Array.from(questionCard.querySelectorAll("button")).some(
          (item) => item.textContent?.trim() === "Submit",
        ),
      );
      assert.match(
        dom.window.document.body.textContent!,
        /Generating a response/,
      );
      await emit("benchmark-main", true);
      await draft("first input");
      await sendInput();
      assert.equal(calls.length, 1);
      assert.deepEqual(
        [
          calls[0].id,
          calls[0].request.expectedTurnId,
          calls[0].request.userMessage,
        ],
        ["benchmark-main", "current-turn", "first input"],
      );
      await sendInput();
      assert.equal(calls.length, 1);
      await draft("newer draft");
      await act(async () => {
        accept();
      });
      assert.equal(textarea().value, "newer draft");
      await sendInput();
      await act(async () => {
        reject(new Error("turn ended"));
      });
      assert.equal(textarea().value, "newer draft");
      /** 受付未確認が一件の状態通知で表示され、下書きを保ち親の実行を失敗表示にしないことと、詳細に理由が出ることを検証する。 */
      const assertUnconfirmedInput = async (reason: string) => {
        const acceptanceNotes = [
          ...dom.window.document.querySelectorAll("[role=status]"),
        ].filter((element) =>
          element.textContent?.includes(
            "Input acceptance could not be confirmed.",
          ),
        );
        assert.equal(acceptanceNotes.length, 1);
        assert.match(
          acceptanceNotes[0].textContent!,
          /Your draft is preserved/,
        );
        assert.doesNotMatch(
          dom.window.document.body.textContent!,
          /Message could not be sent|(?:Main|Auxiliary) was not confirmed/,
        );
        assert.equal(
          dom.window.document.querySelectorAll(".session-run-failure").length,
          0,
        );
        const errorDetails =
          dom.window.document.querySelector<HTMLButtonElement>(
            "button[aria-label='Message Submission Error Details']",
          );
        assert.ok(errorDetails);
        await act(async () => {
          errorDetails.click();
        });
        assert.ok(
          dom.window.document
            .querySelector(
              "[role=dialog][aria-label='Message Submission Error Details']",
            )
            ?.textContent?.includes(reason),
        );
      };
      await assertUnconfirmedInput("turn ended");
      await sendInput();
      await act(async () => {
        accept();
      });
      assert.equal(textarea().value, "");
      await draft("sent part");
      await sendInput();
      await draft("sent part plus a continuation", "sent part".length);
      await act(async () => {
        accept();
      });
      assert.equal(calls.at(-1)!.request.userMessage, "sent part");
      assert.equal(textarea().value, " plus a continuation");
      await draft("sent part");
      await sendInput();
      await draft("sent part plus a continuation", "sent part".length);
      await draft("sent part", "sent part".length);
      await act(async () => {
        accept();
      });
      assert.equal(textarea().value, "");
      await draft("確認");
      await sendInput();
      await draft("");
      await draft("確認事項をまとめて", 0);
      await act(async () => {
        accept();
      });
      assert.equal(calls.at(-1)!.request.userMessage, "確認");
      assert.equal(textarea().value, "確認事項をまとめて");
      await draft("確認");
      await sendInput();
      await draft("確認事項をまとめて", 0);
      await act(async () => {
        accept();
      });
      assert.equal(textarea().value, "確認事項をまとめて");
      await emit("benchmark-main", true, "requested");
      await draft("input while canceling");
      const beforeCancelingInput = calls.length;
      await sendInput();
      assert.equal(calls.length, beforeCancelingInput);
      assert.equal(textarea().value, "input while canceling");
      await act(async () => {
        dom.window.document
          .querySelector<HTMLButtonElement>(
            "button[aria-label='Open Auxiliary']",
          )!
          .click();
      });
      await act(async () => {
        dom.window.document
          .querySelector<HTMLButtonElement>(
            ".concurrent-chat-target-dock button:last-child",
          )!
          .click();
      });
      await emit(auxiliaryId, true);
      assert.equal(textarea().disabled, false);
      await draft("auxiliary input");
      await sendInput();
      assert.equal(calls.at(-1)!.id, auxiliaryId);
      assert.equal(
        calls.at(-1)!.request.auxiliaryDraftIncarnation,
        "benchmark-incarnation",
      );
      assert.equal(
        typeof calls.at(-1)!.request.auxiliaryDraftDurableRevision,
        "number",
      );
      const rejectedDraftRevision =
        calls.at(-1)!.request.auxiliaryDraftDurableRevision!;
      await act(async () => {
        reject(new Error("steer was rejected"));
      });
      assert.equal(textarea().value, "auxiliary input");
      await assertUnconfirmedInput("steer was rejected");
      assert.equal(
        records.get(auxiliaryId)!.durableRevision,
        rejectedDraftRevision + 2,
      );
      await sendInput();
      assert.equal(
        calls.at(-1)!.request.auxiliaryDraftDurableRevision,
        rejectedDraftRevision + 2,
      );
      await act(async () => {
        accept();
      });
      assert.equal(textarea().value, "");
      await draft("auxiliary next input");
      await sendInput();
      const acceptedInputRevision =
        calls.at(-1)!.request.auxiliaryDraftDurableRevision!;
      await draft(
        "auxiliary next input plus a continuation",
        "auxiliary next input".length,
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      assert.equal(
        records.get(auxiliaryId)!.text,
        "",
        "new edits must wait for the consumed draft revision",
      );
      await act(async () => {
        accept();
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      assert.equal(textarea().value, " plus a continuation");
      assert.equal(records.get(auxiliaryId)!.text, textarea().value);
      assert.ok(
        records.get(auxiliaryId)!.durableRevision > acceptedInputRevision,
      );
      await draft("sent part");
      await sendInput();
      await draft("sent part plus a continuation", "sent part".length);
      await draft("sent part", "sent part".length);
      await act(async () => {
        accept();
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      assert.equal(textarea().value, "");
      assert.equal(records.get(auxiliaryId)!.text, "");

      await draft("確認");
      await sendInput();
      await draft("確認事項をまとめて", 0);
      await act(async () => {
        accept();
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      assert.equal(calls.at(-1)!.request.userMessage, "確認");
      assert.equal(textarea().value, "確認事項をまとめて");
      assert.equal(records.get(auxiliaryId)!.text, textarea().value);
      await sendInput();
      const failedInputRevision =
        calls.at(-1)!.request.auxiliaryDraftDurableRevision!;
      await draft("draft edited during rejected input");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      await act(async () => {
        reject(new Error("input rejected after editing"));
      });
      assert.equal(textarea().value, "draft edited during rejected input");
      assert.equal(records.get(auxiliaryId)!.text, textarea().value);
      assert.equal(
        records.get(auxiliaryId)!.durableRevision,
        failedInputRevision + 3,
      );
      await draft("preserved after switch");
      const preview = api.previewComposerInput;
      let releasePreview!: () => void;
      const delayedPreview = new Promise<void>((resolve) => {
        releasePreview = resolve;
      });
      api.previewComposerInput = async (id, message) => {
        await delayedPreview;
        return preview(id, message);
      };
      const beforeSwitch = calls.length;
      await sendInput();
      await act(async () => {
        dom.window.document
          .querySelector<HTMLButtonElement>(
            ".concurrent-chat-target-dock button:first-child",
          )!
          .click();
      });
      await act(async () => {
        releasePreview();
      });
      assert.equal(calls.length, beforeSwitch);
      api.previewComposerInput = preview;
      await act(async () => {
        dom.window.document
          .querySelector<HTMLButtonElement>(
            ".concurrent-chat-target-dock button:last-child",
          )!
          .click();
      });
      assert.equal(textarea().value, "preserved after switch");
      assert.equal(runCalls, 0);
      assert.equal(
        queueCalls,
        0,
        "the input shortcut must not become ordinary Send admission",
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  },
);
