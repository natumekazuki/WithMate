import assert from "node:assert/strict";
import test from "node:test";

import { MarkdownLinkContextMenuService } from "../../src-electron/windows/markdown-link-context-menu-service.js";

/** Electron のメニューとクリップボードを置き換え、表示内容と選択の結果を観測できるようにする。 */
function createHarness(
  writeText: (target: string) => void = () => undefined,
  copyableFile: {
    sessionId: string;
    rootId: string;
    relativePath: string;
  } | null = null,
) {
  let menuTemplate: Array<{ label?: string; click?: () => void }> = [];
  let popupOptions:
    | { callback?: () => void; x?: number; y?: number; window?: unknown }
    | undefined;
  const service = new MarkdownLinkContextMenuService({
    /** メニュー項目を記録し、個々の選択を再現できるようにする。 */
    buildMenu(template) {
      menuTemplate = template as Array<{ label?: string; click?: () => void }>;
      return {
        /** 表示位置と閉じるコールバックを保存する。 */
        popup(options) {
          popupOptions = options;
        },
      };
    },
    writeText,
    /** リンクが実ファイルに解決された場合に使う試験用リソースを返す。 */
    resolveCopyableFile: async () => copyableFile,
    /** 選択されたファイルをコピーできた場合の結果を返す。 */
    copyFile: async () => ({ status: "copied", message: "File copied." }),
  });
  return {
    service,
    /** 最後に構築されたメニュー項目のラベルと選択処理を返す。 */
    getMenuTemplate: () => menuTemplate,
    /** ポップアップの最新の位置指定と終了処理を返す。 */
    getPopupOptions: () => popupOptions,
  };
}

/** 表示だけではクリップボードを変更せず、Copy Link の選択後にだけ空白を復号したパスを一度書き込むことを確かめる。 */
test("Markdown link context menuは選択時だけ解決したtargetをclipboardへ渡す", async () => {
  const copied: string[] = [];
  const harness = createHarness((target) => copied.push(target));
  const request = {
    target: "docs/candidate-source%20final.json",
    point: { x: 120, y: 240 },
  };
  const resultPromise = harness.service.showContextMenu({} as never, request);

  assert.equal(harness.getMenuTemplate()[0]?.label, "Copy Link");
  assert.deepEqual(harness.getPopupOptions(), {
    window: {},
    x: 120,
    y: 240,
    callback: harness.getPopupOptions()?.callback,
  });
  assert.deepEqual(copied, []);

  harness.getMenuTemplate()[0]?.click?.();
  assert.deepEqual(await resultPromise, { status: "link-copied" });
  assert.deepEqual(copied, ["docs/candidate-source final.json"]);
});

/** 内部 URL はファイルパスに変換せず、パーセント表記もフラグメントも原文を保つ。 */
test("Copy Link preserves the original WithMate link", async () => {
  const copied: string[] = [];
  const harness = createHarness((target) => copied.push(target));
  const target = "withmate://open/session/Session%2BA";
  const result = harness.service.showContextMenu({} as never, {
    target,
    point: { x: 120, y: 240 },
  });
  harness.getMenuTemplate()[0]?.click?.();
  assert.deepEqual(await result, { status: "link-copied" });
  assert.deepEqual(copied, [target]);
});

/** Windows のドライブと区切りを持つリンクをファイルシステムのパスに戻し、見出しの fragment を含めずにコピーすることを確認する。 */
test("Markdown link context menuはpercent-encodedされたWindows pathをfilesystem pathとしてcopyする", async () => {
  const copied: string[] = [];
  const harness = createHarness((target) => copied.push(target));
  const resultPromise = harness.service.showContextMenu({} as never, {
    target: "C:%5Cworkspace%5Csession-files%5Creport%20仕様.md#intro",
    point: { x: 120, y: 240 },
  });

  harness.getMenuTemplate()[0]?.click?.();

  assert.deepEqual(await resultPromise, { status: "link-copied" });
  assert.deepEqual(copied, ["C:\\workspace\\session-files\\report 仕様.md"]);
});

/** ローカルパスの復号結果に制御文字がある場合は、コピー失敗を返しクリップボードを変更しないことを確認する。 */
test("Markdown link context menuはdecode後に制御文字を含むlocal pathをcopyしない", async () => {
  const copied: string[] = [];
  const harness = createHarness((target) => copied.push(target));
  const resultPromise = harness.service.showContextMenu({} as never, {
    target: "docs/report%0D%0Apowershell.exe",
    point: { x: 120, y: 240 },
  });

  harness.getMenuTemplate()[0]?.click?.();

  assert.deepEqual(await resultPromise, {
    status: "failed",
    message: "Link could not be copied.",
  });
  assert.deepEqual(copied, []);
});

