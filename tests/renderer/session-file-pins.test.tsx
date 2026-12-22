import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  SessionDirectoryEntry,
  SessionFilePin,
} from "../../src-shared/file-explorer/file-explorer-contract.js";
import type { SessionFileExplorerPane } from "../../src/file-explorer/SessionFileExplorerPane.js";

/** 本番のFilesペインと同じprops型をテストハーネスで使う。 */
type PaneProps = Parameters<typeof SessionFileExplorerPane>[0];
/** 再描画時の表示可否・更新世代とアクティブタブを指定する。 */
type RefreshOptions = Pick<PaneProps, "visible" | "refreshRevision"> & {
  activeTab?: PaneProps["activeTab"];
};
/** 固定Workspace内の対象を、有効な保存済みPinとして組み立てる。 */
const pin = (
  relativePath: string,
  kind: "file" | "directory" = "file",
): SessionFilePin => ({
  rootKind: "workspace",
  rootPath: "C:\\workspace",
  rootId: "workspace",
  rootLabel: "Workspace",
  relativePath,
  kind,
  unavailableReason: null,
});
/** 相対パス末尾を表示名に使う、ファイルまたはフォルダーの一覧項目を作る。 */
const entry = (
  relativePath: string,
  kind: "file" | "directory" = "file",
): SessionDirectoryEntry => ({
  name: relativePath.split("/").at(-1)!,
  relativePath,
  kind,
  byteLength: 1,
  modifiedAt: null,
});

