import assert from "node:assert/strict";
import test from "node:test";
import { openSavedSessionLink } from "../../src-electron/session/session-open-link.js";
import { resolveRelatedMain } from "../../src-electron/session/session-relationship-resolver.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionOpenLinkTarget } from "../../src-shared/window/withmate-open-link.js";

// @test-value v2
// kind = "contract"
// claim = "保存世代と管理上の所属が一致する個体だけを、その所有 Window と呼出元に開く"
// oracle = { type = "contract", ref = "src-electron/session/session-open-link.ts" }
// fault = "通常 Aux と管理子の混同、旧世代や開く直前に消えた呼出元への移動"
// observable = "表示候補の親・子・呼出元、失敗理由、開窓の有無"
// observation_boundary = "public-boundary"
// scope = "個別 Session リンクの保存先解決と開窓の再照合"
// lifecycle = "permanent"
// @end-test-value
/** 保存済みの種別・世代と管理子の呼出元を照合し、開く直前に置き換わった個体にも遷移しない。 */
test("saved Session links select the exact owning window and caller", async () => {
  const parent = {
    ...buildNewSession({
      taskTitle: "Parent",
      workspaceLabel: "Fixture",
      workspacePath: "C:/fixture",
      branch: "main",
      characterId: "fixture",
      character: "Fixture",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#345678" },
      approvalMode: "never",
    }),
    id: "parent",
    incarnationId: "parent-v1",
  };
  const caller: SessionTarget = {
    kind: "main",
    sessionId: parent.id,
    incarnationId: "parent-v1",
  };
  const child = {
    id: "child",
    parentSessionId: parent.id,
    createdAt: "child-v1",
  };
  let managed = false;
  let callerPresent = true;
  let current = true;
  const lookup = {
    /** 所有 Window になる保存済み Main を返す。 */
    readMain: async (id: string) => (id === parent.id ? parent : null),
    /** 本文を読まず、子の所属と世代を返す。 */
    readAuxiliary: async (id: string) => (id === child.id ? child : null),
    /** 管理子を通常の Auxiliary へ誤って流さない。 */
    readManagedCaller: async () => (managed ? caller : null),
    /** リンクの解決中に実呼出元が消えるケースを含める。 */
    readCaller: async () => (callerPresent ? resolveRelatedMain(parent) : null),
  };
  const opened: unknown[] = [];
  /** 開く前に実際の Window と保存済み Session の組を再確認する。 */
  const open = (target: SessionOpenLinkTarget, change?: () => void) =>
    openSavedSessionLink(
      lookup,
      target,
      () => {
        assert.equal(current, true);
      },
      async (destination, assertTarget) => {
        change?.();
        await assertTarget();
        opened.push(destination);
      },
    );
  const normal = {
    kind: "session",
    sessionKind: "auxiliary",
    sessionId: "child",
    incarnationId: "child-v1",
  } as const;
  assert.deepEqual(
    await open({
      kind: "session",
      sessionKind: "main",
      sessionId: "parent",
      incarnationId: "parent-v1",
    }),
    { status: "opened" },
  );
  assert.deepEqual(await open(normal), { status: "opened" });
  managed = true;
  assert.deepEqual(await open(normal), {
    status: "failed",
    message: "The linked Session does not match its saved owner.",
  });
  const managedLink = { ...normal, sessionKind: "managed" } as const;
  assert.deepEqual(await open(managedLink), { status: "opened" });
  assert.deepEqual(await open({ ...managedLink, incarnationId: "old" }), {
    status: "failed",
    message: "The linked Session was replaced.",
  });
  assert.deepEqual(
    await open(managedLink, () => {
      callerPresent = false;
    }),
    {
      status: "failed",
      message: "The linked Session could not be opened.",
    },
  );
  callerPresent = true;
  current = false;
  assert.equal((await open(managedLink)).status, "failed");
  assert.deepEqual(opened, [
    { mainId: parent.id, mainIncarnationId: "parent-v1" },
    {
      mainId: parent.id,
      mainIncarnationId: "parent-v1",
      auxiliaryId: child.id,
    },
    {
      mainId: parent.id,
      mainIncarnationId: "parent-v1",
      auxiliaryId: child.id,
      managedSubagent: { caller, childIncarnationId: "child-v1" },
    },
  ]);
});
