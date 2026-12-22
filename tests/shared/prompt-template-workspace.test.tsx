import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { PromptTemplate } from "../../src-shared/prompt-template.js";
import { PromptTemplateWorkspace } from "../../src/prompt-templates/PromptTemplateWorkspace.js";
import type { WithMateWindowPromptTemplateApi } from "../../src-shared/ipc/withmate-window-api.js";

const FIRST_TEMPLATE: PromptTemplate = {
  id: "template-1",
  name: "レビュー依頼",
  prompt: "この変更をレビューして",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const SECOND_TEMPLATE: PromptTemplate = {
  ...FIRST_TEMPLATE,
  id: "template-2",
  name: "実装依頼",
  prompt: "この機能を実装して",
};

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 呼び出し側が必要な操作だけを上書きできる、永続化や通知のないテンプレート API を組み立てる。 */
function createApi(
  templates: PromptTemplate[],
): WithMateWindowPromptTemplateApi {
  return {
    /** 初期表示へテストで指定した一覧を返す。 */
    listPromptTemplates: async () => templates,
    /** 作成が焦点でないテストでは、追加処理なしで同じ一覧を返す。 */
    createPromptTemplate: async () => templates,
    /** 個別テストが差し替えるまで、編集操作では一覧を変えない。 */
    updatePromptTemplate: async () => templates,
    /** 個別テストで削除を指定しなければ、削除後も既定の一覧を返す。 */
    deletePromptTemplate: async () => templates,
    /** 購読イベントのない API を使うケースでも、呼び出し元へ解除関数を返す。 */
    subscribePromptTemplates: () => () => {},
  };
}

/** 初期一覧とは別に明示的な購読通知を流せる fixture を作る。 */
function createSubscribedApi(templates: PromptTemplate[]) {
  let listener: ((nextTemplates: PromptTemplate[]) => void) | null = null;
  const api: WithMateWindowPromptTemplateApi = {
    ...createApi(templates),
    /** 最新の購読リスナーを保持し、古い購読の解除で新しい購読を消さない。 */
    subscribePromptTemplates: (nextListener) => {
      listener = nextListener;
      return () => {
        if (listener === nextListener) {
          listener = null;
        }
      };
    },
  };
  return {
    api,
    /** テストで選んだ一覧を、その時点で登録されている購読先に渡す。 */
    emit: (nextTemplates: PromptTemplate[]) => listener?.(nextTemplates),
  };
}

/** 初回一覧より先に購読通知が届いたら、遅い初回応答で新しい表示を上書きしない。 */
test("Template購読更新は遅い初期一覧に巻き戻されない", async () => {
  const harness = createDomHarness();
  /** 購読通知を流した後で初回一覧を完了させるため、応答を解決する関数を保持する。 */
  let resolveInitial: (templates: PromptTemplate[]) => void = () => {};
  let listener: ((templates: PromptTemplate[]) => void) | null = null;
  const api: WithMateWindowPromptTemplateApi = {
    ...createApi([]),
    /** 初回一覧を即時に返さず、テストからその結果が届く時点を制御できるようにする。 */
    listPromptTemplates: () =>
      new Promise((resolve) => {
        resolveInitial = resolve;
      }),
    /** 初回一覧を待たず購読通知を流せるよう、コンポーネントのリスナーを取得する。 */
    subscribePromptTemplates: (nextListener) => {
      listener = nextListener;
      return () => {
        listener = null;
      };
    },
  };
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={api}
        onBack={() => {}}
        onInsert={() => {}}
      />,
    );
    await act(async () => {
      listener?.([{ ...FIRST_TEMPLATE, name: "新しいテンプレート" }]);
    });
    await act(async () => {
      resolveInitial([FIRST_TEMPLATE]);
    });
    assert.match(harness.container.textContent ?? "", /新しいテンプレート/);
    assert.doesNotMatch(harness.container.textContent ?? "", /レビュー依頼/);
  } finally {
    await act(async () => harness.root.unmount());
    harness.dom.window.close();
    harness.restore();
  }
});

