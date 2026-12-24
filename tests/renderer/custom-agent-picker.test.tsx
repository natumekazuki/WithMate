import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  CustomAgentPicker,
  type SessionCustomAgentItem,
} from "../../src/chat/composer/custom-agent-picker.js";

const candidates: SessionCustomAgentItem[] = [
  {
    key: "default",
    value: null,
    primaryLabel: "Default",
    secondaryLabel: "Provider default",
    title: "Default",
    isSelected: false,
  },
  {
    key: "review",
    value: "review",
    primaryLabel: "Reviewer",
    secondaryLabel: "Review agent",
    title: "Reviewer",
    isSelected: true,
  },
  {
    key: "build",
    value: "build",
    primaryLabel: "Builder",
    secondaryLabel: "Build agent",
    title: "Builder",
    isSelected: false,
  },
];

/** 開閉状態と未完了の選択を持つpickerをJSDOMに描画し、実キーイベントとフォーカスを各ケースから観測できるようにする。 */
async function withPicker(
  run: (context: {
    document: Document;
    render: (options?: {
      items?: SessionCustomAgentItem[];
      loading?: boolean;
      disabled?: boolean;
    }) => Promise<void>;
    trigger: () => HTMLButtonElement;
    options: () => HTMLButtonElement[];
    key: (key: string, shiftKey?: boolean) => Promise<KeyboardEvent>;
    selected: (string | null)[];
  }) => Promise<void>,
) {
  const dom = new JSDOM(
    '<!doctype html><body><div id="root"></div><button id="outside">Outside</button></body>',
    { pretendToBeVisual: true },
  );
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  const values = [
    dom.window,
    dom.window.document,
    dom.window.HTMLElement,
    dom.window.Node,
    true,
  ];
  globals.forEach((key, index) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: values[index],
    }),
  );
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const root = createRoot(dom.window.document.getElementById("root")!);
  const selected: (string | null)[] = [];
  let finishSelection!: () => void;
  const pendingSelection = new Promise<void>((resolve) => {
    finishSelection = resolve;
  });
  let settings = { items: candidates, loading: false, disabled: false };
  /** 開閉をReact stateに結び付け、選択値を保存完了前から記録する。 */
  function Harness() {
    const [open, setOpen] = React.useState(false);
    return (
      <CustomAgentPicker
        {...settings}
        isOpen={open}
        label="Reviewer"
        title="Reviewer"
        onToggle={() => setOpen((value) => !value)}
        onClose={() => setOpen(false)}
        onSelect={(value) => {
          selected.push(value);
          return pendingSelection;
        }}
      />
    );
  }
  /** 候補と読込・無効設定を差し替え、同じrootで選択UIを再描画する。 */
  const render = async (options = {}) => {
    settings = { ...settings, ...options };
    await act(async () => root.render(<Harness />));
  };
  const document = dom.window.document;
  try {
    await render();
    await run({
      document,
      render,
      selected,
      /** 候補一覧を開く実ボタンを取得する。 */
      trigger: () =>
        document.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')!,
      /** 開いている候補を描画順で取得する。 */
      options: () => [
        ...document.querySelectorAll<HTMLButtonElement>('[role="option"]'),
      ],
      /** 現在フォーカス中の要素へキーイベントを送り、既定動作が抑止されたかも調べられるようにする。 */
      key: async (key, shiftKey = false) => {
        const event = new dom.window.KeyboardEvent("keydown", {
          key,
          shiftKey,
          bubbles: true,
          cancelable: true,
        });
        await act(async () => document.activeElement!.dispatchEvent(event));
        return event;
      },
    });
  } finally {
    await act(async () => {
      finishSelection();
      root.unmount();
    });
    dom.window.close();
    globals.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

/** 矢印とHome/Endではフォーカスだけが動く。明示選択は変更値・現行値・既定nullを通知し、未完了の保存を待たず入口へフォーカスを戻す。 */
test("Custom Agent navigates without selecting and returns focus on explicit selection", async () => {
  await withPicker(
    async ({ document, trigger, options, key, selected, render }) => {
      trigger().focus();
      await key("ArrowDown");
      assert.equal(document.activeElement, options()[1]);
      await key("ArrowDown");
      assert.equal(document.activeElement, options()[2]);
      await key("Home");
      assert.equal(document.activeElement, options()[0]);
      await key("End");
      assert.equal(document.activeElement, options()[2]);
      await key("ArrowUp");
      assert.equal(document.activeElement, options()[1]);
      await key("ArrowDown");
      await render({ items: candidates.map((item) => ({ ...item })) });
      assert.equal(document.activeElement, options()[2]);
      assert.deepEqual(
        options().map((option) => option.getAttribute("aria-selected")),
        ["false", "true", "false"],
      );
      assert.deepEqual(selected, []);
      for (const [index, value] of [
        [2, "build"],
        [1, "review"],
        [0, null],
      ] as const) {
        await act(async () => options()[index].click());
        assert.equal(selected.at(-1), value);
        assert.equal(document.activeElement, trigger());
      }
      assert.deepEqual(selected, ["build", "review", null]);
    },
  );
});

/** Escape・Close・Tabは選択せず閉じ、外側へのフォーカスやpointer操作で閉じた場合はその外側フォーカスを奪わない。 */
test("Custom Agent dismissal preserves the appropriate focus origin", async () => {
  await withPicker(async ({ document, trigger, key, selected }) => {
    /** 閉じ方の比較前に、入口をクリックして同じ手順で一覧を開く。 */
    const open = async () => act(async () => trigger().click());
    /** 一覧が消えたことと入口にフォーカスが戻ったことをまとめて検査する。 */
    const assertClosedAtTrigger = () => {
      assert.equal(document.querySelector('[role="listbox"]'), null);
      assert.equal(document.activeElement, trigger());
    };
    await open();
    await key("Escape");
    assertClosedAtTrigger();
    await open();
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[aria-label="Close Agent Picker"]')!
        .click(),
    );
    assertClosedAtTrigger();
    for (const shift of [false, true]) {
      await open();
      const event = await key("Tab", shift);
      assert.equal(event.defaultPrevented, false);
      assertClosedAtTrigger();
    }
    const outside = document.getElementById("outside")!;
    await open();
    await act(async () => outside.focus());
    assert.equal(document.querySelector('[role="listbox"]'), null);
    assert.equal(document.activeElement, outside);
    await open();
    await act(async () => {
      outside.dispatchEvent(
        new document.defaultView!.MouseEvent("pointerdown", { bubbles: true }),
      );
      outside.focus();
    });
    assert.equal(document.querySelector('[role="listbox"]'), null);
    assert.equal(document.activeElement, outside);
    assert.deepEqual(selected, []);
  });
});

/** 読込中は候補を出さず、完了後は選択済み候補か先頭へフォーカスする。無効な入口からは一覧が開かず値も通知されない。 */
test("Custom Agent resolves loading focus and rejects disabled opening", async () => {
  await withPicker(async ({ document, trigger, options, render, selected }) => {
    await render({ items: [], loading: true });
    await act(async () => trigger().click());
    assert.equal(
      document.querySelector('[role="listbox"]')!.getAttribute("aria-busy"),
      "true",
    );
    assert.equal(options().length, 0);
    await render({ items: candidates, loading: false });
    assert.equal(document.activeElement, options()[1]);
    await act(async () => trigger().click());
    await render({
      items: candidates.map((item) => ({ ...item, isSelected: false })),
    });
    await act(async () => trigger().click());
    assert.equal(document.activeElement, options()[0]);
    await render({ disabled: true });
    assert.equal(trigger().disabled, true);
    await act(async () => trigger().click());
    assert.equal(document.querySelector('[role="listbox"]'), null);
    assert.deepEqual(selected, []);
  });
});