/** Filesペインを模擬寸法・指定APIのJSDOMに描画し、ツリー操作と仮想スクロールを観測できるようにする。 */
async function withPane(
  api: NonNullable<PaneProps["api"]>,
  run: (harness: {
    document: Document;
    /** Sessionとルートの世代、更新条件を指定して同じペインを再描画する。 */
    render(
      sessionId: string,
      rootsRevision?: string,
      options?: RefreshOptions,
    ): Promise<void>;
    /** 表示ラベルや支援技術向けの名前からボタンを探し、Reactの更新を伴うクリックを送る。 */
    click(label: string): Promise<void>;
    /** 非同期で反映されるDOM条件を期限付きで待つ。 */
    until(condition: () => boolean): Promise<void>;
    opened: string[];
  }) => Promise<void>,
  initialOptions: RefreshOptions = {},
) {
  const dom = new JSDOM("<html><body><div id='root'></div></body></html>", {
    pretendToBeVisual: true,
  });
  Object.defineProperty(dom.window, "ResizeObserver", {
    value: class {
      /** 固定寸法で描画するため実際のリサイズ監視は行わない。 */
      observe() {}
      /** 固定寸法の要素に対し、解除すべき個別監視はない。 */
      unobserve() {}
      /** テスト用observerの破棄時に解放するネイティブ監視はない。 */
      disconnect() {}
    },
  });
  const replacements = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = new Map(
    Object.keys(replacements).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(replacements))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    const height = this.classList.contains("session-file-explorer-body")
      ? 480
      : this.querySelector(".session-file-pinned-row")
        ? 58
        : 31;
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 320,
      bottom: height,
      width: 320,
      height,
      /** 測定値はサイズ計算だけに使い、シリアライズには値を持たせない。 */ toJSON:
        () => ({}),
    };
  };
  for (const field of ["clientHeight", "offsetHeight"])
    Object.defineProperty(dom.window.HTMLElement.prototype, field, {
      configurable: true,
      /** 高さ計算で一覧のビューポートと各項目の固定寸法を区別する。 */ get() {
        return this.getBoundingClientRect().height;
      },
    });
  for (const field of ["clientWidth", "offsetWidth"])
    Object.defineProperty(dom.window.HTMLElement.prototype, field, {
      configurable: true,
      /** 横寸法を一定にして縦方向の仮想化を検査する。 */ get() {
        return 320;
      },
    });
  Object.defineProperty(dom.window.HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    /** 仮想ツリーのコンテンツ高がビューポートを超える場合にスクロール可能な高さを返す。 */ get() {
      return Math.max(
        this.clientHeight,
        Number.parseFloat(
          this.querySelector(".session-file-tree-virtual")?.style.height ?? "0",
        ),
      );
    },
  });
  dom.window.HTMLElement.prototype.scrollTo = function (
    options?: ScrollToOptions | number,
  ) {
    if (typeof options === "object") this.scrollTop = options.top ?? 0;
    this.dispatchEvent(new dom.window.Event("scroll"));
  };
  const { SessionFileExplorerPane: Pane } =
    await import("../../src/file-explorer/SessionFileExplorerPane.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const opened: string[] = [];
  /** 同じrootに指定Sessionと更新条件を反映し、開いた対象をパスで記録する。 */
  const render = async (
    sessionId: string,
    rootsRevision = sessionId,
    options: RefreshOptions = {},
  ) => {
    await act(async () =>
      root.render(
        <Pane
          api={api}
          sessionId={sessionId}
          enabled
          rootsRevision={rootsRevision}
          selectedFile={null}
          activeTab="files"
          onActiveTabChange={() => {}}
          onRefreshChanges={() => {}}
          onOpenFile={(request) => opened.push(request.relativePath)}
          canInsertPathReference={false}
          onInsertPathReference={() => {}}
          {...options}
        />,
      ),
    );
  };
  /** 一覧やフォーカスが期待状態になるまでReactの非同期更新を進め、反映しないときは失敗する。 */
  const until = async (condition: () => boolean) => {
    for (let count = 0; count < 200; count += 1) {
      if (condition()) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    }
    assert.fail("Timed out waiting for the Files pane.");
  };
  /** 対象操作が存在して使えることを先に確認してから、クリックを送る。 */
  const click = async (label: string) => {
    const button = Array.from(
      dom.window.document.querySelectorAll("button"),
    ).find(
      (item) =>
        item.getAttribute("aria-label") === label ||
        item.textContent === label ||
        item.querySelector(".session-file-tree-name")?.textContent === label,
    );
    assert.ok(button, `Missing button: ${label}`);
    assert.equal(button.disabled, false, `Disabled button: ${label}`);
    await act(async () => button.click());
  };
  try {
    await render("session-a", "session-a", initialOptions);
    await run({ document: dom.window.document, render, click, until, opened });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

/** 特定の挙動だけ上書きできるよう、正常なFiles APIの最小代替を用意する。 */
function baseApi(): NonNullable<PaneProps["api"]> {
  return {
    /** 初期表示に固定のWorkspaceルートを一つ返す。 */
    async listSessionFileRoots() {
      return [
        {
          id: "workspace",
          kind: "workspace",
          label: "Workspace",
          displayPath: "C:\\workspace",
        },
      ];
    },
    /** 明示的に設定しないディレクトリは空として返す。 */
    async listSessionDirectory() {
      return [];
    },
    /** コンテキストメニューを閉じ、項目は選択しない。 */
    async showSessionFileTreeContextMenu() {
      return { status: "dismissed" };
    },
    /** 既定では保存済みPinが無い状態で初期化する。 */
    async listSessionFilePins() {
      return [];
    },
    /** 要求された相対パスをPinにして成功応答へ返す。 */
    async pinSessionFile(request) {
      return pin(request.relativePath);
    },
    /** 代替ストレージを変更せず解除を受理する。 */
    async unpinSessionFile() {},
  };
}

/** 展開済みの階層だけを更新し、フォーカスとスクロールを保持する。取得失敗時は表示を残し、再試行で削除済みの子孫を除く。 */
test("Filesの更新は展開と読む位置を保ち削除と取得失敗を区別する", async () => {
  const api = baseApi();
  let phase = 0;
  const reads: string[] = [];
  api.listSessionDirectory = async ({ relativePath }) => {
    reads.push(relativePath);
    if (phase === 2) throw new Error("Refresh failed.");
    if (!relativePath)
      return [
        entry("closed", "directory"),
        ...(phase === 3 ? [] : [entry("folder", "directory")]),
        ...Array.from({ length: 30 }, (_, index) => entry(`file-${index}.txt`)),
      ];
    return [entry(`folder/${phase ? "latest" : "original"}.txt`)];
  };
  await withPane(api, async ({ document, render, click, until }) => {
    await click("Workspace");
    await click("folder");
    await until(
      () => !!document.querySelector("[title='folder/original.txt']"),
    );
    const folder =
      document.querySelector<HTMLButtonElement>("[title='folder']")!;
    folder.focus();
    const scroller = document.querySelector<HTMLDivElement>(
      ".session-file-explorer-body",
    )!;
    await act(async () => scroller.scrollTo({ top: 31 }));
    phase = 1;
    await render("session-a", "session-a", { refreshRevision: 1 });
    await until(() => !!document.querySelector("[title='folder/latest.txt']"));
    assert.equal(document.activeElement, folder);
    assert.equal(scroller.scrollTop, 31);
    assert.deepEqual(reads, ["", "folder", "", "folder"]);
    phase = 2;
    await render("session-a", "session-a", { refreshRevision: 2 });
    await until(() => !!document.querySelector("[role='alert']"));
    await click("Files Error Details");
    assert.equal(
      document.querySelector("[role='dialog'] p")?.textContent,
      "Refresh failed.",
    );
    assert.ok(document.querySelector("[title='folder/latest.txt']"));
    phase = 3;
    await click("Retry Files");
    await until(() => !document.querySelector("[title='folder']"));
    assert.equal(document.querySelector("[title='folder/latest.txt']"), null);
    assert.equal(reads.at(-1), "");
    assert.equal(reads.includes("closed"), false);
  });
});

/** 更新待ちのPinボタンはフォーカス可能なまま保存を拒み、完了後も同じ要素を保つ。待機中に利用者が移したフォーカスは奪わない。 */
test("Filesの更新はPin controlのfocusと利用者のfocus移動を保つ", async () => {
  const api = baseApi();
  let pins: SessionFilePin[] = [];
  const saved: string[] = [];
  let refreshing = false;
  let pendingPins = Promise.withResolvers<SessionFilePin[]>();
  let finishDirectory: ((entries: SessionDirectoryEntry[]) => void) | undefined;
  api.listSessionFilePins = async () =>
    refreshing ? pendingPins.promise : pins;
  api.pinSessionFile = async (request) => {
    saved.push(request.relativePath);
    const result = pin(request.relativePath, "directory");
    pins = [result];
    return result;
  };
  api.listSessionDirectory = async ({ relativePath }) => {
    if (!relativePath && refreshing)
      return new Promise((resolve) => {
        finishDirectory = resolve;
      });
    return relativePath
      ? [entry("folder/child.txt")]
      : [entry("folder", "directory")];
  };
  await withPane(api, async ({ document, render, click, until, opened }) => {
    await click("Workspace");
    await click("folder");
    const pinButton = document.querySelector<HTMLButtonElement>(
      "[aria-label='Pin folder']",
    )!;
    pinButton.focus();
    refreshing = true;
    await render("session-a", "session-a", { refreshRevision: 1 });
    await until(() => !!finishDirectory);
    assert.equal(
      document.activeElement,
      pinButton,
      "roots応答でもPin controlを維持する",
    );
    assert.equal(
      pinButton.disabled,
      false,
      "取得待ちもnative focusから除外しない",
    );
    assert.equal(pinButton.getAttribute("aria-disabled"), "true");
    await act(async () => pinButton.click());
    assert.deepEqual(saved, [], "取得待ちのPinは起動しない");
    await act(async () =>
      finishDirectory?.([entry("folder", "directory"), entry("new.txt")]),
    );
    await until(() => !!document.querySelector("[title='new.txt']"));
    assert.equal(
      document.activeElement,
      pinButton,
      "directory応答でもPin controlを維持する",
    );
    await act(async () => pendingPins.resolve(pins));
    assert.equal(pinButton.getAttribute("aria-disabled"), null);
    assert.equal(
      document.activeElement,
      pinButton,
      "Pin取得の完了後も同じcontrolを維持する",
    );
    await act(async () =>
      (document.activeElement as HTMLButtonElement).click(),
    );
    assert.deepEqual(saved, ["folder"]);
    assert.deepEqual(opened, []);
    assert.ok(
      document.querySelector("[title='folder/child.txt']"),
      "Pin操作でdirectoryを閉じない",
    );
    assert.equal(pinButton.getAttribute("aria-label"), "Unpin folder");
    pinButton.focus();
    pendingPins = Promise.withResolvers<SessionFilePin[]>();
    finishDirectory = undefined;
    await render("session-a", "session-a", { refreshRevision: 2 });
    await until(() => !!finishDirectory);
    assert.equal(
      document.activeElement,
      pinButton,
      "Unpin controlもroots応答で維持する",
    );
    const filter = document.querySelector<HTMLButtonElement>(
      "[aria-label='Pinned only']",
    )!;
    filter.focus();
    await act(async () => {
      finishDirectory?.([entry("folder", "directory"), entry("latest.txt")]);
      pendingPins.resolve(pins);
    });
    await until(() => !!document.querySelector("[title='latest.txt']"));
    assert.equal(
      document.activeElement,
      filter,
      "待機中に移したfocusを奪わない",
    );
  });
});

/**
 * 仮想一覧の前に大量追加されても同じ行またはPinへフォーカスと閲覧位置を補正し、行削除やSession切替で古いフォーカスを復元しない。
 * 仮想一覧の先読み範囲を超える行数を挿入し、フォーカス中の行を元の描画範囲から外す。
 */
test("Filesの多数前方追加で行とPinのfocusを保持し削除とowner切替では引き継がない", async () => {
  for (const control of ["file", "pin"] as const) {
    const api = baseApi();
    const original = Array.from({ length: 500 }, (_, index) =>
      entry(`file-${String(index).padStart(4, "0")}.txt`),
    );
    const target = "file-0200.txt";
    let entries = original;
    const saved: string[] = [];
    api.listSessionDirectory = async () => entries;
    api.pinSessionFile = async (request) => {
      saved.push(request.relativePath);
      return pin(request.relativePath);
    };
    await withPane(api, async ({ document, render, click, until, opened }) => {
      await click("Workspace");
      const scroller = document.querySelector<HTMLDivElement>(
        ".session-file-explorer-body",
      )!;
      await act(async () => scroller.scrollTo({ top: 6200 }));
      const selector =
        control === "pin"
          ? `[aria-label='Pin ${target}']`
          : `[title='${target}']`;
      await until(() => !!document.querySelector(selector));
      const focused = document.querySelector<HTMLButtonElement>(selector)!;
      focused.focus();
      entries = [
        ...Array.from({ length: 70 }, (_, index) =>
          entry(`added-${index}.txt`),
        ),
        ...original,
      ];
      await render("session-a", "session-a", { refreshRevision: 1 });
      assert.equal(
        scroller.scrollTop,
        6200 + 70 * 31,
        "前方追加分だけ閲覧位置を補正する",
      );
      assert.equal(
        document.activeElement,
        focused,
        "仮想範囲の再描画を待つ間も同じcontrolを保持する",
      );
      await act(async () => scroller.scrollTo({ top: scroller.scrollTop }));
      assert.equal(
        document.activeElement,
        focused,
        "補正後の仮想範囲でもfocusを保持する",
      );
      assert.ok(
        document.querySelectorAll(".session-file-tree-row").length < 100,
        "全件描画へ切り替えない",
      );
      await act(async () => focused.click());
      assert.deepEqual(opened, control === "file" ? [target] : []);
      assert.deepEqual(saved, control === "pin" ? [target] : []);

      entries = entries.filter((item) => item.relativePath !== target);
      await render("session-a", "session-a", { refreshRevision: 2 });
      assert.equal(focused.isConnected, false);
      assert.equal(
        document.activeElement,
        document.body,
        "削除行のfocusを隣の対象へ移さない",
      );
      entries = original;
      await render("session-a", "session-a", { refreshRevision: 3 });
      await act(async () => scroller.scrollTo({ top: 6200 }));
      await until(() => !!document.querySelector(selector));
      assert.equal(
        document.activeElement,
        document.body,
        "同名行の再登場で古いfocusを復元しない",
      );
      const oldOwnerControl =
        document.querySelector<HTMLButtonElement>(selector)!;
      oldOwnerControl.focus();
      await render("session-b");
      assert.equal(oldOwnerControl.isConnected, false);
      await click("Workspace");
      await act(async () => scroller.scrollTo({ top: 6200 }));
      await until(() => !!document.querySelector(selector));
      assert.equal(
        document.activeElement,
        document.body,
        "新ownerの同名行へ古いfocusを移さない",
      );
    });
  }
});

/** 非表示では取得せず、連続通知を後続1回に集約する。待機中に非表示またはSession切替が起きても、旧取得から探索や表示を継続しない。 */
test("Filesの非表示と重複通知とowner切替を未解決request越しに扱う", async () => {
  const api = baseApi();
  let rootReads = 0;
  let pinReads = 0;
  let hold = false;
  const pending: Array<() => void> = [];
  const pendingPins: Array<{
    sessionId: string;
    resolve: (pins: SessionFilePin[]) => void;
  }> = [];
  const directories: string[] = [];
  api.listSessionFileRoots = async (sessionId) => {
    rootReads += 1;
    if (hold) await new Promise<void>((resolve) => pending.push(resolve));
    return [
      {
        id: "workspace",
        kind: "workspace",
        label: sessionId,
        displayPath: `C:\\${sessionId}`,
      },
    ];
  };
  api.listSessionFilePins = async (sessionId) => {
    pinReads += 1;
    return new Promise<SessionFilePin[]>((resolve) =>
      pendingPins.push({ sessionId, resolve }),
    );
  };
  api.listSessionDirectory = async ({ sessionId }) => {
    directories.push(sessionId);
    return [entry("current.txt")];
  };
  await withPane(
    api,
    async ({ document, render, click, until }) => {
      assert.equal(rootReads, 0);
      assert.equal(pinReads, 0);
      await render("session-a");
      assert.equal(pinReads, 1);
      assert.equal(pendingPins[0]?.sessionId, "session-a");
      await act(async () => pendingPins.shift()?.resolve([pin("initial.md")]));
      await click("Pinned only");
      assert.match(
        document.querySelector(".session-file-pinned-row")?.textContent ?? "",
        /initial\.md/,
      );
      await click("Pinned only");
      await click("session-a");
      await until(() => !!document.querySelector("[title='current.txt']"));
      hold = true;
      await render("session-a", "session-a", { refreshRevision: 1 });
      await render("session-a", "session-a", { refreshRevision: 2 });
      await render("session-a", "session-a", { refreshRevision: 3 });
      assert.equal(rootReads, 2);
      assert.equal(pinReads, 2);
      await click("Pinned only");
      assert.match(
        document.querySelector(".session-file-pinned-row")?.textContent ?? "",
        /initial\.md/,
      );
      await act(async () =>
        pendingPins.shift()?.resolve([pin("intermediate.md")]),
      );
      await until(() => pinReads === 3);
      assert.match(
        document.querySelector(".session-file-pinned-row")?.textContent ?? "",
        /intermediate\.md/,
      );
      assert.equal(pendingPins.length, 1);
      assert.equal(pendingPins[0]?.sessionId, "session-a");
      await click("Pinned only");
      await act(async () => pending.shift()?.());
      await until(() => rootReads === 3);
      await click("session-a");
      await render("session-a", "session-a", { refreshRevision: 4 });
      assert.equal(pinReads, 3);
      await render("session-a", "session-a", {
        visible: false,
        refreshRevision: 5,
      });
      const directoryCount = directories.length;
      await act(async () => {
        pending.shift()?.();
        pendingPins.shift()?.resolve([pin("settled-while-hidden.md")]);
      });
      assert.equal(directories.length, directoryCount);
      assert.equal(document.querySelector("[title='current.txt']"), null);
      assert.equal(rootReads, 3);
      assert.equal(pinReads, 3);
      assert.equal(pendingPins.length, 0);
      await render("session-a", "session-a", { refreshRevision: 5 });
      assert.equal(rootReads, 4);
      assert.equal(pinReads, 4);
      await click("Pinned only");
      assert.match(
        document.querySelector(".session-file-pinned-row")?.textContent ?? "",
        /settled-while-hidden\.md/,
      );
      await act(async () => {
        pending.shift()?.();
        pendingPins.shift()?.resolve([pin("resumed-current.md")]);
      });
      await until(
        () =>
          document
            .querySelector(".session-file-pinned-row")
            ?.textContent?.includes("resumed-current.md") ?? false,
      );
      assert.equal(pinReads, 4);
      assert.equal(
        document.querySelectorAll(".session-file-pinned-row").length,
        1,
      );
      await render("session-a", "session-a", { refreshRevision: 6 });
      assert.equal(rootReads, 5);
      assert.equal(pinReads, 5);
      await render("session-b");
      assert.equal(rootReads, 6);
      assert.equal(pinReads, 6);
      assert.deepEqual(
        pendingPins.map((request) => request.sessionId),
        ["session-a", "session-b"],
      );
      assert.equal(document.querySelector(".session-file-pinned-row"), null);
      await act(async () => {
        pending.shift()?.();
        pendingPins.shift()?.resolve([pin("stale-session-a.md")]);
      });
      assert.equal(document.querySelector(".session-file-root-row"), null);
      assert.equal(document.querySelector(".session-file-pinned-row"), null);
      await act(async () => {
        pending.shift()?.();
        pendingPins.shift()?.resolve([pin("session-b-current.md")]);
      });
      await until(
        () =>
          document
            .querySelector(".session-file-pinned-row")
            ?.textContent?.includes("session-b-current.md") ?? false,
      );
      assert.equal(pinReads, 6);
      assert.doesNotMatch(
        document.querySelector(".session-file-pinned-row")?.textContent ?? "",
        /stale-session-a|settled-while-hidden/,
      );
      await click("Pinned only");
      assert.equal(
        document.querySelector(".session-file-root-row")?.textContent,
        "▸session-b",
      );
      assert.equal(document.body.textContent?.includes("current.txt"), false);
    },
    { visible: false },
  );
});

/** 同じ階層ではPinを優先して並べ、未展開フォルダーの深いPinも追加取得せずPinned Onlyから開ける。 */
test("Pin優先と深いPin一覧はdirectoryの追加取得なしで切り替わる", async () => {
  const api = baseApi();
  let reads = 0;
  api.listSessionFilePins = async () => [
    pin("z.txt"),
    pin("closed/deep/note.md"),
  ];
  api.listSessionDirectory = async () => {
    reads += 1;
    return [
      entry("a-folder", "directory"),
      entry("b-folder", "directory"),
      entry("a.txt"),
      entry("z.txt"),
    ];
  };
  await withPane(api, async ({ document, click, until, opened }) => {
    await click("Workspace");
    await until(
      () => document.querySelectorAll(".session-file-tree-row").length === 4,
    );
    assert.deepEqual(
      Array.from(document.querySelectorAll(".session-file-tree-row")).map(
        (row) => row.textContent,
      ),
      ["·z.txt", "▸a-folder", "▸b-folder", "·a.txt"],
    );
    await click("Pinned only");
    await until(
      () => document.querySelectorAll(".session-file-pinned-row").length === 2,
    );
    assert.equal(
      document
        .querySelector("[aria-label='Pinned only']")
        ?.getAttribute("aria-pressed"),
      "true",
    );
    await click("Workspace: closed/deep/note.md");
    assert.deepEqual(opened, ["closed/deep/note.md"]);
    assert.equal(reads, 1);
    await click("Pinned only");
    assert.equal(reads, 1);
  });
});

/** 閉じた祖先の取得を挟んでも、フォルダーPinの一度の選択で通常ツリーへ戻り、対象以下を開いてスクロールしフォーカスする。 */
test("遅延取得でもdirectory Pinを一度選択すれば対象まで展開しfocusする", async () => {
  const api = baseApi();
  const reads: string[] = [];
  api.listSessionFilePins = async () => [pin("closed/deep", "directory")];
  api.listSessionDirectory = async ({ relativePath }) => {
    reads.push(relativePath);
    await new Promise((resolve) => setTimeout(resolve, 15));
    if (relativePath === "")
      return [
        ...Array.from({ length: 80 }, (_, index) =>
          entry(`sibling-${index}`, "directory"),
        ),
        entry("closed", "directory"),
      ];
    if (relativePath === "closed") return [entry("closed/deep", "directory")];
    return [entry("closed/deep/note.md")];
  };
  await withPane(api, async ({ document, click, until, opened }) => {
    await click("Pinned only");
    await click("Workspace: closed/deep");
    await until(
      () => document.activeElement?.getAttribute("title") === "closed/deep",
    );
    assert.deepEqual(reads, ["", "closed", "closed/deep"]);
    assert.equal(
      document
        .querySelector("[aria-label='Pinned only']")
        ?.getAttribute("aria-pressed"),
      "false",
    );
    assert.ok(document.querySelector("[title='closed/deep'] .is-expanded"));
    assert.ok(document.querySelector("[title='closed/deep/note.md']"));
    assert.ok(
      document.querySelector<HTMLDivElement>(".session-file-explorer-body")!
        .scrollTop > 0,
    );
    assert.deepEqual(opened, []);
  });
});

/** 祖先ディレクトリの取得失敗を表示して子孫の取得を止め、Pinを選び直せば同じ祖先から再試行できる。 */
test("Pin directoryの取得失敗を表示して停止し再選択で回復する", async () => {
  const api = baseApi();
  const reads: string[] = [];
  let fail = true;
  api.listSessionFilePins = async () => [pin("closed/deep", "directory")];
  api.listSessionDirectory = async ({ relativePath }) => {
    reads.push(relativePath);
    await new Promise((resolve) => setTimeout(resolve, 15));
    if (relativePath === "") return [entry("closed", "directory")];
    if (relativePath === "closed") {
      if (fail) throw new Error("Directory read failed.");
      return [entry("closed/deep", "directory")];
    }
    return [entry("closed/deep/note.md")];
  };
  await withPane(api, async ({ document, click, until }) => {
    await click("Pinned only");
    await click("Workspace: closed/deep");
    await until(() => !!document.querySelector("[role='alert']"));
    const error = document
      .querySelector("[title='closed']")
      ?.closest(".session-file-tree-virtual-row")
      ?.nextElementSibling?.querySelector("[role='alert']");
    assert.equal(error?.textContent, "Directory could not be loaded.");
    assert.equal(error?.getAttribute("title"), "Directory read failed.");
    assert.deepEqual(reads, ["", "closed"]);
    assert.equal(document.querySelector("[title='closed/deep']"), null);
    fail = false;
    await click("Pinned only");
    await click("Workspace: closed/deep");
    await until(
      () => document.activeElement?.getAttribute("title") === "closed/deep",
    );
    assert.deepEqual(reads, ["", "closed", "closed", "closed/deep"]);
    assert.ok(document.querySelector("[title='closed/deep/note.md']"));
    assert.equal(document.querySelector("[role='alert']"), null);
  });
});

/** Sessionまたはルートの世代が変わると、旧フォルダー取得の遅延応答を捨て、新しいツリーとフォーカスを維持する。 */
test("Pin directoryの旧応答はSessionとroot revisionの切替後へ展開を持ち込まない", async () => {
  for (const change of ["session", "roots"] as const) {
    const api = baseApi();
    const reads: string[] = [];
    let finish!: (entries: SessionDirectoryEntry[]) => void;
    let current = false;
    api.listSessionFilePins = async () => [
      pin(current ? "current" : "closed/deep", "directory"),
    ];
    api.listSessionDirectory = async ({ sessionId, relativePath }) => {
      reads.push(`${sessionId}:${relativePath}`);
      if (!current)
        return new Promise<SessionDirectoryEntry[]>((resolve) => {
          finish = resolve;
        });
      return relativePath === ""
        ? [entry("current", "directory")]
        : [entry("current/note.md")];
    };
    await withPane(api, async ({ document, render, click, until }) => {
      await click("Pinned only");
      await click("Workspace: closed/deep");
      await until(() => !!finish);
      current = true;
      const nextSession = change === "session" ? "session-b" : "session-a";
      await render(nextSession, "new-roots");
      await click("Pinned only");
      await click("Workspace: current");
      await until(
        () => document.activeElement?.getAttribute("title") === "current",
      );
      await act(async () => {
        finish([entry("closed", "directory")]);
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      assert.deepEqual(reads, [
        "session-a:",
        `${nextSession}:`,
        `${nextSession}:current`,
      ]);
      assert.equal(document.querySelector("[title='closed']"), null);
      assert.ok(document.querySelector("[title='current/note.md']"));
      assert.equal(document.activeElement?.getAttribute("title"), "current");
    });
  }
});

/** 利用不可Pinの解除失敗は行とフォーカスを失わず、再取得成功まで解除を再送しない。最後のPinを解除したらフィルターへ戻る。 */
test("利用不可Pinの解除失敗を保持し再取得後に解除できる", async () => {
  const api = baseApi();
  let pins = [
    {
      ...pin("deleted.md"),
      rootId: null,
      unavailableReason: "The file root is not available.",
    },
  ];
  let fail = true;
  let unpinRequests = 0;
  let pinResponse: Promise<SessionFilePin[]> | null = null;
  api.listSessionFilePins = async () => pinResponse ?? pins;
  api.unpinSessionFile = async (request) => {
    unpinRequests += 1;
    assert.equal(request.relativePath, "deleted.md");
    if (fail) throw new Error("Pin save failed.");
    pins = [];
  };
  await withPane(api, async ({ document, click, until }) => {
    await click("Pinned only");
    await until(
      () => document.querySelectorAll(".session-file-pinned-row").length === 1,
    );
    assert.equal(
      document.querySelector<HTMLButtonElement>(".session-file-pinned-row")
        ?.disabled,
      true,
    );
    const unpin = document.querySelector<HTMLButtonElement>(
      "[aria-label='Unpin deleted.md']",
    )!;
    unpin.focus();
    await click("Unpin deleted.md");
    assert.ok(document.querySelector("[role='alert']"));
    assert.equal(document.activeElement, unpin, "解除失敗でも同じ操作に留まる");
    assert.equal(unpin.disabled, false);
    await click("Pins Error Details");
    assert.equal(
      document.querySelector("[role='dialog'] p")?.textContent,
      "Pin save failed.",
    );
    assert.equal(
      document.querySelectorAll(".session-file-pinned-row").length,
      1,
    );
    assert.equal(unpin.getAttribute("aria-disabled"), "true");
    await act(async () => unpin.click());
    assert.equal(unpinRequests, 1, "再取得するまで解除を再送しない");
    fail = false;
    const retryPins = Promise.withResolvers<SessionFilePin[]>();
    pinResponse = retryPins.promise;
    unpin.focus();
    await click("Retry Pins");
    assert.equal(document.activeElement, unpin, "再取得中も同じ操作に留まる");
    assert.equal(unpin.disabled, false);
    assert.equal(unpin.getAttribute("aria-disabled"), "true");
    await act(async () => unpin.click());
    assert.equal(unpinRequests, 1, "応答を待たずに解除を再送しない");
    await act(async () => {
      pinResponse = null;
      retryPins.resolve(pins);
    });
    assert.equal(document.activeElement, unpin);
    assert.equal(unpin.getAttribute("aria-disabled"), null);
    await click("Unpin deleted.md");
    assert.equal(unpinRequests, 2);
    await until(
      () =>
        document.activeElement?.getAttribute("aria-label") === "Pinned only",
    );
    assert.equal(
      document.querySelectorAll(".session-file-pinned-row").length,
      0,
    );
    assert.equal(document.querySelector("[role='alert']"), null);
  });
});

/** 仮想Pin一覧で中間の解除後は次のPin、末尾の解除後は手前のPinへフォーカスを渡す。 */
test("仮想Pin一覧の中間と末尾を解除して隣接Pinへfocusを保つ", async () => {
  const api = baseApi();
  let pins = Array.from({ length: 180 }, (_, index) => pin(`file-${index}.md`));
  api.listSessionFilePins = async () => pins;
  api.unpinSessionFile = async (request) => {
    pins = pins.filter((item) => item.relativePath !== request.relativePath);
  };
  await withPane(api, async ({ document, click, until }) => {
    await click("Pinned only");
    await until(
      () => !!document.querySelector("[aria-label='Unpin file-0.md']"),
    );
    const scroll = document.querySelector<HTMLDivElement>(
      ".session-file-explorer-body",
    )!;
    await act(async () => scroll.scrollTo({ top: 58 * 100 }));
    await until(
      () => !!document.querySelector("[aria-label='Unpin file-100.md']"),
    );
    assert.equal(
      document.querySelector("[aria-label='Unpin file-0.md']"),
      null,
    );
    assert.ok(
      document.querySelectorAll(".session-file-pinned-row").length <
        pins.length,
    );
    for (const index of [100, 101]) {
      await click(`Unpin file-${index}.md`);
      await until(
        () =>
          document.activeElement?.getAttribute("aria-label") ===
          `Unpin file-${index + 1}.md`,
      );
      assert.equal(
        document.querySelector(`[aria-label='Unpin file-${index}.md']`),
        null,
      );
    }
    await act(async () => scroll.scrollTo({ top: 58 * pins.length - 480 }));
    await until(
      () => !!document.querySelector("[aria-label='Unpin file-179.md']"),
    );
    await click("Unpin file-179.md");
    await until(
      () =>
        document.activeElement?.getAttribute("aria-label") ===
        "Unpin file-178.md",
    );
    assert.equal(
      document.querySelector("[aria-label='Unpin file-179.md']"),
      null,
    );
  });
});

/** 別Sessionへ移った後に、旧SessionのPin一覧や保存の応答が届いても現在の一覧へ反映しない。 */
test("遅いPin取得と保存を別Sessionに表示しない", async () => {
  const api = baseApi();
  let finishList!: (pins: SessionFilePin[]) => void;
  let finishSave!: (pin: SessionFilePin) => void;
  const delayed = new Promise<SessionFilePin[]>((resolve) => {
    finishList = resolve;
  });
  api.listSessionFilePins = (sessionId) =>
    sessionId === "session-a"
      ? delayed
      : Promise.resolve([pin(`${sessionId}.md`)]);
  api.listSessionDirectory = async () => [entry("new.md")];
  api.pinSessionFile = async (request) => {
    assert.equal(request.sessionId, "session-b");
    return new Promise<SessionFilePin>((resolve) => {
      finishSave = resolve;
    });
  };
  await withPane(api, async ({ document, render, click, until }) => {
    await render("session-b");
    await act(async () => finishList([pin("session-a.md")]));
    await click("Pinned only");
    await until(
      () => document.querySelectorAll(".session-file-pinned-row").length === 1,
    );
    assert.match(
      document.querySelector(".session-file-pinned-row")?.textContent ?? "",
      /session-b.md/,
    );
    await click("Pinned only");
    await click("Workspace");
    await until(() => !!document.querySelector("[aria-label='Pin new.md']"));
    await click("Pin new.md");
    await render("session-c");
    await act(async () => finishSave(pin("new.md")));
    await click("Pinned only");
    await until(
      () => document.querySelectorAll(".session-file-pinned-row").length === 1,
    );
    assert.match(
      document.querySelector(".session-file-pinned-row")?.textContent ?? "",
      /session-c.md/,
    );
  });
});
