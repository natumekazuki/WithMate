import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";

import type { CharacterCatalogEntry } from "../../src-shared/character/character-catalog.js";
import { HomeLaunchDialog } from "../../src/home/HomeLaunchDialog.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** テスト用の active Character 一覧を生成する。 */
function createCharacters(): CharacterCatalogEntry[] {
  return [
    {
      id: "aoi",
      name: "Aoi Sakamoto",
      description: "TypeScript reviewer",
      iconFilePath: "",
      theme: { main: "#3b82f6", sub: "#93c5fd" },
      state: "active",
      createdAt: "",
      updatedAt: "",
      archivedAt: null,
    },
    {
      id: "haruka",
      name: "Haruka Minami",
      description: "Accessibility specialist",
      iconFilePath: "",
      theme: { main: "#10b981", sub: "#6ee7b7" },
      state: "active",
      createdAt: "",
      updatedAt: "",
      archivedAt: null,
    },
    {
      id: "ren",
      name: "Ren Takahashi",
      description: "Release automation",
      iconFilePath: "",
      theme: { main: "#f59e0b", sub: "#fcd34d" },
      state: "active",
      createdAt: "",
      updatedAt: "",
      archivedAt: null,
    },
  ];
}

/** 入力項目の順序、Role 2択、Character 検索ポップオーバーの操作と Escape の分離を確認する。 */
test("New Sessionは項目順・Role 2択・Character検索popoverとEscape分離を維持する", async () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div class="home-page"><div id="root"></div></div></body></html>',
    { url: "https://withmate.local/" },
  );
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
  };
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
  })) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }

  let closeCount = 0;
  const characters = createCharacters();

  /** 状態変化を実際に反映しながら HomeLaunchDialog を操作するためのテスト用ラッパー。 */
  function Harness() {
    const [open, setOpen] = useState(true);
    const [title, setTitle] = useState("");
    const [directories, setDirectories] = useState<
      Array<{ id: number; path: string }>
    >([]);
    const [providerId, setProviderId] = useState("codex");
    const [role, setRole] = useState<"standalone" | "overall-coordinator">(
      "standalone",
    );
    const [randomSelected, setRandomSelected] = useState(true);
    const [selectedCharacterId, setSelectedCharacterId] = useState<
      string | null
    >(null);
    const orchestrationAllowed = providerId === "codex";

    return (
      <HomeLaunchDialog
        open={open}
        title={title}
        sessionRole={role}
        orchestrationAllowed={orchestrationAllowed}
        sessionFolderSelected={false}
        workspacePathInput=""
        workspaceValidation="idle"
        workspaceValidationMessage=""
        additionalDirectories={directories}
        enabledLaunchProviders={[
          { id: "codex", label: "Codex" },
          { id: "opencode", label: "OpenCode" },
        ]}
        selectedLaunchProviderId={providerId}
        characterOptions={characters}
        selectedCharacterId={selectedCharacterId}
        randomCharacterSelected={randomSelected}
        charactersLoaded={true}
        characterLoadStatus="loaded"
        canStartSession={true}
        launchFeedback=""
        launchStarting={false}
        onClose={() => {
          closeCount += 1;
          setOpen(false);
        }}
        onChangeTitle={setTitle}
        onSelectRole={setRole}
        onChangeWorkspacePath={() => undefined}
        onBrowseWorkspace={() => undefined}
        onSelectSessionFolder={() => undefined}
        onAddAdditionalDirectory={() =>
          setDirectories([{ id: 0, path: "C:/sample" }])
        }
        onSelectProvider={setProviderId}
        onSelectCharacter={(characterId) => {
          setRandomSelected(false);
          setSelectedCharacterId(characterId);
        }}
        onSelectRandomCharacter={() => {
          setRandomSelected(true);
        }}
        onStartSession={() => undefined}
      />
    );
  }

  const container = dom.window.document.getElementById("root")!;
  let root: Root | null = null;
  try {
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(container);
      root.render(<Harness />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const dialog = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="New Session"]',
    )!;
    assert.ok(dialog);

    // 1. 入力項目のラベル順序と初期フォーカス
    const labels = Array.from(
      dialog.querySelectorAll<HTMLElement>(".launch-field-label"),
    ).map((el) => el.textContent?.trim());
    assert.deepEqual(labels, [
      "Session Title",
      "Workspace",
      "Additional Directories · 0",
      "Provider",
      "Role",
      "Character",
    ]);
    assert.equal(
      dom.window.document.activeElement,
      dialog.querySelector("#launch-session-title"),
    );

    // フッターは左 Cancel・右 Start
    const footerButtons = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>(".launch-footer button"),
    ).map((btn) => btn.textContent?.trim());
    assert.deepEqual(footerButtons, ["Cancel", "Start"]);

    // Workspace のヘッダー行に Browse / Session Folder が収まっている
    const workspaceHeading = dialog.querySelector(
      ".workspace-picker .launch-field-heading-has-actions",
    );
    assert.ok(workspaceHeading);
    assert.deepEqual(
      Array.from(workspaceHeading.querySelectorAll("button")).map((btn) =>
        btn.textContent?.trim(),
      ),
      ["Browse", "Session Folder"],
    );

    // 2. Role 2択ボタンのキーボード操作と Orchestration Off 状態
    const roleGroup = dialog.querySelector<HTMLElement>('[role="radiogroup"]')!;
    const [standaloneBtn, coordinatorBtn] = Array.from(
      roleGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    );
    assert.equal(standaloneBtn.textContent?.trim(), "Standalone");
    assert.equal(coordinatorBtn.textContent?.trim(), "Overall Coordinator");
    assert.equal(standaloneBtn.getAttribute("aria-checked"), "true");
    assert.equal(coordinatorBtn.disabled, false);

    standaloneBtn.focus();
    await act(async () => {
      roleGroup.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "ArrowRight",
          bubbles: true,
        }),
      );
    });
    assert.equal(coordinatorBtn.getAttribute("aria-checked"), "true");
    assert.equal(dom.window.document.activeElement, coordinatorBtn);

    // Orchestration Off の Provider へ切替えると無効化・理由表示・Standalone が Tab 到達可能
    const openCodeBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.trim() === "OpenCode")!;
    await act(async () => openCodeBtn.click());
    assert.equal(coordinatorBtn.disabled, true);
    assert.equal(
      coordinatorBtn.textContent?.trim(),
      "Overall Coordinator (Orchestration Off)",
    );
    assert.equal(coordinatorBtn.hasAttribute("title"), false);
    assert.equal(standaloneBtn.tabIndex, 0);

    // 3. Character トリガーと検索付き Popover
    const trigger = dialog.querySelector<HTMLButtonElement>(
      "#launch-character-trigger",
    )!;
    assert.equal(trigger.textContent?.trim(), "Random");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");

    await act(async () => trigger.click());
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    const search = dom.window.document.querySelector<HTMLInputElement>(
      '[aria-label="Search Characters"]',
    )!;
    assert.ok(search);
    assert.equal(search.getAttribute("placeholder"), null);
    assert.equal(dom.window.document.activeElement, search);

    // Escape は子 popover のみ閉じ、親モーダルは閉じずトリガーへフォーカスを戻す
    await act(async () => {
      search.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(
      dom.window.document.querySelector(".home-launch-character-popover"),
      null,
    );
    assert.equal(closeCount, 0);
    assert.equal(dom.window.document.activeElement, trigger);

    // 再度開いてリストをスクロールした後に検索絞り込み・クリアしても先頭へ戻る
    await act(async () => trigger.click());
    const search2 = dom.window.document.querySelector<HTMLInputElement>(
      '[aria-label="Search Characters"]',
    )!;
    const popoverList = dom.window.document.querySelector<HTMLElement>(
      '.home-launch-character-popover [role="listbox"]',
    )!;
    popoverList.scrollTop = 120;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(search2, "a");
      search2.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(popoverList.scrollTop, 0);

    // 既に activeIndex === 0 のまま再度スクロールし、クリアで先頭へ戻る
    popoverList.scrollTop = 90;
    const clearBtn = dom.window.document.querySelector<HTMLButtonElement>(
      '[aria-label="Clear Character Search"]',
    )!;
    assert.ok(clearBtn);
    await act(async () => clearBtn.click());
    assert.equal(search2.value, "");
    assert.equal(popoverList.scrollTop, 0);

    // 再度スクロールしてから haruka で絞り込み → Enter で指名選択
    popoverList.scrollTop = 100;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(search2, "haruka");
      search2.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(popoverList.scrollTop, 0);
    const filteredOptions = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '.home-launch-character-popover [role="option"]',
      ),
    );
    assert.equal(filteredOptions.length, 1);
    assert.match(filteredOptions[0].textContent ?? "", /Haruka Minami/);

    await act(async () => {
      search2.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
        }),
      );
    });
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(
      trigger.querySelector(".home-launch-character-value-text")?.textContent,
      "Haruka Minami",
    );
    assert.equal(dom.window.document.activeElement, trigger);

    // 再び開いて Random に戻せる
    await act(async () => trigger.click());
    const randomOption = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '.home-launch-character-popover [role="option"]',
      ),
    ).find((option) => option.textContent?.includes("Random"))!;
    assert.ok(randomOption);
    await act(async () => randomOption.click());
    assert.equal(trigger.textContent?.trim(), "Random");
    assert.equal(dom.window.document.activeElement, trigger);

    // 親ダイアログ自体は Escape では閉じず、Cancel で閉じる
    await act(async () => {
      trigger.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(closeCount, 0);
    const cancelBtn = Array.from(
      dialog.querySelectorAll<HTMLButtonElement>("button"),
    ).find((btn) => btn.textContent?.trim() === "Cancel")!;
    await act(async () => cancelBtn.click());
    assert.equal(closeCount, 1);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  }
});

