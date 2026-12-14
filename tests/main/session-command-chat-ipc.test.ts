import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { registerSessionCommandChatHandlers } from "../../src-electron/ipc/session-command-chat.js";
import type { IpcHandleRegistrar } from "../../src-electron/ipc/contracts.js";
import {
  SESSION_COMMAND_CHAT_READ,
  type SessionCommandChatRead,
} from "../../src-shared/session/session-command-chat.js";

/** Auxiliary の親 Window を信頼し、子フレームや読み取り途中で所有権を失った Window には渡さない。 */
test("command chat is readable only from the main frame of its owning Session Window", async () => {
  const handlers = new Map<
    string,
    Parameters<IpcHandleRegistrar["handle"]>[1]
  >();
  const owner = {} as BrowserWindow;
  const unrelated = {} as BrowserWindow;
  const frame = {};
  const ownerWebContents = { mainFrame: frame };
  /** Window と main frame を独立に差し替えられる送信イベント。 */
  const event = (sender: object, senderFrame: object) =>
    ({ sender, senderFrame }) as IpcMainInvokeEvent;
  let active = owner;
  registerSessionCommandChatHandlers(
    {
      /** Electron を起動せず、公開されたハンドラーを呼び出す。 */
      handle: (channel, handler) => void handlers.set(channel, handler),
    },
    {
      /** 未登録の WebContents を所有 Window と区別する。 */
      resolveEventWindow: ({ sender }) =>
        sender === ownerWebContents ? owner : unrelated,
      /** 所有 Window は要求を受け付けた後でも差し替わり得る。 */
      resolveSessionWindow: (sessionId) =>
        sessionId === "main" ? active : null,
      /** Auxiliary の表示権限は自身ではなく保存上の親に属する。 */
      getConversationOwnerSessionId: async (sessionId) =>
        sessionId === "aux" ? "main" : sessionId,
    },
    /** ストア応答を返す直前の Window 差し替えを再現する。 */
    async ({ target }) => {
      if (target.kind === "auxiliary" && target.incarnationId === "closing")
        active = unrelated;
      return [];
    },
  );
  const request: SessionCommandChatRead = {
    target: {
      kind: "auxiliary",
      sessionId: "aux",
      incarnationId: "inc",
      mainSessionId: "main",
      mainIncarnationId: "main-inc",
    },
    messageSeqs: [4],
    turnIds: ["6"],
  };
  const read = handlers.get(SESSION_COMMAND_CHAT_READ)!;
  await assert.rejects(
    read(event(ownerWebContents, {}), request),
    /main frame/,
  );
  await assert.rejects(
    read(event({ mainFrame: frame }, frame), request),
    /target Session window/,
  );
  assert.deepEqual(await read(event(ownerWebContents, frame), request), []);
  await assert.rejects(
    read(event(ownerWebContents, frame), {
      ...request,
      target: { ...request.target, incarnationId: "closing" },
    }),
    /target Session window/,
  );
});
