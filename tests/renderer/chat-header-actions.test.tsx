import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { SessionHeader } from "../../src/chat/shell/session-header.js";

import {
  buildLiveSessionHeaderProps,
  createMessageCollapseHeaderAction,
  createWorkspaceExplorerAction,
} from "../../src/chat/chat-header-actions.js";
/** 表示属性だけを検査するケースへ副作用のない操作コールバックを渡す。 */
const noop = () => {};

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** Pin、Rename、Deleteを実描画したメニュー項目として識別でき、Pinの押下状態も読み取れることを確認する。 */
test("SessionHeader は低頻度の管理操作を menu にまとめる", () => {
  const html = renderToStaticMarkup(
    <SessionHeader
      taskTitle="Session"
      isEditingTitle={false}
      titleDraft="Session"
      isRunning={false}
      onOpenTerminal={noop}
      onTitleDraftChange={noop}
      onTitleInputKeyDown={noop}
      onSaveTitle={noop}
      onCancelTitleEdit={noop}
      onStartTitleEdit={noop}
      onDeleteSession={noop}
      onTogglePin={noop}
    />,
  );

  assert.match(html, /<summary aria-label="Session actions"/);
  assert.match(html, /aria-haspopup="menu"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /role="menu"/);
  const pin = new JSDOM(html).window.document.querySelector(
    "button[role='menuitem'][aria-label='Pin']",
  );
  assert.equal(pin?.getAttribute("aria-pressed"), "false");
  assert.equal(pin?.textContent, "Pin");
  assert.match(html, /role="menuitem">Rename<\/button>/);
  assert.match(html, /role="menuitem">Delete<\/button>/);
});