/** テンプレート画面を DOM に描画し、キーボードや入力イベントを実際の React ハンドラーへ通せる環境を作る。 */
function createDomHarness() {
  const previousGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    InputEvent: globalThis.InputEvent,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    PointerEvent: globalThis.PointerEvent,
    navigator: globalThis.navigator,
  };
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    {
      pretendToBeVisual: true,
    },
  );
  Object.defineProperty(dom.window.HTMLElement.prototype, "attachEvent", {
    configurable: true,
    /** React が使う互換イベント名から先頭の on を除いて、DOM のイベント購読へ転送する。 */
    value(this: HTMLElement, name: string, listener: EventListener) {
      this.addEventListener(name.replace(/^on/, ""), listener);
    },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "detachEvent", {
    configurable: true,
    /** 互換 API による購読解除を対になる DOM リスナーの削除に転送する。 */
    value(this: HTMLElement, name: string, listener: EventListener) {
      this.removeEventListener(name.replace(/^on/, ""), listener);
    },
  });
  Object.defineProperty(dom.window, "confirm", {
    configurable: true,
    /** 個別ケースで差し替えない限り、ネイティブ確認を表示せず承認する。 */
    value: () => true,
  });
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: dom.window.document },
    Node: { configurable: true, value: dom.window.Node },
    HTMLElement: { configurable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, value: dom.window.Event },
    InputEvent: { configurable: true, value: dom.window.InputEvent },
    MouseEvent: { configurable: true, value: dom.window.MouseEvent },
    KeyboardEvent: { configurable: true, value: dom.window.KeyboardEvent },
    PointerEvent: {
      configurable: true,
      value: dom.window.PointerEvent ?? dom.window.MouseEvent,
    },
    navigator: { configurable: true, value: dom.window.navigator },
  });

  const container = dom.window.document.getElementById("root") as HTMLElement;
  const root = createRoot(container);
  return {
    dom,
    container,
    root,
    /** テスト終了時に手元の DOM を指すグローバル値を、テスト前の値へ戻す。 */
    restore: () => {
      Object.defineProperties(globalThis, {
        window: { configurable: true, value: previousGlobals.window },
        document: { configurable: true, value: previousGlobals.document },
        Node: { configurable: true, value: previousGlobals.Node },
        HTMLElement: { configurable: true, value: previousGlobals.HTMLElement },
        Event: { configurable: true, value: previousGlobals.Event },
        InputEvent: { configurable: true, value: previousGlobals.InputEvent },
        MouseEvent: { configurable: true, value: previousGlobals.MouseEvent },
        KeyboardEvent: {
          configurable: true,
          value: previousGlobals.KeyboardEvent,
        },
        PointerEvent: {
          configurable: true,
          value: previousGlobals.PointerEvent,
        },
        navigator: { configurable: true, value: previousGlobals.navigator },
      });
    },
  };
}

/** React の描画と直後の非同期更新を act 内で処理し、表示結果を検査できるようにする。 */
async function renderAndFlush(
  root: Root,
  element: React.ReactElement,
): Promise<void> {
  await act(async () => root.render(element));
  await act(async () => {
    await Promise.resolve();
  });
}

/** 一覧取得失敗時のフォーカスと編集禁止を確認し、Retry の成功後は一覧・選択フォーカスと編集操作が戻ることを確かめる。 */
test("Template一覧の取得失敗はRetryから一覧と編集導線へ復帰する", async () => {
  const harness = createDomHarness();
  let listCalls = 0;
  /** Retry の処理中と成功後を分けて確認できるよう、再取得を完了させる関数を保持する。 */
  let resolveRetry: (templates: PromptTemplate[]) => void = () => {};
  const api: WithMateWindowPromptTemplateApi = {
    ...createApi([]),
    /** 初回だけ一覧取得に失敗し、Retry 後はテストが応答を解決するまで待つ。 */
    listPromptTemplates: () => {
      listCalls += 1;
      return listCalls === 1
        ? Promise.reject(new Error("Template storage unavailable"))
        : new Promise((resolve) => {
            resolveRetry = resolve;
          });
    },
  };
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={api}
        onBack={() => {}}
        onInsert={() => {}}
      />,
    );
    assert.equal(
      harness.container.querySelector('[role="alert"]')?.textContent,
      "Could not load templates.",
    );
    const retry = harness.container.querySelector<HTMLButtonElement>(
      '[aria-label="Retry"]',
    )!;
    assert.equal(harness.dom.window.document.activeElement, retry);
    const details = harness.container.querySelector<HTMLButtonElement>(
      '[aria-label="Template load error details"]',
    )!;
    assert.equal(
      harness.dom.window.document.querySelector('[role="dialog"]'),
      null,
    );
    assert.equal(details.getAttribute("aria-expanded"), "false");
    await act(async () => details.click());
    const panel = harness.dom.window.document.getElementById(
      details.getAttribute("aria-controls")!,
    )!;
    assert.equal(panel.getAttribute("role"), "dialog");
    assert.equal(
      panel.querySelector("p")?.textContent,
      "Template storage unavailable",
    );
    assert.equal(details.getAttribute("aria-expanded"), "true");
    await act(async () => details.click());
    assert.equal(
      harness.dom.window.document.querySelector('[role="dialog"]'),
      null,
    );
    const edit = harness.container.querySelector<HTMLButtonElement>(
      '[aria-label="Edit template"]',
    )!;
    assert.ok(retry);
    assert.equal(edit.disabled, true);
    assert.equal(
      harness.container.querySelector('[aria-label="New template"]'),
      null,
    );
    await act(async () => edit.click());
    assert.equal(harness.container.querySelector("input"), null);

    await act(async () => retry.click());
    assert.equal(listCalls, 2);
    assert.equal(
      harness.container
        .querySelector('[aria-label="Template status"]')
        ?.getAttribute("aria-busy"),
      "true",
    );
    assert.ok(
      harness.container.querySelector('[aria-label="Loading templates"]'),
    );
    assert.equal(edit.disabled, true);
    assert.equal(
      harness.dom.window.document.activeElement,
      harness.container.querySelector('[aria-label="Template status"]'),
    );

    await act(async () => resolveRetry([FIRST_TEMPLATE]));
    const option = harness.container.querySelector('[role="option"]');
    assert.equal(option?.textContent?.trim(), FIRST_TEMPLATE.name);
    assert.equal(harness.dom.window.document.activeElement, option);
    assert.equal(harness.container.querySelector('[role="alert"]'), null);
    assert.equal(
      harness.container
        .querySelector('[role="listbox"]')
        ?.getAttribute("aria-busy"),
      null,
    );
    assert.equal(edit.disabled, false);
    await act(async () => edit.click());
    assert.equal(
      harness.container.querySelector<HTMLInputElement>(
        '[aria-label="Template name"]',
      )?.value,
      FIRST_TEMPLATE.name,
    );
  } finally {
    await act(async () => harness.root.unmount());
    harness.dom.window.close();
    harness.restore();
  }
});

