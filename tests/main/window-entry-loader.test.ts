import assert from "node:assert/strict";
import test from "node:test";

import {
  buildChatEntrySearch,
  WindowEntryLoader,
} from "../../src-electron/windows/window-entry-loader.js";

/** 開発用 URL と配布用ファイルの読み込みを同じ履歴で比較できるようにする。 */
function createWindowStub() {
  const calls: Array<{ kind: "url" | "file"; value: string; search?: string }> =
    [];
  return {
    window: {
      /** 開発サーバーへ渡す検索文字列付き URL を記録する。 */
      async loadURL(url: string) {
        calls.push({ kind: "url", value: url });
      },
      /** 配布用 HTML のパスと検索文字列を個別に記録する。 */
      async loadFile(filePath: string, options?: { search?: string }) {
        calls.push({ kind: "file", value: filePath, search: options?.search });
      },
    },
    calls,
  };
}

/** 後から追加されたアプリ画面も同じ登録を通り、別ウィンドウや似たURLには権限を与えない。 */
test("Markdown document identity follows the entry loaded into the owning window", async () => {
  const { window } = createWindowStub();
  const other = createWindowStub().window;
  const loader = new WindowEntryLoader({
    devServerUrl: "http://localhost:5173",
    rendererDistPath: "F:/dist",
  });
  const character =
    "http://localhost:5173/character-editor.html?characterId=char%201";
  await loader.loadCharacterEditorEntry(window, "char 1");
  assert.equal(loader.isAppDocument(window, `${character}#footnote`), true);
  assert.equal(loader.isAppDocument(other, character), false);
  for (const url of [
    character.replace("localhost", "example.test"),
    character.replace("char%201", "different"),
    "file:///F:/dist/character-editor.html",
  ]) {
    assert.equal(loader.isAppDocument(window, url), false);
  }
  await loader.loadHomeEntry(window);
  assert.equal(loader.isAppDocument(window, character), false);
  assert.equal(loader.isAppDocument(window, "http://localhost:5173/"), true);
  const prod = new WindowEntryLoader({ rendererDistPath: "F:/dist" });
  await prod.loadFilePreviewEntry(window, "preview#1");
  assert.equal(
    prod.isAppDocument(
      window,
      "file:///F:/dist/file-preview.html?token=preview%231",
    ),
    true,
  );
});

/** 初回情報を除いた Session も文書認可を維持し、別 URL や別 Window は認可しない。 */
test("only a Session link entry authorizes its exact normal reload URL", async () => {
  const { window } = createWindowStub();
  const other = createWindowStub().window;
  const loader = new WindowEntryLoader({ rendererDistPath: "F:/dist" });
  const initial = {
    kind: "agent",
    sessionId: "session 1",
    auxiliarySessionId: "aux 1",
  } as const;
  const linked = {
    ...initial,
    linkedSession: {
      mainIncarnationId: "main-gen",
      auxiliaryIncarnationId: "aux-gen",
    },
  };
  const entry = "file:///F:/dist/session.html";
  const reloaded = `${entry}?sessionId=session+1`;
  await loader.loadChatEntry(window, linked);
  assert.equal(
    loader.isAppDocument(window, entry + buildChatEntrySearch(linked)),
    true,
  );
  assert.equal(loader.isAppDocument(window, reloaded), true);
  assert.equal(loader.isAppDocument(other, reloaded), false);
  assert.equal(loader.isAppDocument(window, `${reloaded}&extra=1`), false);
  assert.equal(
    loader.isAppDocument(window, reloaded.replace("session+1", "different")),
    false,
  );
  await loader.loadChatEntry(window, initial);
  assert.equal(
    loader.isAppDocument(window, entry + buildChatEntrySearch(initial)),
    true,
  );
  assert.equal(loader.isAppDocument(window, reloaded), false);

  const consultation = {
    kind: "agent",
    sessionId: "session 1",
    linkedSession: {
      mainIncarnationId: "main-gen",
      preserveConversation: true,
    },
  } as const;
  await loader.loadChatEntry(window, consultation);
  assert.equal(
    loader.isAppDocument(window, entry + buildChatEntrySearch(consultation)),
    true,
  );
  assert.equal(loader.isAppDocument(window, reloaded), false);
});

// @test-value v2
// kind = "contract"
// claim = "WindowEntryLoader は dev server 使用時に loadURL する"
// oracle = { type = "contract", ref = "src-electron/window-entry-loader.ts" }
// fault = "dev serverの各画面URLを誤り、Session IDやtokenをURL encodeせず別targetを開く"
// observable = "loadURLへ渡されたHome、Session、Diff、File Preview、Boot、Character EditorのURL一覧"
// observation_boundary = "public-boundary"
// scope = "scripts/tests/window-entry-loader.test.ts"
// lifecycle = "permanent"
// @end-test-value
/** 開発時は各画面のエントリーを URL で開き、ID とトークンを符号化する。 */
test("WindowEntryLoader は dev server 使用時に loadURL する", async () => {
  const stub = createWindowStub();
  const loader = new WindowEntryLoader({
    devServerUrl: "http://localhost:5173",
    rendererDistPath: "F:/dist",
  });

  await loader.loadHomeEntry(stub.window, "settings");
  await loader.loadChatEntry(stub.window, {
    kind: "agent",
    sessionId: "session 1",
  });
  await loader.loadDiffEntry(stub.window, "diff#1");
  await loader.loadFilePreviewEntry(stub.window, "preview#1");
  await loader.loadLocalPrEntry(stub.window);
  await loader.loadBootEntry(stub.window);
  await loader.loadCharacterEditorEntry(stub.window, "char 1");
  await loader.loadCharacterEditorEntry(stub.window);

  assert.deepEqual(stub.calls, [
    { kind: "url", value: "http://localhost:5173?mode=settings" },
    {
      kind: "url",
      value: "http://localhost:5173/session.html?sessionId=session%201",
    },
    { kind: "url", value: "http://localhost:5173/diff.html?token=diff%231" },
    {
      kind: "url",
      value: "http://localhost:5173/file-preview.html?token=preview%231",
    },
    { kind: "url", value: "http://localhost:5173/local-pr.html" },
    { kind: "url", value: "http://localhost:5173/boot.html" },
    {
      kind: "url",
      value: "http://localhost:5173/character-editor.html?characterId=char%201",
    },
    { kind: "url", value: "http://localhost:5173/character-editor.html" },
  ]);
});

