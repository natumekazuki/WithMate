import assert from "node:assert/strict";
import test from "node:test";
import {
  buildNewSession,
  projectSessionSummary,
} from "../../src-shared/session/session-state.js";
import { readSessionFileExplorerContext } from "../../src-electron/files/session-file-explorer-context.js";

/** 追加ディレクトリを一つ許可した Main の一覧向け情報を作る。 */
function mainSummary() {
  return projectSessionSummary({
    ...buildNewSession({
      id: "main",
      taskTitle: "Files",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#abcdef" },
      approvalMode: "untrusted",
      allowedAdditionalDirectories: ["C:/main-only"],
    }),
    incarnationId: "owner-1",
  });
}

// @test-value v2
// kind = "contract"
// claim = "FilesのMainとAuxiliary認可は現在の親incarnation・保存済みCrew起点・共通の許可rootを返し、親削除と読取失敗を成功へ変更しない"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-context.ts: readSessionFileExplorerContext" }
// fault = "Auxiliaryの古い個別root集合や削除済み親を再利用する"
// observable = "再読込したFiles contextの親ID・incarnation・workspace・許可root、nullと例外"
// observation_boundary = "public-boundary"
// scope = "readSessionFileExplorerContextのMainとAuxiliary owner解決"
// lifecycle = "permanent"
// impact = "共有一覧で取り消したファイル権限がAuxiliaryで残ることを防ぐ"
// distinction = "既存Explorer testはcontextを直接注入し、保存metadataからの親とroot集合の選択を通らない"
// @end-test-value
/** Main と Auxiliary が現在の親の保存情報を使い、親の不在や読み込み失敗を隠さないことを確認する。 */
test("Files contextはMainとAuxiliaryで現在の親の許可を使用する", async () => {
  let parent = mainSummary();
  let exists = true;
  const auxiliary = { parentSessionId: "main" };
  const reads = {
    /** この検証では保存世代を固定する。 */
    assertCurrent() {},
    /** Auxiliary の識別子から親の識別子を解決する。 */
    getAuxiliaryMetadata: async (id: string) =>
      id === "aux" ? auxiliary : null,
    /** 親の差し替えと削除を反映した Main の保存情報を返す。 */
    getSessionSummary: async (id: string) =>
      exists && id === "main" ? parent : null,
  };
  assert.deepEqual(await readSessionFileExplorerContext("main", reads), {
    workspacePath: "C:/workspace",
    parentSessionId: "main",
    parentIncarnationId: "owner-1",
    crewRootSessionId: "main",
    allowedAdditionalDirectories: ["C:/main-only"],
  });
  assert.deepEqual(
    (await readSessionFileExplorerContext("aux", reads))
      ?.allowedAdditionalDirectories,
    ["C:/main-only"],
  );
  parent = {
    ...parent,
    incarnationId: "owner-2",
    rootSessionId: "crew-root",
    parentSessionId: "crew-root",
    sessionRole: "executor",
    workspacePath: "C:/replacement",
    allowedAdditionalDirectories: [],
  };
  assert.deepEqual(await readSessionFileExplorerContext("aux", reads), {
    workspacePath: "C:/replacement",
    parentSessionId: "main",
    parentIncarnationId: "owner-2",
    crewRootSessionId: "crew-root",
    allowedAdditionalDirectories: [],
  });
  exists = false;
  assert.equal(await readSessionFileExplorerContext("aux", reads), null);
  await assert.rejects(
    readSessionFileExplorerContext("aux", {
      ...reads,
      /** Auxiliary の保存情報の取得に失敗する状況を作る。 */ getAuxiliaryMetadata:
        async () => {
          throw new Error("Invalid Character snapshot");
        },
    }),
    /Invalid Character snapshot/,
  );
  await assert.rejects(
    readSessionFileExplorerContext("main", {
      ...reads,
      /** Main の保存情報の取得に失敗する状況を作る。 */ getSessionSummary:
        async () => {
          throw new Error("Storage read failed");
        },
    }),
    /Storage read failed/,
  );
});

// @test-value v2
// kind = "invariant"
// claim = "Files contextのAuxiliaryまたは親metadataを待つ間のstorage generation交換は旧rootを返さず失敗する"
// oracle = { type = "contract", ref = "src-electron/files/session-file-explorer-context.ts: readSessionFileExplorerContext" }
// fault = "metadataのawait後にcurrent ownerを確認せず旧generationの認可を使用する"
// observable = "各読取待機後のgeneration拒否Error"
// observation_boundary = "public-boundary"
// scope = "readSessionFileExplorerContextの非同期storage owner境界"
// lifecycle = "permanent"
// risk_tags = ["authorization"]
// impact = "DB reset後に旧generationのファイル権限が継続することを防ぐ"
// distinction = "Explorerのrealpathとfile revision検査はDB owner交換自体を観測しない"
// @end-test-value
/** どちらの非同期読み込み中でも所有者の世代が変わった時点で、古い許可を返さず拒否することを確認する。 */
test("Files contextはどちらのmetadata待機後もgenerationを再確認する", async () => {
  const parent = {
    ...mainSummary(),
    incarnationId: "old-owner",
    workspacePath: "C:/old",
  };
  for (const stage of ["auxiliary", "parent"] as const) {
    let active = true;
    const result = readSessionFileExplorerContext("aux", {
      /** 一時停止中に失効した保存世代での読み取りを拒否する。 */
      assertCurrent: () => {
        if (!active) throw new Error("Storage generation changed");
      },
      /** Auxiliary の読み取り中に世代を変えるケースを再現する。 */
      getAuxiliaryMetadata: async () => {
        if (stage === "auxiliary") active = false;
        return { parentSessionId: "main" };
      },
      /** 古い親の情報を返す直前に保存世代を失効させる。 */
      getSessionSummary: async () => {
        active = false;
        return parent;
      },
    });
    await assert.rejects(result, /Storage generation changed/);
  }
});