/** 購読の成功だけで一覧取得失敗から回復し、進行中だった Retry が後から失敗してもエラー表示へ戻らない。 */
test("Template購読通知は取得失敗と遅いRetry失敗から一覧を回復する", async () => {
  for (const retryBeforeNotification of [false, true]) {
    const harness = createDomHarness();
    const subscribed = createSubscribedApi([]);
    let listCalls = 0;
    /** 通知より後で Retry を失敗させる経路のため、再取得の拒否関数を保持する。 */
    let rejectRetry: (error: Error) => void = () => {};
    subscribed.api.listPromptTemplates = () => {
      listCalls += 1;
      return listCalls === 1
        ? Promise.reject(new Error("Load failed"))
        : new Promise((_resolve, reject) => {
            rejectRetry = reject;
          });
    };
    try {
      await renderAndFlush(
        harness.root,
        <PromptTemplateWorkspace
          api={subscribed.api}
          onBack={() => {}}
          onInsert={() => {}}
        />,
      );
      if (retryBeforeNotification) {
        await act(async () => {
          harness.container
            .querySelector<HTMLButtonElement>('[aria-label="Retry"]')!
            .click();
        });
      }
      await act(async () => subscribed.emit([SECOND_TEMPLATE]));
      await act(async () => rejectRetry(new Error("Late load failure")));
      assert.equal(
        harness.container.querySelector('[role="option"]')?.textContent?.trim(),
        SECOND_TEMPLATE.name,
      );
      assert.equal(harness.container.querySelector('[role="alert"]'), null);
      assert.equal(
        harness.container.querySelector<HTMLButtonElement>(
          '[aria-label="Edit template"]',
        )?.disabled,
        false,
      );
    } finally {
      await act(async () => harness.root.unmount());
      harness.dom.window.close();
      harness.restore();
    }
  }
});

