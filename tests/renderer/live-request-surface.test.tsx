import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type {
  ElicitationRecord,
  LiveApprovalRequest,
  LiveElicitationRequest,
  LiveElicitationSelectField,
} from "../../src-shared/session/runtime-state.js";
import {
  InlineResponseContent,
  LiveRequestSurface,
  type LiveRequestSurfaceProps,
  type LiveElicitationDrafts,
} from "../../src/chat/runtime/live-request-surface.js";
import { MessageRichText } from "../../src/ui/markdown/MessageRichText.js";
import {
  getShortcutDispatcher,
  SHORTCUT_COMMAND_IDS,
} from "../../src/settings/shortcut-registry.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 質問フォームをJSDOMに描画し、Provider宛ての回答と会話表示用の来歴を別々に集める。 */
async function mountElicitation(
  request: LiveElicitationRequest,
  initialProps: Partial<LiveRequestSurfaceProps> = {},
) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    pretendToBeVisual: true,
  });
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  const previousNode = globalThis.Node;
  const previousEvent = globalThis.Event;
  const previousMouseEvent = globalThis.MouseEvent;
  globalThis.window = dom.window as unknown as Window & typeof globalThis;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  globalThis.Event = dom.window.Event;
  globalThis.MouseEvent = dom.window.MouseEvent;
  const container = dom.window.document.getElementById("root")!;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container);
  const responses: unknown[] = [];
  const answerPresentations: unknown[] = [];
  /** 同じ画面に新しい質問または状態を反映し、テストごとに必要な操作だけ差し替える。 */
  const render = async (
    nextRequest: LiveElicitationRequest,
    props: Partial<LiveRequestSurfaceProps> = {},
  ) => {
    await act(async () =>
      root.render(
        React.createElement(LiveRequestSurface, {
          liveApprovalRequest: null,
          approvalActionRequestId: null,
          liveElicitationRequest: nextRequest,
          elicitationActionRequestId: null,
          /** 質問のテストでは承認の解決を扱わない。 */
          onResolveLiveApproval() {},
          /** Providerへ送る回答と、候補の選び方を伝える画面用情報を切り分けて記録する。 */
          onResolveLiveElicitation(_request, response) {
            const { answerPresentation, ...providerResponse } = response;
            responses.push(providerResponse);
            answerPresentations.push(answerPresentation);
          },
          ...props,
        }),
      ),
    );
  };
  await render(request, initialProps);
  return {
    container,
    dom,
    responses,
    answerPresentations,
    render,
    /** Reactをアンマウントして購読を解除し、グローバルのDOM設定を戻す。 */
    async cleanup() {
      await act(async () => root.unmount());
      globalThis.window = previousWindow;
      globalThis.document = previousDocument;
      globalThis.HTMLElement = previousHTMLElement;
      globalThis.Node = previousNode;
      globalThis.Event = previousEvent;
      globalThis.MouseEvent = previousMouseEvent;
      dom.window.close();
    },
  };
}

/** ネイティブsetterを使ってReactの制御入力に利用者の文字入力として届ける。 */
async function enterText(
  dom: JSDOM,
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    const prototype =
      input.tagName === "TEXTAREA"
        ? dom.window.HTMLTextAreaElement.prototype
        : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
      input,
      value,
    );
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
}

/** 表示されているSubmitを通じて現在の質問への回答を確定する。 */
async function submit(container: HTMLElement) {
  const button = [
    ...container.querySelectorAll<HTMLButtonElement>("button"),
  ].find((candidate) => candidate.textContent === "Submit");
  assert.ok(button);
  await act(async () => button.click());
}

