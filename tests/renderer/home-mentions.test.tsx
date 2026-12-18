import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";

import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { HomeSessionSummary } from "../../src-shared/session/session-state.js";
import type { HomeUnreadUserMentionItem } from "../../src-shared/session/session-user-mention.js";
import { HomeHeader } from "../../src/home/HomeHeader.js";
import { HomeMentionsPanel } from "../../src/home/HomeMentionsPanel.js";
import { HomeSessionCard } from "../../src/home/HomeSessionCard.js";
import { buildHomeMentionGroups } from "../../src/home/home-mentions-projection.js";
import {
  useHomeUserMentions,
  type HomeUserMentionsApi,
  type HomeUserMentionsState,
} from "../../src/home/use-home-user-mentions.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** JSDOM 上に React Root をマウントしてテスト終了時に片付ける。 */
async function renderInDom(element: React.ReactElement) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost/",
  });
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  const previousHTMLElement = globalThis.HTMLElement;
  const previousHTMLButtonElement = globalThis.HTMLButtonElement;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
  });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    /** 再描画して状態変化を反映する。 */
    rerender: async (next: React.ReactElement) => {
      await act(async () => {
        root.render(next);
      });
    },
    /** Root とグローバル DOM 参照を後片付けする。 */
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      Object.assign(globalThis, {
        window: previousWindow,
        document: previousDocument,
        Node: previousNode,
        HTMLElement: previousHTMLElement,
        HTMLButtonElement: previousHTMLButtonElement,
      });
      dom.window.close();
    },
  };
}

const sampleMentions: HomeUnreadUserMentionItem[] = [
  {
    target: { kind: "main", sessionId: "main-1", incarnationId: "inc-1" },
    turnId: 10,
    assistantMessageSeq: 3,
    completedAt: "2026-12-15T01:00:00.000Z",
    preview: "First main answer",
    chatTitle: "Release Prep",
    characterName: "Ririko",
    characterIconPath: "",
  },
  {
    target: { kind: "main", sessionId: "main-1", incarnationId: "inc-1" },
    turnId: 11,
    assistantMessageSeq: 5,
    completedAt: "2026-12-15T01:06:00.000Z",
    preview:
      "リリースチェックリストの最終確認を反映しました。既定幅では短い1行に収めて末尾を省略記号で表示します。",
    chatTitle: "Release Prep",
    characterName: "Ririko",
    characterIconPath: "",
  },
  {
    target: {
      kind: "auxiliary",
      sessionId: "aux-1",
      incarnationId: "aux-inc-1",
      mainSessionId: "main-1",
      mainIncarnationId: "inc-1",
    },
    turnId: 20,
    assistantMessageSeq: 2,
    completedAt: "2026-12-15T01:04:00.000Z",
    preview: "Auxiliary checklist ready",
    chatTitle: "Design Notes",
    characterName: "Ena",
    characterIconPath: "",
    parentSessionTitle: "Release Prep",
    parentCharacterName: "Ririko",
    parentCharacterIconPath: "",
  },
  {
    target: {
      kind: "auxiliary",
      sessionId: "aux-2",
      incarnationId: "aux-inc-2",
      mainSessionId: "main-1",
      mainIncarnationId: "inc-1",
    },
    turnId: 21,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:02:00.000Z",
    preview: "QA checks passed",
    chatTitle: "QA Review",
    characterName: "Ririko",
    characterIconPath: "",
    parentSessionTitle: "Release Prep",
    parentCharacterName: "Ririko",
    parentCharacterIconPath: "",
  },
  {
    target: {
      kind: "auxiliary",
      sessionId: "aux-3",
      incarnationId: "aux-inc-3",
      mainSessionId: "main-2",
      mainIncarnationId: "inc-2",
    },
    turnId: 30,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:05:00.000Z",
    preview: "Schema migration verified",
    chatTitle: "Schema Check",
    characterName: "Ena",
    characterIconPath: "",
    parentSessionTitle: "API Migration Notes",
    parentCharacterName: "Ririko",
    parentCharacterIconPath: "",
  },
];