/** 保存・削除を待つ間は編集対象と入力、遷移禁止を維持し、結果が成功でも失敗でも操作を再開できることを確認する。 */
test("Template保存・削除は処理中の対象を固定し成功・失敗後に操作を戻す", async () => {
  for (const action of ["save", "delete"] as const) {
    for (const outcome of ["success", "failure"] as const) {
      const harness = createDomHarness();
      const closeGuard: { current: (() => boolean) | null } = { current: null };
      /** 保存済みまたは削除済みの一覧で、保留していた変更要求を成功させる。 */
      let resolveMutation: (templates: PromptTemplate[]) => void = () => {};
      /** 処理中の変更要求を失敗させ、エラー時の入力保持を検証できるようにする。 */
      let rejectMutation: (error: Error) => void = () => {};
      let targetId: string | undefined;
      let savedPrompt: string | undefined;
      let confirmCalls = 0;
      harness.dom.window.confirm = () => {
        confirmCalls += 1;
        return true;
      };
      const pending = new Promise<PromptTemplate[]>((resolve, reject) => {
        resolveMutation = resolve;
        rejectMutation = reject;
      });
      const api: WithMateWindowPromptTemplateApi = {
        ...createApi([FIRST_TEMPLATE, SECOND_TEMPLATE]),
        /** 保存を開始した対象 ID と編集中の本文を記録し、保存結果はテストから後で返す。 */
        updatePromptTemplate: (input) => {
          targetId = input.id;
          savedPrompt = input.prompt;
          return pending;
        },
        /** 削除を開始した対象 ID を記録し、一覧が変わる時点をテスト側で制御する。 */
        deletePromptTemplate: (id) => {
          targetId = id;
          return pending;
        },
      };
      try {
        await renderAndFlush(
          harness.root,
          <PromptTemplateWorkspace
            api={api}
            onRegisterCloseGuard={(guard) => {
              closeGuard.current = guard;
            }}
            onBack={() => {}}
            onInsert={() => {}}
          />,
        );
        await act(async () =>
          harness.container
            .querySelector<HTMLButtonElement>('[aria-label="Edit template"]')!
            .click(),
        );
        const prompt = harness.container.querySelector<HTMLTextAreaElement>(
          '[aria-label="Prompt"]',
        )!;
        const editedPrompt = `${FIRST_TEMPLATE.prompt} (edited)`;
        await act(async () => {
          prompt.focus();
          Object.getOwnPropertyDescriptor(
            harness.dom.window.HTMLTextAreaElement.prototype,
            "value",
          )!.set!.call(prompt, editedPrompt);
          const change = new harness.dom.window.Event("propertychange", {
            bubbles: true,
          });
          Object.defineProperty(change, "propertyName", { value: "value" });
          prompt.dispatchEvent(change);
          prompt.dispatchEvent(
            new harness.dom.window.Event("input", { bubbles: true }),
          );
        });
        const actionButton = harness.container.querySelector<HTMLButtonElement>(
          `[aria-label="${action === "save" ? "Save" : "Delete"}"]`,
        )!;
        await act(async () => actionButton.click());
        assert.equal(targetId, FIRST_TEMPLATE.id);
        if (action === "save") assert.equal(savedPrompt, editedPrompt);
        assert.equal(actionButton.getAttribute("aria-busy"), "true");
        assert.equal(prompt.disabled, true);
        const back = harness.container.querySelector<HTMLButtonElement>(
          '[aria-label="Back to template selection"]',
        )!;
        const create = harness.container.querySelector<HTMLButtonElement>(
          '[aria-label="New template"]',
        )!;
        const second = Array.from(
          harness.container.querySelectorAll<HTMLButtonElement>(
            "[aria-pressed]",
          ),
        ).find((button) => button.textContent === SECOND_TEMPLATE.name)!;
        assert.equal(back.disabled, true);
        assert.equal(create.disabled, true);
        assert.equal(second.disabled, true);
        const confirmationsBeforeNavigation = confirmCalls;
        await act(async () => {
          second.click();
          back.click();
          create.click();
        });
        assert.equal(closeGuard.current?.(), false);
        assert.equal(confirmCalls, confirmationsBeforeNavigation);
        assert.equal(
          harness.container.querySelector<HTMLInputElement>(
            '[aria-label="Template name"]',
          )?.value,
          FIRST_TEMPLATE.name,
        );
        assert.equal(prompt.value, editedPrompt);

        await act(async () => {
          if (outcome === "failure")
            rejectMutation(new Error(`${action} failed`));
          else
            resolveMutation(
              action === "save"
                ? [{ ...FIRST_TEMPLATE, prompt: editedPrompt }, SECOND_TEMPLATE]
                : [SECOND_TEMPLATE],
            );
        });
        assert.equal(back.disabled, false);
        assert.equal(create.disabled, false);
        assert.equal(second.disabled, false);
        assert.equal(prompt.disabled, false);
        assert.equal(actionButton.getAttribute("aria-busy"), null);
        const expectedName =
          action === "delete" && outcome === "success"
            ? SECOND_TEMPLATE.name
            : FIRST_TEMPLATE.name;
        assert.equal(
          harness.container.querySelector<HTMLInputElement>(
            '[aria-label="Template name"]',
          )?.value,
          expectedName,
        );
        assert.equal(
          prompt.value,
          action === "delete" && outcome === "success"
            ? SECOND_TEMPLATE.prompt
            : editedPrompt,
        );
        if (outcome === "failure") {
          assert.equal(
            harness.container.querySelector('[role="alert"]')?.textContent,
            "Could not update the template. Your input has been kept.",
          );
          const details = harness.container.querySelector<HTMLButtonElement>(
            '[aria-label="Template update error details"]',
          )!;
          assert.equal(
            harness.dom.window.document.querySelector('[role="dialog"]'),
            null,
          );
          await act(async () => details.click());
          assert.equal(details.getAttribute("aria-expanded"), "true");
          const panel = harness.dom.window.document.getElementById(
            details.getAttribute("aria-controls")!,
          )!;
          assert.equal(
            panel.querySelector("p")?.textContent,
            `${action} failed`,
          );
          assert.equal(prompt.value, editedPrompt);
          assert.equal(actionButton.disabled, false);
        }
        assert.equal(closeGuard.current?.(), true);
        await act(async () => second.click());
        assert.equal(prompt.value, SECOND_TEMPLATE.prompt);
        await act(async () => back.click());
        assert.ok(harness.container.querySelector('[role="listbox"]'));
        await act(async () =>
          harness.container
            .querySelector<HTMLButtonElement>('[aria-label="Edit template"]')!
            .click(),
        );
        assert.equal(
          harness.container.querySelector<HTMLInputElement>(
            '[aria-label="Template name"]',
          )?.value,
          action === "delete" && outcome === "success"
            ? SECOND_TEMPLATE.name
            : FIRST_TEMPLATE.name,
        );
      } finally {
        await act(async () => harness.root.unmount());
        harness.dom.window.close();
        harness.restore();
      }
    }
  }
});

