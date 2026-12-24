import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import {
  captureShortcutAccelerator,
  DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
  getShortcutAccelerator,
  getShortcutHelpProjection,
  getShortcutEntry,
  getShortcutLabel,
  getShortcutTooltip,
  SHORTCUT_COMMAND_IDS,
  SHORTCUT_ENTRIES,
  ShortcutDispatcher,
  ShortcutRegistryError,
  type ShortcutAccelerator,
  type ShortcutEntry,
  updateShortcutBinding,
  validateShortcutEntries,
  validateShortcutSettings,
} from "../../src/settings/shortcut-registry.js";
import {
  isAllowedShortcutAccelerator,
  normalizeKeyboardShortcutSettings,
} from "../../src-shared/settings/keyboard-shortcut-state.js";

/** 同じ既定値を持つコマンド定義を作り、衝突やポリシーの検証に必要な部分だけ差し替える。 */
function createEntry(overrides: Partial<ShortcutEntry> = {}): ShortcutEntry {
  return {
    id: "command",
    label: "Command",
    kind: "standard",
    scope: "scope",
    accelerators: {
      windows: { key: "k", ctrlKey: true },
      linux: { key: "k", ctrlKey: true },
      macos: { key: "k", metaKey: true },
    },
    allowInEditingTarget: false,
    allowRepeat: false,
    showInHelp: true,
    customizable: false,
    assignment: "existing",
    ...overrides,
  };
}

/** ショートカットの配送先となるDOMのグローバルを設定し、復元する処理を返す。 */
function installDomGlobals(dom: JSDOM): () => void {
  const keys = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "Node",
  ] as const;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: dom.window.HTMLElement,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: dom.window.Node,
  });

  return () => {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  };
}

/** 配送と既定動作の抑止を観測できるkeydownを作る。 */
function createKeyboardEvent(
  dom: JSDOM,
  init: KeyboardEventInit,
): KeyboardEvent {
  return new dom.window.KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
}