/** トリガーの再操作、外側イベント、Escape、項目実行でメニューが閉じる。Escapeは入口へフォーカスを戻し、項目は表示に対応する操作を呼ぶ。 */
test("SessionHeader menu は外側操作、Escape、項目実行、trigger 再クリックで閉じる", async () => {
  const previousGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    PointerEvent: globalThis.PointerEvent,
  };
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div><button id="outside">Outside</button></body></html>',
    {
      pretendToBeVisual: true,
    },
  );
  const container = dom.window.document.getElementById("root") as HTMLElement;
  const root = createRoot(container);
  const actions: string[] = [];

  Object.defineProperties(globalThis, {
    window: { configurable: true, value: dom.window },
    document: { configurable: true, value: dom.window.document },
    Node: { configurable: true, value: dom.window.Node },
    HTMLElement: { configurable: true, value: dom.window.HTMLElement },
    Event: { configurable: true, value: dom.window.Event },
    MouseEvent: { configurable: true, value: dom.window.MouseEvent },
    KeyboardEvent: { configurable: true, value: dom.window.KeyboardEvent },
    PointerEvent: {
      configurable: true,
      value: dom.window.PointerEvent ?? dom.window.MouseEvent,
    },
  });

  try {
    await act(async () =>
      root.render(
        <SessionHeader
          taskTitle="Session"
          isEditingTitle={false}
          titleDraft="Session"
          isRunning={false}
          onOpenTerminal={noop}
          onTitleDraftChange={noop}
          onTitleInputKeyDown={noop}
          onSaveTitle={noop}
          onCancelTitleEdit={noop}
          onStartTitleEdit={() => actions.push("rename")}
          onDeleteSession={() => actions.push("delete")}
          onTogglePin={() => actions.push("pin")}
        />,
      ),
    );

    const details = container.querySelector<HTMLDetailsElement>(
      "details.session-header-more",
    );
    const trigger = container.querySelector<HTMLElement>(
      'summary[aria-label="Session actions"]',
    );
    assert.ok(details);
    assert.ok(trigger);

    await act(async () => trigger.click());
    assert.equal(details.open, true);
    await act(async () => trigger.click());
    assert.equal(details.open, false);

    await act(async () => trigger.click());
    await act(async () => {
      dom.window.document
        .getElementById("outside")
        ?.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
    });
    assert.equal(details.open, false);

    await act(async () => trigger.click());
    container.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    await act(async () => {
      details.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(details.open, false);
    assert.equal(dom.window.document.activeElement, trigger);

    for (const [label, action] of [
      ["Pin", "pin"],
      ["Rename", "rename"],
      ["Delete", "delete"],
    ]) {
      await act(async () => trigger.click());
      const item = [
        ...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ].find((button) => button.textContent === label);
      assert.ok(item);
      await act(async () => item.click());
      assert.equal(details.open, false);
      assert.equal(actions.at(-1), action);
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.defineProperties(globalThis, {
      window: { configurable: true, value: previousGlobals.window },
      document: { configurable: true, value: previousGlobals.document },
      Node: { configurable: true, value: previousGlobals.Node },
      HTMLElement: { configurable: true, value: previousGlobals.HTMLElement },
      Event: { configurable: true, value: previousGlobals.Event },
      MouseEvent: { configurable: true, value: previousGlobals.MouseEvent },
      KeyboardEvent: {
        configurable: true,
        value: previousGlobals.KeyboardEvent,
      },
      PointerEvent: { configurable: true, value: previousGlobals.PointerEvent },
    });
  }
});

/** アイコンだけのWorkspace Explorer操作に対象込みの名前とtitleが付き、装飾SVGがフォーカスを取らないことを確認する。 */
test("createWorkspaceExplorerAction は共通の workspace Explorer action を描画する", () => {
  const html = renderToStaticMarkup(
    createWorkspaceExplorerAction({ onOpenExplorer: noop }),
  );

  assert.match(html, /type="button"/);
  assert.match(html, /aria-label="Open Workspace In Explorer"/);
  assert.match(html, /title="Open Workspace In Explorer"/);
  assert.match(html, /<svg[^>]+aria-hidden="true"[^>]+focusable="false"/);
  assert.doesNotMatch(html, /disabled/);
});

/** Workspace Explorer操作に渡した無効状態が、ボタンのdisabled属性へ反映されることを確認する。 */
test("createWorkspaceExplorerAction は disabled state を反映する", () => {
  const html = renderToStaticMarkup(
    createWorkspaceExplorerAction({
      disabled: true,
      onOpenExplorer: noop,
    }),
  );

  assert.match(html, /disabled=""/);
});

/** 縮小・展開の状態に対応するボタン文言と支援技術向けの操作名を使い、どちらのtitleでもショートカットを案内する。 */
test("createMessageCollapseHeaderAction は既存header button語彙とshortcut名を使う", () => {
  const html = renderToStaticMarkup(
    createMessageCollapseHeaderAction({
      allMessagesCollapsed: false,
      onToggle: noop,
    }),
  );

  assert.match(html, /aria-label="Collapse all completed messages"/);
  assert.match(
    html,
    /title="Collapse all completed messages \(Ctrl\+Shift\+M\)"/,
  );
  assert.match(html, />Collapse<\/button>/);

  const expandedHtml = renderToStaticMarkup(
    createMessageCollapseHeaderAction({
      allMessagesCollapsed: true,
      onToggle: noop,
    }),
  );
  assert.match(expandedHtml, /aria-label="Expand all completed messages"/);
  assert.match(
    expandedHtml,
    /title="Expand all completed messages \(Ctrl\+Shift\+M\)"/,
  );
  assert.match(expandedHtml, />Expand<\/button>/);
});

/** Auxiliaryのliveヘッダーでは親の名前変更と削除を隠し、WorkspaceとSession Folderの操作はラベル付きで描画する。 */
test("buildLiveSessionHeaderProps は live session header の共通 action を組み立てる", () => {
  /** Session FolderのExplorer操作を描画するための代替処理で、ファイルは開かない。 */
  const onOpenSessionFilesExplorer = () => {};
  /** Session FolderのTerminal操作を描画するための代替処理で、外部プロセスは起動しない。 */
  const onOpenSessionFilesTerminal = () => {};
  /** WorkspaceのExplorer操作を描画するための代替処理で、実際のWorkspaceへはアクセスしない。 */
  const onOpenWorkspaceExplorer = () => {};
  const props = buildLiveSessionHeaderProps({
    taskTitle: "Session",
    isEditingTitle: false,
    titleDraft: "Session",
    isRunning: false,
    isAuxiliaryMode: true,
    canDeleteSession: true,
    onOpenTerminal: noop,
    onOpenSessionFilesExplorer,
    onOpenSessionFilesTerminal,
    onTitleDraftChange: noop,
    onTitleInputKeyDown: noop,
    onSaveTitle: noop,
    onCancelTitleEdit: noop,
    onStartTitleEdit: noop,
    onDeleteSession: noop,
    onOpenWorkspaceExplorer,
  });
  const workspaceHtml = renderToStaticMarkup(props.workspaceActions);
  const sessionFilesHtml = renderToStaticMarkup(props.sessionFilesActions);

  assert.equal(props.taskTitle, "Session");
  assert.equal(props.showRenameButton, false);
  assert.equal(props.showDeleteButton, false);
  assert.match(workspaceHtml, /aria-label="Open Workspace In Explorer"/);
  assert.match(
    sessionFilesHtml,
    /aria-label="Open Session Folder In Explorer"/,
  );
  assert.match(
    sessionFilesHtml,
    /aria-label="Open External Terminal In Session Folder"/,
  );
});

/** ピン留め済みの更新中は、押下状態を保ったまま操作を無効化し、spinnerと更新状態を支援技術向けに添える。 */
test("SessionHeader はpin stateとpending stateを操作ボタンへ投影する", () => {
  const html = renderToStaticMarkup(
    <SessionHeader
      taskTitle="Pinned session"
      isEditingTitle={false}
      titleDraft="Pinned session"
      isRunning={true}
      isReadOnly={true}
      isPinned={true}
      isPinPending={true}
      showRenameButton={false}
      showTerminalButton={false}
      showDeleteButton={false}
      onTogglePin={noop}
      onOpenTerminal={noop}
      onTitleDraftChange={noop}
      onTitleInputKeyDown={noop}
      onSaveTitle={noop}
      onCancelTitleEdit={noop}
      onStartTitleEdit={noop}
      onDeleteSession={noop}
    />,
  );

  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /role="menu"/);
  assert.match(html, /role="menuitem"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /aria-label="Updating pin"/);
  assert.ok(
    new JSDOM(html).window.document.querySelector(
      "button[aria-busy='true'] .button-content-spinner[aria-hidden='true']",
    ),
  );
  assert.match(html, /<span class="visually-hidden">Updating pin\.<\/span>/);
  assert.doesNotMatch(html, />Updating\.\.\.<\/button>/);
});