/** 詳細を閉じる操作、Escape、開閉ボタン、外側クリックで、開閉状態とフォーカス先がそれぞれ期待どおりになることを確認する。 */
test("Template診断popoverの閉じ方とfocus復帰は操作に対応する", async () => {
  const harness = createDomHarness();
  const outside = harness.dom.window.document.createElement("button");
  outside.textContent = "Outside action";
  harness.dom.window.document.body.append(outside);
  let backCount = 0;
  const api = {
    ...createApi([]),
    /** 一覧取得を失敗させ、診断ポップオーバーを開ける状態にする。 */
    listPromptTemplates: async () => {
      throw new Error("Storage unavailable");
    },
  };
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={api}
        onBack={() => {
          backCount += 1;
        }}
        onInsert={() => {}}
      />,
    );
    const details = harness.container.querySelector<HTMLButtonElement>(
      '[aria-label="Template load error details"]',
    )!;
    /** その時点で開いている診断ダイアログを DOM から引き直す。 */
    const dialog = () =>
      harness.dom.window.document.querySelector<HTMLElement>('[role="dialog"]');
    await act(async () => details.click());
    assert.equal(
      dialog()?.getAttribute("aria-label"),
      "Template load error details",
    );
    assert.equal(harness.dom.window.document.activeElement, dialog());
    await act(async () =>
      dialog()!
        .querySelector<HTMLButtonElement>('[aria-label="Close error details"]')!
        .click(),
    );
    assert.equal(dialog(), null);
    assert.equal(details.getAttribute("aria-expanded"), "false");
    assert.equal(harness.dom.window.document.activeElement, details);

    await act(async () => details.click());
    await act(async () =>
      dialog()!.dispatchEvent(
        new harness.dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      ),
    );
    assert.equal(dialog(), null);
    assert.equal(harness.dom.window.document.activeElement, details);
    assert.equal(backCount, 0);

    await act(async () => details.click());
    await act(async () => {
      details.focus();
      details.click();
    });
    assert.equal(dialog(), null);
    assert.equal(harness.dom.window.document.activeElement, details);

    await act(async () => details.click());
    await act(async () => {
      outside.dispatchEvent(
        new harness.dom.window.MouseEvent("pointerdown", { bubbles: true }),
      );
      outside.focus();
    });
    assert.equal(dialog(), null);
    assert.equal(harness.dom.window.document.activeElement, outside);
  } finally {
    await act(async () => harness.root.unmount());
    outside.remove();
    harness.dom.window.close();
    harness.restore();
  }
});

