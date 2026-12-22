import assert from "node:assert/strict";
import test from "node:test";

import {
  advanceAttentionAnnouncement,
  initialAttentionAnnouncementState,
  resolveConversationAttentionEntries,
  type AttentionAnnouncementState,
} from "../../src/chat/conversation-attention.js";

/** 既定の未通知状態を起点に、ケースごとの Session と要求から通知候補を組み立てる。 */
const entriesFor = (
  input: Partial<
    Parameters<typeof resolveConversationAttentionEntries>[0]
  > = {},
) =>
  resolveConversationAttentionEntries({
    sessionId: "main",
    approvalRequestId: "",
    blockingElicitationRequestIds: "",
    optionalElicitationRequestIds: "",
    hasUnreadMessages: false,
    ...input,
  });

/** 会話非表示中の新しい要求だけを読み上げ、解決・再描画・会話切替で読み上げを正しく制御する。 */
test("conversation attention announces each hidden request once and clears resolved ones", () => {
  let state: AttentionAnnouncementState = initialAttentionAnnouncementState;
  /** 一段進めた通知状態から、連番が増えたかどうかと表示文言を返す。 */
  const step = (
    entries: ReturnType<typeof entriesFor>,
    hidden: boolean,
    label = "Main",
  ) => {
    const previous = state.serial;
    state = advanceAttentionAnnouncement(state, entries, hidden, label);
    return { announced: state.serial > previous, message: state.message };
  };

  assert.deepEqual(
    step(entriesFor({ approvalRequestId: "approval-1" }), true),
    {
      announced: true,
      message:
        "Main: Approval required. Show the chat from the Action Dock to respond.",
    },
  );
  assert.equal(
    step(entriesFor({ approvalRequestId: "approval-1" }), true).announced,
    false,
    "re-render keeps the same request quiet",
  );
  assert.deepEqual(
    step(entriesFor(), true),
    { announced: false, message: "" },
    "resolution clears the stale text",
  );
  assert.deepEqual(
    step(entriesFor({ approvalRequestId: "approval-2" }), true),
    {
      announced: true,
      message:
        "Main: Approval required. Show the chat from the Action Dock to respond.",
    },
    "a different request with the same wording is announced again",
  );

  assert.deepEqual(
    step(
      entriesFor({ approvalRequestId: "approval-3", hasUnreadMessages: true }),
      true,
    ),
    {
      announced: true,
      message:
        "Main: Approval required, New messages. Show the chat from the Action Dock to respond.",
    },
  );
  assert.deepEqual(
    step(entriesFor({ hasUnreadMessages: true }), true),
    { announced: false, message: "" },
    "resolving one announced request clears the text even while another entry remains",
  );
  assert.deepEqual(
    step(entriesFor({ approvalRequestId: "approval-2" }), true),
    {
      announced: true,
      message:
        "Main: Approval required. Show the chat from the Action Dock to respond.",
    },
  );
  assert.deepEqual(
    step(
      entriesFor({
        approvalRequestId: "approval-2",
        optionalElicitationRequestIds: "question-1",
      }),
      true,
    ),
    {
      announced: true,
      message:
        "Main: Input requested. Show the chat from the Action Dock to respond.",
    },
    "only the new nonblocking question is announced and it is not reported as required",
  );
  assert.deepEqual(
    step(entriesFor({ blockingElicitationRequestIds: "question-2" }), true),
    {
      announced: true,
      message:
        "Main: Input required. Show the chat from the Action Dock to respond.",
    },
  );

  assert.deepEqual(
    step(
      entriesFor({
        blockingElicitationRequestIds: "question-2",
        hasUnreadMessages: true,
      }),
      false,
    ),
    { announced: false, message: "" },
  );
  assert.deepEqual(
    step(
      entriesFor({
        blockingElicitationRequestIds: "question-2",
        hasUnreadMessages: true,
      }),
      true,
    ),
    {
      announced: false,
      message: "",
    },
    "requests seen while the conversation was visible stay quiet after hiding it again",
  );

  assert.deepEqual(
    step(
      entriesFor({ sessionId: "aux-1", approvalRequestId: "approval-2" }),
      true,
      "Aux · Review",
    ),
    {
      announced: true,
      message:
        "Aux · Review: Approval required. Show the chat from the Action Dock to respond.",
    },
    "the same request id in another conversation is a different request",
  );
  assert.deepEqual(
    step(
      entriesFor({
        sessionId: "aux-1",
        approvalRequestId: "approval-2",
        hasUnreadMessages: true,
      }),
      true,
      "Aux · Review",
    ),
    {
      announced: true,
      message:
        "Aux · Review: New messages. Show the chat from the Action Dock to read them.",
    },
  );
});