// @test-value v2
// kind = "contract"
// claim = "HomeHeaderのMentionsアイコンは未読0件でバッジを出さず1件以上で未読回答数を表示し、HomeMentionsPanelは親Mainごとに1カードと合計件数へまとめ、各Auxは既存Auxiliaryアイコンと会話名で識別し1行省略と返信単位遷移を行う"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "同じ親のMainとAuxが別カードへ分裂する、Aux単独未読で親見出しにならない、またはAuxiliary文字バッジや親名重複が残る"
// observable = "描画されたバッジDOM・親カード単位と合計件数・Auxアイコンと読み上げ名・返信単位ボタン押下"
// observation_boundary = "component-behavior"
// scope = "HomeサイドバーのMentionsバッジと親Main単位のMentionsタブ表示・操作"
// lifecycle = "permanent"
// impact = "親ごとの未読状況が一覧で把握できず、重複表示で視認性が落ちる"
// distinction = "projection単体ではバッジ表示・既存Auxiliaryアイコンと読み上げ名・親名重複削除・返信ボタン押下を検証できない"
// @end-test-value
/** サイドバーの未読数バッジ（0件非表示）と、親 Main 単位の Mentions カード・Aux アイコン識別・個別押下を検証する。 */
test("Homeサイドバーの未読数バッジとMentionsタブの親Main別個別回答一覧", async () => {
  const groups = buildHomeMentionGroups(sampleMentions);
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.map((g) => ({
      parentTitle: g.parentTitle,
      characterName: g.characterName,
      totalCount: g.totalCount,
      mainTurnIds: g.mainItems.map((item) => item.turnId),
      aux: g.auxiliaryGroups.map((aux) => [
        aux.chatTitle,
        aux.items.map((item) => item.turnId),
      ]),
    })),
    [
      {
        parentTitle: "Release Prep",
        characterName: "Ririko",
        totalCount: 4,
        mainTurnIds: [11, 10],
        aux: [
          ["Design Notes", [20]],
          ["QA Review", [21]],
        ],
      },
      {
        parentTitle: "API Migration Notes",
        characterName: "Ririko",
        totalCount: 1,
        mainTurnIds: [],
        aux: [["Schema Check", [30]]],
      },
    ],
  );
  const filteredByChecklist = buildHomeMentionGroups(
    sampleMentions,
    "checklist",
  );
  assert.equal(filteredByChecklist.length, 1);
  assert.equal(filteredByChecklist[0]!.parentTitle, "Release Prep");
  assert.equal(filteredByChecklist[0]!.totalCount, 1);
  assert.equal(
    filteredByChecklist[0]!.auxiliaryGroups[0]!.chatTitle,
    "Design Notes",
  );

  const opened: HomeUnreadUserMentionItem[] = [];
  const mentionsState: HomeUserMentionsState = {
    items: sampleMentions,
    totalCount: sampleMentions.length,
    unreadSessionIds: new Set(["main-1", "aux-1", "aux-2", "aux-3"]),
    status: "loaded",
    refreshing: false,
    readError: "",
    openError: "",
    openingKey: null,
    /** テスト用のダミー再試行。 */
    retry: () => {},
    /** 押下された未読メンションを記録する。 */
    openMention: async (item) => {
      opened.push(item);
    },
  };

  /** テスト用の空ハンドラー。 */
  const noop = async () => {};
  const view = await renderInDom(
    <div>
      <HomeHeader
        searchInputText=""
        onChangeSearchText={() => {}}
        onOpenLaunchDialog={() => {}}
        canCreateSession
        rightPaneView="mentions"
        onChangeRightPaneView={() => {}}
        unreadMentionCount={0}
        monitorWindowIcon={<span>M</span>}
        onOpenSessionMonitorWindow={() => {}}
        localPrWindowOpen={{ opening: false, error: false, open: noop }}
        onOpenSettingsWindow={() => {}}
        onRestoreSessionWindows={() => {}}
      />
      <HomeMentionsPanel searchText="" mentions={mentionsState} />
    </div>,
  );
  try {
    // 0件時はバッジなし。
    assert.equal(view.container.querySelector(".home-nav-badge"), null);
    assert.equal(
      view.container
        .querySelector('[role="tab"][aria-label="Mentions"]')
        ?.getAttribute("aria-label"),
      "Mentions",
    );

    // 5件あるとバッジ表示し、予約の未確認エラー印とも両立する。
    (
      globalThis.window as unknown as { withmate?: Record<string, unknown> }
    ).withmate = {
      /** 未確認の予約エラーが 1 件ある応答を返す。 */
      executeSessionSchedule: async () => ({
        ok: true,
        data: { total: 1, items: [] },
      }),
    };
    await view.rerender(
      <div>
        <HomeHeader
          searchInputText=""
          onChangeSearchText={() => {}}
          onOpenLaunchDialog={() => {}}
          canCreateSession
          rightPaneView="mentions"
          onChangeRightPaneView={() => {}}
          unreadMentionCount={5}
          monitorWindowIcon={<span>M</span>}
          onOpenSessionMonitorWindow={() => {}}
          localPrWindowOpen={{
            opening: false,
            error: false,
            open: noop,
          }}
          onOpenSettingsWindow={() => {}}
          onRestoreSessionWindows={() => {}}
        />
        <HomeMentionsPanel searchText="" mentions={mentionsState} />
      </div>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      view.container.querySelector(".home-nav-badge")?.textContent,
      "5",
    );
    assert.match(
      view.container
        .querySelector('[role="tab"][aria-controls="home-panel-mentions"]')
        ?.getAttribute("aria-label") ?? "",
      /Mentions \(5 unread\)/,
    );
    assert.equal(
      view.container
        .querySelector(
          '[role="tab"][aria-label="Schedules: Unconfirmed Errors"]',
        )
        ?.querySelector(".home-schedule-error-indicator")?.textContent,
      "!",
    );

    // 親 Main ごとに 2 カード、合計件数が表示され、Auxiliary 文字バッジと親名重複は出ない。
    const renderedGroups = view.container.querySelectorAll(
      ".home-mentions-group",
    );
    assert.equal(renderedGroups.length, 2);
    assert.equal(
      renderedGroups[0]!.querySelector(".home-mentions-group-title")
        ?.textContent,
      "Release Prep",
    );
    assert.equal(
      renderedGroups[0]!.querySelector(".home-mentions-group-count")
        ?.textContent,
      "4",
    );
    assert.equal(
      renderedGroups[1]!.querySelector(".home-mentions-group-title")
        ?.textContent,
      "API Migration Notes",
    );
    assert.equal(
      renderedGroups[1]!.querySelector(".home-mentions-group-count")
        ?.textContent,
      "1",
    );
    assert.equal(
      view.container.querySelector(".home-mentions-kind-badge"),
      null,
    );
    assert.equal(
      view.container.querySelector(".home-mentions-group-parent"),
      null,
    );

    // 各 Aux は既存 Auxiliary アイコン（読み上げ名あり）と会話名で識別される。
    const auxSections = view.container.querySelectorAll(
      ".home-mentions-aux-section",
    );
    assert.equal(auxSections.length, 3);
    assert.deepEqual(
      Array.from(auxSections, (section) => ({
        title: section.querySelector(".home-mentions-aux-title")?.textContent,
        iconLabel: section
          .querySelector(".home-mentions-aux-icon")
          ?.getAttribute("aria-label"),
        hasSvg: Boolean(section.querySelector(".home-mentions-aux-icon svg")),
      })),
      [
        { title: "Design Notes", iconLabel: "Auxiliary", hasSvg: true },
        { title: "QA Review", iconLabel: "Auxiliary", hasSvg: true },
        { title: "Schema Check", iconLabel: "Auxiliary", hasSvg: true },
      ],
    );

    // 個別の未読回答ボタンが 5 つ並び、クリックすると返信単位で遷移が呼ばれる（一覧からは消さない）。
    const renderedItems = view.container.querySelectorAll<HTMLButtonElement>(
      ".home-mentions-item",
    );
    assert.equal(renderedItems.length, 5);
    assert.match(renderedItems[0]!.textContent ?? "", /リリースチェックリスト/);
    assert.match(renderedItems[1]!.textContent ?? "", /First main answer/);
    assert.match(
      renderedItems[2]!.textContent ?? "",
      /Auxiliary checklist ready/,
    );
    assert.match(renderedItems[3]!.textContent ?? "", /QA checks passed/);
    assert.match(
      renderedItems[4]!.textContent ?? "",
      /Schema migration verified/,
    );

    await act(async () => {
      renderedItems[1]!.click();
      renderedItems[2]!.click();
    });
    assert.deepEqual(
      opened.map((item) => [item.target.sessionId, item.turnId]),
      [
        ["main-1", 10],
        ["aux-1", 20],
      ],
    );
    assert.equal(
      view.container.querySelectorAll(".home-mentions-item").length,
      5,
    );

    // 未改名で会話プレビューが異なる通常 Aux 2 本が同じ親にあっても、見出し・検索・読み上げ・クリック対象が揃って区別される。
    const unnamedAuxItems: HomeUnreadUserMentionItem[] = [
      {
        target: {
          kind: "auxiliary",
          sessionId: "aux-unnamed-1",
          incarnationId: "aux-unnamed-inc-1",
          mainSessionId: "main-1",
          mainIncarnationId: "inc-1",
        },
        turnId: 51,
        assistantMessageSeq: 1,
        completedAt: "2026-12-15T01:07:00.000Z",
        preview: "CI のタイムアウト箇所を切り分けました。",
        chatTitle: "CI タイムアウトのログ調査",
        characterName: "Ena",
        characterIconPath: "",
        parentSessionTitle: "Release Prep",
        parentCharacterName: "Ririko",
        parentCharacterIconPath: "",
      },
      {
        target: {
          kind: "auxiliary",
          sessionId: "aux-unnamed-2",
          incarnationId: "aux-unnamed-inc-2",
          mainSessionId: "main-1",
          mainIncarnationId: "inc-1",
        },
        turnId: 52,
        assistantMessageSeq: 1,
        completedAt: "2026-12-15T01:06:30.000Z",
        preview: "差分チェックの手順を整理しました。",
        chatTitle: "移行スクリプトの差分確認",
        characterName: "Ena",
        characterIconPath: "",
        parentSessionTitle: "Release Prep",
        parentCharacterName: "Ririko",
        parentCharacterIconPath: "",
      },
    ];
    opened.length = 0;
    await view.rerender(
      <HomeMentionsPanel
        searchText=""
        mentions={{
          ...mentionsState,
          items: unnamedAuxItems,
          totalCount: unnamedAuxItems.length,
          unreadSessionIds: new Set(["aux-unnamed-1", "aux-unnamed-2"]),
        }}
      />,
    );
    const unnamedSections = [
      ...view.container.querySelectorAll(".home-mentions-aux-section"),
    ];
    assert.deepEqual(
      unnamedSections.map((section) => ({
        title:
          section.querySelector(".home-mentions-aux-title")?.textContent ?? "",
        groupAria: section.getAttribute("aria-label") ?? "",
        buttonAria:
          section
            .querySelector<HTMLButtonElement>(".home-mentions-item")
            ?.getAttribute("aria-label") ?? "",
      })),
      [
        {
          title: "CI タイムアウトのログ調査",
          groupAria: "Auxiliary: CI タイムアウトのログ調査",
          buttonAria:
            unnamedSections[0]
              ?.querySelector<HTMLButtonElement>(".home-mentions-item")
              ?.getAttribute("aria-label") ?? "",
        },
        {
          title: "移行スクリプトの差分確認",
          groupAria: "Auxiliary: 移行スクリプトの差分確認",
          buttonAria:
            unnamedSections[1]
              ?.querySelector<HTMLButtonElement>(".home-mentions-item")
              ?.getAttribute("aria-label") ?? "",
        },
      ],
    );
    assert.match(
      unnamedSections[0]
        ?.querySelector<HTMLButtonElement>(".home-mentions-item")
        ?.getAttribute("aria-label") ?? "",
      /Auxiliary CI タイムアウトのログ調査 \(Release Prep\)/,
    );
    assert.match(
      unnamedSections[1]
        ?.querySelector<HTMLButtonElement>(".home-mentions-item")
        ?.getAttribute("aria-label") ?? "",
      /Auxiliary 移行スクリプトの差分確認 \(Release Prep\)/,
    );
    await act(async () => {
      unnamedSections[1]
        ?.querySelector<HTMLButtonElement>(".home-mentions-item")
        ?.click();
      unnamedSections[0]
        ?.querySelector<HTMLButtonElement>(".home-mentions-item")
        ?.click();
    });
    assert.deepEqual(
      opened.map((item) => [item.target.sessionId, item.turnId]),
      [
        ["aux-unnamed-2", 52],
        ["aux-unnamed-1", 51],
      ],
    );
    // 検索でも会話プレビューで片方だけに絞り込める。
    await view.rerender(
      <HomeMentionsPanel
        searchText="移行スクリプト"
        mentions={{
          ...mentionsState,
          items: unnamedAuxItems,
          totalCount: unnamedAuxItems.length,
          unreadSessionIds: new Set(["aux-unnamed-1", "aux-unnamed-2"]),
        }}
      />,
    );
    assert.deepEqual(
      [...view.container.querySelectorAll(".home-mentions-aux-title")].map(
        (el) => el.textContent,
      ),
      ["移行スクリプトの差分確認"],
    );

    // 0件時は余計な空状態テキストを出さない。
    await view.rerender(
      <HomeMentionsPanel
        searchText=""
        mentions={{
          ...mentionsState,
          items: [],
          totalCount: 0,
          unreadSessionIds: new Set(),
        }}
      />,
    );
    assert.equal(
      view.container.querySelectorAll(".home-mentions-group").length,
      0,
    );
    assert.equal(
      view.container.querySelector(".home-mentions-list")?.textContent,
      "",
    );
  } finally {
    await view.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "MonitorカードのSession名は既存要素のクラスだけでメンション強調され、普通の未読が消えても未読メンションがあれば強調を維持する"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "普通のMonitor未読が消えた時にメンション強調まで消える、または欄やマークを増やしてレイアウトを壊す"
// observable = "HomeSessionCard の既存ボタンの has-unread-result / has-unread-mention クラスと aria-label"
// observation_boundary = "component-behavior"
// scope = "Monitorカードにおける通常未読と未読メンションの独立した強調表示"
// lifecycle = "permanent"
// impact = "独立MonitorやHome Monitorで未読メンションの見落としが生じる"
// distinction = "service単体では通常未読と未読メンションのクラス共存・維持を検証できない"
// @end-test-value
/** Monitor カードで普通の未読が消えても未読メンションがあれば名前の強調が維持されることを検証する。 */
test("Monitorカードは普通の未読が消えても未読メンションがあればSession名の強調を維持する", async () => {
  const baseSession: HomeSessionSummary = {
    id: "main-1",
    taskTitle: "Release Prep",
    status: "idle",
    updatedAt: "2026-12-15T01:00:00.000Z",
    isPinned: false,
    workspaceLabel: "Session Folder",
    workspacePath: "C:\\sessions\\main-1",
    sessionKind: "default",
    accessMode: "active",
    sourceSchemaVersion: 6,
    characterId: "char-1",
    character: "Ririko",
    characterIconPath: "",
    characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    runState: "idle",
    hasUnreadResult: true,
  };
  const baseAux: AuxiliarySessionSummary = {
    id: "aux-1",
    parentSessionId: "main-1",
    runState: "idle",
    title: "Aux Notes",
    preview: "Aux Notes",
    provider: "codex",
    catalogRevision: 1,
    model: "gpt-5",
    reasoningEffort: "medium",
    approvalMode: "on-request",
    codexSandboxMode: "workspace-write",
    codexSpeed: "standard",
    codexReviewer: "user",
    customAgentName: "",
    threadId: "",
    displayAfterMessageIndex: null,
    createdAt: "aux-inc-1",
    updatedAt: "2026-12-15T01:01:00.000Z",
    hasUnreadResult: true,
  };

  const view = await renderInDom(
    <HomeSessionCard
      session={baseSession}
      mainState={{ kind: "neutral", label: "Idle" }}
      auxiliarySessions={[baseAux]}
      auxiliaryExpanded
      hasUnreadMention
      unreadMentionAuxiliaryIds={new Set(["aux-1"])}
      onToggleAuxiliary={() => {}}
      onOpenMain={() => {}}
      onOpenAuxiliary={() => {}}
      onShowContextMenu={() => {}}
    />,
  );
  try {
    /** Main の開閉ボタンを取得する。 */
    const mainBtn = () =>
      view.container.querySelector<HTMLButtonElement>(
        ".home-monitor-parent-button",
      )!;
    /** Auxiliary 行ボタンを取得する。 */
    const auxBtn = () =>
      view.container.querySelector<HTMLButtonElement>(
        ".home-monitor-auxiliary-row",
      )!;
    /** Auxiliary 開示ボタンを取得する。 */
    const disclosureBtn = () =>
      view.container.querySelector<HTMLButtonElement>(
        ".home-monitor-disclosure",
      )!;

    // 通常未読と未読メンションの両方がある状態。開閉ボタンは通常表示のままにし、Session 名だけ色を変える。
    assert.ok(mainBtn().classList.contains("has-unread-result"));
    assert.ok(mainBtn().classList.contains("has-unread-mention"));
    assert.ok(auxBtn().classList.contains("has-unread-mention"));
    assert.equal(
      disclosureBtn().classList.contains("has-unread-mention"),
      false,
    );
    assert.doesNotMatch(
      disclosureBtn().getAttribute("aria-label") ?? "",
      /Unread Mention/,
    );
    assert.match(mainBtn().getAttribute("aria-label") ?? "", /Unread Mention/);

    // 普通の Monitor 未読だけ消化しても、未読メンションによる名前の強調が維持される。
    await view.rerender(
      <HomeSessionCard
        session={{ ...baseSession, hasUnreadResult: false }}
        mainState={{ kind: "neutral", label: "Idle" }}
        auxiliarySessions={[{ ...baseAux, hasUnreadResult: false }]}
        auxiliaryExpanded
        hasUnreadMention
        unreadMentionAuxiliaryIds={new Set(["aux-1"])}
        onToggleAuxiliary={() => {}}
        onOpenMain={() => {}}
        onOpenAuxiliary={() => {}}
        onShowContextMenu={() => {}}
      />,
    );
    assert.equal(mainBtn().classList.contains("has-unread-result"), false);
    assert.ok(mainBtn().classList.contains("has-unread-mention"));
    assert.equal(auxBtn().classList.contains("has-unread-result"), false);
    assert.ok(auxBtn().classList.contains("has-unread-mention"));
    assert.equal(
      disclosureBtn().classList.contains("has-unread-mention"),
      false,
    );

    // 未読メンションも消化すると強調が外れる。
    await view.rerender(
      <HomeSessionCard
        session={{ ...baseSession, hasUnreadResult: false }}
        mainState={{ kind: "neutral", label: "Idle" }}
        auxiliarySessions={[{ ...baseAux, hasUnreadResult: false }]}
        auxiliaryExpanded
        hasUnreadMention={false}
        unreadMentionAuxiliaryIds={new Set()}
        onToggleAuxiliary={() => {}}
        onOpenMain={() => {}}
        onOpenAuxiliary={() => {}}
        onShowContextMenu={() => {}}
      />,
    );
    assert.equal(mainBtn().classList.contains("has-unread-mention"), false);
    assert.equal(auxBtn().classList.contains("has-unread-mention"), false);
    assert.equal(
      disclosureBtn().classList.contains("has-unread-mention"),
      false,
    );
  } finally {
    await view.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "useHomeUserMentionsはMonitor一覧に依存せず専用IPCから未読を購読し、遷移失敗時にエラー表示と一覧再取得を行う"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "Monitor一覧に存在しない閉じたSessionのメンションが出ない、または遷移失敗時に古い行が残りエラーが消える"
// observable = "専用IPC呼出、通知による一覧更新、遷移失敗時のopenErrorと再取得回数"
// observation_boundary = "component-behavior"
// scope = "Home Mentions専用hookの独立取得・購読・失敗回復"
// lifecycle = "permanent"
// impact = "閉じたチャットのメンション表示漏れや、削除済みメンション押下後の無反応が生じる"
// distinction = "表示コンポーネント単体では専用IPCの購読更新と失敗時再取得を検証できない"
// @end-test-value
/** 専用 hook が Monitor に依存せず専用 IPC を購読し、遷移失敗時にエラー保持と再取得を行うことを検証する。 */
test("useHomeUserMentionsは専用IPCで購読更新し遷移失敗時はエラー表示と再取得を行う", async () => {
  let currentItems = sampleMentions.slice(0, 3);
  let listCalls = 0;
  const listeners = new Set<() => void>();
  const api: HomeUserMentionsApi = {
    /** 現在の未読一覧を返す。 */
    listUnreadUserMentions: async () => {
      listCalls += 1;
      return [...currentItems];
    },
    /** 削除済み対象を押した際の遷移失敗を再現する。 */
    openUserMention: async (request) => {
      if (request.turnId === 10) {
        currentItems = currentItems.filter((item) => item.turnId !== 10);
        throw new Error("The mentioned Main Session was replaced or deleted.");
      }
    },
    /** 未読変更通知のリスナーを登録する。 */
    subscribeUserMentionsChanged: (listener) => {
      /** 引数なしで再取得を促すラッパー。 */
      function wrapped() {
        listener({});
      }
      listeners.add(wrapped);
      return () => {
        listeners.delete(wrapped);
      };
    },
  };

  /** hook の最新状態を直接パネルへ渡すテスト用ラッパー。 */
  function Harness() {
    const mentions = useHomeUserMentions(true, api);
    return (
      <div>
        <span data-testid="count">{mentions.totalCount}</span>
        <HomeMentionsPanel searchText="" mentions={mentions} />
      </div>
    );
  }

  const view = await renderInDom(<Harness />);
  try {
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(
      view.container.querySelector('[data-testid="count"]')?.textContent,
      "3",
    );
    assert.equal(listCalls, 1);

    // 既読通知が届くと Monitor とは無関係に件数が更新される。
    currentItems = currentItems.filter((item) => item.turnId !== 20);
    await act(async () => {
      for (const notify of listeners) notify();
      await Promise.resolve();
    });
    assert.equal(
      view.container.querySelector('[data-testid="count"]')?.textContent,
      "2",
    );

    // 遷移が失敗するとエラーを残しつつ一覧を再取得して整合させる。
    const buttons = view.container.querySelectorAll<HTMLButtonElement>(
      ".home-mentions-item",
    );
    assert.equal(buttons.length, 2);
    await act(async () => {
      buttons[1]!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.match(
      view.container.querySelector('[role="alert"]')?.textContent ?? "",
      /replaced or deleted/i,
    );
    assert.equal(
      view.container.querySelector('[data-testid="count"]')?.textContent,
      "1",
    );
  } finally {
    await view.cleanup();
  }
});