/** 空欄および重複名の修正案内を入力欄の説明に結び付け、入力を残し、エラー詳細を開かなくても読めることを確認する。 */
test("Templateの入力修正案内はpopoverへ隠さず入力と関連づける", async () => {
  const cases = [
    {
      field: "Template name",
      value: "",
      message: "Enter a template name.",
      apiCalls: 0,
    },
    { field: "Prompt", value: " ", message: "Enter a prompt.", apiCalls: 0 },
    {
      field: "Template name",
      value: "Duplicate",
      message: "A template with the same name already exists.",
      apiCalls: 1,
    },
  ];
  for (const entry of cases) {
    const harness = createDomHarness();
    let apiCalls = 0;
    const api = {
      ...createApi([FIRST_TEMPLATE]),
      /** クライアント側の検証を通った入力だけを数え、IPC 形式の重複名エラーを返す。 */
      updatePromptTemplate: async () => {
        apiCalls += 1;
        throw new Error(
          "Error invoking remote method: Error: A template with the same name already exists.",
        );
      },
    };
    try {
      await renderAndFlush(
        harness.root,
        <PromptTemplateWorkspace
          api={api}
          onBack={() => {}}
          onInsert={() => {}}
        />,
      );
      await act(async () =>
        harness.container
          .querySelector<HTMLButtonElement>('[aria-label="Edit template"]')!
          .click(),
      );
      const field = harness.container.querySelector<
        HTMLInputElement | HTMLTextAreaElement
      >(`[aria-label="${entry.field}"]`)!;
      await act(async () => {
        field.focus();
        const prototype =
          entry.field === "Prompt"
            ? harness.dom.window.HTMLTextAreaElement.prototype
            : harness.dom.window.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
          field,
          entry.value,
        );
        const change = new harness.dom.window.Event("propertychange", {
          bubbles: true,
        });
        Object.defineProperty(change, "propertyName", { value: "value" });
        field.dispatchEvent(change);
        field.dispatchEvent(
          new harness.dom.window.Event("input", { bubbles: true }),
        );
      });
      await act(async () =>
        harness.container
          .querySelector<HTMLButtonElement>('[aria-label="Save"]')!
          .click(),
      );
      const alert =
        harness.container.querySelector<HTMLElement>('[role="alert"]')!;
      assert.equal(alert.textContent, entry.message);
      assert.equal(alert.hidden, false);
      assert.equal(field.getAttribute("aria-describedby"), alert.id);
      assert.equal(field.value, entry.value);
      assert.equal(apiCalls, entry.apiCalls);
    } finally {
      await act(async () => harness.root.unmount());
      harness.dom.window.close();
      harness.restore();
    }
  }
});

/** テンプレートがある初期表示は一覧と Edit・Close を出し、編集欄や独立した挿入ボタンは出さない。 */
test("PromptTemplateWorkspace は初期表示を選択専用modeにする", async () => {
  const harness = createDomHarness();
  let backCount = 0;
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={createApi([FIRST_TEMPLATE])}
        onBack={() => {
          backCount += 1;
        }}
        onInsert={() => {}}
      />,
    );

    assert.match(harness.container.textContent ?? "", /Templates/);
    assert.ok(
      harness.container.querySelector('button[aria-label="Edit template"]'),
    );
    assert.ok(
      harness.container.querySelector(
        'button.surface-close-button[aria-label="Close templates"]',
      ),
    );
    assert.ok(harness.container.querySelector('[role="listbox"]'));
    assert.equal(harness.container.querySelector("input"), null);
    assert.equal(harness.container.querySelector("textarea"), null);
    assert.equal(
      Array.from(harness.container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Insert",
      ),
      false,
    );

    await act(async () => {
      harness.container
        .querySelector<HTMLButtonElement>("button.surface-close-button")
        ?.click();
    });
    assert.equal(backCount, 1);
  } finally {
    await act(async () => harness.root.unmount());
    harness.dom.window.close();
    harness.restore();
  }
});

/** 変更のない表示では外部から閉じられ、画面を取り外すと外部の閉じる判定も登録解除される。 */
test("Templateは外部close guardを登録し、clean stateでは閉じられる", async () => {
  const harness = createDomHarness();
  const closeGuard: { current: (() => boolean) | null } = { current: null };
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={createApi([FIRST_TEMPLATE])}
        onRegisterCloseGuard={(guard) => {
          closeGuard.current = guard;
        }}
        onBack={() => {}}
        onInsert={() => {}}
      />,
    );

    assert.ok(closeGuard.current);
    assert.equal(closeGuard.current!(), true);
  } finally {
    await act(async () => harness.root.unmount());
    assert.equal(closeGuard.current, null);
    harness.dom.window.close();
    harness.restore();
  }
});