/** 登録時のコマンド識別子、スコープの重複可否、プラットフォームごとの設定制約を検証する。 */
describe("shortcut registry validation", () => {
  /** 現在Turnへの追加入力が次Turnの送信とは別にキーを設定でき、ヘルプと衝突判定にも現れることを確認する。 */
  it("Send Input shortcutはsubmitと独立してcustomize・Help・衝突検査できる", () => {
    const id = SHORTCUT_COMMAND_IDS.composerSendInput;
    assert.equal(getShortcutLabel(id, "windows"), "Ctrl+Shift+Enter");
    assert.equal(getShortcutLabel(id, "linux"), "Ctrl+Shift+Enter");
    assert.equal(getShortcutLabel(id, "macos"), "⌘⇧Enter");
    const help = getShortcutHelpProjection("windows").find(
      (group) => group.scope === "composer",
    );
    assert.equal(
      help?.items.find((item) => item.id === id)?.label,
      "Send Input To Current Turn",
    );
    const settings = updateShortcutBinding(
      DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
      id,
      "windows",
      { key: "Enter", altKey: true },
    );
    assert.equal(getShortcutLabel(id, "windows", settings), "Alt+Enter");
    assert.equal(
      getShortcutLabel(
        SHORTCUT_COMMAND_IDS.composerSubmit,
        "windows",
        settings,
      ),
      "Ctrl+Enter",
    );
    assert.throws(
      () =>
        validateShortcutSettings(SHORTCUT_ENTRIES, {
          overrides: { [id]: { windows: { key: "Enter", ctrlKey: true } } },
        }),
      ShortcutRegistryError,
    );
    assert.deepEqual(
      normalizeKeyboardShortcutSettings({
        overrides: { [id]: { windows: { key: "Enter", ctrlKey: true } } },
      }).overrides,
      {},
    );
  });

  /** 同じComposerで送信と追加入力を使い分け、IME中・リピート・別の入力欄のキー操作を無視することを確認する。 */
  it("SendとSend Inputを独立dispatchしIME・repeat・別入力を除外する", () => {
    const dom = new JSDOM(
      '<body><textarea data-shortcut-scope="composer"></textarea><input /></body>',
    );
    const restore = installDomGlobals(dom);
    const dispatcher = new ShortcutDispatcher({
      eventTarget: dom.window,
      platform: "windows",
    });
    try {
      const calls: string[] = [];
      dispatcher.registerScope("composer");
      dispatcher.registerHandler(SHORTCUT_COMMAND_IDS.composerSubmit, () => {
        calls.push("send");
      });
      dispatcher.registerHandler(SHORTCUT_COMMAND_IDS.composerSendInput, () => {
        calls.push("input");
      });
      const composer = dom.window.document.querySelector("textarea")!;
      for (const shiftKey of [false, true]) {
        const event = createKeyboardEvent(dom, {
          key: "Enter",
          ctrlKey: true,
          shiftKey,
        });
        composer.dispatchEvent(event);
        assert.equal(event.defaultPrevented, true);
      }
      assert.deepEqual(calls, ["send", "input"]);
      for (const guard of [{ isComposing: true }, { repeat: true }]) {
        const event = createKeyboardEvent(dom, {
          key: "Enter",
          ctrlKey: true,
          shiftKey: true,
          ...guard,
        });
        composer.dispatchEvent(event);
        assert.equal(event.defaultPrevented, false);
      }
      const outside = createKeyboardEvent(dom, {
        key: "Enter",
        ctrlKey: true,
        shiftKey: true,
      });
      dom.window.document.querySelector("input")!.dispatchEvent(outside);
      assert.equal(outside.defaultPrevented, false);
      assert.deepEqual(calls, ["send", "input"]);
    } finally {
      dispatcher.dispose();
      restore();
      dom.window.close();
    }
  });

  /** 別のラベルでも同じコマンドIDで二重登録できないことを確認する。 */
  it("command IDの重複を拒否する", () => {
    assert.throws(
      () =>
        validateShortcutEntries([
          createEntry({ id: "duplicate" }),
          createEntry({ id: "duplicate", label: "Other command" }),
        ]),
      ShortcutRegistryError,
    );
  });

  /** 同じスコープにある二つのコマンドへ同じキーを割り当てられないことを確認する。 */
  it("同一scope内のaccelerator衝突を拒否する", () => {
    assert.throws(
      () =>
        validateShortcutEntries([
          createEntry({ id: "first" }),
          createEntry({ id: "second" }),
        ]),
      ShortcutRegistryError,
    );
  });

  /** 異なるスコープでも同時に操作対象になれる場合は同じキーを共有できないことを確認する。 */
  it("同時activeになり得るscope間のaccelerator衝突を拒否する", () => {
    assert.throws(
      () =>
        validateShortcutEntries([
          createEntry({ id: "first", scope: "first-scope" }),
          createEntry({ id: "second", scope: "second-scope" }),
        ]),
      ShortcutRegistryError,
    );
  });

  /** 排他のスコープがキーを共有できても、実行時に同時有効化はできないことを確認する。 */
  it("相互排他scopeの重複は許可し、同時active化で拒否する", () => {
    const entries = [
      createEntry({ id: "message-find", scope: "message-list" }),
      createEntry({ id: "preview-find", scope: "file-preview" }),
    ];
    assert.doesNotThrow(() => validateShortcutEntries(entries));

    const dom = new JSDOM("<!doctype html><body></body>");
    const restore = installDomGlobals(dom);
    try {
      const dispatcher = new ShortcutDispatcher({
        eventTarget: dom.window,
        entries,
      });
      const releaseMessageScope = dispatcher.registerScope("message-list");
      assert.throws(
        () => dispatcher.registerScope("file-preview"),
        ShortcutRegistryError,
      );
      releaseMessageScope();
      dispatcher.dispose();
    } finally {
      restore();
      dom.window.close();
    }
  });

  /** 新規の変更可能な割当はWithMateの割当ポリシーと対象環境の修飾キーに従うことを確認する。 */
  it("customizableなWithMate assignmentをplatform別のpolicyに限定する", () => {
    const valid = createEntry({
      id: "new-withmate",
      kind: "withmate",
      assignment: "new",
      bindingKind: "letter",
      accelerators: {
        windows: { key: "a", ctrlKey: true, shiftKey: true },
        linux: { key: "a", ctrlKey: true, shiftKey: true },
        macos: { key: "a", metaKey: true, shiftKey: true },
      },
    });
    assert.doesNotThrow(() => validateShortcutEntries([valid]));
    assert.doesNotThrow(() =>
      validateShortcutEntries([
        {
          ...valid,
          id: "alt-shift-withmate",
          accelerators: {
            windows: { key: "a", altKey: true, shiftKey: true },
            linux: { key: "a", altKey: true, shiftKey: true },
            macos: { key: "a", metaKey: true, altKey: true },
          },
        },
      ]),
    );

    const invalidAccelerators: ShortcutAccelerator[] = [
      { key: "a", ctrlKey: true },
      { key: "1", ctrlKey: true, shiftKey: true },
      { key: "a", ctrlKey: true, shiftKey: true, altKey: true },
    ];
    for (const accelerator of invalidAccelerators) {
      assert.throws(
        () =>
          validateShortcutEntries([
            {
              ...valid,
              id: `invalid-${accelerator.key}`,
              accelerators: {
                windows: accelerator,
                linux: valid.accelerators.linux,
                macos: valid.accelerators.macos,
              },
            },
          ]),
        ShortcutRegistryError,
      );
    }

    assert.throws(
      () =>
        validateShortcutEntries([
          {
            ...valid,
            id: "invalid-macos",
            accelerators: {
              windows: valid.accelerators.windows,
              linux: valid.accelerators.linux,
              macos: { key: "a", ctrlKey: true, shiftKey: true },
            },
          },
        ]),
      ShortcutRegistryError,
    );
  });

  /** 有効な組合せは受理し、文字入力と競合するキーや既存割当との衝突は拒否することを確認する。 */
  it("shortcut policyは文字入力を奪う組み合わせとcollisionを拒否する", () => {
    assert.equal(
      isAllowedShortcutAccelerator(
        { key: "x", ctrlKey: true, shiftKey: true },
        "windows",
        "letter",
      ),
      true,
    );
    assert.equal(
      isAllowedShortcutAccelerator(
        { key: "x", altKey: true, shiftKey: true },
        "linux",
        "letter",
      ),
      true,
    );
    assert.equal(
      isAllowedShortcutAccelerator(
        { key: "x", metaKey: true, shiftKey: true },
        "macos",
        "letter",
      ),
      true,
    );
    assert.equal(
      isAllowedShortcutAccelerator(
        { key: "x", metaKey: true, altKey: true },
        "macos",
        "letter",
      ),
      true,
    );

    for (const accelerator of [
      { key: "x" },
      { key: "x", shiftKey: true },
      { key: "x", altKey: true },
      { key: "x", ctrlKey: true, altKey: true },
    ]) {
      assert.equal(
        isAllowedShortcutAccelerator(accelerator, "windows", "letter"),
        false,
      );
    }

    assert.equal(
      isAllowedShortcutAccelerator(
        { key: "Enter", ctrlKey: true },
        "windows",
        "enter",
      ),
      true,
    );
    assert.equal(
      isAllowedShortcutAccelerator(
        { key: "Enter", altKey: true },
        "windows",
        "enter",
      ),
      true,
    );
    assert.equal(
      isAllowedShortcutAccelerator(
        { key: "Enter", metaKey: true },
        "macos",
        "enter",
      ),
      true,
    );
    assert.equal(
      isAllowedShortcutAccelerator(
        { key: "Enter", altKey: true },
        "macos",
        "enter",
      ),
      true,
    );
    assert.equal(
      isAllowedShortcutAccelerator(
        { key: "Enter", ctrlKey: true, altKey: true },
        "windows",
        "enter",
      ),
      false,
    );

    const captured = captureShortcutAccelerator({
      key: "X",
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      isComposing: false,
      repeat: false,
    });
    assert.equal(captured.kind, "accepted");
    if (captured.kind === "accepted") {
      assert.throws(
        () =>
          updateShortcutBinding(
            DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
            SHORTCUT_COMMAND_IDS.messageToggleCollapse,
            "windows",
            captured.accelerator,
          ),
        /Invalid keyboard shortcut accelerator/,
      );
    }

    assert.throws(
      () =>
        updateShortcutBinding(
          DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
          SHORTCUT_COMMAND_IDS.messageToggleCollapse,
          "windows",
          { key: "f", ctrlKey: true },
        ),
      /Invalid keyboard shortcut accelerator/,
    );
  });

  /** 有効な環境別上書きだけを残し、未知のコマンドや既定割当と衝突する保存値を除くことを確認する。 */
  it("保存済み設定の無効platform overrideを除外し、有効なoverrideを保持する", () => {
    const normalized = normalizeKeyboardShortcutSettings({
      overrides: {
        [SHORTCUT_COMMAND_IDS.messageToggleCollapse]: {
          windows: { key: "x" },
          linux: { key: "x", altKey: true, shiftKey: true },
          macos: { key: "x", metaKey: true, shiftKey: true },
        },
        [SHORTCUT_COMMAND_IDS.composerSubmit]: {
          windows: { key: "Enter", ctrlKey: true, altKey: true },
        },
        [SHORTCUT_COMMAND_IDS.messageFind]: {
          windows: { key: "g", ctrlKey: true },
        },
        "unknown.command": {
          windows: { key: "x", ctrlKey: true, shiftKey: true },
        },
      },
    });

    assert.deepEqual(normalized.overrides, {
      [SHORTCUT_COMMAND_IDS.messageToggleCollapse]: {
        linux: { key: "x", altKey: true, shiftKey: true },
        macos: { key: "x", metaKey: true, shiftKey: true },
      },
    });

    const collisionPolicy = [
      {
        id: "first",
        scope: "scope",
        accelerators: {
          windows: { key: "a", ctrlKey: true, shiftKey: true },
          linux: { key: "a", ctrlKey: true, shiftKey: true },
          macos: { key: "a", metaKey: true, shiftKey: true },
        },
        customizable: true,
        bindingKind: "letter",
      },
      {
        id: "second",
        scope: "scope",
        accelerators: {
          windows: { key: "b", ctrlKey: true, shiftKey: true },
          linux: { key: "b", ctrlKey: true, shiftKey: true },
          macos: { key: "b", metaKey: true, shiftKey: true },
        },
        customizable: true,
        bindingKind: "letter",
      },
    ] as const;
    assert.deepEqual(
      normalizeKeyboardShortcutSettings(
        {
          overrides: {
            first: {
              windows: { key: "b", ctrlKey: true, shiftKey: true },
            },
          },
        },
        collisionPolicy,
      ).overrides,
      {},
    );

    const firstEntry = createEntry({
      id: "first",
      customizable: true,
      bindingKind: "letter",
      accelerators: {
        windows: { key: "a", ctrlKey: true, shiftKey: true },
        linux: { key: "a", ctrlKey: true, shiftKey: true },
        macos: { key: "a", metaKey: true, shiftKey: true },
      },
    });
    const secondEntry = createEntry({
      id: "second",
      customizable: true,
      bindingKind: "letter",
      accelerators: {
        windows: { key: "b", ctrlKey: true, shiftKey: true },
        linux: { key: "b", ctrlKey: true, shiftKey: true },
        macos: { key: "b", metaKey: true, shiftKey: true },
      },
    });
    assert.throws(
      () =>
        validateShortcutSettings([firstEntry, secondEntry], {
          overrides: {
            first: {
              windows: { key: "b", ctrlKey: true, shiftKey: true },
            },
          },
        }),
      ShortcutRegistryError,
    );
  });
});