/** 3列グリッドの端数行移動、検索欄のカーソル/IME両立、グリッド内Enter確定とEscape分離を確認する。 */
test("Character 3列グリッドは端数行へのキーボード到達と検索カーソル・IME操作を両立する", async () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div class="home-page"><div id="root"></div></div></body></html>',
    { url: "https://withmate.local/" },
  );
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
  };
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
  })) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  Object.defineProperty(dom.window, "innerWidth", {
    value: 1424,
    configurable: true,
  });
  Object.defineProperty(dom.window, "innerHeight", {
    value: 921,
    configurable: true,
  });

  // Random + 6名 = 7件（3列で 0:[0,1,2], 1:[3,4,5], 端数2:[6]）
  const sixCharacters: CharacterCatalogEntry[] = [
    ...createCharacters(),
    {
      id: "sora",
      name: "Sora Fujimoto",
      description: "Runtime debugger",
      iconFilePath: "",
      theme: { main: "#8b5cf6", sub: "#c4b5fd" },
      state: "active",
      createdAt: "",
      updatedAt: "",
      archivedAt: null,
    },
    {
      id: "yuki",
      name: "Yuki Morita",
      description: "UX writer",
      iconFilePath: "",
      theme: { main: "#ec4899", sub: "#f9a8d4" },
      state: "active",
      createdAt: "",
      updatedAt: "",
      archivedAt: null,
    },
    {
      id: "kaito",
      name: "Kaito Shimizu",
      description: "Storage analyst",
      iconFilePath: "",
      theme: { main: "#14b8a6", sub: "#5eead4" },
      state: "active",
      createdAt: "",
      updatedAt: "",
      archivedAt: null,
    },
  ];

  let closeCount = 0;

  /** 7枠（端数行あり）の Character 選択を操作するテスト用ラッパー。 */
  function GridHarness() {
    const [randomSelected, setRandomSelected] = useState(true);
    const [selectedCharacterId, setSelectedCharacterId] = useState<
      string | null
    >(null);
    return (
      <HomeLaunchDialog
        open={true}
        title="Grid Nav"
        sessionRole="standalone"
        orchestrationAllowed={true}
        sessionFolderSelected={true}
        workspacePathInput=""
        workspaceValidation="idle"
        workspaceValidationMessage=""
        enabledLaunchProviders={[{ id: "codex", label: "Codex" }]}
        selectedLaunchProviderId="codex"
        characterOptions={sixCharacters}
        selectedCharacterId={selectedCharacterId}
        randomCharacterSelected={randomSelected}
        charactersLoaded={true}
        characterLoadStatus="loaded"
        canStartSession={true}
        launchFeedback=""
        launchStarting={false}
        onClose={() => {
          closeCount += 1;
        }}
        onChangeTitle={() => undefined}
        onSelectRole={() => undefined}
        onChangeWorkspacePath={() => undefined}
        onBrowseWorkspace={() => undefined}
        onSelectSessionFolder={() => undefined}
        onSelectProvider={() => undefined}
        onSelectCharacter={(characterId) => {
          setRandomSelected(false);
          setSelectedCharacterId(characterId);
        }}
        onSelectRandomCharacter={() => {
          setRandomSelected(true);
        }}
        onStartSession={() => undefined}
      />
    );
  }

  const container = dom.window.document.getElementById("root")!;
  let root: Root | null = null;
  try {
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(container);
      root.render(<GridHarness />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const trigger = container.querySelector<HTMLButtonElement>(
      "#launch-character-trigger",
    )!;
    trigger.getBoundingClientRect = () =>
      ({
        left: 195,
        right: 1229,
        top: 585,
        bottom: 633,
        width: 1034,
        height: 48,
        x: 195,
        y: 585,
        /** 矩形オブジェクトのシリアライズ用スタブを返す。 */
        toJSON: () => ({}),
      }) as DOMRect;

    await act(async () => trigger.click());
    const popover = dom.window.document.querySelector<HTMLElement>(
      ".home-launch-character-popover",
    )!;
    assert.ok(popover);
    assert.equal(popover.style.width, "1034px");
    assert.equal(popover.style.height, "530px");
    assert.ok(popover.style.bottom, "上方向へ展開すること");

    const search = dom.window.document.querySelector<HTMLInputElement>(
      '[aria-label="Search Characters"]',
    )!;
    const options = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '.home-launch-character-popover [role="option"]',
      ),
    );
    assert.equal(options.length, 7);

    // 検索欄の左右移動はテキストカーソル用に横取りしない
    const arrowLeftInSearch = new dom.window.KeyboardEvent("keydown", {
      key: "ArrowLeft",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      search.dispatchEvent(arrowLeftInSearch);
    });
    assert.equal(arrowLeftInSearch.defaultPrevented, false);
    assert.equal(dom.window.document.activeElement, search);

    // IME 変換中の Enter / Escape はポップオーバーを閉じない
    await act(async () => {
      search.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Enter",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      search.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    assert.equal(trigger.getAttribute("aria-expanded"), "true");

    // 検索欄 → ArrowDown で 0 → ArrowRight × 2 で 2 → ArrowDown で 5 → ArrowDown で端数行の 6
    await act(async () => {
      search.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
        }),
      );
    });
    assert.equal(dom.window.document.activeElement, options[0]);
    for (const key of ["ArrowRight", "ArrowRight", "ArrowDown", "ArrowDown"]) {
      await act(async () => {
        dom.window.document.activeElement!.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", { key, bubbles: true }),
        );
      });
    }
    assert.equal(dom.window.document.activeElement, options[6]);

    // 端数行の 6 から ArrowDown → 0 へ循環、1行目 0 から ArrowUp → 検索欄へ戻る
    await act(async () => {
      options[6].dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
        }),
      );
    });
    assert.equal(dom.window.document.activeElement, options[0]);
    await act(async () => {
      options[0].dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "ArrowUp",
          bubbles: true,
        }),
      );
    });
    assert.equal(dom.window.document.activeElement, search);

    // 検索欄から ArrowUp で末尾の端数行 (6: Kaito Shimizu) に飛び、Enter で確定
    await act(async () => {
      search.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "ArrowUp",
          bubbles: true,
        }),
      );
    });
    assert.equal(dom.window.document.activeElement, options[6]);
    await act(async () => {
      options[6].dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(
      trigger.querySelector(".home-launch-character-value-text")?.textContent,
      "Kaito Shimizu",
    );
    assert.equal(dom.window.document.activeElement, trigger);

    // グリッド内フォーカスからの Escape も子ポップオーバーのみ閉じる
    await act(async () => trigger.click());
    const searchReopen = dom.window.document.querySelector<HTMLInputElement>(
      '[aria-label="Search Characters"]',
    )!;
    await act(async () => {
      searchReopen.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
        }),
      );
    });
    await act(async () => {
      dom.window.document.activeElement!.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(closeCount, 0);
    assert.equal(dom.window.document.activeElement, trigger);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    for (const [key, value] of Object.entries(previous)) {
      Object.defineProperty(globalThis, key, { value, configurable: true });
    }
  }
});
