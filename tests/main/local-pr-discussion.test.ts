import assert from "node:assert/strict";
import test from "node:test";
import type { LocalPrComment } from "../../src-shared/local-pr/local-pr-contract.js";
import { extractComposerAttachmentReferenceCandidates } from "../../src-shared/files/path-reference.js";
import { buildLocalPrDiscussionMessage } from "../../src-electron/local-pr/local-pr-discussion.js";

const prId = "fdbd5eb3-4f6d-411f-9bb5-a04e70ea2933";
const comment: LocalPrComment = {
  id: "29860628-46e6-47a7-99b5-d90906e755fd",
  author: { kind: "user" },
  version: 1,
  draft: false,
  replyTo: null,
  anchor: null,
  createdAt: "",
  updatedAt: "",
  body: "PR全体を確認して",
};

/** 投稿者の本文を通常の入力として残し、PR 全体には差分の指示や余分な位置情報を足さない。 */
test("Local PR general comment delivers the user's text and submitted version", () => {
  assert.equal(
    buildLocalPrDiscussionMessage(prId, comment),
    `PR全体を確認して\n\nLocal PR ${prId} v1`,
  );
});

/** ファイル全体では行番号を作らず、本文が明示した添付以外を自動添付しない。 */
test("Local PR file context cannot create an extra attachment reference", () => {
  const body = "ここを確認して\n@notes.txt";
  const message = buildLocalPrDiscussionMessage(prId, {
    ...comment,
    body,
    version: 2,
    anchor: {
      mode: "previous",
      path: "src/ @private.ts",
      side: "before",
      startLine: null,
      endLine: null,
    },
  });
  assert.equal(
    message,
    `${body}\n\nLocal PR ${prId} v2 · src/ &#64;private.ts · Since Previous · Whole File`,
  );
  assert.deepEqual(
    extractComposerAttachmentReferenceCandidates(message),
    extractComposerAttachmentReferenceCandidates(body),
  );
});