/** 外部・内部 URL の入力に制御文字がある場合は、コピー失敗を返しクリップボードに渡さない。 */
test("Copy Link rejects control characters in external and WithMate links", async () => {
  const copied: string[] = [];
  const harness = createHarness((target) => copied.push(target));
  for (const target of [
    "https://example.test/report\r\npowershell.exe",
    "withmate://open/local-pr/\ninvalid",
  ]) {
    const result = harness.service.showContextMenu({} as never, {
      target,
      point: { x: 120, y: 240 },
    });
    harness.getMenuTemplate()[0]?.click?.();
    assert.deepEqual(await result, {
      status: "failed",
      message: "Link could not be copied.",
    });
  }
  assert.deepEqual(copied, []);
});

/** メニューを閉じた後の選択は無視し、すでに選択した項目を再実行しても書込みは一回であることを確認する。 */
test("Markdown link context menuはdismiss後のclickと選択後の再clickでclipboardを更新しない", async () => {
  const dismissedCopies: string[] = [];
  const dismissed = createHarness((target) => dismissedCopies.push(target));
  const dismissedResult = dismissed.service.showContextMenu({} as never, {
    target: "docs/dismissed.md",
    point: { x: 1, y: 2 },
  });
  dismissed.getPopupOptions()?.callback?.();
  dismissed.getMenuTemplate()[0]?.click?.();
  assert.deepEqual(await dismissedResult, { status: "dismissed" });
  assert.deepEqual(dismissedCopies, []);

  const selectedCopies: string[] = [];
  const selected = createHarness((target) => selectedCopies.push(target));
  const selectedResult = selected.service.showContextMenu({} as never, {
    target: "docs/selected.md",
    point: { x: 1, y: 2 },
  });
  selected.getMenuTemplate()[0]?.click?.();
  selected.getMenuTemplate()[0]?.click?.();
  assert.deepEqual(await selectedResult, { status: "link-copied" });
  assert.deepEqual(selectedCopies, ["docs/selected.md"]);
});

/** ファイルに解決できた場合にだけ Copy File が独立して表示され、その選択はリンクコピーとは別の結果になることを確かめる。 */
test("Markdown link context menuは解決済みregular fileだけに別のfile copy操作を出す", async () => {
  const resource = {
    sessionId: "session-1",
    rootId: "workspace",
    relativePath: "docs/report.txt",
  };
  const harness = createHarness(undefined, resource);
  const resultPromise = harness.service.showContextMenu({} as never, {
    target: "docs/report.txt",
    point: { x: 10, y: 20 },
    fileContext: { sessionId: "session-1" },
  });
  await Promise.resolve();

  assert.deepEqual(
    harness.getMenuTemplate().map((item) => item.label),
    ["Copy Link", "Copy File"],
  );
  harness.getMenuTemplate()[1]?.click?.();
  harness.getPopupOptions()?.callback?.();
  assert.deepEqual(await resultPromise, {
    status: "file-copy",
    result: { status: "copied", message: "File copied." },
  });

  const unresolved = createHarness();
  const unresolvedResult = unresolved.service.showContextMenu({} as never, {
    target: "missing.txt",
    point: { x: 1, y: 2 },
    fileContext: { sessionId: "session-1" },
  });
  await Promise.resolve();
  assert.deepEqual(
    unresolved.getMenuTemplate().map((item) => item.label),
    ["Copy Link"],
  );
  unresolved.getPopupOptions()?.callback?.();
  assert.deepEqual(await unresolvedResult, { status: "dismissed" });
});

/** メニューを閉じた場合とクリップボードが例外を返す場合を、成功に置き換えずそれぞれ終了と失敗として返すことを確かめる。 */
test("Markdown link context menuはdismissとcopy失敗を成功扱いしない", async () => {
  const dismissed = createHarness();
  const dismissResult = dismissed.service.showContextMenu({} as never, {
    target: "docs/review-brief.md",
    point: { x: 1, y: 2 },
  });
  dismissed.getPopupOptions()?.callback?.();
  assert.deepEqual(await dismissResult, { status: "dismissed" });

  const failed = createHarness(() => {
    throw new Error("clipboard unavailable");
  });
  const failedResult = failed.service.showContextMenu({} as never, {
    target: "docs/review-brief.md",
    point: { x: 1, y: 2 },
  });
  failed.getMenuTemplate()[0]?.click?.();
  assert.deepEqual(await failedResult, {
    status: "failed",
    message: "Link could not be copied.",
  });
});