/** レジストリの割当と設定から、利用者に見えるキー表示とヘルプを導出する検証。 */
describe("shortcut projection", () => {
  /** 利用環境の修飾キーを選び、ヘルプに出るコマンド名とキー割当がレジストリと一致することを確認する。 */
  it("platform modifierとHelp projectionが同じregistryから生成される", () => {
    assert.equal(
      getShortcutLabel("session.composer.submit", "windows"),
      "Ctrl+Enter",
    );
    assert.equal(
      getShortcutLabel("session.composer.submit", "linux"),
      "Ctrl+Enter",
    );
    assert.equal(
      getShortcutLabel("session.composer.submit", "macos"),
      "⌘Enter",
    );

    const groups = getShortcutHelpProjection("macos");
    const sendItem = groups
      .flatMap((group) => group.items)
      .find((item) => item.id === "session.composer.submit");
    assert.deepEqual(sendItem, {
      id: "session.composer.submit",
      label: "Send Message",
      acceleratorLabel: "⌘Enter",
    });
    assert.equal(
      getShortcutEntry(SHORTCUT_COMMAND_IDS.composerSubmit).customizable,
      true,
    );

    const windowsSettings = updateShortcutBinding(
      DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
      SHORTCUT_COMMAND_IDS.composerSubmit,
      "windows",
      { key: "Enter", altKey: true },
    );
    assert.equal(
      getShortcutLabel(
        SHORTCUT_COMMAND_IDS.composerSubmit,
        "windows",
        windowsSettings,
      ),
      "Alt+Enter",
    );
    assert.equal(
      getShortcutTooltip(
        SHORTCUT_COMMAND_IDS.composerSubmit,
        "windows",
        windowsSettings,
      ),
      "Send Message (Alt+Enter)",
    );
    const windowsHelpItem = getShortcutHelpProjection(
      "windows",
      windowsSettings,
    )
      .flatMap((group) => group.items)
      .find((item) => item.id === SHORTCUT_COMMAND_IDS.composerSubmit);
    assert.equal(windowsHelpItem?.acceleratorLabel, "Alt+Enter");

    const resetSettings = updateShortcutBinding(
      windowsSettings,
      SHORTCUT_COMMAND_IDS.composerSubmit,
      "windows",
      null,
    );
    assert.equal(
      getShortcutLabel(
        SHORTCUT_COMMAND_IDS.composerSubmit,
        "windows",
        resetSettings,
      ),
      "Ctrl+Enter",
    );
  });

  /** メッセージ折りたたみの既定キーとヘルプの掲載内容が単一の定義から決まることを確認する。 */
  it("message collapse shortcut はplatform acceleratorとHelp projectionをregistryから共有する", () => {
    const entry = SHORTCUT_ENTRIES.find(
      (candidate) =>
        candidate.id === SHORTCUT_COMMAND_IDS.messageToggleCollapse,
    );
    assert.ok(entry);
    assert.deepEqual(entry.accelerators, {
      windows: { key: "m", ctrlKey: true, shiftKey: true },
      linux: { key: "m", ctrlKey: true, shiftKey: true },
      macos: { key: "m", metaKey: true, shiftKey: true },
    });
    assert.equal(entry.scope, "message-list");
    assert.equal(entry.allowInEditingTarget, true);
    assert.equal(entry.allowRepeat, false);
    assert.equal(
      getShortcutLabel(SHORTCUT_COMMAND_IDS.messageToggleCollapse, "windows"),
      "Ctrl+Shift+M",
    );
    assert.equal(
      getShortcutLabel(SHORTCUT_COMMAND_IDS.messageToggleCollapse, "macos"),
      "⌘⇧M",
    );
    const helpItem = getShortcutHelpProjection("windows")
      .flatMap((group) => group.items)
      .find((item) => item.id === SHORTCUT_COMMAND_IDS.messageToggleCollapse);
    assert.deepEqual(helpItem, {
      id: SHORTCUT_COMMAND_IDS.messageToggleCollapse,
      label: "Toggle Message Collapse",
      acceleratorLabel: "Ctrl+Shift+M",
    });
  });

  /** PreviewとSourceの切替キーを変更でき、変更後のヘルプにも同じ割当が載ることを確認する。 */
  it("Preview / Source shortcut はcustomizableなplatform acceleratorとHelp projectionを共有する", () => {
    const entry = getShortcutEntry(SHORTCUT_COMMAND_IDS.messageToggleViewMode);
    assert.deepEqual(entry.accelerators, {
      windows: { key: "k", ctrlKey: true, shiftKey: true },
      linux: { key: "k", ctrlKey: true, shiftKey: true },
      macos: { key: "k", metaKey: true, shiftKey: true },
    });
    assert.equal(entry.scope, "message-list");
    assert.equal(entry.allowInEditingTarget, false);
    assert.equal(entry.allowRepeat, false);
    assert.equal(entry.customizable, true);
    assert.equal(entry.bindingKind, "letter");
    assert.equal(getShortcutLabel(entry.id, "windows"), "Ctrl+Shift+K");
    assert.equal(getShortcutLabel(entry.id, "macos"), "⌘⇧K");

    const settings = updateShortcutBinding(
      DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
      entry.id,
      "windows",
      { key: "y", altKey: true, shiftKey: true },
    );
    assert.equal(
      getShortcutLabel(entry.id, "windows", settings),
      "Alt+Shift+Y",
    );
    assert.deepEqual(
      getShortcutHelpProjection("windows", settings)
        .flatMap((group) => group.items)
        .find((item) => item.id === entry.id),
      {
        id: entry.id,
        label: "Toggle Preview Source",
        acceleratorLabel: "Alt+Shift+Y",
      },
    );
    assert.equal(
      getShortcutLabel(
        SHORTCUT_COMMAND_IDS.composerSubmit,
        "windows",
        settings,
      ),
      "Ctrl+Enter",
    );
  });

  /** MainとAuxiliaryの切替をSession内のコマンドとして登録し、環境別の表示を確認する。 */
  it("Main / Auxiliary切り替えshortcutをSession scopeへ登録する", () => {
    const entry = getShortcutEntry(
      SHORTCUT_COMMAND_IDS.conversationToggleTarget,
    );
    assert.deepEqual(entry.accelerators, {
      windows: { key: "j", ctrlKey: true, shiftKey: true },
      linux: { key: "j", ctrlKey: true, shiftKey: true },
      macos: { key: "j", metaKey: true, shiftKey: true },
    });
    assert.equal(entry.scope, "session");
    assert.equal(entry.allowInEditingTarget, false);
    assert.equal(entry.allowRepeat, false);
    assert.equal(entry.customizable, true);
    assert.equal(entry.bindingKind, "letter");
    assert.equal(getShortcutLabel(entry.id, "windows"), "Ctrl+Shift+J");
    assert.equal(getShortcutLabel(entry.id, "macos"), "⌘⇧J");
    assert.deepEqual(
      getShortcutHelpProjection("windows")
        .flatMap((group) => group.items)
        .find((item) => item.id === entry.id),
      {
        id: entry.id,
        label: "Toggle Main Auxiliary",
        acceleratorLabel: "Ctrl+Shift+J",
      },
    );
  });

  /** MainとAuxiliaryそれぞれの末尾移動を別コマンドとして割り当て、保存・復元できることを確認する。 */
  it("MainとAuxiliaryの末尾移動キーを個別に登録・復元する", () => {
    const main = SHORTCUT_COMMAND_IDS.mainScrollToBottom;
    const auxiliary = SHORTCUT_COMMAND_IDS.auxiliaryScrollToBottom;
    for (const platform of ["windows", "linux", "macos"] as const) {
      const defaults = getShortcutHelpProjection(platform).flatMap(
        (group) => group.items,
      );
      assert.deepEqual(
        defaults.find((item) => item.id === main),
        {
          id: main,
          label: "Scroll Main To Bottom",
          acceleratorLabel: "Not Assigned",
        },
      );
      assert.deepEqual(
        defaults.find((item) => item.id === auxiliary),
        {
          id: auxiliary,
          label: "Scroll Auxiliary To Bottom",
          acceleratorLabel: "Not Assigned",
        },
      );
      assert.equal(getShortcutAccelerator(main, platform), null);
      assert.equal(getShortcutAccelerator(auxiliary, platform), null);
      const modifiers =
        platform === "macos"
          ? { metaKey: true, shiftKey: true }
          : { ctrlKey: true, shiftKey: true };
      let settings = updateShortcutBinding(
        DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
        main,
        platform,
        { key: "u", ...modifiers },
      );
      settings = updateShortcutBinding(settings, auxiliary, platform, {
        key: "i",
        ...modifiers,
      });
      settings = normalizeKeyboardShortcutSettings(
        JSON.parse(JSON.stringify(settings)),
      );
      const prefix = platform === "macos" ? "⌘⇧" : "Ctrl+Shift+";
      assert.equal(getShortcutLabel(main, platform, settings), `${prefix}U`);
      assert.equal(
        getShortcutLabel(auxiliary, platform, settings),
        `${prefix}I`,
      );
      const help = getShortcutHelpProjection(platform, settings).flatMap(
        (group) => group.items,
      );
      assert.equal(
        help.find((item) => item.id === main)?.acceleratorLabel,
        `${prefix}U`,
      );
      assert.equal(
        help.find((item) => item.id === auxiliary)?.acceleratorLabel,
        `${prefix}I`,
      );
      assert.throws(
        () =>
          updateShortcutBinding(settings, auxiliary, platform, {
            key: "u",
            ...modifiers,
          }),
        /collision/i,
      );
      settings = updateShortcutBinding(settings, main, platform, null);
      assert.equal(getShortcutLabel(main, platform, settings), "Not Assigned");
      assert.equal(
        getShortcutLabel(auxiliary, platform, settings),
        `${prefix}I`,
      );
    }
  });

  /** 末尾移動の未割当が他の既定キーを奪わず、設定変更とリセットに応じて実際の配送先が変わることを確認する。 */
  it("未割当の末尾shortcutは既存割当を保持し登録・Resetに従って配送する", () => {
    const dom = new JSDOM("<body></body>");
    const restore = installDomGlobals(dom);
    try {
      for (const platform of ["windows", "linux", "macos"] as const) {
        const modifiers =
          platform === "macos"
            ? { metaKey: true, shiftKey: true }
            : { ctrlKey: true, shiftKey: true };
        const main = SHORTCUT_COMMAND_IDS.mainScrollToBottom;
        const auxiliary = SHORTCUT_COMMAND_IDS.auxiliaryScrollToBottom;
        const collapse = SHORTCUT_COMMAND_IDS.messageToggleCollapse;
        const toggle = SHORTCUT_COMMAND_IDS.conversationToggleTarget;
        const saved = {
          overrides: {
            [collapse]: { [platform]: { key: "b", ...modifiers } },
            [toggle]: { [platform]: { key: "n", ...modifiers } },
          },
        };
        let settings = normalizeKeyboardShortcutSettings(saved);
        assert.deepEqual(settings, saved);
        const calls: string[] = [];
        const dispatcher = new ShortcutDispatcher({
          eventTarget: dom.window,
          platform,
          settings,
        });
        try {
          dispatcher.registerScope("session");
          dispatcher.registerScope("message-list");
          for (const id of [main, auxiliary, collapse, toggle]) {
            dispatcher.registerHandler(id, () => {
              calls.push(id);
            });
          }
          /** 対象環境の修飾キー付きでキーを送り、イベントが処理されたか返す。 */
          const press = (key: string) => {
            const event = createKeyboardEvent(dom, { key, ...modifiers });
            dom.window.document.body.dispatchEvent(event);
            return event.defaultPrevented;
          };
          assert.equal(press("b"), true);
          assert.equal(press("n"), true);
          assert.equal(press("u"), false);
          assert.equal(press("i"), false);
          assert.deepEqual(calls, [collapse, toggle]);
          settings = updateShortcutBinding(settings, main, platform, {
            key: "u",
            ...modifiers,
          });
          settings = updateShortcutBinding(settings, auxiliary, platform, {
            key: "i",
            ...modifiers,
          });
          dispatcher.setSettings(settings);
          assert.equal(press("u"), true);
          assert.equal(press("i"), true);
          settings = updateShortcutBinding(settings, main, platform, null);
          dispatcher.setSettings(settings);
          assert.equal(press("u"), false);
          assert.equal(press("i"), true);
          assert.equal(press("b"), true);
          assert.equal(press("n"), true);
          assert.deepEqual(calls, [
            collapse,
            toggle,
            main,
            auxiliary,
            auxiliary,
            collapse,
            toggle,
          ]);
          assert.deepEqual(
            settings.overrides[collapse],
            saved.overrides[collapse],
          );
          assert.deepEqual(settings.overrides[toggle], saved.overrides[toggle]);
        } finally {
          dispatcher.dispose();
        }
      }
    } finally {
      restore();
      dom.window.close();
    }
  });

  /** 変更したキー割当が実効ラベルとヘルプのどちらにも反映されることを確認する。 */
  it("ユーザー設定のoverrideを実効labelとHelp projectionへ反映する", () => {
    const settings = updateShortcutBinding(
      DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
      SHORTCUT_COMMAND_IDS.messageToggleCollapse,
      "windows",
      { key: "x", ctrlKey: true, shiftKey: true },
    );

    assert.equal(
      getShortcutLabel(
        SHORTCUT_COMMAND_IDS.messageToggleCollapse,
        "windows",
        settings,
      ),
      "Ctrl+Shift+X",
    );
    assert.equal(
      getShortcutLabel(SHORTCUT_COMMAND_IDS.messageFind, "windows", {
        overrides: {
          [SHORTCUT_COMMAND_IDS.messageFind]: {
            windows: { key: "g", ctrlKey: true },
          },
        },
      }),
      "Ctrl+F",
    );
    const helpItem = getShortcutHelpProjection("windows", settings)
      .flatMap((group) => group.items)
      .find((item) => item.id === SHORTCUT_COMMAND_IDS.messageToggleCollapse);
    assert.equal(helpItem?.acceleratorLabel, "Ctrl+Shift+X");

    assert.throws(
      () =>
        updateShortcutBinding(
          settings,
          SHORTCUT_COMMAND_IDS.messageToggleCollapse,
          "windows",
          { key: "Enter", ctrlKey: true },
        ),
      /Invalid keyboard shortcut accelerator/,
    );
    assert.throws(
      () =>
        updateShortcutBinding(
          settings,
          SHORTCUT_COMMAND_IDS.messageFind,
          "windows",
          { key: "g", ctrlKey: true },
        ),
      ShortcutRegistryError,
    );
  });

  /** キーの登録操作が修飾キー単体・変換中・押し続け・AltGraphの状態を割当として記録しないことを確認する。 */
  it("登録入力は修飾キー単独、IME、repeat、AltGraphを拒否する", () => {
    const baseEvent = {
      key: "M",
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
      altKey: false,
      isComposing: false,
      repeat: false,
      /** 通常の登録操作ではAltGraphなど特殊な修飾状態がないものとする。 */
      getModifierState: () => false,
    };
    assert.deepEqual(captureShortcutAccelerator(baseEvent), {
      kind: "accepted",
      accelerator: { key: "m", ctrlKey: true, shiftKey: true },
    });
    assert.equal(
      captureShortcutAccelerator({ ...baseEvent, key: "Shift" }).kind,
      "rejected",
    );
    assert.equal(
      captureShortcutAccelerator({ ...baseEvent, isComposing: true }).kind,
      "rejected",
    );
    assert.equal(
      captureShortcutAccelerator({ ...baseEvent, repeat: true }).kind,
      "rejected",
    );
    assert.equal(
      captureShortcutAccelerator({ ...baseEvent, altKey: true }).kind,
      "rejected",
    );
    assert.equal(
      captureShortcutAccelerator({
        ...baseEvent,
        key: "Dead",
        ctrlKey: false,
        shiftKey: false,
      }).kind,
      "rejected",
    );
    assert.equal(
      captureShortcutAccelerator({
        ...baseEvent,
        key: "Process",
        ctrlKey: false,
        shiftKey: false,
      }).kind,
      "rejected",
    );
    assert.equal(
      captureShortcutAccelerator({
        ...baseEvent,
        key: "",
        ctrlKey: false,
        shiftKey: false,
      }).kind,
      "rejected",
    );
  });
});

