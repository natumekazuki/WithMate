import assert from "node:assert/strict";
import test from "node:test";
import {
  openSavedSessionLink,
  resolveSessionShareTitle,
} from "../../src-electron/session/session-open-link.js";
import { resolveRelatedMain } from "../../src-electron/session/session-relationship-resolver.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";

// @test-value v2
// kind = "contract"
// claim = "保存世代と管理上の所属が一致する個体だけを、その所有 Window と呼出元に開く"
// oracle = { type = "contract", ref = "src-electron/session/session-open-link.ts" }
// fault = "通常 Aux と管理子の混同、曖昧な ID や開く直前に置き換わった個体への移動"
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
  let mainReady = true;
  let collidingMain: "saved" | "ready" | null = null;
  let managed = false;
  let callerPresent = true;
  let current = true;
  const lookup = {
    /** 所有 Window になる保存済み Main を返す。 */
    readMain: async (id: string) =>
      id === parent.id && mainReady
        ? { ...parent }
        : id === child.id && collidingMain === "ready"
          ? { ...parent, id: child.id }
          : null,
    /** 初期化中の Main も保存上の ID 重複とみなす。 */
    hasSavedMain: async (id: string) => id === child.id && !!collidingMain,
    /** 本文を読まず、子の所属と世代を返す。 */
    readAuxiliary: async (id: string) =>
      id === child.id ? { ...child } : null,
    /** 管理子を通常の Auxiliary へ誤って流さない。 */
    readManagedCaller: async () => (managed ? caller : null),
    /** リンクの解決中に実呼出元が消えるケースを含める。 */
    readCaller: async () => (callerPresent ? resolveRelatedMain(parent) : null),
  };
  const opened: unknown[] = [];
  /** 開く前に実際の Window と保存済み Session の組を再確認する。 */
  const open = (sessionId: string, change?: () => void) =>
    openSavedSessionLink(
      lookup,
      { kind: "session", sessionId },
      () => {
        assert.equal(current, true);
      },
      async (destination, assertTarget) => {
        change?.();
        await assertTarget();
        opened.push(destination);
      },
    );
  assert.deepEqual(await open(parent.id), { status: "opened" });
  assert.deepEqual(
    await open(parent.id, () => {
      parent.taskTitle = "Renamed While Waiting";
    }),
    { status: "opened" },
  );
  parent.taskTitle = "Parent";
  assert.deepEqual(await open(child.id), { status: "opened" });
  assert.deepEqual(await open("missing"), {
    status: "failed",
    message: "The linked Session could not be found.",
  });
  for (const collision of ["saved", "ready"] as const) {
    collidingMain = collision;
    assert.deepEqual(await open(child.id), {
      status: "failed",
      message: "The linked Session ID matches more than one saved Session.",
    });
  }
  collidingMain = null;
  mainReady = false;
  assert.deepEqual(await open(child.id), {
    status: "failed",
    message: "The linked Session does not match its saved owner.",
  });
  mainReady = true;
  assert.deepEqual(
    await open(child.id, () => {
      child.createdAt = "child-v2";
    }),
    {
      status: "failed",
      message: "The linked Session could not be opened.",
    },
  );
  assert.deepEqual(await open(child.id), { status: "opened" });
  managed = true;
  assert.deepEqual(await open(child.id), { status: "opened" });
  assert.equal(
    (
      await open(child.id, () => {
        callerPresent = false;
      })
    ).status,
    "failed",
  );
  callerPresent = true;
  assert.equal(
    (
      await open(parent.id, () => {
        parent.incarnationId = "parent-v2";
      })
    ).status,
    "failed",
  );
  parent.incarnationId = "parent-v1";
  current = false;
  assert.equal((await open(child.id)).status, "failed");
  assert.deepEqual(opened, [
    { mainId: parent.id, mainIncarnationId: "parent-v1" },
    { mainId: parent.id, mainIncarnationId: "parent-v1" },
    {
      mainId: parent.id,
      mainIncarnationId: "parent-v1",
      auxiliary: { id: child.id, incarnationId: "child-v1" },
    },
    {
      mainId: parent.id,
      mainIncarnationId: "parent-v1",
      auxiliary: { id: child.id, incarnationId: "child-v2" },
    },
    {
      mainId: parent.id,
      mainIncarnationId: "parent-v1",
      auxiliary: { id: child.id, incarnationId: "child-v2" },
      managedSubagent: { caller, childIncarnationId: "child-v2" },
    },
  ]);
});