/** 貼り付け先の入力欄に、指定ファイルを含むクリップボードイベントを送る。 */
async function pasteFiles(
  dom: JSDOM,
  input: HTMLTextAreaElement,
  files: Array<{
    name: string;
    type: string;
    /** 貼付ファイルの内容をバイト列として読み出す。 */
    arrayBuffer(): Promise<ArrayBuffer>;
  }>,
) {
  const event = new dom.window.Event("paste", {
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "clipboardData", {
    value: { files, items: [] },
  });
  await act(async () => {
    input.dispatchEvent(event);
  });
  return event;
}

// @test-value v2
// kind = "contract"
// claim = "候補と同じ文字列を自由入力で送った場合も候補の選択とは区別して回答表示用情報を渡す"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms" }
// fault = "自由入力を候補の選択と誤認するか、送信値を変更する"
// observable = "同一文字列の候補選択・自由入力それぞれの回答と表示用情報"
// observation_boundary = "component-behavior"
// scope = "question answer presentation"
// lifecycle = "permanent"
// impact = "実際に選んでいない候補を履歴で選択済みと誤認する"
// distinction = "payloadだけの確認では同じ値の入力方法を区別できない"
// @end-test-value
/** 候補と同じ文字列でも、候補選択か自由記述かを会話表示用の情報で区別することを確認する。 */
test("question response distinguishes a choice from identical custom text", async () => {
  const mounted = await mountElicitation({
    requestId: "same",
    provider: "claude",
    kind: "question",
    mode: "form",
    message: "Choose",
    fields: [
      {
        type: "select",
        name: "choice",
        title: "Choice",
        required: true,
        allowFreeText: true,
        options: [{ value: "same", label: "Same" }],
      },
    ],
  });
  try {
    const radios = mounted.container.querySelectorAll<HTMLInputElement>(
      'input[type="radio"]',
    );
    const input = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Choice Custom Answer"]',
    );
    assert.ok(input);
    await act(async () => radios[0].click());
    await submit(mounted.container);
    await enterText(mounted.dom, input, "same");
    await act(async () => radios[1].click());
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { choice: "same" } },
      { action: "accept", content: { choice: "same" } },
    ]);
    assert.deepEqual(mounted.answerPresentations, [
      { choice: { selected: [0], text: [] } },
      { choice: { selected: [], text: ["same"] } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

/** 名前とMIME型を指定した貼付ファイルを作り、保存先で元ファイルを識別できるようにする。 */
function pastedFile(name: string, type: string) {
  return {
    name,
    type,
    /** 貼付モックの本文としてファイル名のUTF-8バイト列を返す。 */
    arrayBuffer: async () => new TextEncoder().encode(name).buffer,
  };
}

// @test-value v2
// kind = "contract"
// claim = "質問回答の同名衝突は影響を表示し、取消では入力を保持して置換を送らず、Replaceだけが確認hashを送って参照を挿入する"
// oracle = { type = "contract", ref = "docs/design/session-local-files.md: Replace Pasted FileとCancel" }
// fault = "衝突を無確認で置換する、影響説明を失う、取消を置換として送る、または確定結果を回答に挿入しない"
// observable = "dialogの対象名・影響説明、取消後のtextareaとAPI要求、Replace後のhashとtextarea"
// observation_boundary = "component-behavior"
// scope = "question answer replacement dialog integration"
// lifecycle = "permanent"
// impact = "回答中の既存添付を意図せず変更することを防ぐ"
// distinction = "collector単体では実formのdialog表示・button wiring・本文保持を保証できない"
// @end-test-value
/** 同名衝突の影響を表示し、取消時は入力を残し、明示的に置換した場合だけ確認済みの参照を挿入することを確認する。 */
test("LiveRequestSurface confirms file replacement and preserves input on cancel", async () => {
  const mounted = await mountElicitation(
    {
      requestId: "replace",
      provider: "codex",
      mode: "form",
      message: "Answer",
      fields: [
        { type: "text", name: "answer", title: "Answer", required: true },
      ],
    },
    { sessionId: "session-replace" },
  );
  const hashes: Array<string | undefined> = [];
  try {
    Object.defineProperty(mounted.dom.window, "withmate", {
      value: {
        /** 確認済みの置換だけ保存を認め、確認がなければ同名衝突の情報を返す。 */
        async savePastedSessionFile(input: { replaceExistingHash?: string }) {
          hashes.push(input.replaceExistingHash);
          return input.replaceExistingHash
            ? "C:/session-files/note.txt"
            : {
                status: "conflict",
                fileName: "note.txt",
                existingHash: "existing",
              };
        },
      },
    });
    const answer = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Answer"]',
    )!;
    await enterText(mounted.dom, answer, "Keep this ");
    answer.setSelectionRange(answer.value.length, answer.value.length);
    await pasteFiles(mounted.dom, answer, [
      pastedFile("note.txt", "text/plain"),
    ]);
    const dialog = mounted.dom.window.document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Replace Pasted File"]',
    )!;
    assert.ok(dialog);
    assert.match(dialog.textContent!, /note\.txt.*different contents/);
    assert.match(dialog.textContent!, /earlier messages/);
    /** 衝突ダイアログの可視ラベルに一致するボタンを探す。 */
    const button = (text: string) =>
      [
        ...mounted.dom.window.document.querySelectorAll<HTMLButtonElement>(
          "button",
        ),
      ].find((entry) => entry.textContent === text)!;
    await act(async () => button("Cancel").click());
    assert.equal(answer.value, "Keep this ");
    assert.equal(answer.disabled, false);
    assert.deepEqual(hashes, [undefined]);
    assert.equal(
      mounted.dom.window.document.querySelector(
        '[aria-label="Replace Pasted File"]',
      ),
      null,
    );
    await pasteFiles(mounted.dom, answer, [
      pastedFile("note.txt", "text/plain"),
    ]);
    await act(async () => button("Replace File").click());
    assert.deepEqual(hashes, [undefined, undefined, "existing"]);
    assert.equal(answer.value, "Keep this @C:/session-files/note.txt");
    assert.equal(answer.disabled, false);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "質問回答の同内容貼付は操作不要の通知と参照を表示し、同名別内容ではコピーを選んで新しい参照を挿入できる"
// oracle = { type = "contract", ref = "docs/design/session-local-files.md: 操作不要の通知とSave a Copy" }
// fault = "再利用を無通知にする、通知で入力を停止する、コピーを置換として送る、保存先を回答に挿入しない"
// observable = "通知文とdialogの有無、API要求、回答textareaの参照"
// observation_boundary = "component-behavior"
// scope = "question answer pasted file reuse and copy"
// lifecycle = "permanent"
// impact = "再利用を把握でき、元の添付を保持したまま異なる画像を回答へ追加できる"
// distinction = "storageやcollector単体では質問formの通知表示・button配線・入力継続を確認できない"
// @end-test-value
/** 同内容のファイルは再利用を通知し、同名で内容が異なる場合は別のコピーを回答へ添付できることを確認する。 */
test("LiveRequestSurface shows reuse notice and saves a conflict as a copy", async () => {
  const mounted = await mountElicitation(
    {
      requestId: "copy",
      provider: "codex",
      mode: "form",
      message: "Answer",
      fields: [
        { type: "text", name: "answer", title: "Answer", required: true },
      ],
    },
    { sessionId: "session-copy" },
  );
  const requests: Array<{
    saveAsCopy?: boolean;
    replaceExistingHash?: string;
  }> = [];
  try {
    Object.defineProperty(mounted.dom.window, "withmate", {
      value: {
        /** 最初の再利用とその後の同名衝突・コピー保存を順に再現し、送られた設定を記録する。 */
        async savePastedSessionFile(input: {
          saveAsCopy?: boolean;
          replaceExistingHash?: string;
        }) {
          requests.push(input);
          if (requests.length === 1)
            return { status: "reused", path: "C:/session-files/note.txt" };
          return input.saveAsCopy
            ? "C:/session-files/note-2.txt"
            : {
                status: "conflict",
                fileName: "note.txt",
                existingHash: "existing",
              };
        },
      },
    });
    const answer = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Answer"]',
    )!;
    await enterText(mounted.dom, answer, "Draft ");
    answer.setSelectionRange(answer.value.length, answer.value.length);
    await pasteFiles(mounted.dom, answer, [
      pastedFile("note.txt", "text/plain"),
    ]);
    assert.match(
      mounted.dom.window.document.querySelector(
        '[role="status"].pasted-file-reuse-notice',
      )!.textContent!,
      /Identical File Reused: note\.txt/,
    );
    assert.equal(
      mounted.dom.window.document.querySelector(
        '[aria-label="Replace Pasted File"]',
      ),
      null,
    );
    assert.equal(answer.disabled, false);
    assert.equal(answer.value, "Draft @C:/session-files/note.txt");
    answer.setSelectionRange(answer.value.length, answer.value.length);
    await pasteFiles(mounted.dom, answer, [
      pastedFile("note.txt", "text/plain"),
    ]);
    const copy = [
      ...mounted.dom.window.document.querySelectorAll<HTMLButtonElement>(
        "button",
      ),
    ].find((button) => button.textContent === "Save a Copy")!;
    await act(async () => copy.click());
    assert.equal(requests[2].saveAsCopy, true);
    assert.equal(requests[2].replaceExistingHash, undefined);
    assert.match(answer.value, /@C:\/session-files\/note-2\.txt/);
  } finally {
    await mounted.cleanup();
  }
});

const approvalRequest: LiveApprovalRequest = {
  requestId: "approval-1",
  provider: "codex",
  kind: "shell",
  title: "Run a command",
  summary: "npm test",
  details: "The command will inspect the workspace.",
  warning: "This command can change workspace state.",
  decisionMode: "direct-decision",
};

// @test-value v2
// kind = "contract"
// claim = "secret指定の入力質問は長文でもpassword inputにし、回答内容を既存formで送信する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md: Provider入力質問のsecret textとpassword input" }
// fault = "secretをtextareaや平文inputで表示する、または回答payloadを変える"
// observable = "password inputのtype、Submit後の回答payload"
// observation_boundary = "component-behavior"
// scope = "live-elicitation-secret-text"
// lifecycle = "permanent"
// impact = "画面上に秘匿回答が露出するか、入力した回答が送信されない"
// distinction = "schemaと型はDOM入力typeと長文分岐のマスクや実Submit payloadを保証できない"
// @end-test-value
/** 秘密回答は長文用の指定があっても入力表示が伏字になり、送信では元の回答を渡すことを確認する。 */
test("LiveRequestSurfaceはsecret回答をmaskして送信する", async () => {
  const mounted = await mountElicitation({
    requestId: "secret-question",
    provider: "codex",
    mode: "form",
    blocking: false,
    message: "Enter private answer",
    fields: [
      {
        type: "text",
        name: "answer",
        title: "Private answer",
        required: true,
        secret: true,
        maxLength: 500,
      },
    ],
  });
  try {
    const input = mounted.container.querySelector<HTMLInputElement>(
      'input[aria-label="Private answer"]',
    );
    assert.ok(input);
    assert.equal(input.type, "password");
    await enterText(mounted.dom, input, "private-answer");
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { answer: "private-answer" } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

const elicitationRequest: LiveElicitationRequest = {
  requestId: "input-1",
  provider: "codex",
  mode: "form",
  message: "Choose a branch",
  fields: [
    {
      name: "branch",
      title: "Branch",
      type: "text",
      required: true,
    },
  ],
};

// @test-value v2
// kind = "contract"
// claim = "質問のfile-backed画像と通常fileのpasteは元の名前で対象sessionへ保存され、改行を保持した同じrequestの同じfieldの文字列回答になる"
// oracle = { type = "contract", ref = "Issue #862: multiline free answer and attachment paths in the original question response; docs/design/desktop-ui.md#question-forms" }
// fault = "pasteを通常composerや別質問へ挿入する、sessionを誤る、または添付を別promptや別payloadへ分離する"
// observable = "保存APIのsessionIdとfile内容、各textarea値、元requestのSubmit payload"
// observation_boundary = "component-behavior"
// scope = "question-answer-paste-routing"
// lifecycle = "permanent"
// impact = "質問への回答が別会話へ漏れるか、添付と回答の文脈が失われる"
// distinction = "paste helper単体はフォームのfield/requestとの接続や最終回答payloadを検証できない"
// @end-test-value
/** 画像と通常ファイルの混在貼付で所定のSessionに元名で保存し、同じ質問の回答に改行と参照を残すことを確認する。 */
test("LiveRequestSurface はmixed pasteを対象質問の文字列回答に保持する", async () => {
  const request: LiveElicitationRequest = {
    ...elicitationRequest,
    requestId: "paste-a",
    fields: [
      { type: "text", name: "answer", title: "Answer A", required: true },
      { type: "text", name: "note", title: "Note A", required: false },
    ],
  };
  const other: LiveElicitationRequest = {
    ...elicitationRequest,
    requestId: "paste-b",
    fields: [
      { type: "text", name: "answer", title: "Answer B", required: true },
    ],
  };
  const saved: Array<{ sessionId: string; fileName: string; content: string }> =
    [];
  const submitted: Array<{ requestId: string; response: unknown }> = [];
  const mounted = await mountElicitation(request, {
    sessionId: "session-paste",
    workspacePath: "C:/workspace",
    liveElicitationRequests: [request, other],
    /** 送信された回答を質問IDに対応付け、別の質問への誤送信を判別する。 */
    onResolveLiveElicitation(current, response) {
      submitted.push({ requestId: current.requestId, response });
    },
  });
  try {
    Object.defineProperty(mounted.dom.window, "withmate", {
      value: {
        /** 貼付画像がファイルに裏付けられている条件を再現する。 */
        isClipboardFileBacked: () => true,
        /** 保存先Session、ファイル名と復号した本文を記録し、回答に挿入できるパスを返す。 */
        async savePastedSessionFile(input: {
          sessionId: string;
          fileName: string;
          data: ArrayBuffer;
        }) {
          saved.push({
            sessionId: input.sessionId,
            fileName: input.fileName,
            content: new TextDecoder().decode(input.data),
          });
          return `C:/session-files/${input.fileName}`;
        },
      } satisfies Pick<
        WithMateWindowApi,
        "isClipboardFileBacked" | "savePastedSessionFile"
      >,
    });
    const answer = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Answer A"]',
    )!;
    const note = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Note A"]',
    )!;
    const otherAnswer = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Answer B"]',
    )!;
    assert.ok(answer && note && otherAnswer);
    await enterText(mounted.dom, answer, "First line\nSecond line\n");
    await enterText(mounted.dom, note, "Keep this note");
    answer.setSelectionRange(answer.value.length, answer.value.length);
    const event = await pasteFiles(mounted.dom, answer, [
      pastedFile("capture.png", "image/png"),
      pastedFile("notes.txt", "text/plain"),
    ]);
    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(saved, [
      {
        sessionId: "session-paste",
        fileName: "capture.png",
        content: "capture.png",
      },
      {
        sessionId: "session-paste",
        fileName: "notes.txt",
        content: "notes.txt",
      },
    ]);
    assert.match(
      answer.value,
      /^First line\nSecond line\n!\[.*\]\(C:\/session-files\/capture\.png\) @C:\/session-files\/notes\.txt$/,
    );
    assert.equal(note.value, "Keep this note");
    assert.equal(otherAnswer.value, "");
    await submit(mounted.container);
    assert.deepEqual(submitted, [
      {
        requestId: "paste-a",
        response: {
          action: "accept",
          content: { answer: answer.value, note: "Keep this note" },
        },
      },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Codex MCP formは文字数・email・URI・date-timeに合わない値を送信せず、同じformに入力を残して訂正後の構造化回答を送信する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms: native response constraints and strict MCP schemas" }
// fault = "入力欄の書式や文字数に合わない値をProviderへ送信するか、訂正に必要な入力を消す"
// observable = "不正値のvalidation、送信件数と入力保持、訂正後の回答payload"
// observation_boundary = "component-behavior"
// scope = "question-answer-schema-preservation"
// lifecycle = "permanent"
// impact = "providerが要求したschemaに違反する回答や変形した形式付き回答を送信する"
// distinction = "schema型検査ではmultiline editorの入力からSubmitへのvalidation接続を検証できない"
// @end-test-value
/** 文字数や指定形式が不正なら回答欄を保持して送信せず、訂正した値を構造化回答として送ることを確認する。 */
test("Codex MCP form keeps invalid answers in the same form until corrected", async () => {
  const mounted = await mountElicitation({
    requestId: "strict",
    provider: "codex",
    mode: "form",
    message: "Enter values",
    fields: [
      {
        type: "text",
        name: "answer",
        title: "Answer",
        required: true,
        minLength: 3,
        maxLength: 5,
      },
      {
        type: "text",
        name: "url",
        title: "URL",
        required: true,
        format: "uri",
      },
      {
        type: "text",
        name: "email",
        title: "Email",
        required: true,
        format: "email",
      },
      {
        type: "text",
        name: "when",
        title: "When",
        required: true,
        format: "date-time",
      },
    ],
  });
  try {
    const answer = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Answer"]',
    )!;
    const url = mounted.container.querySelector<HTMLInputElement>(
      'input[aria-label="URL"]',
    )!;
    const email = mounted.container.querySelector<HTMLInputElement>(
      'input[aria-label="Email"]',
    )!;
    const when = mounted.container.querySelector<HTMLInputElement>(
      'input[aria-label="When"]',
    )!;
    assert.ok(answer && url);
    assert.equal(url.type, "url");
    for (const [value, error] of [
      ["a", "at least 3"],
      ["abc\ndef", "at most 5"],
    ]) {
      await enterText(mounted.dom, answer, value);
      await submit(mounted.container);
      assert.deepEqual(mounted.responses, []);
      assert.ok(mounted.container.textContent?.includes(error));
    }
    await enterText(mounted.dom, answer, "a\nb");
    await enterText(mounted.dom, url, "https://example.test/reference");
    await enterText(mounted.dom, email, "a@example.test");
    await enterText(mounted.dom, when, "2026-11-01T00:00:00+09:00");
    for (const [input, bad, error] of [
      [url, "relative/path", "valid URI"],
      [email, "a@example", "valid email address"],
      [when, "2026-11-01T00:00:00", "with a time zone"],
    ] as const) {
      const good = input.value;
      await enterText(mounted.dom, input, bad);
      await submit(mounted.container);
      assert.deepEqual(mounted.responses, []);
      assert.ok(mounted.container.textContent?.includes(error));
      assert.equal(input.value, bad);
      assert.equal(answer.value, "a\nb");
      await enterText(mounted.dom, input, good);
    }
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      {
        action: "accept",
        content: {
          answer: "a\nb",
          url: "https://example.test/reference",
          email: "a@example.test",
          when: "2026-11-01T00:00:00+09:00",
        },
      },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "質問添付の保存待ちはSubmitを止めCloseを残し、保存失敗では入力回答を保持して理由を表示し再送できる"
// oracle = { type = "contract", ref = "Issue #862 attachment failure and pending submission contract; docs/design/ui-design-guidelines.md#操作とアクセシビリティ" }
// fault = "保存前に未添付回答を送る、Closeまで禁止する、失敗を成功扱いしてdraftを消す"
// observable = "保存待ちのSubmit/Close disabled、失敗alert、textarea値、失敗後の回答payload"
// observation_boundary = "component-behavior"
// scope = "question-answer-attachment-pending-failure"
// lifecycle = "permanent"
// impact = "添付が欠けた回答を送信するか入力内容を失い、保存待ちから質問を閉じられなくなる"
// distinction = "単体paste helperではフォーム送信の競合や利用可能なCloseを検証できない"
// @end-test-value
/** 添付の保存を待つ間はSubmitを止めても閉じる操作を残し、保存失敗後は元の回答で送信できることを確認する。 */
test("LiveRequestSurface は添付保存中の送信を止め失敗した回答を保持する", async () => {
  let rejectSave!: (error: Error) => void;
  const pending = new Promise<string>((_resolve, reject) => {
    rejectSave = reject;
  });
  const mounted = await mountElicitation(elicitationRequest, {
    sessionId: "session-pending",
  });
  try {
    Object.defineProperty(mounted.dom.window, "withmate", {
      value: {
        /** 添付保存の応答を保留して処理中の表示を観測し、後から保存を失敗させる。 */
        savePastedSessionFile: () => pending,
      },
    });
    const answer = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Branch"]',
    )!;
    assert.ok(answer);
    await enterText(mounted.dom, answer, "Keep\nmy answer");
    await pasteFiles(mounted.dom, answer, [
      pastedFile("notes.txt", "text/plain"),
    ]);
    const buttons = [
      ...mounted.container.querySelectorAll<HTMLButtonElement>("button"),
    ];
    assert.equal(
      buttons.find((button) => button.textContent === "Submit")?.disabled,
      true,
    );
    assert.equal(
      buttons.find((button) => button.textContent === "Close")?.disabled,
      false,
    );
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, []);
    await act(async () => {
      rejectSave(new Error("Session file save failed"));
    });
    assert.match(
      mounted.container.querySelector('[role="alert"]')?.textContent ?? "",
      /Session file save failed/,
    );
    assert.equal(answer.value, "Keep\nmy answer");
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { branch: "Keep\nmy answer" } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "添付待ちの単一選択fieldだけ回答選択を止め、並行保存の成功・失敗ごとに再選択を許可し、最後に選んだ回答を送信する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms: 添付待ちの対象入力・選択肢とSubmitの無効化、他fieldとCloseの維持" }
// fault = "添付待ちのradio選択を後着の添付が取り消す、別fieldまで無効化する、並行保存中の一部完了で操作可否を誤る"
// observable = "各fieldのradioとSubmit/Closeのdisabled、checked状態、保存結果と失敗alert、再選択後の回答payload"
// observation_boundary = "component-behavior"
// scope = "question-answer-attachment-choice-lock"
// lifecycle = "permanent"
// impact = "利用者が最後に選んだ回答と異なる内容を送るか、無関係な回答編集・質問の終了を妨げる"
// distinction = "既存の添付pending testはtext欄だけで、単一選択radioとの競合や複数fieldの並行保存の操作可否を検証しない"
// @end-test-value
/** 同時に添付する際も保存中の欄だけ回答選択を止め、それぞれの完了後は選んだ最終回答を送ることを確認する。 */
test("LiveRequestSurface は添付待ちの回答選択をfieldごとに保護する", async () => {
  const request: LiveElicitationRequest = {
    ...elicitationRequest,
    kind: "question",
    fields: ["First", "Second"].map((title) => ({
      type: "select",
      name: title.toLowerCase(),
      title,
      required: true,
      allowFreeText: true,
      defaultValue: "keep",
      options: [
        { value: "keep", label: "Keep" },
        { value: "adjust", label: "Adjust" },
      ],
    })),
  };
  let finishFirst!: (path: string) => void;
  let failSecond!: (error: Error) => void;
  const firstSave = new Promise<string>((resolve) => {
    finishFirst = resolve;
  });
  const secondSave = new Promise<string>((_resolve, reject) => {
    failSecond = reject;
  });
  const mounted = await mountElicitation(request, {
    sessionId: "session-choice",
  });
  try {
    Object.defineProperty(mounted.dom.window, "withmate", {
      value: {
        /** どちらの回答欄への添付かを名前で識別し、その保存を独立して保留する。 */
        savePastedSessionFile(input: { fileName: string }) {
          return input.fileName === "first.txt" ? firstSave : secondSave;
        },
      },
    });
    const groups = [
      ...mounted.container.querySelectorAll('[role="radiogroup"]'),
    ];
    const [first, second] = groups.map((group) => ({
      editor: group.querySelector("textarea")!,
      radios: [
        ...group.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
      ],
      adjust: group.querySelector<HTMLInputElement>('input[value="adjust"]')!,
      custom: group.querySelector<HTMLInputElement>("input[aria-label]")!,
    }));
    const submitButton = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Submit"]',
    )!;
    const closeButton = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close"]',
    )!;
    await enterText(mounted.dom, first.editor, "Draft");
    first.editor.setSelectionRange(
      first.editor.value.length,
      first.editor.value.length,
    );
    await pasteFiles(mounted.dom, first.editor, [
      pastedFile("first.txt", "text/plain"),
    ]);
    assert.ok(first.radios.every((radio) => radio.disabled));
    assert.ok(second.radios.every((radio) => !radio.disabled));
    assert.equal(second.editor.disabled, false);
    assert.equal(closeButton.disabled, false);
    assert.equal(submitButton.disabled, true);
    await act(async () => {
      first.adjust.click();
      second.adjust.click();
    });
    assert.equal(first.custom.checked, true);
    assert.equal(second.adjust.checked, true);
    await pasteFiles(mounted.dom, second.editor, [
      pastedFile("second.txt", "text/plain"),
    ]);
    assert.ok(second.radios.every((radio) => radio.disabled));
    await act(async () => second.custom.click());
    assert.equal(second.adjust.checked, true);
    await act(async () => finishFirst("C:/session-files/first.txt"));
    assert.equal(first.editor.value, "Draft @C:/session-files/first.txt");
    assert.ok(first.radios.every((radio) => !radio.disabled));
    assert.ok(second.radios.every((radio) => radio.disabled));
    assert.equal(submitButton.disabled, true);
    await act(async () => first.adjust.click());
    assert.equal(first.adjust.checked, true);
    await act(async () => failSecond(new Error("Second attachment failed")));
    assert.match(
      mounted.container.querySelector('[role="alert"]')?.textContent ?? "",
      /Second attachment failed/,
    );
    assert.ok(second.radios.every((radio) => !radio.disabled));
    assert.equal(second.editor.value, "");
    assert.equal(second.adjust.checked, true);
    assert.equal(first.adjust.checked, true);
    assert.equal(submitButton.disabled, false);
    await act(async () => second.custom.click());
    assert.equal(second.custom.checked, true);
    await act(async () => second.radios[0]!.click());
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { first: "adjust", second: "keep" } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "質問置換後に完了した添付保存は次のrequestの入力や回答へ混入しない"
// oracle = { type = "contract", ref = "Issue #862 request-bound attachments; docs/design/desktop-ui.md#question-forms" }
// fault = "unmount済み質問の非同期完了で次の質問のdraftを更新する"
// observable = "置換requestのtextarea値、Submit有効性と回答payload"
// observation_boundary = "component-behavior"
// scope = "question-answer-stale-attachment"
// lifecycle = "permanent"
// impact = "別質問に意図しないfile参照が送られ回答の文脈とデータ境界が破れる"
// distinction = "同期のfield分離検査はrequest置換中の遅延保存を観測しない"
// @end-test-value
/** 前の質問の添付完了が、置換後の質問の下書きや回答を汚さないことを確認する。 */
test("LiveRequestSurface は古い添付の完了を置換質問へ適用しない", async () => {
  let finishSave!: (path: string) => void;
  const pending = new Promise<string>((resolve) => {
    finishSave = resolve;
  });
  const mounted = await mountElicitation(elicitationRequest, {
    sessionId: "session-old",
  });
  try {
    Object.defineProperty(mounted.dom.window, "withmate", {
      value: {
        /** 質問の置換後に前の添付保存を完了できるよう、保存応答を保留する。 */
        savePastedSessionFile: () => pending,
      },
    });
    const answer = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Branch"]',
    )!;
    assert.ok(answer);
    await enterText(mounted.dom, answer, "Old answer");
    await pasteFiles(mounted.dom, answer, [
      pastedFile("old.txt", "text/plain"),
    ]);
    await mounted.render(
      { ...elicitationRequest, requestId: "replacement" },
      { sessionId: "session-next" },
    );
    const next = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Branch"]',
    )!;
    await enterText(mounted.dom, next, "New answer");
    await act(async () => {
      finishSave("C:/session-files/old.txt");
    });
    assert.equal(next.value, "New answer");
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { branch: "New answer" } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "質問回答の通常Enterは改行用に残し、設定済み送信shortcutだけが元の質問を送信し、IME変換中とrepeatは送信しない"
// oracle = { type = "contract", ref = "Issue #862: multiline question editor with configured composerSubmit shortcut and IME/repeat guards" }
// fault = "Enterで質問を誤送信する、custom bindingを無視する、IME確定で送信する、または通常composerへ誤送信する"
// observable = "keyboard eventのdefaultPrevented、質問response数、通常composer handlerの呼出数"
// observation_boundary = "component-behavior"
// scope = "question-answer-local-shortcut"
// lifecycle = "permanent"
// impact = "未完成の回答または別の通常メッセージが意図せず送信される"
// distinction = "registry単体では質問textareaのlocal handler、IME状態とフォーム送信の接続を検証しない"
// @end-test-value
/** 通常Enterは改行に残し、変換中とリピートを除いた設定済みキーだけが質問を送信することを確認する。 */
test("LiveRequestSurface は設定shortcutを質問内だけで扱う", async () => {
  const mounted = await mountElicitation(elicitationRequest);
  const dispatcher = getShortcutDispatcher()!;
  let composerSends = 0;
  dispatcher.setSettings({
    overrides: {
      [SHORTCUT_COMMAND_IDS.composerSubmit]: {
        windows: { key: "Enter", altKey: true },
        linux: { key: "Enter", altKey: true },
        macos: { key: "Enter", altKey: true },
      },
    },
  });
  const unregisterScope = dispatcher.registerScope("composer");
  const unregisterHandler = dispatcher.registerHandler(
    SHORTCUT_COMMAND_IDS.composerSubmit,
    () => {
      composerSends += 1;
    },
  );
  try {
    const answer = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Branch"]',
    )!;
    assert.ok(answer);
    await enterText(mounted.dom, answer, "First\nSecond");
    /** 回答欄へキーイベントを送り、質問送信による既定動作の抑止を観測する。 */
    const key = async (init: KeyboardEventInit) => {
      const event = new mounted.dom.window.KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Enter",
        ...init,
      });
      await act(async () => {
        answer.dispatchEvent(event);
      });
      return event;
    };
    assert.equal((await key({})).defaultPrevented, false);
    assert.equal((await key({ ctrlKey: true })).defaultPrevented, false);
    await key({ altKey: true, repeat: true });
    await key({ altKey: true, isComposing: true });
    await act(async () => {
      answer.dispatchEvent(
        new mounted.dom.window.CompositionEvent("compositionstart", {
          bubbles: true,
        }),
      );
    });
    await key({ altKey: true });
    await act(async () => {
      answer.dispatchEvent(
        new mounted.dom.window.CompositionEvent("compositionend", {
          bubbles: true,
        }),
      );
    });
    assert.deepEqual(mounted.responses, []);
    assert.equal((await key({ altKey: true })).defaultPrevented, true);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { branch: "First\nSecond" } },
    ]);
    assert.equal(composerSends, 0);
  } finally {
    unregisterHandler();
    unregisterScope();
    dispatcher.dispose();
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "質問回答のAttachは元file/folder/imageとSession Filesのcopy/file/folder/imageを同じ回答fieldへpath文字列として挿入する"
// oracle = { type = "contract", ref = "Issue #862: ActionDock-equivalent attachment actions; docs/design/desktop-ui.md#question-forms" }
// fault = "質問menuの操作を別APIへ接続する、sessionIdを渡さない、または回答にpathを含めない"
// observable = "各menu操作で呼ばれたpicker/copy APIと引数、回答payloadのpath文字列"
// observation_boundary = "component-behavior"
// scope = "question-answer-attachment-menu-routing"
// lifecycle = "permanent"
// impact = "利用者が選んだ資料やSession Filesが質問への回答に含まれない"
// distinction = "共有menuの単体testは質問editorが各callbackを正しいAPIと回答へ接続したことを保証しない"
// @end-test-value
/** Attachのどの選択元を使っても、指定された場所から得たファイルやフォルダーの参照が元の回答欄に追加されることを確認する。 */
test("LiveRequestSurface はAttachの各操作を質問回答へ接続する", async () => {
  const mounted = await mountElicitation(elicitationRequest, {
    sessionId: "session-menu",
    workspacePath: "C:/workspace",
  });
  const calls: unknown[] = [];
  try {
    Object.defineProperty(mounted.dom.window, "withmate", {
      value: {
        /** 通常ファイルの選択を開始したパスを記録し、元ファイルへの参照を返す。 */
        async pickFile(path: string) {
          calls.push(["file", path]);
          return "C:/original/file.txt";
        },
        /** フォルダー選択が作業パスを受け取ることを観測する。 */
        async pickDirectory(path: string) {
          calls.push(["folder", path]);
          return "C:/original/folder";
        },
        /** 通常画像の選択起点を記録し、選ばれた画像のパスを返す。 */
        async pickImageFile(path: string) {
          calls.push(["image", path]);
          return "C:/original/image.png";
        },
        /** Session Filesへコピーする前の元ファイル選択を記録する。 */
        async pickFiles(path: string) {
          calls.push(["copy-pick", path]);
          return ["C:/original/copy.txt"];
        },
        /** コピーの宛先Sessionと元パスを観測し、回答にはコピー後のパスを返す。 */
        async copyFilesToSessionFiles(id: string, paths: string[]) {
          calls.push(["copy", id, paths]);
          return ["C:/session/copied.txt"];
        },
        /** 現在のSession Filesからファイルを選ぶAPIの対象を記録する。 */
        async pickSessionFiles(id: string) {
          calls.push(["session-file", id]);
          return ["C:/session/file.txt"];
        },
        /** 現在のSession Filesにあるフォルダーへの参照を返す。 */
        async pickSessionFolder(id: string) {
          calls.push(["session-folder", id]);
          return "C:/session/folder";
        },
        /** 現在のSession Files内の画像選択であることを記録する。 */
        async pickSessionImageFile(id: string) {
          calls.push(["session-image", id]);
          return "C:/session/image.png";
        },
      },
    });
    const answer = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Branch"]',
    )!;
    assert.ok(answer);
    await enterText(mounted.dom, answer, "References: ");
    for (const label of [
      "Attach the original file as a reference",
      "Attach the original folder as a reference",
      "Attach the original image as a reference",
      "Copy files to Session files and attach them",
      "Attach a file from Session files",
      "Attach a folder from Session files",
      "Attach an image from Session files",
    ]) {
      answer.setSelectionRange(answer.value.length, answer.value.length);
      await act(async () => {
        mounted.container
          .querySelector<HTMLButtonElement>('button[aria-label="Attach"]')!
          .click();
      });
      const action =
        mounted.dom.window.document.querySelector<HTMLButtonElement>(
          `button[aria-label="${label}"]`,
        );
      assert.ok(action);
      await act(async () => {
        action.click();
      });
    }
    assert.deepEqual(calls, [
      ["file", "C:/workspace"],
      ["folder", "C:/original"],
      ["image", "C:/original/folder"],
      ["copy-pick", "C:/original"],
      ["copy", "session-menu", ["C:/original/copy.txt"]],
      ["session-file", "session-menu"],
      ["session-folder", "session-menu"],
      ["session-image", "session-menu"],
    ]);
    const expected =
      "References: @C:/original/file.txt @C:/original/folder @C:/original/image.png @C:/session/copied.txt @C:/session/file.txt @C:/session/folder @C:/session/image.png";
    assert.equal(answer.value, expected);
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { branch: expected } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "共有Attachは対象回答欄を識別してfocusに追従し、picker待ちに別欄へ移っても開始時の欄へ挿入して元質問に送る"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms: Attachの配置、初期対象、focusと保存中の対象固定" }
// fault = "共有Attachが別欄や別質問へpathを混入する、対象表示と挿入先が異なる、または選択式の自由回答を有効にしない"
// observable = "Attachのaccessible nameと対象欄名、picker待ち前後の各回答値とSubmit可否、送信された元質問のpayload"
// observation_boundary = "component-behavior"
// scope = "question-answer-shared-attachment-target"
// lifecycle = "permanent"
// impact = "添付資料が意図しない質問の回答へ混入するか、入力した資料が選択肢に置換されて送信されない"
// distinction = "既存pasteと7種pickerのtestは一つのAttachを複数回答欄で共有するfocus切替と非同期完了先を検証しない"
// @end-test-value
/** 共有Attachの名前がフォーカスに追従し、選択開始後に移動しても元の回答欄へ添付されることを確認する。 */
test("LiveRequestSurface は共有Attachの対象を示し選択開始時の回答欄を維持する", async () => {
  const request: LiveElicitationRequest = {
    ...elicitationRequest,
    kind: "question",
    fields: [
      {
        type: "text",
        name: "answer",
        title: "Answer",
        required: true,
        defaultValue: "First",
      },
      {
        type: "select",
        name: "choice",
        title: "Choice",
        required: true,
        allowFreeText: true,
        defaultValue: "keep",
        options: [{ value: "keep", label: "Keep" }],
      },
      {
        type: "text",
        name: "url",
        title: "URL",
        required: false,
        format: "uri",
      },
    ],
  };
  const other: LiveElicitationRequest = {
    ...elicitationRequest,
    kind: "question",
    requestId: "other",
    fields: [
      {
        type: "text",
        name: "other",
        title: "Other answer",
        required: false,
        defaultValue: "Other",
      },
    ],
  };
  let finishPick!: (path: string) => void;
  const pending = new Promise<string>((resolve) => {
    finishPick = resolve;
  });
  let picks = 0;
  const props = {
    sessionId: "session-shared",
    liveElicitationRequests: [request, other],
  };
  const mounted = await mountElicitation(request, props);
  try {
    Object.defineProperty(mounted.dom.window, "withmate", {
      value: {
        /** フォーカス切替と競合する最初のファイル選択を止め、その後の別欄での選択を完了させる。 */
        pickFile() {
          return ++picks === 1 ? pending : Promise.resolve("C:/choice.txt");
        },
      },
    });
    await mounted.render(request, props);
    const [card, otherCard] = mounted.container.querySelectorAll(
      'section[role="group"]',
    );
    const answer = card.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Answer"]',
    )!;
    const choice = card.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Choice Custom Answer"]',
    )!;
    const url = card.querySelector<HTMLInputElement>(
      'input[aria-label="URL"]',
    )!;
    const custom = card.querySelector<HTMLInputElement>(
      'input[aria-label="Choice Custom Answer"]',
    )!;
    /** 現在の回答欄に対応するAttach操作を開いてファイル選択を開始する。 */
    const pick = async (label: string) => {
      const trigger = card.querySelector<HTMLButtonElement>(
        `button[aria-label="${label}"]`,
      );
      assert.ok(trigger);
      await act(async () => trigger.click());
      const item = mounted.dom.window.document.querySelector<HTMLButtonElement>(
        'button[aria-label="Attach the original file as a reference"]',
      );
      assert.ok(item);
      await act(async () => item.click());
    };
    assert.deepEqual(
      [...card.querySelectorAll("button")].map((button) =>
        button.getAttribute("aria-label"),
      ),
      ["Attach to Answer", "Close", "Submit"],
    );
    answer.setSelectionRange(answer.value.length, answer.value.length);
    await pick("Attach to Answer");
    assert.equal(answer.disabled, true);
    assert.equal(
      card.querySelector<HTMLButtonElement>('button[aria-label="Submit"]')!
        .disabled,
      true,
    );
    assert.equal(
      otherCard.querySelector<HTMLButtonElement>('button[aria-label="Submit"]')!
        .disabled,
      false,
    );
    await act(async () => custom.focus());
    assert.ok(card.querySelector('button[aria-label="Attach to Choice"]'));
    assert.equal(
      card.querySelector(".question-answer-attachment-label")?.textContent,
      "Choice",
    );
    await act(async () => url.focus());
    assert.ok(card.querySelector('button[aria-label="Attach to Choice"]'));
    await act(async () => {
      finishPick("C:/first.txt");
      await new Promise<void>((resolve) =>
        mounted.dom.window.requestAnimationFrame(() => resolve()),
      );
    });
    assert.equal(answer.value, "First @C:/first.txt");
    assert.equal(choice.value, "");
    assert.equal(url.value, "");
    assert.equal(otherCard.querySelector("textarea")?.value, "Other");
    await act(async () => choice.focus());
    await pick("Attach to Choice");
    assert.equal(choice.value, "@C:/choice.txt");
    assert.equal(custom.checked, true);
    assert.equal(
      card.querySelector<HTMLButtonElement>('button[aria-label="Submit"]')!
        .disabled,
      false,
    );
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      {
        action: "accept",
        content: { answer: "First @C:/first.txt", choice: "@C:/choice.txt" },
      },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Live approvalは実行したdecisionのbuttonだけにspinnerとbusyを示し、単一のstatusと要求本文・警告・折りたたみ詳細・操作識別を維持する"
// oracle = { type = "contract", ref = "docs/design/ui-design-guidelines.md#ボタン; src/chat/runtime/live-request-surface.tsx: LiveApprovalCard" }
// fault = "非実行buttonもspinnerまたはbusyになるか、busy announcementまたは要求本文・操作labelを失う"
// observable = "request領域と各buttonのaria-busy、spinnerの所属、status数、要求本文、warning/details、操作label"
// observation_boundary = "component-behavior"
// scope = "live-request-resolution-feedback"
// lifecycle = "permanent"
// impact = "承認・入力回答の送信中に再操作や待機状態を誤認し、安全判断に必要な要求内容を見失う"
// distinction = "disabled属性の有無だけでなく、busy announcementが一つだけ存在し、要求内容と操作識別が同時に残ることを確認する"
// @end-test-value
/** 承認処理中も内容・警告・詳細を残し、処理中の選択だけが単一の進行通知を出すことを確認する。 */
test("LiveRequestSurface はapproval解決中のbusy announcementと要求内容を保つ", () => {
  for (const decision of ["approve", "deny"] as const) {
    const html = renderToStaticMarkup(
      React.createElement(LiveRequestSurface, {
        liveApprovalRequest: approvalRequest,
        approvalActionRequestId: approvalRequest.requestId,
        approvalActionDecision: decision,
        liveElicitationRequest: null,
        elicitationActionRequestId: null,
        /** 静的な承認処理中の表示から、承認の解決要求は送らない。 */
        onResolveLiveApproval() {},
        /** 承認の静的描画では質問への回答を扱わない。 */
        onResolveLiveElicitation() {},
      }),
    );

    assert.match(html, /class="live-approval-card"[^>]*aria-busy="true"/);
    const document = new JSDOM(html).window.document;
    assert.equal(document.querySelectorAll('[role="status"]').length, 1);
    assert.equal(
      document.querySelector('[role="status"]')?.textContent,
      "Processing approval request",
    );
    const buttons = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button"),
    ).filter(
      (button) =>
        button.textContent === "Allow Once" || button.textContent === "Reject",
    );
    assert.deepEqual(
      buttons.map((button) => button.textContent),
      ["Allow Once", "Reject"],
    );
    const active = buttons[decision === "approve" ? 0 : 1];
    assert.ok(
      active.querySelector(".button-content-spinner[aria-hidden='true']"),
    );
    assert.equal(active.getAttribute("aria-busy"), "true");
    assert.deepEqual(
      buttons.filter((button) => button.getAttribute("aria-busy") === "true"),
      [active],
    );
    assert.equal(
      document.querySelectorAll(".button-content-spinner").length,
      1,
    );
    assert.ok(buttons.every((button) => button.disabled));
    const group = document.querySelector(
      '[role="group"][aria-label="Approval required"]',
    );
    assert.ok(group);
    assert.equal(
      group.querySelector("p")?.textContent,
      approvalRequest.summary,
    );
    assert.equal(
      group.querySelector('[role="alert"]')?.textContent,
      approvalRequest.warning,
    );
    const detailsToggle = group.querySelector<HTMLButtonElement>(
      'button[aria-label="Show approval details"]',
    );
    assert.ok(detailsToggle);
    assert.equal(detailsToggle.disabled, false);
    assert.equal(detailsToggle.getAttribute("aria-expanded"), "false");
    const details = document.getElementById(
      detailsToggle.getAttribute("aria-controls")!,
    );
    assert.ok(details);
    assert.equal(details.hidden, true);
    assert.equal(details.textContent, approvalRequest.details);
  }
});

// @test-value v2
// kind = "contract"
// claim = "承認詳細は名前付きbuttonで開閉でき、同じ要求の更新と送信中は開閉状態を保ち、新しい要求では閉じる"
// oracle = { type = "contract", ref = "src/chat/runtime/live-request-surface.tsx: LiveApprovalCard" }
// fault = "詳細buttonが開閉しない、aria-expandedと表示が食い違う、同じ要求の更新で閉じる、または次の要求へ開状態を持ち越す"
// observable = "詳細buttonのaccessible name・aria-expanded・aria-controls、対応する本文のhiddenと内容、更新前後のbutton同一性とfocus"
// observation_boundary = "component-behavior"
// scope = "live-approval-details-disclosure"
// lifecycle = "permanent"
// impact = "承認判断に必要な補足を開けないか、送信中や後続要求の表示が予期せず変わる"
// distinction = "静的markupと型検査では利用者の開閉操作と要求更新時の状態・focusを検証できず、局所的なDOM操作testで確認する"
// @end-test-value
/** 承認詳細の開閉とフォーカスを同じ要求では保ち、別の要求に替わった場合は閉じることを確認する。 */
test("LiveRequestSurface は承認詳細の開閉を要求ごとに保持する", async () => {
  const mounted = await mountElicitation(elicitationRequest);
  /** 質問の代わりに指定された承認を描画し、必要ならその承認の処理中を再現する。 */
  const renderApproval = (request: LiveApprovalRequest, busy = false) =>
    mounted.render(elicitationRequest, {
      liveElicitationRequest: null,
      liveApprovalRequest: request,
      approvalActionRequestId: busy ? request.requestId : null,
      approvalActionDecision: busy ? "approve" : null,
    });
  try {
    await renderApproval(approvalRequest);
    const toggle = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show approval details"]',
    );
    assert.ok(toggle);
    const details = mounted.dom.window.document.getElementById(
      toggle.getAttribute("aria-controls")!,
    );
    assert.ok(details);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(details.hidden, true);
    toggle.focus();
    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute("aria-label"), "Hide approval details");
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(details.hidden, false);
    assert.equal(details.textContent, approvalRequest.details);

    await renderApproval(
      { ...approvalRequest, summary: "Run the workspace tests" },
      true,
    );
    assert.equal(
      mounted.container.querySelector('[aria-label="Hide approval details"]'),
      toggle,
    );
    assert.equal(mounted.dom.window.document.activeElement, toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(toggle.disabled, false);
    assert.equal(details.hidden, false);
    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute("aria-label"), "Show approval details");
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(details.hidden, true);
    await act(async () => toggle.click());
    assert.equal(details.hidden, false);

    await renderApproval({
      ...approvalRequest,
      requestId: "approval-2",
      details: "Next request details",
    });
    const nextToggle = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show approval details"]',
    );
    assert.ok(nextToggle);
    assert.equal(nextToggle.getAttribute("aria-expanded"), "false");
    const nextDetails = mounted.dom.window.document.getElementById(
      nextToggle.getAttribute("aria-controls")!,
    );
    assert.ok(nextDetails);
    assert.equal(nextDetails.hidden, true);
    await act(async () => nextToggle.click());
    assert.equal(nextDetails.hidden, false);
    assert.equal(nextDetails.textContent, "Next request details");
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "質問のicon buttonとMCPの文字buttonは実行したactionだけにspinnerとbusyを示し、単一のstatusと要求内容・accessible nameを維持する"
// oracle = { type = "contract", ref = "docs/design/ui-design-guidelines.md#ボタン" }
// fault = "非実行buttonもspinnerまたはbusyになるか、busy announcementまたはrequest本文・操作labelを失う"
// observable = "input request領域と各buttonのaria-busy、spinnerの所属、status数、request本文、accessible name、質問iconのtooltipとaria-hidden"
// observation_boundary = "component-behavior"
// scope = "live-input-request-resolution-feedback"
// lifecycle = "permanent"
// impact = "入力回答の送信中に再操作や待機状態を誤認し、要求内容を見失う"
// distinction = "disabled属性の有無だけでなく、busy announcementが一つだけ存在し、要求内容と操作識別が同時に残ることを確認する"
// @end-test-value
/** 質問とMCP入力の各解決操作で、対象ボタンだけが進行を知らせつつ要求内容と操作名が残ることを確認する。 */
test("LiveRequestSurface はinput解決中のbusy announcementと操作labelを保つ", () => {
  for (const kind of [undefined, "question"] as const) {
    for (const action of ["accept", "decline", "cancel"] as const) {
      if (kind === "question" && action === "decline") continue;
      const html = renderToStaticMarkup(
        React.createElement(LiveRequestSurface, {
          liveApprovalRequest: null,
          approvalActionRequestId: null,
          liveElicitationRequest: { ...elicitationRequest, kind },
          elicitationActionRequestId: elicitationRequest.requestId,
          elicitationAction: action,
          /** 入力要求の表示だけを調べ、承認の解決は行わない。 */
          onResolveLiveApproval() {},
          /** 処理中のマークアップを検証するため、実際の入力解決は送らない。 */
          onResolveLiveElicitation() {},
        }),
      );

      assert.match(html, /class="live-elicitation-card"[^>]*aria-busy="true"/);
      const document = new JSDOM(html).window.document;
      assert.equal(document.querySelectorAll('[role="status"]').length, 1);
      assert.equal(
        document.querySelector('[role="status"]')?.textContent,
        "Processing input request",
      );
      const buttons = Array.from(
        document.querySelectorAll<HTMLButtonElement>("button"),
      );
      const labels =
        kind === "question"
          ? ["Close", "Submit"]
          : ["Reject", "Close", "Submit"];
      assert.deepEqual(
        buttons.map(
          (button) => button.getAttribute("aria-label") ?? button.textContent,
        ),
        labels,
      );
      if (kind === "question") {
        assert.deepEqual(
          buttons.map((button) => button.title),
          labels,
        );
        assert.ok(
          buttons.every((button) =>
            button.querySelector('svg[aria-hidden="true"]'),
          ),
        );
      } else {
        assert.deepEqual(
          buttons.map((button) => button.textContent),
          labels,
        );
      }
      const actionLabel =
        action === "accept"
          ? "Submit"
          : action === "decline"
            ? "Reject"
            : "Close";
      const active = buttons[labels.indexOf(actionLabel)];
      assert.ok(
        active.querySelector(".button-content-spinner[aria-hidden='true']"),
      );
      assert.equal(active.getAttribute("aria-busy"), "true");
      assert.deepEqual(
        buttons.filter((button) => button.getAttribute("aria-busy") === "true"),
        [active],
      );
      assert.equal(
        document.querySelectorAll(".button-content-spinner").length,
        1,
      );
      assert.ok(buttons.every((button) => button.disabled));
      assert.match(html, kind === "question" ? /Branch/ : /Choose a branch/);
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "自由入力を許す単一選択はaccessible nameを持つradioで自由回答へ戻れ、候補を残しつつ空回答を拒否して改行を含む回答を送れる"
// oracle = { type = "contract", ref = "Claude AskUserQuestion required free-text answer contract; Issue #862 multiline answers" }
// fault = "候補が初期選択されたように見える、自由入力や改行を失う、または空白を必須回答として送る"
// observable = "候補付き入力の初期値・候補、自由回答radioのaccessible nameと選択状態、validation、送信payload"
// observation_boundary = "component-behavior"
// scope = "live-elicitation-free-text-select"
// lifecycle = "permanent"
// impact = "利用者の意図しない候補が回答されるか、Claudeへの必須回答を自由に入力できない"
// distinction = "型検査・静的markupだけでは入力後のvalidationとpayloadを確認できない"
// @end-test-value
/** 単一選択の候補を残しながら自由回答へ切り替え、空を拒否して改行を含む回答を送れることを確認する。 */
test("LiveRequestSurface は自由入力の単一選択を候補付きで回答する", async () => {
  const request: LiveElicitationRequest = {
    requestId: "single-free",
    provider: "claude",
    kind: "question",
    mode: "form",
    message: "Choose direction",
    fields: [
      {
        type: "select",
        name: "direction",
        title: "Direction",
        required: true,
        allowFreeText: true,
        options: [{ value: "north", label: "North" }],
      },
    ],
  };
  const mounted = await mountElicitation(request);
  try {
    const input = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direction Custom Answer"]',
    );
    assert.ok(input);
    assert.equal(input.value, "");
    const north = mounted.container.querySelector<HTMLInputElement>(
      'input[type="radio"]',
    );
    assert.ok(north);
    assert.equal(north.parentElement?.textContent, "North");
    assert.equal(north.checked, false);
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, []);
    assert.match(mounted.container.textContent ?? "", /Enter Direction\./);
    await enterText(mounted.dom, input, "  ");
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, []);
    await enterText(mounted.dom, input, "northeast\nvia river");
    await act(async () => north.click());
    await submit(mounted.container);
    assert.deepEqual(mounted.responses.pop(), {
      action: "accept",
      content: { direction: "north" },
    });
    const custom = mounted.container.querySelector<HTMLInputElement>(
      'input[type="radio"][aria-label="Direction Custom Answer"]',
    );
    assert.ok(custom);
    await act(async () => custom.click());
    assert.equal(custom.checked, true);
    assert.equal(input.value, "northeast\nvia river");
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { direction: "northeast\nvia river" } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "自由入力を許す複数選択は選択肢だけ・改行を含む自由入力だけ・双方を同じstring[] payloadで回答でき、空の必須回答を拒否する"
// oracle = { type = "contract", ref = "Claude AskUserQuestion required free-text answer contract; Issue #862 multiline answers" }
// fault = "自由入力のために既存選択肢を選ぶ必要がある、選択した候補や自由入力の改行を失う、または空回答を送る"
// observable = "checkboxとCustom Answer入力のDOM操作、validation、送信payload"
// observation_boundary = "component-behavior"
// scope = "live-elicitation-free-text-multi-select"
// lifecycle = "permanent"
// impact = "利用者の意図した複数回答をClaudeへ伝えられない"
// distinction = "単一選択の検査は選択肢と自由入力の結合や複数選択の必須判定を扱わない"
// @end-test-value
/** 必須の複数選択で空回答を拒否し、選択肢と自由文を単独または共に文字列配列で送れることを確認する。 */
test("LiveRequestSurface は自由入力の複数選択を候補と併用できる", async () => {
  const request: LiveElicitationRequest = {
    requestId: "multi-free",
    provider: "claude",
    mode: "form",
    message: "Choose tools",
    fields: [
      {
        type: "multi-select",
        name: "tools",
        title: "Tools",
        required: true,
        allowFreeText: true,
        options: [{ value: "editor", label: "Editor" }],
      },
    ],
  };
  const mounted = await mountElicitation(request);
  try {
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, []);
    const input = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Tools Custom Answer"]',
    );
    assert.ok(input);
    await enterText(mounted.dom, input, "terminal\nwith shell");
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { tools: ["terminal\nwith shell"] } },
    ]);
    const checkbox = mounted.container.querySelector<HTMLInputElement>(
      '.live-elicitation-option input[type="checkbox"]',
    );
    assert.ok(checkbox);
    await act(async () => checkbox.click());
    await submit(mounted.container);
    assert.deepEqual(mounted.responses[1], {
      action: "accept",
      content: { tools: ["editor", "terminal\nwith shell"] },
    });
    await mounted.render({ ...request, requestId: "multi-free-next" });
    const nextInput = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Tools Custom Answer"]',
    );
    const nextCheckbox = mounted.container.querySelector<HTMLInputElement>(
      '.live-elicitation-option input[type="checkbox"]',
    );
    assert.ok(nextInput);
    assert.ok(nextCheckbox);
    assert.equal(nextInput.value, "", "新しいrequestへ自由入力を持ち越さない");
    await act(async () => nextCheckbox.click());
    await submit(mounted.container);
    assert.deepEqual(mounted.responses[2], {
      action: "accept",
      content: { tools: ["editor"] },
    });
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "選択の自由回答はnative文字列の長さとformatを満たすまで送信せず、有効値を未加工で返しoptional未回答は省略する"
// oracle = { type = "contract", ref = "docs/design/provider-adapter.md: OpenCode string constraints; review F-1" }
// fault = "制約違反を送信する、入力をtrimして長さや返却値を変える、またはoptional未回答をformatで拒否する"
// observable = "不正入力後のalertとcallback件数、有効入力後の元文字列payload、optional空欄のpayload"
// observation_boundary = "component-behavior"
// scope = "constrained select answer validation"
// lifecycle = "permanent"
// distinction = "adapter projection testや型検査はDOM入力からSubmit前validationへの接続を通らない"
// @end-test-value
/** 自由回答にネイティブの長さ・形式制約を適用し、有効値は加工せず、省略可能な空欄は送らないことを確認する。 */
test("LiveRequestSurface validates native constraints before submitting custom selections", async () => {
  const cases: Array<{
    constraints: Pick<
      LiveElicitationSelectField,
      "minLength" | "maxLength" | "format"
    >;
    invalid: string[];
    valid: string;
  }> = [
    {
      constraints: { minLength: 3, maxLength: 5 },
      invalid: ["ab", "toolong"],
      valid: " a ",
    },
    { constraints: { maxLength: 1 }, invalid: ["😀a"], valid: "😀" },
    {
      constraints: { format: "email" },
      invalid: ["not-an-email"],
      valid: "a@example.test",
    },
    {
      constraints: { format: "uri" },
      invalid: ["not a URI"],
      valid: "https://example.test/a",
    },
    {
      constraints: { format: "date" },
      invalid: ["2026-02-30", "not a date"],
      valid: "2026-02-28",
    },
    {
      constraints: { format: "date-time" },
      invalid: ["not a date-time", "2026-11-01"],
      valid: "2026-11-01T00:00:00+09:00",
    },
  ];
  for (const scenario of cases) {
    const mounted = await mountElicitation({
      requestId: "constrained",
      provider: "opencode",
      kind: "question",
      mode: "form",
      message: "Constrained",
      fields: [
        {
          type: "select",
          name: "answer",
          title: "Answer",
          required: true,
          allowFreeText: true,
          options: [],
          ...scenario.constraints,
        },
      ],
    });
    try {
      const input =
        mounted.container.querySelector<HTMLTextAreaElement>("textarea")!;
      for (const invalid of scenario.invalid) {
        await enterText(mounted.dom, input, invalid);
        await submit(mounted.container);
        assert.deepEqual(mounted.responses, []);
        assert.ok(mounted.container.querySelector('[role="alert"]'));
        assert.equal(input.value, invalid);
      }
      await enterText(mounted.dom, input, scenario.valid);
      await submit(mounted.container);
      assert.deepEqual(mounted.responses, [
        { action: "accept", content: { answer: scenario.valid } },
      ]);
      assert.equal(mounted.container.querySelector('[role="alert"]'), null);
    } finally {
      await mounted.cleanup();
    }
  }
  const optional = await mountElicitation({
    requestId: "optional",
    provider: "opencode",
    mode: "form",
    message: "Optional",
    fields: [
      {
        type: "select",
        name: "answer",
        title: "Answer",
        required: false,
        allowFreeText: true,
        options: [],
        minLength: 3,
        format: "email",
      },
    ],
  });
  try {
    await submit(optional.container);
    assert.deepEqual(optional.responses, [{ action: "accept" }]);
  } finally {
    await optional.cleanup();
  }
});

/** 任意欄を省略でき、送信する本文のコードポイント数と明示された空文字の選択肢を正しく扱う。 */
test("LiveRequestSurface validates optional fields only when submitted", async () => {
  const mounted = await mountElicitation({
    requestId: "optional-form",
    provider: "antigravity",
    mode: "form",
    message: "Package metadata",
    fields: [
      {
        name: "name",
        title: "Name",
        type: "text",
        required: true,
        defaultValue: "😀",
        maxLength: 1,
      },
      {
        name: "label",
        title: "Label",
        type: "text",
        required: false,
        minLength: 3,
      },
      {
        name: "tags",
        title: "Tags",
        type: "multi-select",
        required: false,
        minItems: 1,
        options: [{ label: "No tag", value: "" }],
      },
    ],
  });
  try {
    const label = mounted.container.querySelectorAll("textarea")[1];
    await enterText(mounted.dom, label, "ab");
    await submit(mounted.container);
    assert.equal(
      mounted.container.querySelector('[role="alert"]')?.textContent,
      "Label must be at least 3 characters.",
    );
    assert.deepEqual(mounted.responses, []);

    await enterText(mounted.dom, label, "");
    const name = mounted.container.querySelectorAll("textarea")[0];
    await enterText(mounted.dom, name, " a ");
    await submit(mounted.container);
    assert.equal(
      mounted.container.querySelector('[role="alert"]')?.textContent,
      "Name must be at most 1 characters.",
    );
    assert.deepEqual(mounted.responses, []);

    await enterText(mounted.dom, name, "😀");
    await submit(mounted.container);
    assert.equal(mounted.container.querySelector('[role="alert"]'), null);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { name: "😀" } },
    ]);
    await act(async () =>
      mounted.container
        .querySelector<HTMLInputElement>('input[type="checkbox"]')!
        .click(),
    );
    await submit(mounted.container);
    assert.deepEqual(mounted.responses.at(-1), {
      action: "accept",
      content: { name: "😀", tags: [""] },
    });
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "単一選択の候補外既定値は選択済み自由入力として表示され、編集・draft復元・空欄への削除が送信へ反映される"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms: selection defaults; review F-2" }
// fault = "見えない既定値を送る、選択候補の既定値を自由回答へ移す、または復元・編集・削除で元の既定値を再送する"
// observable = "textarea初期値とradioの選択状態、再描画後のdraft、未編集・編集・削除後のpayload"
// observation_boundary = "component-behavior"
// scope = "single selection custom defaults"
// lifecycle = "permanent"
// distinction = "defaultなしの自由入力testは候補外既定値の表示・編集・削除とdraft初期化を検証しない"
// @end-test-value
/** 候補外の単一既定値を自由回答として選択済みにし、編集・下書き復元・削除が送信値に反映されることを確認する。 */
test("LiveRequestSurface exposes custom single defaults for editing and removal", async () => {
  const request: LiveElicitationRequest = {
    requestId: "single-default",
    provider: "opencode",
    kind: "question",
    mode: "form",
    message: "Defaults",
    fields: [
      {
        type: "select",
        name: "direction",
        title: "Direction",
        required: false,
        allowFreeText: true,
        options: [{ value: "a", label: "A" }],
        defaultValue: "Existing custom answer",
      },
      {
        type: "select",
        name: "mode",
        title: "Mode",
        required: true,
        allowFreeText: true,
        options: [{ value: "a", label: "A" }],
        defaultValue: "a",
      },
    ],
  };
  const drafts: LiveElicitationDrafts = new Map();
  const mounted = await mountElicitation(request, { drafts });
  try {
    /** 候補外の既定値を表示・編集する自由回答欄を取得する。 */
    const input = () =>
      mounted.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Direction Custom Answer"]',
      )!;
    /** 自由回答を選ぶラジオボタンの選択状態を観測できるようにする。 */
    const custom = () =>
      mounted.container.querySelector<HTMLInputElement>(
        'input[aria-label="Direction Custom Answer"]',
      )!;
    assert.equal(input().value, "Existing custom answer");
    assert.equal(custom().checked, true);
    const mode = mounted.container.querySelector(
      '[role="radiogroup"][aria-label="Mode"]',
    )!;
    assert.equal(
      mode.querySelector<HTMLInputElement>('input[value="a"]')!.checked,
      true,
    );
    assert.equal(
      mode.querySelector<HTMLTextAreaElement>("textarea")!.value,
      "",
    );
    await submit(mounted.container);
    assert.deepEqual(mounted.responses.pop(), {
      action: "accept",
      content: { direction: "Existing custom answer", mode: "a" },
    });
    await enterText(mounted.dom, input(), "Edited\nanswer");
    await mounted.render(
      { ...request, requestId: "other-default" },
      { drafts },
    );
    await mounted.render(request, { drafts });
    assert.equal(input().value, "Edited\nanswer");
    assert.equal(custom().checked, true);
    await submit(mounted.container);
    assert.deepEqual(mounted.responses.pop(), {
      action: "accept",
      content: { direction: "Edited\nanswer", mode: "a" },
    });
    await enterText(mounted.dom, input(), "");
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { mode: "a" } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "複数選択の候補外既定値は個々の選択済み項目で表示され、未編集では元配列を返し、選択解除と自由入力で各値を置換・削除できる"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms: selection defaults; review F-2" }
// fault = "既定自由回答を隠すか結合し、削除後も送信するか既存値・配列shapeを失う"
// observable = "全checkboxの表示・選択状態、未編集・置換・削除後のpayload、空の必須回答の拒否"
// observation_boundary = "component-behavior"
// scope = "multiple selection custom defaults"
// lifecycle = "permanent"
// distinction = "単一選択やdefaultなしのtestは複数の候補外既定値と選択解除後の配列保持を通らない"
// @end-test-value
/** 複数の候補外既定値を別々に選択・解除でき、未編集では元配列を維持することを確認する。 */
test("LiveRequestSurface exposes every custom multiselect default without merging values", async () => {
  const request: LiveElicitationRequest = {
    requestId: "multi-default",
    provider: "opencode",
    kind: "question",
    mode: "form",
    message: "Defaults",
    fields: [
      {
        type: "multi-select",
        name: "tools",
        title: "Tools",
        required: true,
        allowFreeText: true,
        options: [{ value: "a", label: "A" }],
        defaultValue: ["a", "Custom 1", "Custom 2"],
      },
    ],
  };
  const mounted = await mountElicitation(request);
  try {
    const checkboxes = [
      ...mounted.container.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]',
      ),
    ];
    assert.deepEqual(
      checkboxes.map((input) => ({
        label: input.parentElement!.textContent,
        checked: input.checked,
      })),
      [
        { label: "A", checked: true },
        { label: "Custom 1", checked: true },
        { label: "Custom 2", checked: true },
      ],
    );
    const input =
      mounted.container.querySelector<HTMLTextAreaElement>("textarea")!;
    assert.equal(input.value, "");
    await submit(mounted.container);
    assert.deepEqual(mounted.responses.pop(), {
      action: "accept",
      content: { tools: ["a", "Custom 1", "Custom 2"] },
    });
    await act(async () => checkboxes[1].click());
    await enterText(mounted.dom, input, "Changed\nvalue");
    await submit(mounted.container);
    assert.deepEqual(mounted.responses.pop(), {
      action: "accept",
      content: { tools: ["a", "Custom 2", "Changed\nvalue"] },
    });
    await enterText(mounted.dom, input, "");
    await act(async () => {
      checkboxes[0].click();
      checkboxes[2].click();
    });
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, []);
    assert.ok(mounted.container.querySelector('[role="alert"]'));
    await act(async () => checkboxes[0].click());
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { tools: ["a"] } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "同時に有効な質問は別々のフォームを保持し、通常入力が利用不可の間は非同期回答を送らず、再描画後にdraftを再利用できる"
// oracle = { type = "contract", ref = "Issue #823 accepted question lifecycle: concurrent questions, current-turn input availability, draft preservation" }
// fault = "複数質問を単一フォームへ上書きする、入力不可でも送信する、またはsurface再配置でdraftを失う"
// observable = "表示されたフォーム数、Submitのdisabled状態、再マウント後の入力値と回答payload"
// observation_boundary = "component-behavior"
// scope = "live-elicitation-lifecycle"
// lifecycle = "permanent"
// impact = "有効な質問への回答または入力中の内容が失われ、providerへ誤ったタイミングで入力される"
// distinction = "型検査や単一フォームのtestでは複数requestのidentity、可用性遷移とunmount後のdraft復元を検出できない"
// @end-test-value
/** 同時に届いた質問の下書きが別々に残り、送信不可の期間やアンマウントを経ても再利用できることを確認する。 */
test("LiveRequestSurface preserves concurrent question drafts across availability and remount", async () => {
  const request: LiveElicitationRequest = {
    requestId: "async-a",
    provider: "codex",
    delivery: "user-message",
    mode: "form",
    message: "Choose direction",
    fields: [
      { type: "text", name: "direction", title: "Direction", required: true },
    ],
  };
  const native: LiveElicitationRequest = {
    ...request,
    requestId: "native-b",
    delivery: undefined,
    message: "Choose branch",
    fields: [{ type: "text", name: "branch", title: "Branch", required: true }],
  };
  const mounted = await mountElicitation(request);
  const drafts: LiveElicitationDrafts = new Map();
  const active = { liveElicitationRequests: [request, native], drafts };
  try {
    await mounted.render(request, { ...active, inputAvailable: false });
    assert.equal(
      mounted.container.querySelectorAll(".live-elicitation-card").length,
      2,
    );
    const input = mounted.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Direction"]',
    );
    assert.ok(input);
    await enterText(mounted.dom, input, "northeast");
    const buttons = [
      ...mounted.container.querySelectorAll<HTMLButtonElement>("button"),
    ].filter((button) => button.textContent === "Submit");
    assert.equal(buttons[0].disabled, true);
    assert.equal(buttons[1].disabled, false);
    await act(async () => buttons[0].click());
    assert.deepEqual(mounted.responses, []);
    await mounted.render(request, { liveElicitationRequests: [], drafts });
    await mounted.render(request, { ...active, inputAvailable: true });
    assert.equal(
      mounted.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Direction"]',
      )?.value,
      "northeast",
    );
    await submit(mounted.container);
    assert.deepEqual(mounted.responses, [
      { action: "accept", content: { direction: "northeast" } },
    ]);
  } finally {
    await mounted.cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "質問記録は質問本文と選択肢だけを読み取り専用で示し、有効なフォームと同じ質問を重複表示しない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms" }
// fault = "完了済み質問から操作可能なフォームを作るか、フォームと記録の重複で質問状態を誤認させる"
// observable = "質問本文の出現数、記録の本文・選択肢、フォームcontrol数"
// observation_boundary = "component-behavior"
// scope = "live-elicitation-records"
// lifecycle = "permanent"
// impact = "解決済み質問に再回答できるように見えるか、会話に余分な処理状態が表示される"
// distinction = "backendのrecord生成検査と型検査は利用者へ提示される状態・操作境界を検査しない。小さな静的描画で継続検査する"
// @end-test-value
/** 有効な質問をフォームとして一度だけ表示し、残りの記録は本文と選択肢だけを読み取り専用で表示することを確認する。 */
test("LiveRequestSurface renders question records and active forms without duplicate questions", () => {
  const request: LiveElicitationRequest = {
    requestId: "active",
    provider: "codex",
    mode: "form",
    message: "Active question",
    fields: [],
  };
  const html = renderToStaticMarkup(
    React.createElement(LiveRequestSurface, {
      liveApprovalRequest: null,
      approvalActionRequestId: null,
      liveElicitationRequest: request,
      elicitationActionRequestId: null,
      /** 重複描画の検証では承認応答を送らない。 */
      onResolveLiveApproval() {},
      /** 記録とフォームの表示を比べるだけなので回答を解決しない。 */
      onResolveLiveElicitation() {},
      elicitationRecords: [
        {
          requestId: "active",
          message: "Active question",
          fields: [],
          status: "pending",
        },
        {
          requestId: "answered",
          message: "Resolved question",
          fields: [{ title: "Branch", options: ["Main", "Feature"] }],
          status: "answered",
        },
        {
          requestId: "ended",
          message: "Ended question",
          fields: [],
          status: "expired",
        },
      ],
    }),
  );
  assert.equal((html.match(/Active question/g) ?? []).length, 1);
  const document = new JSDOM(html).window.document;
  assert.deepEqual(
    [...document.querySelectorAll(".elicitation-record")].map(
      (record) => record.textContent,
    ),
    ["Resolved questionBranchMainFeature", "Ended question"],
  );
  assert.match(html, /<li>Main<\/li><li>Feature<\/li>/);
  assert.equal((html.match(/<button/g) ?? []).length, 3);
});

// @test-value v2
// kind = "contract"
// claim = "有効な質問だけを指定本文範囲へ差し替え、本文のない質問は受信位置へ挿入し、回答後は元の会話を復元する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms" }
// fault = "同じ文言の別箇所を置換する、後続本文より後ろへ質問が移動する、または終了時に質問本文を失う"
// observable = "質問前後の本文・候補・フォームのDOM順序と終了後の本文"
// observation_boundary = "component-behavior"
// scope = "InlineResponseContent source ranges and receipt anchors"
// lifecycle = "permanent"
// impact = "質問と回答の文脈を読み違えるか、履歴から質問が消える"
// distinction = "providerのID検査だけでは会話への差し替え位置と復元を保証できない"
// @end-test-value
/** 指定範囲にある本文だけを質問に替え、本文のない質問は受信位置へ入れ、解決後に元本文を戻すことを確認する。 */
test("InlineResponseContent replaces only the source range and fixes tool questions at receipt", () => {
  const text = "Same? Before Same? After";
  const request: LiveElicitationRequest = {
    requestId: "async",
    provider: "codex",
    kind: "question",
    mode: "form",
    message: "Question",
    fields: [{ type: "text", name: "q", title: "Same?", required: true }],
  };
  const tool: LiveElicitationRequest = {
    ...request,
    requestId: "tool",
    fields: [
      { type: "text", name: "q", title: "Tool question", required: true },
    ],
  };
  /** 同じ元本文に対し、質問が有効な状態と解決後の静的描画を作る。 */
  const render = (active: boolean) =>
    new JSDOM(
      renderToStaticMarkup(
        React.createElement(InlineResponseContent, {
          text,
          records: [
            {
              requestId: "async",
              kind: "question",
              textRange: { start: 13, end: 18 },
              message: "Question",
              fields: [{ title: "Same?" }],
              status: active ? "pending" : "answered",
            },
            {
              requestId: "tool",
              kind: "question",
              textRange: { start: 18, end: 18 },
              message: "Question",
              fields: [{ title: "Tool question", options: ["A", "B"] }],
              status: active ? "pending" : "canceled",
            },
          ],
          requests: active ? [request, tool] : [],
          elicitationActionRequestId: null,
          /** 配置を比較する静的描画では質問応答を送らない。 */
          onResolveLiveElicitation() {},
          /** 質問との前後関係を観測できるよう本文片を段落として描画する。 */
          renderText: (value, key) =>
            React.createElement("p", { key, className: "body" }, value),
        }),
      ),
    ).window.document;
  const pending = render(true);
  assert.deepEqual(
    [...pending.body.children].map((node) => node.className),
    ["body", "live-elicitation-card", "live-elicitation-card", "body"],
  );
  assert.deepEqual(
    [...pending.querySelectorAll(".body")].map((node) => node.textContent),
    ["Same? Before ", " After"],
  );
  assert.equal(pending.querySelectorAll("textarea").length, 2);
  const resolved = render(false);
  assert.deepEqual(
    [...resolved.body.children].map((node) => node.textContent),
    ["Same? Before Same?", "Tool questionAB", " After"],
  );
  assert.equal(resolved.querySelectorAll("input,button").length, 0);
});

// @test-value v2
// kind = "contract"
// claim = "source範囲を持つ質問は解決後も構造化選択肢を保持し、本文にある質問・候補を重複させず前後の本文順序を維持する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms" }
// fault = "live request消失時に構造化候補を捨てるか、本文にもある質問・候補を二重に追加する"
// observable = "通常本文の保持と順序、補完候補の値、質問の出現数、解決済みフォームのcontrol数"
// observation_boundary = "component-behavior"
// scope = "InlineResponseContent resolved source records"
// lifecycle = "permanent"
// impact = "回答・Close・失効後に質問の選択条件を履歴から確認できなくなる"
// distinction = "既存配置testのsource質問には候補がなく、型検査は解決後の表示欠落を検出しない。短い静的描画で既存本文との補完境界を継続検査する"
// @end-test-value
/** 質問が解決しても本文に無い構造化候補だけを補い、既存の質問や候補を重複させず本文順序を保つことを確認する。 */
test("InlineResponseContent retains structured choices when a source question resolves", () => {
  for (const status of [
    "answered",
    "declined",
    "canceled",
    "expired",
    "pending",
  ] as const) {
    for (const [source, missing] of [
      ["Which branch?", ["Main", "Feature"]],
      ["Which branch? Mainland", ["Main", "Feature"]],
      ["Which **branch**?\n\n- **Main**", ["Feature"]],
      ["Which branch?\n\n- Main\n- Feature", []],
    ] as const) {
      const record: ElicitationRecord = {
        requestId: "source",
        kind: "question",
        message: "Question",
        status,
        textRange: { start: 7, end: 7 + source.length },
        fields: [{ title: "Which branch?", options: ["Main", "Feature"] }],
      };
      const dom = new JSDOM(
        renderToStaticMarkup(
          React.createElement(InlineResponseContent, {
            text: `Before\n${source}\nAfter`,
            records: [record],
            requests: [],
            elicitationActionRequestId: null,
            /** 解決済みの質問記録を描画するだけなので回答は送らない。 */
            onResolveLiveElicitation() {},
            /** 質問の前後に残された本文片を検出できるよう共通の段落にする。 */
            renderText: (value, key) =>
              React.createElement("p", { key, className: "body" }, value),
          }),
        ),
      );
      try {
        const body = dom.window.document.body;
        assert.deepEqual(
          [...body.querySelectorAll(".body")].map((node) => node.textContent),
          [`Before\n${source}`, "\nAfter"],
        );
        assert.deepEqual(
          [...body.querySelectorAll(".elicitation-record-options li")].map(
            (node) => node.textContent,
          ),
          missing,
        );
        const visible = body.textContent!.replaceAll("**", "");
        for (const text of ["Which branch?", "Main", "Feature"]) {
          const sourceCount =
            source.replaceAll("**", "").split(text).length - 1;
          assert.equal(
            visible.split(text).length - 1,
            sourceCount + (missing.some((option) => option === text) ? 1 : 0),
          );
        }
        assert.ok(visible.indexOf("Before") < visible.indexOf("Which branch?"));
        assert.ok(visible.indexOf("Feature") < visible.indexOf("After"));
        assert.equal(
          body.querySelectorAll("input,button,select,textarea").length,
          0,
        );
      } finally {
        dom.window.close();
      }
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "回答済み質問では本文内の選択肢を重複せず強調し自由回答を質問の位置へ残す"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms" }
// fault = "既存本文の候補を選択済みにできない、候補を重複表示する、または自由回答を失う"
// observable = "描画された選択肢と自由回答のDOM・順序・重複数"
// observation_boundary = "component-behavior"
// scope = "InlineResponseContent question answer history"
// lifecycle = "permanent"
// impact = "利用者が元の質問と送信した回答を結び付けて見返せない"
// distinction = "回答投影の単体testはMarkdown本文への選択強調と重複を検出できない"
// @end-test-value
/** 回答済み質問では本文内の選択結果を強調し、自由回答を質問位置に表示することを確認する。 */
test("resolved question highlights source choice and displays free answer in place", () => {
  const source = "Choose a provider\n\n- Exa\n- Tavily";
  const record: ElicitationRecord = {
    requestId: "source",
    kind: "question",
    message: "Question",
    status: "answered",
    textRange: { start: 7, end: 7 + source.length },
    fields: [
      {
        title: "Choose a provider",
        options: ["Exa", "Tavily"],
        answer: { selected: [1], text: ["Use it\ncarefully"] },
      },
    ],
  };
  for (const displayMode of ["preview", "source"] as const) {
    const dom = new JSDOM(
      renderToStaticMarkup(
        React.createElement(InlineResponseContent, {
          text: `Before\n${source}\nAfter`,
          records: [record],
          requests: [],
          elicitationActionRequestId: null,
          /** 閲覧専用の回答済み質問から追加の回答を送らない。 */
          onResolveLiveElicitation() {},
          /** 選択範囲と埋込要素を実際のリッチテキスト表示に渡す。 */
          renderText: (text, key, sourceStart, inlineContent, selectedRanges) =>
            React.createElement(MessageRichText, {
              key,
              text,
              sourceStart,
              inlineContent,
              selectedRanges,
              displayMode,
            }),
        }),
      ),
    );
    try {
      const document = dom.window.document;
      const selected = document.querySelector(".elicitation-record-selected");
      assert.ok(selected?.textContent?.includes("Tavily"));
      assert.equal(document.body.textContent?.split("Tavily").length, 2);
      assert.equal(
        document.querySelector(".elicitation-record-answer")?.textContent,
        "Answer: Use it\ncarefully",
      );
      assert.ok(
        document.body.textContent!.indexOf("Use it") <
          document.body.textContent!.indexOf("After"),
      );
    } finally {
      dom.window.close();
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "回答済み質問と複数の送信カードが同じ本文にあっても選択肢の強調とカードの順序を保持する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#question-forms; https://github.com/natumekazuki/WithMate/issues/953" }
// fault = "複数カードの挿入で選択強調を落とす、またはカードの順序を入れ替える"
// observable = "PreviewとSourceで描画された選択部分、カードの個数と順序、自由回答"
// observation_boundary = "component-behavior"
// scope = "InlineResponseContentとMessageRichTextの質問履歴・送信カードの共存"
// lifecycle = "permanent"
// impact = "回答した選択肢や送信の前後関係を読み違える"
// distinction = "質問だけとカードだけの表示testでは両方が同じ本文にあるときの干渉を検出できない"
// @end-test-value
/** PreviewとSourceの両方で、回答の強調と複数の送信カードが干渉せず順序を保つことを確認する。 */
test("resolved question selection and multiple sent cards coexist in preview and source", () => {
  const source = "Choose a provider\n\n- Exa\n- Tavily";
  const text = `Before\n${source}\nAfter`;
  const record: ElicitationRecord = {
    requestId: "source",
    kind: "question",
    message: "Question",
    status: "answered",
    textRange: { start: 7, end: 7 + source.length },
    fields: [
      {
        title: "Choose a provider",
        options: ["Exa", "Tavily"],
        answer: { selected: [1], text: ["Use it"] },
      },
    ],
  };
  for (const displayMode of ["preview", "source"] as const) {
    const dom = new JSDOM(
      renderToStaticMarkup(
        React.createElement(InlineResponseContent, {
          text,
          records: [record],
          requests: [],
          inlineContent: [
            {
              key: "first",
              position: text.indexOf("Exa") + 1,
              content: React.createElement(
                "span",
                { className: "test-card" },
                "CARD-A",
              ),
            },
            {
              key: "second",
              position: text.indexOf("Tavily") + 2,
              content: React.createElement(
                "span",
                { className: "test-card" },
                "CARD-B",
              ),
            },
          ],
          elicitationActionRequestId: null,
          /** 回答済みの項目と埋込カードを比較するためフォームの解決は行わない。 */
          onResolveLiveElicitation() {},
          /** 本文片とカード・選択範囲を指定された表示モードで描画する。 */
          renderText: (body, key, sourceStart, inlineContent, selectedRanges) =>
            React.createElement(MessageRichText, {
              key,
              text: body,
              sourceStart,
              inlineContent,
              selectedRanges,
              displayMode,
            }),
        }),
      ),
    );
    try {
      const document = dom.window.document;
      const selected = Array.from(
        document.querySelectorAll(".elicitation-record-selected"),
        (node) => node.textContent ?? "",
      ).join("");
      assert.match(selected, /Tavily/);
      assert.deepEqual(
        Array.from(
          document.querySelectorAll(".test-card"),
          (node) => node.textContent,
        ),
        ["CARD-A", "CARD-B"],
      );
      assert.equal(
        document.querySelector(".elicitation-record-answer")?.textContent,
        "Answer: Use it",
      );
    } finally {
      dom.window.close();
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "同じ承認の操作位置は送信カードと質問の追加・削除を通して維持される"
// oracle = { type = "contract", ref = "src/chat/runtime/live-request-surface.tsx; docs/design/ui-design-guidelines.md#操作とアクセシビリティ" }
// fault = "別のinline内容や本文分割が変わった時に承認を再mountしてfocusを失う"
// observable = "PreviewとSourceでの承認ボタンのDOM同一性とactiveElement"
// observation_boundary = "component-behavior"
// scope = "複数inline内容と質問が共存するInlineResponseContent"
// lifecycle = "permanent"
// impact = "承認の確認中にkeyboardの操作位置を失う"
// distinction = "既存の承認継続testは送信カードの追加・削除を通らない"
// @end-test-value
/** 送信カードと質問を追加・削除しても承認ボタンが同じ要素であり、フォーカスを失わないことを確認する。 */
test("approval focus survives sent cards and question changes", async () => {
  for (const displayMode of ["preview", "source"] as const) {
    const dom = new JSDOM("<!doctype html><div id='root'></div>", {
      pretendToBeVisual: true,
    });
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const previousHTMLElement = globalThis.HTMLElement;
    const previousNode = globalThis.Node;
    globalThis.window = dom.window as unknown as Window & typeof globalThis;
    globalThis.document = dom.window.document;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.Node = dom.window.Node;
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(dom.window.document.getElementById("root")!);
    const text = "Before approval\n\nAfter approval";
    const approval = {
      key: "approval",
      position: 15,
      stableOwner: true,
      content: React.createElement("button", null, "Approval"),
    };
    const sent = {
      key: "sent",
      position: 3,
      content: React.createElement("span", null, "Sent"),
    };
    const record: ElicitationRecord = {
      requestId: "question",
      kind: "question",
      message: "Question",
      status: "answered",
      fields: [{ title: "Branch" }],
      textRange: { start: 0, end: 0 },
    };
    /** 承認自体は残し、同じ本文に埋め込む送信カードと質問だけを切り替えて描画する。 */
    const render = async (withSent: boolean, withQuestion: boolean) =>
      act(async () =>
        root.render(
          React.createElement(InlineResponseContent, {
            text,
            inlineContent: withSent ? [sent, approval] : [approval],
            records: withQuestion ? [record] : [],
            elicitationActionRequestId: null,
            /** 承認のフォーカスを調べるため質問応答は実行しない。 */
            onResolveLiveElicitation() {},
            /** 承認操作を含む埋込要素を実際のリッチテキスト表示で描画する。 */
            renderText: (
              body,
              key,
              sourceStart,
              inlineContent,
              selectedRanges,
            ) =>
              React.createElement(MessageRichText, {
                key,
                text: body,
                sourceStart,
                inlineContent,
                selectedRanges,
                displayMode,
              }),
          }),
        ),
      );
    try {
      await render(false, false);
      const button =
        dom.window.document.querySelector<HTMLButtonElement>("button")!;
      button.focus();
      for (const [withSent, withQuestion] of [
        [true, false],
        [true, true],
        [false, true],
        [false, false],
      ]) {
        await render(withSent, withQuestion);
        assert.equal(
          dom.window.document.querySelector("button") === button,
          true,
          `${displayMode}: sent=${withSent}, question=${withQuestion}`,
        );
        assert.equal(
          dom.window.document.activeElement === button,
          true,
          `${displayMode}: sent=${withSent}, question=${withQuestion}`,
        );
      }
    } finally {
      await act(async () => root.unmount());
      globalThis.window = previousWindow;
      globalThis.document = previousDocument;
      globalThis.HTMLElement = previousHTMLElement;
      globalThis.Node = previousNode;
      dom.window.close();
    }
  }
});