/** フォーカスされた領域と入力イベントの状態に応じ、実行時にコマンドを選ぶ処理を検証する。 */
describe("shortcut dispatcher", () => {
  /** PromptとTerminalのどちらにも切替キーが届き、利用者の割当を使いつつ変換・リピート中は動かないことを確認する。 */
  it("Prompt/Terminal切替は両入力scopeとcustom bindingに対応する", () => {
    const dom = new JSDOM(
      '<body><section data-shortcut-scope="terminal"><textarea></textarea></section><textarea data-shortcut-scope="composer"></textarea></body>',
    );
    const restore = installDomGlobals(dom);
    try {
      for (const platform of ["windows", "macos"] as const) {
        const dispatcher = new ShortcutDispatcher({
          eventTarget: dom.window,
          platform,
        });
        let calls = 0;
        dispatcher.registerScope("session");
        dispatcher.registerHandler(
          SHORTCUT_COMMAND_IDS.actionDockToggleMode,
          () => {
            calls += 1;
          },
        );
        const modifiers =
          platform === "macos"
            ? { metaKey: true, shiftKey: true }
            : { ctrlKey: true, shiftKey: true };
        try {
          for (const input of dom.window.document.querySelectorAll(
            "textarea",
          )) {
            const event = createKeyboardEvent(dom, { key: "t", ...modifiers });
            input.dispatchEvent(event);
            assert.equal(event.defaultPrevented, true);
          }
          assert.equal(calls, 2);
          const terminal = dom.window.document.querySelector("textarea")!;
          for (const guard of [{ isComposing: true }, { repeat: true }]) {
            const event = createKeyboardEvent(dom, {
              key: "t",
              ...modifiers,
              ...guard,
            });
            terminal.dispatchEvent(event);
            assert.equal(event.defaultPrevented, false);
          }
          assert.equal(calls, 2);
          const settings = updateShortcutBinding(
            DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
            SHORTCUT_COMMAND_IDS.actionDockToggleMode,
            platform,
            { key: "x", ...modifiers },
          );
          dispatcher.setSettings(settings);
          const old = createKeyboardEvent(dom, { key: "t", ...modifiers });
          terminal.dispatchEvent(old);
          assert.equal(old.defaultPrevented, false);
          const custom = createKeyboardEvent(dom, { key: "x", ...modifiers });
          terminal.dispatchEvent(custom);
          assert.equal(custom.defaultPrevented, true);
          assert.equal(calls, 3);
          assert.match(
            getShortcutLabel(
              SHORTCUT_COMMAND_IDS.actionDockToggleMode,
              platform,
              settings,
            ),
            /X$/,
          );
        } finally {
          dispatcher.dispose();
        }
      }
    } finally {
      restore();
      dom.window.close();
    }
  });

  /** Terminalへの入力は通常の会話操作を起動しないことを確認する。 */
  it("terminal scopeの入力を会話shortcutへ渡さない", () => {
    const dom = new JSDOM(
      '<!doctype html><body><section data-shortcut-scope="terminal"><textarea></textarea></section><input></body>',
    );
    const restore = installDomGlobals(dom);
    const terminalInput = dom.window.document.querySelector("textarea")!;
    const chatInput = dom.window.document.querySelector("input")!;
    const entry = createEntry({
      allowInEditingTarget: true,
      accelerators: {
        windows: { key: "Escape" },
        linux: { key: "Escape" },
        macos: { key: "Escape" },
      },
    });
    const dispatcher = new ShortcutDispatcher({
      eventTarget: dom.window,
      entries: [entry],
    });
    let calls = 0;
    try {
      dispatcher.registerScope(entry.scope);
      dispatcher.registerHandler(entry.id, () => {
        calls += 1;
      });
      const terminalEvent = createKeyboardEvent(dom, { key: "Escape" });
      terminalInput.dispatchEvent(terminalEvent);
      assert.equal(calls, 0);
      assert.equal(terminalEvent.defaultPrevented, false);
      const chatEvent = createKeyboardEvent(dom, { key: "Escape" });
      chatInput.dispatchEvent(chatEvent);
      assert.equal(calls, 1);
      assert.equal(chatEvent.defaultPrevented, true);
    } finally {
      dispatcher.dispose();
      restore();
      dom.window.close();
    }
  });

  /** 有効スコープと編集欄を照合し、入力中の特殊キーや他のハンドラーが処理済みの操作を除外することを確認する。 */
  it("active scope、editing target、repeat、IME、dead key、AltGraph、defaultPreventedを判定する", () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const restore = installDomGlobals(dom);
    try {
      const entry = createEntry({ id: "command", scope: "scope" });
      const dispatcher = new ShortcutDispatcher({
        eventTarget: dom.window,
        platform: "windows",
        entries: [entry],
      });
      let calls = 0;
      dispatcher.registerHandler(entry.id, () => {
        calls += 1;
        return true;
      });

      const body = dom.window.document.body;
      const textarea = dom.window.document.createElement("textarea");
      body.append(textarea);

      const inactiveEvent = createKeyboardEvent(dom, {
        key: "k",
        ctrlKey: true,
      });
      body.dispatchEvent(inactiveEvent);
      assert.equal(calls, 0);
      assert.equal(inactiveEvent.defaultPrevented, false);

      const releaseScope = dispatcher.registerScope("scope");
      const handledEvent = createKeyboardEvent(dom, {
        key: "K",
        ctrlKey: true,
      });
      body.dispatchEvent(handledEvent);
      assert.equal(calls, 1);
      assert.equal(handledEvent.defaultPrevented, true);

      const alreadyPreventedEvent = createKeyboardEvent(dom, {
        key: "k",
        ctrlKey: true,
      });
      alreadyPreventedEvent.preventDefault();
      body.dispatchEvent(alreadyPreventedEvent);
      assert.equal(calls, 1);

      for (const init of [
        { key: "k", ctrlKey: true, repeat: true },
        { key: "k", ctrlKey: true, isComposing: true },
        { key: "Dead", ctrlKey: true },
        { key: "k", ctrlKey: true, altKey: true },
      ]) {
        const event = createKeyboardEvent(dom, init);
        body.dispatchEvent(event);
        assert.equal(event.defaultPrevented, false);
      }
      assert.equal(calls, 1);

      const editingEvent = createKeyboardEvent(dom, {
        key: "k",
        ctrlKey: true,
      });
      textarea.dispatchEvent(editingEvent);
      assert.equal(calls, 1);
      assert.equal(editingEvent.defaultPrevented, false);

      releaseScope();
      dispatcher.dispose();
    } finally {
      restore();
      dom.window.close();
    }
  });

  /** Composerでだけ送信操作を扱い、同じキーでもほかの編集欄の入力は送信しないことを確認する。 */
  it("editingTargetScopeでcomposer以外の入力への送信を拒否する", () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const restore = installDomGlobals(dom);
    try {
      const entry = createEntry({
        id: "composer-submit",
        scope: "composer",
        accelerators: {
          windows: { key: "Enter", ctrlKey: true },
          linux: { key: "Enter", ctrlKey: true },
          macos: { key: "Enter", metaKey: true },
        },
        allowInEditingTarget: true,
        editingTargetScope: "composer",
      });
      const dispatcher = new ShortcutDispatcher({
        eventTarget: dom.window,
        platform: "windows",
        entries: [entry],
      });
      let calls = 0;
      dispatcher.registerHandler(entry.id, () => {
        calls += 1;
        return true;
      });
      const releaseScope = dispatcher.registerScope("composer");

      const outsideInput = dom.window.document.createElement("input");
      const composer = dom.window.document.createElement("textarea");
      composer.dataset.shortcutScope = "composer";
      dom.window.document.body.append(outsideInput, composer);

      const outsideEvent = createKeyboardEvent(dom, {
        key: "Enter",
        ctrlKey: true,
      });
      outsideInput.dispatchEvent(outsideEvent);
      assert.equal(calls, 0);
      assert.equal(outsideEvent.defaultPrevented, false);

      const composerEvent = createKeyboardEvent(dom, {
        key: "Enter",
        ctrlKey: true,
      });
      composer.dispatchEvent(composerEvent);
      assert.equal(calls, 1);
      assert.equal(composerEvent.defaultPrevented, true);

      releaseScope();
      dispatcher.dispose();
    } finally {
      restore();
      dom.window.close();
    }
  });

  /** Composerで利用者が設定した送信キーを処理し、上書きされた既定キーを送信に使わないことを確認する。 */
  it("Send messageの有効なoverrideをdispatcherへ反映する", () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const restore = installDomGlobals(dom);
    try {
      const entry = getShortcutEntry(SHORTCUT_COMMAND_IDS.composerSubmit);
      const settings = updateShortcutBinding(
        DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
        entry.id,
        "windows",
        { key: "Enter", altKey: true },
      );
      const dispatcher = new ShortcutDispatcher({
        eventTarget: dom.window,
        platform: "windows",
        settings,
      });
      let calls = 0;
      dispatcher.registerHandler(entry.id, () => {
        calls += 1;
        return true;
      });
      const releaseScope = dispatcher.registerScope(entry.scope);
      const composer = dom.window.document.createElement("textarea");
      composer.dataset.shortcutScope = "composer";
      dom.window.document.body.append(composer);

      const defaultEvent = createKeyboardEvent(dom, {
        key: "Enter",
        ctrlKey: true,
      });
      composer.dispatchEvent(defaultEvent);
      assert.equal(calls, 0);
      assert.equal(defaultEvent.defaultPrevented, false);

      const overrideEvent = createKeyboardEvent(dom, {
        key: "Enter",
        altKey: true,
      });
      composer.dispatchEvent(overrideEvent);
      assert.equal(calls, 1);
      assert.equal(overrideEvent.defaultPrevented, true);

      releaseScope();
      dispatcher.dispose();
    } finally {
      restore();
      dom.window.close();
    }
  });

  /** フォーカスがComposerにあっても表示中のメッセージ一覧へ折りたたみコマンドを届けることを確認する。 */
  it("message collapse shortcut はcomposerへfocus中もmessage-list scopeで発火する", () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const restore = installDomGlobals(dom);
    try {
      const entry = getShortcutEntry(
        SHORTCUT_COMMAND_IDS.messageToggleCollapse,
      );
      const dispatcher = new ShortcutDispatcher({
        eventTarget: dom.window,
        platform: "windows",
        entries: [entry],
      });
      let calls = 0;
      dispatcher.registerHandler(entry.id, () => {
        calls += 1;
        return true;
      });
      const releaseScope = dispatcher.registerScope("message-list");
      const textarea = dom.window.document.createElement("textarea");
      dom.window.document.body.append(textarea);
      textarea.focus();

      const event = createKeyboardEvent(dom, {
        key: "M",
        ctrlKey: true,
        shiftKey: true,
      });
      textarea.dispatchEvent(event);
      assert.equal(calls, 1);
      assert.equal(event.defaultPrevented, true);

      releaseScope();
      dispatcher.dispose();
    } finally {
      restore();
      dom.window.close();
    }
  });

  /** 永続化した上書きが実際の配送先を決め、元の既定キーでは同じコマンドを起動しないことを確認する。 */
  it("dispatcherは保存済みoverrideを使い、既定キーでは発火しない", () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const restore = installDomGlobals(dom);
    try {
      const entry = getShortcutEntry(
        SHORTCUT_COMMAND_IDS.messageToggleCollapse,
      );
      const settings = updateShortcutBinding(
        DEFAULT_KEYBOARD_SHORTCUT_SETTINGS,
        entry.id,
        "windows",
        { key: "x", ctrlKey: true, shiftKey: true },
      );
      const dispatcher = new ShortcutDispatcher({
        eventTarget: dom.window,
        platform: "windows",
        settings,
      });
      let calls = 0;
      dispatcher.registerHandler(entry.id, () => {
        calls += 1;
        return true;
      });
      const releaseScope = dispatcher.registerScope(entry.scope);

      const defaultEvent = createKeyboardEvent(dom, {
        key: "m",
        ctrlKey: true,
        shiftKey: true,
      });
      dom.window.document.body.dispatchEvent(defaultEvent);
      assert.equal(calls, 0);
      assert.equal(defaultEvent.defaultPrevented, false);

      const overrideEvent = createKeyboardEvent(dom, {
        key: "x",
        ctrlKey: true,
        shiftKey: true,
      });
      dom.window.document.body.dispatchEvent(overrideEvent);
      assert.equal(calls, 1);
      assert.equal(overrideEvent.defaultPrevented, true);

      releaseScope();
      dispatcher.dispose();
    } finally {
      restore();
      dom.window.close();
    }
  });

  /** 衝突する保存済み割当があっても配送処理を初期化でき、既定キーに戻ることを確認する。 */
  it("collisionする保存値でdispatcher初期化を失敗させず、既定値へfallbackする", () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const restore = installDomGlobals(dom);
    try {
      const first = createEntry({
        id: "first",
        customizable: true,
        bindingKind: "letter",
        accelerators: {
          windows: { key: "a", ctrlKey: true, shiftKey: true },
          linux: { key: "a", ctrlKey: true, shiftKey: true },
          macos: { key: "a", metaKey: true, shiftKey: true },
        },
      });
      const second = createEntry({
        id: "second",
        customizable: true,
        bindingKind: "letter",
        accelerators: {
          windows: { key: "b", ctrlKey: true, shiftKey: true },
          linux: { key: "b", ctrlKey: true, shiftKey: true },
          macos: { key: "b", metaKey: true, shiftKey: true },
        },
      });

      const dispatcher = new ShortcutDispatcher({
        eventTarget: dom.window,
        platform: "windows",
        entries: [first, second],
        settings: {
          overrides: {
            first: {
              windows: { key: "b", ctrlKey: true, shiftKey: true },
            },
          },
        },
      });
      let calls = 0;
      dispatcher.registerHandler(first.id, () => {
        calls += 1;
        return true;
      });
      const releaseScope = dispatcher.registerScope(first.scope);
      const event = createKeyboardEvent(dom, {
        key: "a",
        ctrlKey: true,
        shiftKey: true,
      });
      dom.window.document.body.dispatchEvent(event);
      assert.equal(calls, 1);
      assert.equal(event.defaultPrevented, true);

      releaseScope();
      dispatcher.dispose();
    } finally {
      restore();
      dom.window.close();
    }
  });

  /** ハンドラーが未処理を返した場合に、ブラウザーの既定動作を抑止しないことを確認する。 */
  it("handlerがfalseを返した場合はpreventDefaultしない", () => {
    const dom = new JSDOM("<!doctype html><body></body>");
    const restore = installDomGlobals(dom);
    try {
      const entry = createEntry({ id: "not-handled" });
      const dispatcher = new ShortcutDispatcher({
        eventTarget: dom.window,
        entries: [entry],
      });
      dispatcher.registerHandler(entry.id, () => false);
      const releaseScope = dispatcher.registerScope(entry.scope);

      const event = createKeyboardEvent(dom, { key: "k", ctrlKey: true });
      dom.window.document.body.dispatchEvent(event);
      assert.equal(event.defaultPrevented, false);

      releaseScope();
      dispatcher.dispose();
    } finally {
      restore();
      dom.window.close();
    }
  });
});
