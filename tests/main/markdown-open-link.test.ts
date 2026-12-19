import assert from "node:assert/strict";
import test from "node:test";
import type { IpcMainInvokeEvent, Session } from "electron";
import type { IpcHandleRegistrar } from "../../src-electron/ipc/contracts.js";
import { registerMarkdownOpenLinkHandler } from "../../src-electron/ipc/markdown-open-link.js";
import { registerHtmlPreviewSession } from "../../src-electron/files/html-preview-isolation.js";
import {
  WITHMATE_OPEN_LINK_CHANNEL,
  formatWithMateMarkdownLink,
} from "../../src-shared/window/withmate-open-link.js";

/** メイン文書だけが保存先へ遷移でき、版、操作や位置を持つURLは表示ルートに渡さない。 */
test("the internal Markdown IPC opens saved PR and Session targets only from a current app document", async () => {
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
    async (session, assertCurrent) => {
      await assertCurrent();
      opened.push(
        `${session.sessionKind}:${session.sessionId}:${session.incarnationId}`,
      );
      return { status: "opened" };
    },
    async (coordination, assertCurrent) => {
      await assertCurrent();
      opened.push(
        `consultation:${coordination.id}:${coordination.initiator.incarnationId}`,
      );
      return { status: "opened" };
    },
    async (schedule, assertCurrent) => {
      await assertCurrent();
      assert.deepEqual(schedule.target, {
        kind: "auxiliary",
        sessionId: "child",
        incarnationId: "2026/12/20 03:32",
        mainSessionId: "parent",
        mainIncarnationId: "main (saved)",
      });
      opened.push(schedule.id);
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
  const session =
    "withmate://open/session/auxiliary/child?incarnation=2026%2F12%2F20%2003%3A32";
  assert.equal(
    formatWithMateMarkdownLink("[Child]", {
      kind: "session",
      sessionKind: "auxiliary",
      sessionId: "child",
      incarnationId: "2026/12/20 03:32",
    }),
    `[\\[Child\\]](${session})`,
  );
  assert.deepEqual(await invoke(appEvent, session), { status: "opened" });
  for (const suffix of ["&action=run", "&incarnation=other", "#message"]) {
    assert.deepEqual(await invoke(appEvent, session + suffix), {
      status: "failed",
      message: "This Session link is invalid.",
    });
  }
  const consultation = `withmate://open/coordination/${prId}/auxiliary/child?incarnation=2026%2F12%2F20%2003%3A32%28saved%29`;
  assert.deepEqual(await invoke(appEvent, consultation), { status: "opened" });
  for (const suffix of ["&action=answer", "&revision=1", "#answer"]) {
    assert.deepEqual(await invoke(appEvent, consultation + suffix), {
      status: "failed",
      message: "This Consultation link is invalid.",
    });
  }
  const scheduleId = "11111111-1111-1111-1111-111111111111";
  const schedule = `withmate://open/schedule/${scheduleId}/auxiliary/child?incarnation=2026%2F12%2F20%2003%3A32`;
  const savedSchedule = `${schedule}&main=parent&mainIncarnation=main%20%28saved%29`;
  assert.deepEqual(await invoke(appEvent, savedSchedule), { status: "opened" });
  for (const invalid of [
    schedule,
    savedSchedule.replace(scheduleId, "not-a-schedule-id"),
    savedSchedule + "&action=run",
    savedSchedule + "#attempt",
  ]) {
    assert.deepEqual(await invoke(appEvent, invalid), {
      status: "failed",
      message: "This Schedule link is invalid.",
    });
  }
  registerHtmlPreviewSession(sender.session);
  await assert.rejects(
    async () => invoke(appEvent, savedSchedule),
    /HTML content cannot use WithMate IPC/,
  );
  assert.deepEqual(opened, [
    prId,
    "auxiliary:child:2026/12/20 03:32",
    `consultation:${prId}:2026/12/20 03:32(saved)`,
    scheduleId,
  ]);
});
