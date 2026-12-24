import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { useMainAuxiliaryRuntimeSession } from "../../src/chat/auxiliary/auxiliary-render-projections.js";
import { buildMainAuxiliaryRuntimeSession } from "../../src/chat/auxiliary/auxiliary-runtime-projection.js";
import type { AuxiliarySession } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { Session } from "../../src-shared/session/session-state.js";

/** 実行中の Auxiliary と独立した会話内容を作り、対象ケースが必要とする値だけを上書きできるようにする。 */
function createAuxiliarySession(
  overrides: Partial<AuxiliarySession> = {},
): AuxiliarySession {
  return {
    id: "auxiliary-1",
    parentSessionId: "parent-1",
    runState: "running",
    title: "Auxiliary Session",
    provider: "codex",
    catalogRevision: 2,
    model: "gpt-test",
    reasoningEffort: "low",
    approvalMode: "never",
    codexSandboxMode: "workspace-write",
    codexSpeed: "standard",
    codexReviewer: "user",
    customAgentName: "",
    threadId: "thread-1",
    composerDraft: "",
    messages: [{ role: "assistant", text: "auxiliary response" }],
    displayAfterMessageIndex: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

/** Auxiliary と区別できる会話・実行設定・Character のスナップショットを持つ親 Session を作る。 */
function createSession(): Session {
  return {
    id: "session-1",
    taskTitle: "Main Session",
    status: "idle",
    updatedAt: "2026-01-01T00:00:00.000Z",
    provider: "provider-main",
    catalogRevision: 1,
    workspaceLabel: "WithMate",
    workspacePath: "C:/workspace",
    branch: "main",
    sessionKind: "default",
    accessMode: "active",
    sourceSchemaVersion: 4,
    isPinned: false,
    characterId: "char-1",
    character: "Test",
    characterIconPath: "",
    characterThemeColors: { main: "#000", sub: "#fff" },
    characterRuntimeSnapshot: {
      characterId: "char-1",
      name: "Test",
      description: "Auxiliary projection character snapshot",
      iconFilePath: "",
      theme: { main: "#000", sub: "#fff" },
      definitionMarkdown:
        "# Character\n\nAuxiliary projection keeps this prompt.",
      definitionSha256: "character-sha",
      definitionByteSize: 51,
      snapshotAt: "2026-01-01T00:00:00.000Z",
    },
    runState: "idle",
    approvalMode: "on-request",
    codexSandboxMode: "workspace-write",
    codexSpeed: "standard",
    codexReviewer: "user",
    model: "gpt-main",
    reasoningEffort: "medium",
    customAgentName: "",
    allowedAdditionalDirectories: [],
    threadId: "session-thread",
    messages: [{ role: "user", text: "hello" }],
    stream: [{ mood: "spark", time: "2026-01-01T00:00:00.000Z", text: "..." }],
  };
}

/** ページ化された Auxiliary を表示しても、親の履歴件数や最新ユーザーメッセージを引き継がず、Auxiliary 自身の識別情報とページ範囲を使う。 */
test("Auxiliaryのpaged projectionは自身の履歴数とownerを使用する", () => {
  const parent = {
    ...createSession(),
    incarnationId: "parent-incarnation",
    messageCount: 1000,
    latestUserMessage: { role: "user" as const, text: "main request" },
  };
  const auxiliary = createAuxiliarySession({
    messageCount: 200,
    messages: [{ role: "assistant", text: "auxiliary", historyIndex: 199 }],
  });
  const projection = buildMainAuxiliaryRuntimeSession(parent, auxiliary);
  assert.equal(projection.id, auxiliary.id);
  assert.equal(projection.incarnationId, auxiliary.createdAt);
  assert.equal(projection.messageCount, 200);
  assert.equal(projection.messages, auxiliary.messages);
  assert.equal(projection.latestUserMessage, undefined);
});

/** 下書きや表示アンカーだけの更新では投影参照を維持し、メッセージやモデルが変われば投影を更新することを確認する。 */
test("Auxiliary runtime projection は draft-only 更新で参照を維持する", async () => {
  const previousActEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousNode = globalThis.Node;
  const previousNavigator = globalThis.navigator;
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
  });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: dom.window.Node,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });

  const root = createRoot(
    dom.window.document.getElementById("root") as HTMLElement,
  );
  const mainSession = createSession();
  let latestProjection: {
    mainRuntime: Session | null;
  } | null = null;

  /** 描画されるべき投影を実際のフックから取得し、DOM を増やさずアサーションから参照できるようにする。 */
  function ProjectionProbe({
    activeSession,
  }: {
    activeSession: AuxiliarySession;
  }) {
    latestProjection = {
      mainRuntime: useMainAuxiliaryRuntimeSession(mainSession, activeSession),
    };
    return null;
  }

  /** 指定された Auxiliary で React の再描画を完了させ、その描画でフックが返した投影を取得する。 */
  const renderProjection = async (activeSession: AuxiliarySession) => {
    await act(async () => {
      root.render(React.createElement(ProjectionProbe, { activeSession }));
    });
    assert.ok(latestProjection);
    return latestProjection;
  };

  try {
    const initialSession = createAuxiliarySession();
    const initial = await renderProjection(initialSession);
    const draftOnly = await renderProjection({
      ...initialSession,
      composerDraft: "typing",
      updatedAt: "2026-01-03T00:00:00.000Z",
    });

    assert.equal(draftOnly.mainRuntime, initial.mainRuntime);

    const transcriptChanged = await renderProjection({
      ...initialSession,
      composerDraft: "typing",
      messages: [
        ...initialSession.messages,
        { role: "user", text: "next message" },
      ],
    });
    assert.notEqual(transcriptChanged.mainRuntime, draftOnly.mainRuntime);

    const runtimeChanged = await renderProjection({
      ...initialSession,
      messages:
        transcriptChanged.mainRuntime?.messages ?? initialSession.messages,
      model: "gpt-next",
    });
    assert.notEqual(runtimeChanged.mainRuntime, transcriptChanged.mainRuntime);

    const anchorChanged = await renderProjection({
      ...initialSession,
      messages: runtimeChanged.mainRuntime?.messages ?? initialSession.messages,
      model: "gpt-next",
      displayAfterMessageIndex: 4,
    });
    assert.equal(anchorChanged.mainRuntime, runtimeChanged.mainRuntime);
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.window.close();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "Node", {
      configurable: true,
      value: previousNode,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

/** Auxiliary 側に Character の保存スナップショットがあるとき、表示名・アイコン・テーマが親の情報に戻らないことを確認する。 */
test("Auxiliary runtime projectionはCharacter snapshotの表示情報を保持する", () => {
  const parent = createSession();
  const auxiliary = createAuxiliarySession();
  const snapshot = {
    ...parent.characterRuntimeSnapshot!,
    characterId: "character-aux",
    name: "Auxiliary Character",
    iconFilePath: "auxiliary/icon.png",
    theme: { main: "#111111", sub: "#222222" },
  };
  const projection = buildMainAuxiliaryRuntimeSession(parent, {
    ...auxiliary,
    characterId: snapshot.characterId,
    characterRuntimeSnapshot: snapshot,
  });

  assert.equal(projection.characterId, snapshot.characterId);
  assert.equal(projection.character, snapshot.name);
  assert.equal(projection.characterIconPath, snapshot.iconFilePath);
  assert.deepEqual(projection.characterThemeColors, snapshot.theme);
  assert.deepEqual(projection.characterRuntimeSnapshot, snapshot);
});

/** Auxiliary の実行・会話情報と親のタイトル・共有ディレクトリを組み合わせ、親のストリームは表示に引き継がない。 */
test("buildAuxiliaryRuntimeSessionProjection main keeps runtime projection diff fields", () => {
  const parent = {
    ...createSession(),
    allowedAdditionalDirectories: ["C:/shared-main"],
  };
  const auxiliary = createAuxiliarySession();

  const projection = buildMainAuxiliaryRuntimeSession(parent, auxiliary);

  assert.equal(projection.id, auxiliary.id);
  assert.equal(projection.provider, auxiliary.provider);
  assert.equal(projection.model, auxiliary.model);
  assert.equal(projection.threadId, auxiliary.threadId);
  assert.deepEqual(projection.messages, auxiliary.messages);
  assert.deepEqual(projection.allowedAdditionalDirectories, ["C:/shared-main"]);
  assert.equal(projection.status, "running");
  assert.equal(projection.taskTitle, parent.taskTitle);
  assert.deepEqual(
    projection.characterRuntimeSnapshot,
    parent.characterRuntimeSnapshot,
  );
  assert.deepEqual(projection.stream, []);
});

/** Auxiliary の idle と error の実行状態はそのまま保持し、どちらも表示上は実行中ではない状態にする。 */
test("buildAuxiliaryRuntimeSessionProjection main maps non-running auxiliary to idle status", () => {
  for (const runState of ["idle", "error"] as const) {
    const parent = createSession();
    const auxiliary = createAuxiliarySession();

    const projection = buildMainAuxiliaryRuntimeSession(parent, {
      ...auxiliary,
      runState,
    });

    assert.equal(projection.runState, runState);
    assert.equal(projection.status, "idle");
  }
});