// @test-value v2
// kind = "contract"
// claim = "共有メニューの保存名解決は、Main では二重読込せず保存名を返し、Auxiliary・管理子では親照合後の最新保存名と曖昧 ID・種別・世代・所有 Window を検証する"
// oracle = { type = "contract", ref = "src-electron/session/session-open-link.ts" }
// fault = "Main の保存名取得で同じ Session を再読込する、または Auxiliary の親照合待機中に変更された旧タイトルや不正な対象を返す"
// observable = "readMain/readAuxiliary の呼出回数と resolveSessionShareTitle の返却タイトル"
// observation_boundary = "public-boundary"
// scope = "Session 共有メニューの保存名解決と一回読込・待機後再確認・保護条件の維持"
// lifecycle = "permanent"
// @end-test-value
/** Main では二重読込せず、Auxiliary では親照合待機中のタイトル変更を検出し、不正な対象を拒否する。 */
test("resolveSessionShareTitle avoids Main refetch while rechecking Auxiliary after parent lookup", async () => {
  const parent = {
    ...buildNewSession({
      taskTitle: "Parent Title",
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
    title: "Child Title",
  };
  let collidingMain = false;
  let managed = false;
  let onParentRead: (() => void | Promise<void>) | null = null;
  const mainReads: string[] = [];
  const auxiliaryReads: string[] = [];
  const lookup = {
    /** Main の読込回数を記録しながら保存済み個体を返す。 */
    readMain: async (id: string) => {
      mainReads.push(id);
      if (id === parent.id) {
        await onParentRead?.();
        return { ...parent };
      }
      return null;
    },
    /** 初期化中 Main との ID 衝突を再現する。 */
    hasSavedMain: async (id: string) => id === child.id && collidingMain,
    /** Auxiliary の読込回数を記録しながら保存済みメタデータを返す。 */
    readAuxiliary: async (id: string) => {
      auxiliaryReads.push(id);
      return id === child.id ? { ...child } : null;
    },
    /** 通常 Aux と管理子を切り替える。 */
    readManagedCaller: async () => (managed ? caller : null),
    /** 管理子の実呼出元を返す。 */
    readCaller: async () => resolveRelatedMain(parent),
  };

  assert.equal(
    await resolveSessionShareTitle(
      lookup,
      {
        kind: "session",
        sessionKind: "main",
        sessionId: parent.id,
        incarnationId: "parent-v1",
      },
      (destination) => destination.mainId === parent.id,
    ),
    "Parent Title",
  );
  assert.deepEqual(mainReads, [parent.id]);
  assert.deepEqual(auxiliaryReads, [parent.id]);

  // 親の非同期照合を待っている間に Auxiliary のタイトルが変わった場合、変更後の保存名を返す。
  let releaseParentRead!: () => void;
  const parentReadGate = new Promise<void>((resolve) => {
    releaseParentRead = resolve;
  });
  let parentReadStarted!: () => void;
  const onParentReadStarted = new Promise<void>((resolve) => {
    parentReadStarted = resolve;
  });
  onParentRead = async () => {
    parentReadStarted();
    await parentReadGate;
  };
  mainReads.length = 0;
  auxiliaryReads.length = 0;
  const resolvingRenamedChild = resolveSessionShareTitle(
    lookup,
    {
      kind: "session",
      sessionKind: "auxiliary",
      sessionId: child.id,
      incarnationId: "child-v1",
    },
    (destination) => destination.mainId === parent.id,
  );
  await onParentReadStarted;
  child.title = "Renamed Child Title";
  releaseParentRead();
  assert.equal(await resolvingRenamedChild, "Renamed Child Title");
  assert.deepEqual(mainReads, [child.id, parent.id]);
  assert.deepEqual(auxiliaryReads, [child.id, child.id]);
  onParentRead = null;

  managed = true;
  child.title = "";
  mainReads.length = 0;
  auxiliaryReads.length = 0;
  assert.equal(
    await resolveSessionShareTitle(
      lookup,
      {
        kind: "session",
        sessionKind: "managed",
        sessionId: child.id,
        incarnationId: "child-v1",
      },
      (destination) => destination.mainId === parent.id,
    ),
    "",
  );
  assert.deepEqual(mainReads, [child.id, parent.id]);
  assert.deepEqual(auxiliaryReads, [child.id, child.id]);

  // 種別違い、別世代、所有 Window 不一致、曖昧 ID はいずれも拒否する。
  assert.equal(
    await resolveSessionShareTitle(
      lookup,
      {
        kind: "session",
        sessionKind: "auxiliary",
        sessionId: child.id,
        incarnationId: "child-v1",
      },
      () => true,
    ),
    null,
  );
  assert.equal(
    await resolveSessionShareTitle(
      lookup,
      {
        kind: "session",
        sessionKind: "managed",
        sessionId: child.id,
        incarnationId: "child-v2",
      },
      () => true,
    ),
    null,
  );
  assert.equal(
    await resolveSessionShareTitle(
      lookup,
      {
        kind: "session",
        sessionKind: "managed",
        sessionId: child.id,
        incarnationId: "child-v1",
      },
      () => false,
    ),
    null,
  );
  collidingMain = true;
  assert.equal(
    await resolveSessionShareTitle(
      lookup,
      {
        kind: "session",
        sessionKind: "managed",
        sessionId: child.id,
        incarnationId: "child-v1",
      },
      () => true,
    ),
    null,
  );
});
