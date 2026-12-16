import assert from "node:assert/strict";
import test from "node:test";
import type { IpcMainInvokeEvent, Session } from "electron";
import type { IpcHandleRegistrar } from "../../src-electron/ipc/contracts.js";
import { registerMarkdownOpenLinkHandler } from "../../src-electron/ipc/markdown-open-link.js";
import { registerHtmlPreviewSession } from "../../src-electron/files/html-preview-isolation.js";
import { WITHMATE_OPEN_LINK_CHANNEL } from "../../src-shared/window/withmate-open-link.js";

/** メイン文書だけが保存PRへ遷移でき、版や操作を持つURLは表示ルートに渡さない。 */
test("the internal Markdown IPC opens only a saved PR from a current app document", async () => {
  const prId = "a2026af5-c12a-4e8d-ae7e-11bb3da2cc9a";
  const target = `withmate://open/local-pr/${prId}`;
  const frame = { url: "file:///fixture/session.html?sessionId=main" };
  const sender = { session: {} as Session, mainFrame: frame };
  const appEvent = {
    sender,
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
  const handlers = new Map<
    string,
    Parameters<IpcHandleRegistrar["handle"]>[1]
  >();
  const opened: string[] = [];
  registerMarkdownOpenLinkHandler(
    { handle: handlers.set.bind(handlers) },
    (event) => assert.equal(event, appEvent),
    async (pr, assertCurrent) => {
      await assertCurrent();
      opened.push(pr.prId);
      return { status: "opened" };
    },
  );
  const invoke = handlers.get(WITHMATE_OPEN_LINK_CHANNEL)!;

  assert.deepEqual(await invoke(appEvent, target), { status: "opened" });
  assert.deepEqual(await invoke(appEvent, `${target}?version=1`), {
    status: "failed",
    message: "This Pull Request link is invalid.",
  });
  assert.deepEqual(
    await invoke(appEvent, target.replace("local-pr", "approve")),
    {
      status: "failed",
      message: "This WithMate link is not supported.",
    },
  );
  const subframe = {
    ...appEvent,
    senderFrame: { ...frame },
  } as IpcMainInvokeEvent;
  await assert.rejects(
    async () => invoke(subframe, target),
    /current app document/,
  );
  registerHtmlPreviewSession(sender.session);
  await assert.rejects(
    async () => invoke(appEvent, target),
    /HTML content cannot use WithMate IPC/,
  );
  assert.deepEqual(opened, [prId]);
});