// @test-value v2
// kind = "contract"
// claim = "buildChatEntrySearchはagent SessionとAuxiliary IDをsession.html queryへ組み立てる"
// oracle = { type = "contract", ref = "src-electron/window-entry-loader.ts" }
// fault = "Session IDまたは任意のAuxiliary IDをqueryから落とすかURL encodeを誤る"
// observable = "Session単独およびAuxiliary付きのquery文字列"
// observation_boundary = "public-boundary"
// scope = "scripts/tests/window-entry-loader.test.ts"
// lifecycle = "permanent"
// @end-test-value
/** 親セッションだけの場合と補助セッションを選ぶ場合の検索文字列を照合する。 */
test("buildChatEntrySearch は chat mode ごとの session.html query を組み立てる", () => {
  assert.equal(
    buildChatEntrySearch({ kind: "agent", sessionId: "session 1" }),
    "?sessionId=session%201",
  );
  assert.equal(
    buildChatEntrySearch({
      kind: "agent",
      sessionId: "session 1",
      auxiliarySessionId: "aux 1",
    }),
    "?sessionId=session%201&auxiliarySessionId=aux%201",
  );
});

// @test-value v2
// kind = "contract"
// claim = "新規Session Windowのdev/prod session.html load経路は、親Session IDとAuxiliary Session IDをqueryへ保持する"
// oracle = { type = "contract", ref = "ChatEntryMode and session.html location contract" }
// fault = "devまたはproductionのsession.html load経路でAuxiliary Session IDをqueryへ渡さず、対象Auxiliaryの初期選択情報を失う"
// observable = "WindowEntryLoaderのloadURL/loadFileへ渡したsession.html URLまたはquery"
// observation_boundary = "public-boundary"
// scope = "window-entry-auxiliary-navigation"
// lifecycle = "permanent"
// distinction = "通常のchat mode query testとは分離し、新規Windowのentry loaderがdev/prod共通queryを保持することを専用に検証する"
// @end-test-value
/** URL 読み込みとファイル読み込みのどちらでも補助セッションの初期選択を保つ。 */
test("WindowEntryLoader はAuxiliary対象のagent queryをdev/prodで保持する", async () => {
  const devStub = createWindowStub();
  const devLoader = new WindowEntryLoader({
    devServerUrl: "http://localhost:5173",
    rendererDistPath: "F:/dist",
  });

  await devLoader.loadChatEntry(devStub.window, {
    kind: "agent",
    sessionId: "session 1",
    auxiliarySessionId: "auxiliary 1",
  });

  const productionStub = createWindowStub();
  const productionLoader = new WindowEntryLoader({
    devServerUrl: "",
    rendererDistPath: "F:/dist",
  });
  await productionLoader.loadChatEntry(productionStub.window, {
    kind: "agent",
    sessionId: "session 1",
    auxiliarySessionId: "auxiliary 1",
  });

  assert.deepEqual(devStub.calls, [
    {
      kind: "url",
      value:
        "http://localhost:5173/session.html?sessionId=session%201&auxiliarySessionId=auxiliary%201",
    },
  ]);
  assert.deepEqual(productionStub.calls, [
    {
      kind: "file",
      value: "F:\\dist\\session.html",
      search: "?sessionId=session%201&auxiliarySessionId=auxiliary%201",
    },
  ]);
});

// @test-value v2
// kind = "contract"
// claim = "WindowEntryLoader は production build で loadFile する"
// oracle = { type = "contract", ref = "src-electron/window-entry-loader.ts" }
// fault = "productionのdist内entryを誤り、画面選択やtokenをloadFileのsearchから落とす"
// observable = "loadFileへ渡されたHTML pathとsearchの一覧"
// observation_boundary = "public-boundary"
// scope = "scripts/tests/window-entry-loader.test.ts"
// lifecycle = "permanent"
// @end-test-value
/** 配布時は出力先の HTML を開き、画面モードやトークンを検索文字列として渡す。 */
test("WindowEntryLoader は production build で loadFile する", async () => {
  const stub = createWindowStub();
  const loader = new WindowEntryLoader({
    devServerUrl: "",
    rendererDistPath: "F:/dist",
  });

  await loader.loadHomeEntry(stub.window);
  await loader.loadHomeEntry(stub.window, "settings");
  await loader.loadBootEntry(stub.window);
  await loader.loadFilePreviewEntry(stub.window, "preview#1");
  await loader.loadCharacterEditorEntry(stub.window, "char 1");

  assert.deepEqual(stub.calls, [
    { kind: "file", value: "F:\\dist\\index.html", search: undefined },
    { kind: "file", value: "F:\\dist\\index.html", search: "?mode=settings" },
    { kind: "file", value: "F:\\dist\\boot.html", search: undefined },
    {
      kind: "file",
      value: "F:\\dist\\file-preview.html",
      search: "?token=preview%231",
    },
    {
      kind: "file",
      value: "F:\\dist\\character-editor.html",
      search: "?characterId=char%201",
    },
  ]);
});