/** テンプレートの名前や本文が購読で変わっても、Edit または Close にあるフォーカスを一覧へ奪い返さない。 */
test("Template更新はworkspace内のEditとCloseの既存フォーカスを奪わない", async () => {
  const harness = createDomHarness();
  const subscribedApi = createSubscribedApi([FIRST_TEMPLATE]);
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={subscribedApi.api}
        onBack={() => {}}
        onInsert={() => {}}
      />,
    );

    const editButton = harness.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit template"]',
    );
    const closeButton = harness.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close templates"]',
    );
    assert.ok(editButton);
    assert.ok(closeButton);

    editButton.focus();
    await act(async () => {
      subscribedApi.emit([
        { ...FIRST_TEMPLATE, name: "更新されたテンプレート" },
      ]);
      await Promise.resolve();
    });
    assert.equal(harness.dom.window.document.activeElement, editButton);

    closeButton.focus();
    await act(async () => {
      subscribedApi.emit([{ ...FIRST_TEMPLATE, prompt: "更新されたprompt" }]);
      await Promise.resolve();
    });
    assert.equal(harness.dom.window.document.activeElement, closeButton);
  } finally {
    await act(async () => harness.root.unmount());
    harness.dom.window.close();
    harness.restore();
  }
});

/** 選択肢で Enter を押すと、既定でフォーカスされたテンプレートの保存本文を一度渡し、呼び出し元の Chat に戻る。 */
test("Template選択は保存済みpromptを即時挿入し、呼び出し側のChat表示へ戻れる", async () => {
  const harness = createDomHarness();
  const inserted: string[] = [];
  try {
    /** テンプレートの選択または戻る操作を受ける親を再現し、選択本文と画面の切り替わりを観測できるようにする。 */
    function Harness() {
      const [isOpen, setIsOpen] = React.useState(true);
      return isOpen ? (
        <PromptTemplateWorkspace
          api={createApi([FIRST_TEMPLATE])}
          onBack={() => setIsOpen(false)}
          onInsert={(prompt) => {
            inserted.push(prompt);
            setIsOpen(false);
          }}
        />
      ) : (
        <p data-chat="true">Chat</p>
      );
    }

    await renderAndFlush(harness.root, <Harness />);
    const option =
      harness.container.querySelector<HTMLButtonElement>('[role="option"]');
    assert.ok(option);
    assert.equal(harness.dom.window.document.activeElement, option);

    await act(async () => {
      option.dispatchEvent(
        new harness.dom.window.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
        }),
      );
    });

    assert.deepEqual(inserted, [FIRST_TEMPLATE.prompt]);
    assert.ok(harness.container.querySelector('[data-chat="true"]'));
    assert.equal(
      harness.container.querySelector(".prompt-template-workspace"),
      null,
    );
  } finally {
    await act(async () => harness.root.unmount());
    harness.dom.window.close();
    harness.restore();
  }
});

/** 編集モードでは項目を選んでも挿入せず、選択モードに戻ると編集欄を閉じて一覧項目へフォーカスする。 */
test("編集modeのTemplate選択はeditorだけを切り替え、挿入導線を持たない", async () => {
  const harness = createDomHarness();
  const inserted: string[] = [];
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={createApi([FIRST_TEMPLATE])}
        onBack={() => {}}
        onInsert={(prompt) => inserted.push(prompt)}
      />,
    );

    await act(async () => {
      harness.container
        .querySelector<HTMLButtonElement>('button[aria-label="Edit template"]')
        ?.click();
    });
    assert.ok(harness.container.querySelector("input"));
    assert.ok(
      harness.container.querySelector('input[aria-label="Template name"]'),
    );
    assert.equal(harness.container.textContent?.includes("Name"), false);
    assert.ok(harness.container.querySelector('textarea[aria-label="Prompt"]'));
    assert.ok(
      Array.from(harness.container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Save Template",
      ),
    );
    assert.ok(
      Array.from(harness.container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Delete Template",
      ),
    );
    assert.equal(
      Array.from(harness.container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Insert",
      ),
      false,
    );

    await act(async () => {
      harness.container
        .querySelector<HTMLButtonElement>(".prompt-template-list-item")
        ?.click();
    });
    assert.deepEqual(inserted, []);

    await act(async () => {
      harness.container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Back to template selection"]',
        )
        ?.click();
    });
    const option =
      harness.container.querySelector<HTMLButtonElement>('[role="option"]');
    assert.ok(option);
    assert.equal(harness.dom.window.document.activeElement, option);
    assert.equal(harness.container.querySelector("textarea"), null);
  } finally {
    await act(async () => harness.root.unmount());
    harness.dom.window.close();
    harness.restore();
  }
});

/** 保存中はボタンの短い表示文言を維持し、局所スピナーと busy を表示して入力を止め、完了時に元へ戻す。 */
test("Template保存は短いCTAと局所spinnerを表示する", async () => {
  const harness = createDomHarness();
  let resolveUpdate: ((templates: PromptTemplate[]) => void) | null = null;
  const api: WithMateWindowPromptTemplateApi = {
    ...createApi([FIRST_TEMPLATE]),
    /** 保存完了をテストから解決できるようにし、保留中のボタンと入力欄を観測する。 */
    updatePromptTemplate: async () =>
      new Promise<PromptTemplate[]>((resolve) => {
        resolveUpdate = resolve;
      }),
  };
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={api}
        onBack={() => {}}
        onInsert={() => {}}
      />,
    );
    await act(async () => {
      harness.container
        .querySelector<HTMLButtonElement>('button[aria-label="Edit template"]')
        ?.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const prompt = harness.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Prompt"]',
    );
    const templateName = harness.container.querySelector<HTMLInputElement>(
      'input[aria-label="Template name"]',
    );
    assert.ok(prompt);
    assert.ok(templateName);
    await act(async () => {
      const nextPrompt = `${FIRST_TEMPLATE.prompt} (edited)`;
      const valueSetter = Object.getOwnPropertyDescriptor(
        harness.dom.window.HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      prompt.focus();
      valueSetter?.call(prompt, nextPrompt);
      const propertyChange = new harness.dom.window.Event("propertychange", {
        bubbles: true,
      });
      Object.defineProperty(propertyChange, "propertyName", { value: "value" });
      prompt.dispatchEvent(propertyChange);
      prompt.dispatchEvent(
        new harness.dom.window.InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: " (edited)",
        }),
      );
    });

    const saveButton = Array.from(
      harness.container.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => button.getAttribute("aria-label") === "Save");
    assert.ok(saveButton);
    await act(async () => {
      saveButton.click();
    });

    assert.equal(saveButton.disabled, true);
    assert.equal(saveButton.getAttribute("aria-label"), "Saving template");
    assert.equal(saveButton.textContent?.trim(), "Save Template");
    assert.equal(saveButton.getAttribute("aria-busy"), "true");
    assert.ok(
      saveButton.querySelector(".button-content-spinner[aria-hidden='true']"),
    );
    assert.equal(prompt.disabled, true);
    assert.equal(templateName.disabled, true);

    await act(async () => {
      resolveUpdate?.([
        { ...FIRST_TEMPLATE, prompt: `${FIRST_TEMPLATE.prompt} (edited)` },
      ]);
      await Promise.resolve();
    });
    assert.equal(saveButton.getAttribute("aria-busy"), null);
    assert.equal(saveButton.getAttribute("aria-label"), "Save");
    assert.equal(saveButton.textContent?.trim(), "Save Template");
    assert.equal(prompt.disabled, false);
    assert.equal(templateName.disabled, false);
  } finally {
    await act(async () => harness.root.unmount());
    harness.dom.window.close();
    harness.restore();
  }
});

/** 挿入を禁止した場合は選択項目を無効にして本文を渡さず、編集画面へは引き続き進める。 */
test("canInsert=false の選択項目は挿入せず、編集modeへの導線を維持する", async () => {
  const harness = createDomHarness();
  const inserted: string[] = [];
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={createApi([FIRST_TEMPLATE])}
        canInsert={false}
        onBack={() => {}}
        onInsert={(prompt) => inserted.push(prompt)}
      />,
    );

    const option =
      harness.container.querySelector<HTMLButtonElement>('[role="option"]');
    assert.ok(option?.disabled);
    await act(async () => option?.click());
    assert.deepEqual(inserted, []);

    await act(async () => {
      harness.container
        .querySelector<HTMLButtonElement>('button[aria-label="Edit template"]')
        ?.click();
    });
    assert.ok(harness.container.querySelector('textarea[aria-label="Prompt"]'));
  } finally {
    await act(async () => harness.root.unmount());
    harness.dom.window.close();
    harness.restore();
  }
});

/** テンプレートが空の初期表示でも、新規作成から名前と本文を入力する画面に進める。 */
test("Templateが0件でも選択modeから新規作成へ進める", async () => {
  const harness = createDomHarness();
  try {
    await renderAndFlush(
      harness.root,
      <PromptTemplateWorkspace
        api={createApi([])}
        onBack={() => {}}
        onInsert={() => {}}
      />,
    );

    const createButton = harness.container.querySelector<HTMLButtonElement>(
      'button[aria-label="New template"]',
    );
    assert.ok(createButton);
    assert.equal(harness.container.querySelector("input"), null);

    await act(async () => createButton.click());
    assert.ok(harness.container.querySelector("input"));
    assert.ok(harness.container.querySelector('textarea[aria-label="Prompt"]'));
  } finally {
    await act(async () => harness.root.unmount());
    harness.dom.window.close();
    harness.restore();
  }
});
