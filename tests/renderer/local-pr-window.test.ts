import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createServer } from "vite";
import {
  localPrGuiInput,
  type LocalPrComment,
  type LocalPrCondition,
  type LocalPrDetail,
  type LocalPrInput,
  type LocalPrWindowApi,
  type LocalPrWindowChange,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { installIntersectionObserver } from "../support/intersection-observer.js";
import type {
  LocalPrCiDefinition,
  LocalPrCiRun,
} from "../../src-shared/local-pr/local-pr-ci-contract.js";
import type {
  HomeLocalPrApi,
  HomeLocalPrRowsInput,
  LocalPrOverviewItem,
} from "../../src-shared/local-pr/local-pr-overview.js";
import {
  repositoryDisplayLabels,
  repositoryName,
} from "../../src-shared/local-pr/repository-labels.js";

/** 大小文字だけが異なる実体を持てる環境でも、表示で登録を区別する。 */
test("case-only repository paths keep distinct labels and IDs", () => {
  const labels = repositoryDisplayLabels([
    { repositoryId: "first", repositoryPath: "/project/sub/app/.git" },
    { repositoryId: "second", repositoryPath: "/project/Sub/app/.git" },
  ]);
  assert.deepEqual(
    [...labels],
    [
      ["first", "app · sub"],
      ["second", "app · Sub"],
    ],
  );
});

/** Local PR の renderer と、その遅延読み込みを実際に起動する。 */
function createLocalPrTestServer() {
  return createServer({
    configFile: false,
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
}

/** 両 Window とも読み取りに失敗しても取得済みの内容を維持し、各 Window のラベルやローカル日付で元の内容を書き換えない。 */
test("local PR labels, dates, and independent window refreshes retain their boundaries", async () => {
  const vite = await createLocalPrTestServer();
  const dom = new JSDOM(
    "<!doctype html><div id='first'></div><div id='second'></div>",
    {
      url: "http://localhost",
      pretendToBeVisual: true,
    },
  );
  Object.assign(dom.window.HTMLDialogElement.prototype, {
    /** JSDOM でモーダルを開いた状態を open 属性で再現する。 */
    showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
    /** 閉じたダイアログが検索に残らないよう open 属性を外す。 */
    close(this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new dom.window.Event("close"));
    },
  });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    ResizeObserver: globalThis.ResizeObserver,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    ResizeObserver: class {
      /** 差分の実寸を持たない DOM でも監視の登録を受け付ける。 */
      observe() {}
      /** 登録の解除を受け付ける。 */
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const { createRoot } = await import("react-dom/client");
  const author = {
    kind: "main",
    sessionId: "fixture",
    incarnationId: "fixture",
  } as const;
  const sha = "a".repeat(40);
  const id = "fdbd5eb3-4f6d-411f-9bb5-a04e70ea2933";
  const detail: LocalPrDetail = {
    id,
    repositoryId: "repo-id",
    repositoryPath: "C:/a/sub/app/.git",
    title: "Review me",
    markdownLink: `[Review me](withmate://open/local-pr/${id})`,
    description: "### Review notes\n\n**lowercase USER text**",
    targetBranch: "refs/heads/main",
    sourceBranch: "refs/heads/my-feature",
    createdBy: author,
    createdAt: "",
    updatedAt: "",
    state: "open",
    latestVersion: 1,
    approvalRequest: "preparing",
    mergedCommit: null,
    currentTargetCommit: sha,
    review: {
      state: "reviewable",
      approvalTarget: {
        prId: id,
        version: 1,
        headCommit: sha,
        targetCommit: sha,
      },
      approved: false,
      sourceCommit: sha,
    },
    mergeAvailability: { state: "ready" },
    approval: null,
    comments: [
      {
        id: "b223353a-63a0-4d68-802b-a57d12044f6e",
        version: 1,
        author,
        createdAt: "",
        updatedAt: "",
        draft: false,
        replyTo: "29860628-46e6-47a7-99b5-d90906e755fd",
        anchor: null,
        body: "**Reply** with [![remote](https://example.test/review.png)](https://example.test/details) and [guide](https://example.test/docs)\n\n`![example](C:/fixture/code.png)`",
        senderTitle: "Historical Author",
      },
      {
        id: "29860628-46e6-47a7-99b5-d90906e755fd",
        version: 1,
        author,
        createdAt: "",
        updatedAt: "",
        draft: false,
        replyTo: null,
        anchor: {
          mode: "full",
          path: "src/my-file.ts",
          side: "after",
          startLine: 4,
          endLine: 4,
        },
        body: "### Review\n\n- **Check** ![local](C:/fixture/review.png)\n- `code` and [notes](C:/fixture/comment.txt)",
        recipient: {
          target: { ...author, sessionId: "before-review" },
          title: "Before Review",
        },
      },
      {
        id: "ea0f952d-ecf1-49f8-882c-89acdeb86ed1",
        version: 1,
        author,
        createdAt: "",
        updatedAt: "",
        draft: false,
        replyTo: null,
        anchor: null,
        body: "Does this affect callers?",
        recipient: {
          target: { ...author, sessionId: "after-review" },
          title: "After Review",
        },
      },
      {
        id: "69e5c1a7-11b6-4cc8-9b12-458bf3aa2559",
        version: 1,
        author,
        createdAt: "",
        updatedAt: "",
        draft: false,
        replyTo: null,
        anchor: null,
        body: "User-facing result.",
        senderTitle: "Review Agent",
        recipient: { kind: "user" },
      },
      {
        id: "8154d640-0ee0-4d09-9b50-93ca03d544ca",
        version: 1,
        author: { kind: "user" },
        createdAt: "",
        updatedAt: "",
        draft: true,
        replyTo: null,
        anchor: null,
        body: "**Draft** ![local](C:/fixture/draft.png)",
      },
    ],
    versions: [
      {
        version: 1,
        headCommit: sha,
        targetCommit: sha,
        mergeBaseCommit: sha,
        submittedAt: "",
        submittedBy: author,
      },
    ],
  };
  const entries = [detail];
  const ciListeners = new Set<() => void>();
  const listeners = new Set<(change: LocalPrWindowChange) => void>();
  /** 保存行の変更は照合結果だけの通知と区別する。 */
  const metadataChanged = (prId?: string) =>
    listeners.forEach((listener) => listener({ kind: "metadata", prId }));
  const openListeners = new Set<(id: string) => void>();
  let fail = false;
  let reads = 0;
  const detailModes: Array<LocalPrInput<"pr_get">["reviewMode"]> = [];
  let listReads = 0;
  const inspectedScopes: LocalPrInput<"review_prs">[] = [];
  let delayedInspection: Promise<unknown> | undefined;
  let ciReads = 0;
  let lastCiTarget: string | undefined;
  const reviews: LocalPrInput<"pr_ci_permission_review">[] = [];
  const grants: LocalPrInput<"pr_ci_set_permission">[] = [];
  let reviewWait: Promise<void> | undefined;
  const activeRun: LocalPrCiRun = {
    id: "c89387f6-927f-4d97-936f-77fc2ae7f58c",
    headCommit: sha,
    state: "running",
    startedAt: "2026-12-06T13:01:00Z",
    endedAt: null,
    source: "commands: [npm test]",
    shell: "cmd",
    timeoutSeconds: 600,
    exitCode: null,
    error: null,
  };
  let ciDefinition: LocalPrCiDefinition = {
    state: "valid",
    error: null,
    source: activeRun.source,
  };
  let ciAllowed = true;
  let ciPrevious = { blobId: sha, source: "commands: [npm run typecheck]" };
  let ciReviewFails = false;
  let ciPermissionReplyLost = false;
  const failedRun: LocalPrCiRun = {
    ...activeRun,
    id: "d1a151c8-787f-45e4-aef3-fac4fd3ca527",
    state: "failed",
    startedAt: "2026-12-06T13:00:00Z",
    endedAt: "2026-12-06T13:00:03Z",
    exitCode: 1,
  };
  const stopped: Array<LocalPrInput<"pr_ci_cancel">> = [];
  const merges: unknown[] = [];
  const submissions: Array<LocalPrInput<"pr_submit">> = [];
  const revocations: Array<LocalPrInput<"revoke">> = [];
  let sourceCommit = sha;
  const editors: Array<LocalPrInput<"open_comment_editor">> = [];
  const inspected: Array<{
    target: string;
    prId?: string;
    commentId?: string;
  }> = [];
  const links: Array<LocalPrInput<"open_comment_session">> = [];
  let picked = 0;
  let pasted = 0;
  const opened: string[] = [];
  const alerts: string[] = [];
  dom.window.alert = (message) => alerts.push(String(message));
  let finishMerge: (() => void) | undefined;
  let approvalFailure = "PR_APPROVAL_CANCELED";
  const approvals: LocalPrInput<"approve">[] = [];
  const approvalRequests: LocalPrInput<"pr_request_approval">[] = [];
  const reopenRequests: LocalPrInput<"pr_reopen">[] = [];
  const createRequests: LocalPrInput<"pr_create">[] = [];
  let createFails = true;
  const condition: LocalPrCondition = {
    id: "047387cf-1023-48be-9072-62e88e1e8891",
    text: "Review the submitted behavior",
    tags: [],
    origin: { kind: "pr" },
    judgment: null,
  };
  const revisedCondition = {
    ...condition,
    text: "Review the revised behavior",
  };
  const latestText = "Review the verified revised behavior";
  const common = {
    id: "691cdf03-bc9a-4cad-8193-98cc2197befb",
    text: "Check keyboard focus",
    tags: [],
  };
  let catalog = [common];
  const conditionsByVersion = new Map<number, LocalPrCondition[]>();
  /** 版の切り替えと、同じ版の本文差し替えを独立して再現する。 */
  const conditionsFor = (version: number) =>
    conditionsByVersion.get(version) ?? [
      version >= 4 ? revisedCondition : condition,
    ];
  let waitForConditionSave: Promise<void> | undefined;
  const conditionUpdates: LocalPrInput<"pr_condition_update">[] = [];
  /** 両ウィンドウの PR 操作に決定的な応答を返し、読取障害とマージ・ログの応答待ちを制御する。 */
  const execute = async (operation: string, input: unknown) => {
    if (operation === "pr_branches")
      return {
        ok: true,
        data: {
          branches: [
            { ref: "refs/heads/feature", commit: sha },
            { ref: "refs/heads/main", commit: sha },
          ],
        },
      };
    if (operation === "pr_create") {
      createRequests.push(localPrGuiInput.pr_create.parse(input));
      if (createFails)
        return { ok: false, effect: "none", message: "Create failed" };
      return { ok: true, data: { ...detail, id: randomUUID() } };
    }
    if (operation === "pr_repository_conditions_list") {
      return {
        ok: true,
        data: { repositoryId: detail.repositoryId, entries: catalog },
      };
    }
    if (operation === "pr_conditions_list") {
      const { prId, version } = localPrGuiInput.pr_conditions_list.parse(input);
      return {
        ok: true,
        data: {
          prId,
          version,
          editable:
            entries[0].state === "open" && version === entries[0].latestVersion,
          entries: conditionsFor(version),
        },
      };
    }
    if (operation === "pr_condition_update") {
      const request = localPrGuiInput.pr_condition_update.parse(input);
      conditionUpdates.push(request);
      await waitForConditionSave;
      const { change, version } = request;
      const stored = conditionsFor(version);
      /** 反映済みと誤認せず、拒否された入力を再確認できる経路を通す。 */
      const reject = (code: string) => ({
        ok: false,
        code,
        message: code,
        effect: "none",
      });
      if (change.action === "include") {
        const source = catalog.find(
          ({ id }) => id === change.repositoryConditionId,
        );
        if (source?.text !== change.expectedText)
          return reject("CONDITION_CHANGED");
        if (stored.some(({ id }) => id === source.id))
          return reject("CONDITION_ALREADY_INCLUDED");
      } else if ("id" in change) {
        if (
          stored.find(({ id }) => id === change.id)?.text !==
          change.expectedText
        )
          return reject("CONDITION_CHANGED");
      }
      return {
        ok: true,
        data: {
          prId: request.prId,
          version: request.version,
          editable: true,
          entries: stored,
        },
      };
    }
    if (operation === "pr_request_approval") {
      const request = localPrGuiInput.pr_request_approval.parse(input);
      approvalRequests.push(request);
      detail.approvalRequest = "awaiting-approval";
      metadataChanged(request.prId);
      return { ok: true, data: request };
    }
    if (operation === "pr_reopen") {
      const request = localPrGuiInput.pr_reopen.parse(input);
      reopenRequests.push(request);
      detail.state = "open";
      detail.approvalRequest = "preparing";
      metadataChanged(request.prId);
      return { ok: true, data: detail };
    }
    if (operation === "approve") {
      approvals.push(localPrGuiInput.approve.parse(input));
      return {
        ok: false,
        code: approvalFailure,
        message: approvalFailure,
        effect: "none",
      };
    }
    if (operation === "open_comment_editor") {
      editors.push(localPrGuiInput.open_comment_editor.parse(input));
      return { ok: true, data: {} };
    }
    if (operation === "open_comment_session") {
      links.push(localPrGuiInput.open_comment_session.parse(input));
      return { ok: true, data: {} };
    }
    if (operation === "pr_merge") {
      merges.push(input);
      await new Promise<void>((resolve) => {
        finishMerge = resolve;
      });
      return { ok: true, data: detail };
    }
    if (operation === "pr_submit") {
      if (detail.currentTargetCommit === null)
        return {
          ok: false,
          code: "BRANCH_NOT_FOUND",
          message: "The target branch no longer exists.",
          effect: "none",
        };
      submissions.push(localPrGuiInput.pr_submit.parse(input));
      return { ok: true, data: detail };
    }
    if (operation === "revoke") {
      revocations.push(localPrGuiInput.revoke.parse(input));
      return { ok: true, data: detail };
    }
    if (operation === "pr_get") {
      reads += 1;
      detailModes.push(localPrGuiInput.pr_get.parse(input).reviewMode);
    }
    if (operation === "pr_get" && fail)
      return {
        ok: false,
        code: "READ",
        message: "Read failed",
        effect: "none",
      };
    if (operation === "pr_list") {
      listReads += 1;
      return { ok: true, data: { entries, hasMore: false } };
    }
    if (operation === "review_prs") {
      inspectedScopes.push(localPrGuiInput.review_prs.parse(input));
      if (delayedInspection) {
        const result = delayedInspection;
        delayedInspection = undefined;
        return result;
      }
      return { ok: true, data: { entries: [] } };
    }
    if (operation === "pr_get")
      return {
        ok: true,
        data: entries.find(
          (item) => item.id === localPrGuiInput.pr_get.parse(input).prId,
        ),
      };
    if (operation === "pr_ci_status") {
      ciReads += 1;
      return {
        ok: true,
        data: {
          allowed: ciAllowed,
          headCommit: sha,
          definition: ciDefinition,
          runs: [activeRun, failedRun],
          activeRun,
          hasMore: false,
        },
      };
    }
    if (operation === "pr_ci_permission_review") {
      const request = localPrGuiInput.pr_ci_permission_review.parse(input);
      const { prId, version } = request;
      reviews.push(request);
      lastCiTarget = prId;
      const headCommit = entries
        .find(({ id }) => id === prId)
        ?.versions.find((item) => item.version === version)?.headCommit;
      await reviewWait;
      if (ciReviewFails)
        return { ok: false, message: "CI read failed", effect: "none" };
      return {
        ok: true,
        data: {
          headCommit,
          definition: ciDefinition,
          permission:
            ciDefinition.state === "valid"
              ? {
                  blobId: "b".repeat(40),
                  allowed: ciAllowed,
                  previous: ciAllowed ? null : ciPrevious,
                }
              : null,
        },
      };
    }
    if (operation === "pr_ci_set_permission") {
      const change = localPrGuiInput.pr_ci_set_permission.parse(input);
      grants.push(change);
      if (change.allowed && change.previousBlobId !== ciPrevious.blobId)
        return {
          ok: false,
          code: "CI_PERMISSION_REVIEW_CHANGED",
          message: "The comparison definition changed.",
          effect: "none",
        };
      ciAllowed = change.allowed;
      if (ciPermissionReplyLost) throw new Error("CI write reply lost");
      return { ok: true, data: { allowed: change.allowed } };
    }
    if (operation === "pr_ci_log") {
      const { runId } = localPrGuiInput.pr_ci_log.parse(input);
      const text = runId === activeRun.id ? "Current output" : "Past output";
      return {
        ok: true,
        data: { text, startOffset: 0, nextOffset: text.length, hasMore: false },
      };
    }
    if (operation === "pr_ci_cancel") {
      stopped.push(localPrGuiInput.pr_ci_cancel.parse(input));
      return { ok: true, data: activeRun };
    }
    if (operation === "pr_diff")
      return {
        ok: true,
        data: {
          beforeCommit: sha,
          afterCommit: sha,
          patch: null,
          files: [
            { path: "src/my-file.ts", previousPath: null, kind: "modified" },
          ],
        },
      };
    assert.fail(`Unexpected Local PR renderer operation: ${operation}`);
  };
  const api: LocalPrWindowApi = {
    execute: execute as unknown as LocalPrWindowApi["execute"],
    /** 一覧の再読取と独立した、実行開始・終了に相当する通知を送れるようにする。 */
    subscribeCiChanged(callback) {
      ciListeners.add(callback);
      return () => {
        ciListeners.delete(callback);
      };
    },
    /** ファイル選択回数を記録し、画像とテキストの二種類を返す。 */
    pickAttachment: async () => {
      picked += 1;
      return ["C:/fixture/review.png", "C:/fixture/notes.txt"];
    },
    /** 貼り付けを既存ローカルファイルとして扱わないよう、パスなしを返す。 */
    clipboardFilePath: () => "",
    /** クリップボード画像の保存回数を記録し、差し込み先のパスを返す。 */
    saveClipboardImage: async () => {
      pasted += 1;
      return "C:/fixture/pasted.png";
    },
    /** 添付リンクの操作で委譲されたローカルパスを記録する。 */
    openAttachment: async (target) => {
      opened.push(target);
      if (target === "https://example.test/docs")
        return {
          status: "failed",
          targetType: "external-url",
          target,
          message: "The external URL could not be opened.",
        };
      return { status: "opened", targetType: "local-path", target };
    },
    /** この fixture では画像の内容検査を利用できないことを返す。 */
    inspectImage: async (target, prId, commentId) => {
      inspected.push({ target, prId, commentId });
      throw new Error("No image in this fixture.");
    },
    /** 画像の読み込み経路への意図しない進入を検出する。 */
    readImageChunk: async () => {
      throw new Error("No image in this fixture.");
    },
    /** 各ウィンドウの PR 更新通知を登録し、解除された購読を除外する。 */
    subscribeChanged(callback) {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    /** Home や通知を模した PR の明示指定を、表示中のウィンドウへ届ける。 */
    subscribeOpen(callback) {
      openListeners.add(callback);
      return () => {
        openListeners.delete(callback);
      };
    },
  };
  (dom.window as unknown as Window).withmateOpenMarkdownPath =
    api.openAttachment;
  const first = dom.window.document.getElementById("first");
  const second = dom.window.document.getElementById("second");
  assert.ok(first);
  assert.ok(second);
  const roots = [createRoot(first), createRoot(second)];
  const intersection = installIntersectionObserver();
  try {
    // Markdown の初回変換時間を、並列テストの描画待ちに含めない。
    await vite.ssrLoadModule("/src/local-pr/LocalPrDescription.tsx");
    const { default: App } = await vite.ssrLoadModule(
      "/src/local-pr/LocalPrWindowApp.tsx",
    );
    await act(async () => {
      roots.forEach((root) => root.render(React.createElement(App, { api })));
    });
    const items = Array.from(
      dom.window.document.querySelectorAll("button"),
    ).filter((button) => button.textContent?.includes("Review me"));
    assert.equal(items.length, 2);
    assert.deepEqual(
      inspectedScopes,
      Array.from({ length: 2 }, () => ({
        entries: [{ prId: detail.id, repositoryId: detail.repositoryId }],
      })),
    );
    await act(async () => {
      items.forEach((item) => item.click());
    });
    // Overview の Markdown が遅延読み込みされた後に、実際の見出しを確認する。
    for (
      let attempt = 0;
      attempt < 100 && !first.querySelector(".local-pr-description h3");
      attempt += 1
    ) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    }
    assert.equal(reads, 2);
    const search = first.querySelector<HTMLInputElement>(
      "input[aria-label='Search PR Title or ID']",
    )!;
    /** 入力イベントから絞り込みを操作し、同じ表示集合に Git 照会を繰り返さない。 */
    const searchFor = async (query: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLInputElement.prototype,
          "value",
        )!.set!.call(search, query);
        search.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
    await searchFor("Review");
    await searchFor("Review me");
    assert.equal(inspectedScopes.length, 2);
    await searchFor("No matching reviews");
    assert.equal(Boolean(first.querySelector(".local-pr-list-item")), false);
    const rejectedInspection = Promise.withResolvers<unknown>();
    delayedInspection = rejectedInspection.promise;
    await searchFor("Review");
    assert.deepEqual(inspectedScopes.at(-1)?.entries, [
      { prId: detail.id, repositoryId: detail.repositoryId },
    ]);
    assert.equal(inspectedScopes.length, 3);
    await searchFor("No matching reviews");
    await act(async () =>
      rejectedInspection.resolve({
        ok: false,
        effect: "none",
        message: "Obsolete search error",
      }),
    );
    assert.doesNotMatch(first.textContent ?? "", /Obsolete search error/);
    assert.equal(
      Boolean(
        first.querySelector(
          "#local-pr-list button[aria-label='Read Error Details']",
        ),
      ),
      false,
    );
    await searchFor("");
    const repoFilter = first.querySelector<HTMLSelectElement>(
      "select[aria-label='Repository']",
    );
    assert.equal(repoFilter?.options[1]?.textContent, "app");
    assert.equal(repoFilter?.options[1]?.value, detail.repositoryId);
    assert.equal(
      first.querySelector(".local-pr-pr-meta .local-pr-status")?.textContent,
      "Open",
    );
    assert.equal(
      first.querySelector("[title='refs/heads/my-feature → refs/heads/main']")
        ?.textContent,
      "my-feature → main",
    );
    assert.equal(
      first.querySelector(".local-pr-description h3")?.textContent,
      "Review notes",
    );
    assert.equal(
      first.querySelector(".local-pr-description strong")?.textContent,
      "lowercase USER text",
    );
    assert.match(first.textContent ?? "", /lowercase USER text/);
    const splitter = first.querySelector<HTMLButtonElement>(
      "button[aria-label='Collapse Pull Request List']",
    );
    assert.ok(splitter);
    assert.equal(splitter.getAttribute("aria-expanded"), "true");
    await act(async () => splitter.click());
    assert.equal(splitter.getAttribute("aria-expanded"), "false");
    assert.equal(
      splitter.getAttribute("aria-label"),
      "Expand Pull Request List",
    );
    assert.equal(
      first.querySelector<HTMLElement>("#local-pr-list")?.hidden,
      true,
    );
    assert.match(
      first.querySelector("main")?.textContent ?? "",
      /lowercase USER text/,
    );
    await act(async () => splitter.click());
    assert.equal(
      first.querySelector<HTMLElement>("#local-pr-list")?.hidden,
      false,
    );
    assert.equal(
      first.querySelector(".local-pr-list-item[aria-current='true'] strong")
        ?.textContent,
      "Review me",
    );
    /** 最初のウィンドウの、表示名が合うボタンを取得する。 */
    const button = (name: string) => {
      const found = Array.from(first.querySelectorAll("button")).find(
        (item) =>
          (item.getAttribute("aria-label") ?? item.textContent?.trim()) ===
          name,
      );
      assert.ok(found, name);
      return found;
    };
    /** 一覧や別窓の状態ではなく、操作対象の詳細にある入口を取る。 */
    const statusButton = (scope: HTMLElement = first) => {
      const found = scope.querySelector<HTMLButtonElement>(
        ".local-pr-review-status button",
      );
      assert.ok(found);
      return found;
    };
    assert.equal(button("CI").getAttribute("aria-description"), "Running");
    await act(async () => button("CI").click());
    const history = first.querySelector<HTMLSelectElement>(
      "select[aria-label='Run History']",
    );
    assert.ok(history);
    assert.equal(history.value, activeRun.id);
    const ciReadsBeforeSelection = ciReads;
    await act(async () => {
      history.value = failedRun.id;
      history.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.equal(ciReads, ciReadsBeforeSelection);
    assert.match(first.textContent ?? "", /Past output/);
    assert.doesNotMatch(first.textContent ?? "", /Current output/);
    const activeCi = first.querySelector("[aria-label='Active CI Run']");
    assert.ok(activeCi?.contains(button("Stop")));
    await act(async () => button("Stop").click());
    assert.deepEqual(stopped, [
      { prId: detail.id, version: 1, runId: activeRun.id },
    ]);
    assert.equal(history.value, failedRun.id);
    await act(async () => {
      button("Changes").click();
    });
    assert.match(first.textContent ?? "", /src\/my-file\.ts\s*Modified/);
    await act(async () => button("Comment on File").click());
    assert.deepEqual(editors[0], {
      prId: detail.id,
      version: 1,
      anchor: {
        mode: "full",
        path: "src/my-file.ts",
        side: "after",
        startLine: null,
        endLine: null,
      },
    });
    assert.equal(first.querySelector("textarea"), null);
    const filesSplitter = first.querySelector<HTMLButtonElement>(
      "button[aria-label='Collapse Changed Files']",
    );
    assert.ok(filesSplitter);
    await act(async () => filesSplitter.click());
    assert.equal(
      first.querySelector<HTMLElement>("#local-pr-changed-files")?.hidden,
      true,
    );
    assert.equal(splitter.getAttribute("aria-expanded"), "true");
    await act(async () => filesSplitter.click());
    assert.equal(
      first
        .querySelector(".local-pr-file[aria-current='true']")
        ?.getAttribute("title"),
      "src/my-file.ts",
    );
    await act(async () => button("Split").click());
    assert.equal(button("Split").getAttribute("aria-pressed"), "true");
    assert.equal(button("Full Diff").getAttribute("aria-pressed"), "true");
    await act(async () => button("Overview").click());
    await act(async () => button("Comment").click());
    assert.deepEqual(editors[1], { prId: detail.id, version: 1 });
    await act(async () => button("Before Review").click());
    await act(async () => button("After Review").click());
    assert.deepEqual(
      links,
      detail.comments
        .filter((comment) => comment.recipient && "target" in comment.recipient)
        .map((comment) => ({ prId: detail.id, commentId: comment.id })),
    );
    const userReply = first.querySelector(
      "#local-pr-comment-69e5c1a7-11b6-4cc8-9b12-458bf3aa2559 .local-pr-comment-route",
    );
    assert.equal(userReply?.textContent, "Review Agent→You");
    assert.equal(userReply?.querySelector("button"), null);
    const historicalReply = first.querySelector(
      "#local-pr-comment-b223353a-63a0-4d68-802b-a57d12044f6e .local-pr-comment-route",
    );
    assert.ok(historicalReply);
    assert.equal(historicalReply.textContent, "Historical Author");
    const rootComment = first.querySelector(
      "#local-pr-comment-29860628-46e6-47a7-99b5-d90906e755fd",
    );
    assert.equal(rootComment?.querySelector("h3")?.textContent, "Review");
    assert.equal(rootComment?.querySelector("li strong")?.textContent, "Check");
    assert.equal(rootComment?.querySelector("li code")?.textContent, "code");
    const reply = first.querySelector(
      "#local-pr-comment-b223353a-63a0-4d68-802b-a57d12044f6e",
    );
    assert.equal(
      reply?.querySelector(".local-pr-description strong")?.textContent,
      "Reply",
    );
    assert.equal(
      reply?.querySelector("img")?.getAttribute("src"),
      "https://example.test/review.png",
    );
    assert.match(
      reply?.querySelector("code")?.textContent ?? "",
      /!\[example\]/,
    );
    assert.deepEqual(opened, []);
    const notes = rootComment?.querySelector<HTMLAnchorElement>(
      "a[href='C:/fixture/comment.txt']",
    );
    const guide = reply?.querySelector<HTMLAnchorElement>(
      "a[href='https://example.test/docs']",
    );
    const image = reply?.querySelector<HTMLImageElement>("img");
    assert.ok(notes && guide && image);
    await act(async () => notes.click());
    await act(async () => guide.click());
    assert.deepEqual(opened, [
      "C:/fixture/comment.txt",
      "https://example.test/docs",
    ]);
    assert.deepEqual(alerts, ["The external URL could not be opened."]);
    await act(async () => image.dispatchEvent(new dom.window.Event("load")));
    await act(async () => image.closest("button")?.click());
    assert.ok(
      dom.window.document.querySelector(
        "[role='dialog'][aria-label='Image preview: remote']",
      ),
    );
    assert.equal(opened.length, 2);
    await act(async () =>
      dom.window.document
        .querySelector("[role='dialog'][aria-label='Image preview: remote']")
        ?.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
          }),
        ),
    );
    opened.length = 0;
    assert.ok(
      inspected.some(
        (item) =>
          item.prId === detail.id &&
          item.commentId === "29860628-46e6-47a7-99b5-d90906e755fd" &&
          item.target.includes("review.png"),
      ),
    );
    assert.ok(!inspected.some((item) => item.target.includes("code.png")));
    const draft = first.querySelector(
      "#local-pr-comment-8154d640-0ee0-4d09-9b50-93ca03d544ca",
    );
    assert.equal(
      draft?.querySelector(".local-pr-description strong")?.textContent,
      "Draft",
    );
    assert.ok(
      inspected.some(
        (item) =>
          item.prId === detail.id &&
          item.commentId === "8154d640-0ee0-4d09-9b50-93ca03d544ca" &&
          item.target.includes("draft.png"),
      ),
    );
    fail = true;
    await act(async () => {
      metadataChanged(detail.id);
    });
    assert.equal(reads, 4);
    for (const container of [first, second]) {
      assert.ok(
        container.querySelector("h2")?.textContent?.includes("Review me"),
      );
      assert.ok(
        container.querySelector("button[aria-label='Read Error Details']"),
      );
      assert.ok(container.querySelector("button[aria-label='Retry']"));
    }
    await act(async () =>
      first
        .querySelector<HTMLButtonElement>(
          "button[aria-label='Read Error Details']",
        )
        ?.click(),
    );
    assert.match(
      dom.window.document.querySelector("[role='dialog']")?.textContent ?? "",
      /Read failed/,
    );
    await act(async () => {
      dom.window.document.querySelector("[role='dialog']")?.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(dom.window.document.querySelector("[role='dialog']"), null);
    assert.equal(
      dom.window.document.activeElement?.getAttribute("aria-label"),
      "Read Error Details",
    );
    fail = false;
    const listReadsBeforeFocus = listReads;
    const scopesBeforeFocus = inspectedScopes.length;
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event("focus"));
    });
    assert.equal(reads, 4);
    assert.equal(listReads, listReadsBeforeFocus);
    assert.equal(inspectedScopes.length, scopesBeforeFocus);
    const reload = first.querySelector<HTMLButtonElement>(
      "button[aria-label='Reload Pull Requests']",
    );
    assert.ok(reload);
    await act(async () => {
      reload.click();
    });
    assert.equal(reads, 5);
    assert.doesNotMatch(first.textContent ?? "", /Read failed/);

    assert.equal(button("Approve").disabled, false);
    assert.equal(
      statusButton().getAttribute("aria-label"),
      "Review Status: Ready for Review",
    );
    assert.doesNotMatch(
      first.querySelector(".local-pr-review-bar")?.textContent ?? "",
      /Ready for Review/,
    );
    assert.match(
      first.querySelector(".local-pr-pr-meta")?.textContent ?? "",
      /Preparing/,
    );
    await act(async () => button("Approve").click());
    assert.deepEqual(approvals.at(-1), {
      prId: detail.id,
      version: 1,
      headCommit: sha,
      targetCommit: sha,
      expectedRepositoryPath: detail.repositoryPath,
    });
    assert.equal(reads, 5);
    assert.equal(button("Approve").disabled, false);
    assert.doesNotMatch(first.textContent ?? "", /PR_APPROVAL_CANCELED/);
    assert.ok(
      ![...first.querySelectorAll("button")].some(
        (item) => item.textContent?.trim() === "Merge",
      ),
    );
    approvalFailure = "PR_APPROVAL_STALE";
    await act(async () => button("Approve").click());
    assert.match(first.textContent ?? "", /PR_APPROVAL_STALE/);
    detail.approval = {
      prId: detail.id,
      version: 1,
      headCommit: sha,
      targetCommit: sha,
      approvedAt: "2026-11-27T19:00:00.000Z",
    };
    detail.review = { ...detail.review!, approved: true };
    detail.mergeAvailability = {
      state: "conflict",
      worktreePath: "C:/fixture/checkout",
    };
    await act(async () => metadataChanged(detail.id));
    assert.equal(button("Merge").disabled, true);
    assert.equal(
      statusButton().getAttribute("aria-label"),
      "Review Status: Approved, Unresolved Conflicts",
    );
    assert.equal(statusButton().disabled, false);
    await act(async () => statusButton().click());
    const reviewStatus = dom.window.document.querySelector(
      '[role="dialog"][aria-label^="Review Status:"]',
    );
    assert.ok(reviewStatus);
    assert.match(reviewStatus.textContent ?? "", /Unresolved Conflicts/);
    assert.match(reviewStatus.textContent ?? "", /C:\/fixture\/checkout/);
    await act(async () =>
      reviewStatus.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      ),
    );
    assert.equal(statusButton().getAttribute("aria-expanded"), "false");
    assert.equal(dom.window.document.activeElement, statusButton());
    fail = true;
    await act(async () => button("Refresh Git Status").click());
    assert.equal(
      statusButton().getAttribute("aria-label"),
      "Review Status: Review Unavailable",
    );
    assert.doesNotMatch(
      first.querySelector(".local-pr-pr-meta")?.textContent ?? "",
      /Approved|Preparing|Awaiting Approval/,
    );
    assert.match(first.querySelector("h2")?.textContent ?? "", /Review me/);
    assert.equal(button("Merge").disabled, true);
    fail = false;
    await act(async () => button("Retry").click());
    assert.equal(
      statusButton().getAttribute("aria-label"),
      "Review Status: Approved, Unresolved Conflicts",
    );
    assert.match(
      first.querySelector(".local-pr-pr-meta")?.textContent ?? "",
      /Approved/,
    );
    detail.mergeAvailability = {
      state: "unavailable",
      worktreePath: "C:/fixture/checkout",
    };
    await act(async () => metadataChanged(detail.id));
    assert.equal(button("Merge").disabled, true);
    assert.match(
      statusButton().getAttribute("aria-label") ?? "",
      /Worktree Status Unavailable/,
    );
    assert.equal(button("Refresh Git Status").disabled, false);
    detail.mergeAvailability = undefined;
    await act(async () => metadataChanged(detail.id));
    assert.equal(button("Merge").disabled, true);
    assert.match(
      statusButton().getAttribute("aria-label") ?? "",
      /Worktree Status Unavailable/,
    );
    detail.mergeAvailability = { state: "ready" };
    await act(async () => button("Refresh Git Status").click());
    assert.equal(button("Merge").disabled, false);
    const merge = button("Merge");
    await act(async () => merge.click());
    assert.equal(merge.getAttribute("aria-busy"), "true");
    assert.ok(merge.disabled);
    assert.ok(merge.querySelector(".button-content-spinner"));
    assert.ok(finishMerge);
    await act(async () => finishMerge?.());
    assert.equal(merge.getAttribute("aria-busy"), "false");
    assert.deepEqual(merges, [
      { prId: detail.id, version: 1, expectedTargetCommit: sha },
    ]);
    detail.mergeAvailability = {
      state: "merge-in-progress",
      worktreePath: "C:/fixture/checkout",
    };
    const beforeUnknown = { reads, scopes: inspectedScopes.length };
    await act(async () => metadataChanged(randomUUID()));
    assert.equal(reads, beforeUnknown.reads);
    await act(async () => metadataChanged(detail.id));
    assert.deepEqual(detailModes.slice(beforeUnknown.reads), [
      undefined,
      undefined,
    ]);
    assert.equal(inspectedScopes.length, beforeUnknown.scopes);
    for (const viewer of [first, second]) {
      assert.match(
        statusButton(viewer).getAttribute("aria-label") ?? "",
        /Merge in Progress/,
      );
    }
    detail.mergeAvailability = { state: "ready" };
    assert.doesNotMatch(first.textContent ?? "", /Confirm Merge/);
    detail.currentTargetCommit = "c".repeat(40);
    detail.review = {
      state: "review-required",
      approved: false,
      approvalTarget: null,
      sourceCommit: sha,
    };
    const beforeBatch = {
      listReads,
      detailReads: reads,
      scoped: inspectedScopes.length,
    };
    await act(async () =>
      listeners.forEach((listener) =>
        listener({
          kind: "reviews",
          entries: [
            {
              prId: detail.id,
              repositoryId: detail.repositoryId,
              latestVersion: detail.latestVersion,
              targetBranch: detail.targetBranch,
              review: detail.review!,
            },
            {
              prId: randomUUID(),
              repositoryId: detail.repositoryId,
              latestVersion: 1,
              targetBranch: detail.targetBranch,
              review: {
                state: "merge-conflict",
                approvalTarget: null,
                approved: false,
              },
            },
          ],
        }),
      ),
    );
    assert.equal(listReads, beforeBatch.listReads);
    assert.equal(inspectedScopes.length, beforeBatch.scoped);
    assert.deepEqual(detailModes.slice(beforeBatch.detailReads), [
      undefined,
      undefined,
    ]);
    for (const container of [first, second]) {
      assert.match(
        container.querySelector(".local-pr-list-items")?.textContent ?? "",
        /Review Required/,
      );
      assert.doesNotMatch(
        container.querySelector(".local-pr-list-items")?.textContent ?? "",
        /Merge Conflict/,
      );
    }
    assert.equal(
      statusButton().getAttribute("aria-label"),
      "Review Status: Review Required, Stale Approval",
    );
    assert.equal(button("Approve").disabled, true);
    const requestMenu = first.querySelector<HTMLElement>(
      "summary[aria-label='More Actions']",
    )!;
    await act(async () => requestMenu.click());
    await act(async () => button("Request Approval").click());
    assert.deepEqual(approvalRequests, [{ prId: detail.id, version: 1 }]);
    assert.equal(button("Request Approval").disabled, true);
    for (const viewer of [first, second]) {
      for (const selector of [".local-pr-list-items", ".local-pr-pr-meta"])
        assert.match(
          viewer.querySelector(selector)?.textContent ?? "",
          /Awaiting Approval/,
        );
    }
    await act(async () => requestMenu.click());
    assert.ok(
      !Array.from(first.querySelectorAll("button")).some(
        (item) =>
          ["Approve", "Merge", "Submit New Changes"].includes(
            item.textContent?.trim() ?? "",
          ) && !item.disabled,
      ),
    );
    assert.equal(button("Resubmit Reviewed Changes").disabled, false);
    await act(async () => button("Resubmit Reviewed Changes").click());
    await act(async () => button("Resubmit").click());
    sourceCommit = "d".repeat(40);
    detail.review = { ...detail.review, state: "source-changed", sourceCommit };
    await act(async () => metadataChanged(detail.id));
    const menu = first.querySelector<HTMLElement>(
      "summary[aria-label='More Actions']",
    )!;
    await act(async () => menu.click());
    assert.ok(
      first
        .querySelector("details[open]")
        ?.contains(button("Resubmit Reviewed Changes")),
    );
    await act(async () => button("Resubmit Reviewed Changes").click());
    await act(async () => button("Resubmit").click());
    await act(async () => button("Changes").click());
    await act(async () => button("Submit New Changes").click());
    await act(async () => button("Resubmit").click());
    assert.deepEqual(submissions, [
      {
        prId: detail.id,
        expectedVersion: 1,
        headCommit: sha,
        expectedTargetCommit: detail.currentTargetCommit,
      },
      {
        prId: detail.id,
        expectedVersion: 1,
        headCommit: sha,
        expectedTargetCommit: detail.currentTargetCommit,
      },
      {
        prId: detail.id,
        expectedVersion: 1,
        headCommit: sourceCommit,
        expectedSourceCommit: sourceCommit,
        expectedTargetCommit: detail.currentTargetCommit,
      },
    ]);
    // 固定 head を出した版では保存した枝先と現在の枝先が同じでも、新先端はまだ別の変更。
    const submitted = detail.versions[0]!;
    detail.versions = [
      { ...submitted, sourceCommit, targetCommit: detail.currentTargetCommit! },
    ];
    detail.review = {
      state: "reviewable",
      approved: false,
      approvalTarget: {
        prId: detail.id,
        version: 1,
        headCommit: sha,
        targetCommit: detail.currentTargetCommit!,
      },
      sourceCommit,
    };
    await act(async () => metadataChanged(detail.id));
    if (!menu.closest<HTMLDetailsElement>("details")?.open)
      await act(async () => menu.click());
    assert.ok(
      first
        .querySelector("details[open]")
        ?.contains(button("Submit New Changes")),
    );
    await act(async () => menu.click());
    detail.review = {
      state: "already-included",
      approvalTarget: null,
      approved: false,
      sourceCommit,
    };
    await act(async () => metadataChanged(detail.id));
    assert.equal(button("Submit New Changes").disabled, false);
    detail.versions = [submitted];
    detail.review = {
      state: "source-changed",
      approvalTarget: null,
      approved: false,
      sourceCommit,
    };
    detail.currentTargetCommit = sha;
    await act(async () => metadataChanged(detail.id));
    assert.match(
      statusButton().getAttribute("aria-label") ?? "",
      /^Review Status: Resubmit Required/,
    );
    await act(async () => button("Submit New Changes").click());
    detail.currentTargetCommit = null;
    detail.review = { ...detail.review, state: "target-missing" };
    await act(async () => button("Resubmit").click());
    await act(async () => button("Cancel").click());
    assert.match(
      statusButton().getAttribute("aria-label") ?? "",
      /^Review Status: Target Missing/,
    );
    assert.equal(button("Refresh Git Status").disabled, false);
    assert.doesNotMatch(first.textContent ?? "", /Reopen PR/);
    detail.state = "closed";
    detail.approvalRequest = null;
    await act(async () => metadataChanged(detail.id));
    assert.equal(first.querySelector(".local-pr-list-item"), null);
    assert.match(
      first.querySelector(".local-pr-pr-meta")?.textContent ?? "",
      /Closed/,
    );
    if (!menu.closest<HTMLDetailsElement>("details")?.open)
      await act(async () => menu.click());
    await act(async () => button("Reopen PR").click());
    assert.deepEqual(reopenRequests, [{ prId: detail.id, version: 1 }]);
    assert.match(
      first.querySelector(".local-pr-list-item")?.textContent ?? "",
      /Preparing/,
    );
    assert.match(
      first.querySelector(".local-pr-pr-meta")?.textContent ?? "",
      /OpenPreparing/,
    );
    assert.equal(
      dom.window.document.activeElement,
      first.querySelector("#local-pr-more-actions"),
    );
    detail.state = "merged";
    detail.review = undefined;
    detail.currentTargetCommit = detail.mergedCommit = "b".repeat(40);
    await act(async () => {
      metadataChanged(detail.id);
    });
    assert.match(first.textContent ?? "", /Merged/);
    assert.doesNotMatch(first.textContent ?? "", /Reopen PR/);
    assert.doesNotMatch(first.textContent ?? "", /Target Branch Has Changed/);
    await act(async () => button("New PR").click());
    const attach = first.querySelector<HTMLButtonElement>(
      "button[aria-label='Attach Files']",
    );
    assert.ok(attach);
    const previousAnimationFrame = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = (callback) => {
      callback(0);
      return 0;
    };
    try {
      await act(async () => attach.click());
      assert.equal(picked, 1);
      const value =
        first.querySelector<HTMLTextAreaElement>(
          "textarea[aria-labelledby='local-pr-description-label']",
        )?.value ?? "";
      assert.match(value, /!\[review\.png\]\(C:\/fixture\/review\.png\)/);
      assert.match(value, /\[notes\.txt\]\(C:\/fixture\/notes\.txt\)/);
      const field = first.querySelector<HTMLTextAreaElement>(
        "textarea[aria-labelledby='local-pr-description-label']",
      );
      assert.ok(field);
      const paste = new dom.window.Event("paste", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(paste, "clipboardData", {
        value: {
          files: [
            {
              type: "image/png",
              /** 貼り付けられた画像ファイルから取得する固定のバイト列。 */
              arrayBuffer: async () => new Uint8Array([1, 2]).buffer,
            },
          ],
        },
      });
      await act(async () => field.dispatchEvent(paste));
      assert.equal(pasted, 1);
      assert.match(field.value, /!\[pasted\.png\]\(C:\/fixture\/pasted\.png\)/);
      await act(async () => button("Preview").click());
      const link = first.querySelector<HTMLAnchorElement>(
        "a[href='C:/fixture/notes.txt']",
      );
      assert.ok(link);
      await act(async () => link.click());
      assert.deepEqual(opened, ["C:/fixture/notes.txt"]);
    } finally {
      globalThis.requestAnimationFrame = previousAnimationFrame;
    }
    await act(async () => button("Cancel").click());

    const another = {
      ...detail,
      id: "d57c676d-b91f-4104-b48b-d0e3d923e61e",
      title: "Merged in another repository",
      repositoryId: "other-id",
      repositoryPath: "C:\\B\\Sub\\App\\.git",
    };
    entries.push(another, {
      ...another,
      id: "17061653-1981-4fa6-8cec-7286a94cddcf",
      title: "Closed in another repository",
      state: "closed",
    });
    await act(async () => metadataChanged());
    assert.deepEqual(
      Array.from(repoFilter!.options, (option) => [
        option.value,
        option.textContent,
      ]).slice(1),
      [
        [detail.repositoryId, "app · a/sub"],
        [another.repositoryId, "App · B/Sub"],
      ],
    );
    const { HomeLocalPrPanel } = await vite.ssrLoadModule(
      "/src/home/HomeLocalPrPanel.tsx",
    );
    const home = dom.window.document.createElement("div");
    dom.window.document.body.append(home);
    const homeRoot = createRoot(home);
    roots.push(homeRoot);
    /** PR窓と同じ登録をHomeの集計結果として渡す。 */
    const renderHome = async (repositories: LocalPrDetail[]) => {
      await act(async () =>
        homeRoot.render(
          React.createElement(HomeLocalPrPanel, {
            searchText: "",
            windowOpen: {
              opening: false,
              error: false,
              /** 描画確認ではウィンドウを開かない。 */
              open: async () => {},
            },
            api: {
              /** PR窓と同じ保存パス・IDをHomeの一覧に渡す。 */
              listHomeLocalPrs: async () =>
                repositories.map((pr) => ({
                  repositoryId: pr.repositoryId,
                  repositoryPath: pr.repositoryPath,
                  label: repositoryName(pr.repositoryPath),
                  counts: { open: 1, merged: 0, closed: 0 },
                })),
              /** この場面ではリポジトリ詳細を開かない。 */
              listHomeLocalPrRows: async () => [],
              /** 描画だけを確認するため、別窓は開かない。 */
              openHomeLocalPr: async () => {},
              /** この検証では初回描画後に一覧データを変更しない。 */
              subscribeHomeLocalPrs: () => () => {},
            },
          }),
        ),
      );
    };
    await renderHome([detail, another]);
    assert.deepEqual(
      [...home.querySelectorAll(".home-local-pr-repo strong")].map(
        (strong) => strong.textContent,
      ),
      ["app · a/sub", "App · B/Sub"],
    );
    const statusFilter = first.querySelector<HTMLSelectElement>(
      "select[aria-label='Pull Request Status']",
    );
    assert.ok(repoFilter && statusFilter);
    await act(async () => {
      repoFilter.value = another.repositoryId;
      repoFilter.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
      statusFilter.value = "merged";
      statusFilter.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    const matches = first.querySelectorAll<HTMLButtonElement>(
      ".local-pr-list-item",
    );
    assert.equal(matches.length, 1);
    await act(async () => matches[0].click());
    assert.equal(
      first.querySelector(".local-pr-id code")?.textContent,
      another.id,
    );

    // 作成フォーム内のプレビューから開く場合も、失敗や一覧操作で下書きを失わない。
    await act(async () => button("New PR").click());
    const form = first.querySelector(".local-pr-form")!;
    const title = form.querySelectorAll("input")[1];
    const descriptionInput = form.querySelector("textarea")!;
    const newTitle = "A new review";
    await act(async () => {
      const setInput = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!;
      const setBody = Object.getOwnPropertyDescriptor(
        dom.window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      setInput.call(title, newTitle);
      title.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      setBody.call(descriptionInput, detail.markdownLink);
      descriptionInput.dispatchEvent(
        new dom.window.Event("input", { bubbles: true }),
      );
      button("Load Branches").click();
    });
    const [sourceSelect, targetSelect] = form.querySelectorAll("select");
    await act(async () => {
      sourceSelect.value = "refs/heads/feature";
      sourceSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
      targetSelect.value = "refs/heads/main";
      targetSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
      button("Preview").click();
    });
    (dom.window as unknown as Window).withmateOpenLink = async () => {
      openListeners.forEach((listener) => listener(detail.id));
      return { status: "opened" };
    };
    const internalLink = form.querySelector<HTMLAnchorElement>(
      "a[href^='withmate:']",
    )!;
    await act(async () => internalLink.click());
    assert.ok(form.isConnected);
    assert.equal(title.value, newTitle);
    const row = first.querySelector<HTMLButtonElement>(".local-pr-list-item")!;
    assert.equal(row.disabled, true);
    await act(async () => row.click());
    assert.ok(form.isConnected);
    await act(async () => button("Create PR").click());
    assert.match(
      first.querySelector("[role='alert']")?.textContent ?? "",
      /Create failed/,
    );
    assert.equal(title.value, newTitle);
    assert.equal(createRequests[0].description, detail.markdownLink);

    // 成功時は作成結果より、最後に届いていた明示的な表示先を優先する。
    await act(async () =>
      openListeners.forEach((listener) => listener(another.id)),
    );
    createFails = false;
    await act(async () => button("Create PR").click());
    assert.equal(form.isConnected, false);
    assert.equal(
      first.querySelector(".local-pr-id code")?.textContent,
      another.id,
    );

    await act(async () => button("New PR").click());
    await act(async () =>
      openListeners.forEach((listener) => listener(detail.id)),
    );
    await act(async () => button("Cancel").click());
    assert.equal(
      first.querySelector(".local-pr-id code")?.textContent,
      detail.id,
    );
    await act(async () => row.click());
    assert.equal(
      first.querySelector(".local-pr-id code")?.textContent,
      another.id,
    );

    detail.state = "open";
    detail.latestVersion = 2;
    const oldTarget = "refs/heads/my-parent";
    const latestTarget = "refs/heads/main";
    const latestHead = "e".repeat(40);
    const latestBase = "f".repeat(40);
    const currentTarget = "1".repeat(40);
    const currentSource = "2".repeat(40);
    detail.targetBranch = latestTarget;
    detail.versions[0].targetBranch = oldTarget;
    detail.versions.push({
      ...detail.versions[0],
      version: 2,
      targetBranch: latestTarget,
      headCommit: latestHead,
      targetCommit: latestBase,
    });
    detail.currentTargetCommit = currentTarget;
    detail.review = {
      state: "source-changed",
      approved: false,
      approvalTarget: null,
      sourceCommit: currentSource,
    };
    const revokeTuple = {
      prId: detail.id,
      version: 2,
      headCommit: latestHead,
      targetCommit: latestBase,
    };
    detail.approval = { ...revokeTuple, approvedAt: "2026-12-12T18:00:00Z" };
    await act(async () =>
      openListeners.forEach((listener) => listener(detail.id)),
    );
    const versions = first.querySelector<HTMLSelectElement>(
      "select[aria-label='Version']",
    );
    assert.ok(versions);
    /** 旧版を選択したまま、メニューの操作対象と送信入力を照合する。 */
    const selectOldVersion = () =>
      act(async () => {
        versions.value = "1";
        versions.dispatchEvent(
          new dom.window.Event("change", { bubbles: true }),
        );
        const versionMenu = first.querySelector<HTMLElement>(
          "summary[aria-label='More Actions']",
        )!;
        if (!versionMenu.closest<HTMLDetailsElement>("details")?.open)
          versionMenu.click();
      });
    await selectOldVersion();
    assert.equal(versions.value, "1");
    assert.equal(
      first.querySelector(
        "[title='refs/heads/my-feature → refs/heads/my-parent']",
      )?.textContent,
      "my-feature → my-parent",
    );
    for (const [label, headCommit] of [
      ["Resubmit Reviewed Changes (v2)", latestHead],
      ["Submit New Changes (from v2)", currentSource],
    ]) {
      assert.ok(first.querySelector("details[open]")?.contains(button(label)));
      await act(async () => button(label).click());
      const dialog: HTMLDialogElement | null =
        first.querySelector("dialog[open]");
      assert.equal(dialog?.querySelector("h3")?.textContent, label);
      assert.equal(dialog?.querySelector("code")?.textContent, "main");
      await act(async () => button("Resubmit").click());
      assert.deepEqual(submissions.at(-1), {
        prId: detail.id,
        expectedVersion: 2,
        headCommit,
        ...(headCommit === currentSource
          ? { expectedSourceCommit: currentSource }
          : {}),
        expectedTargetCommit: currentTarget,
      });
      await selectOldVersion();
    }
    await act(async () => button("Revoke Approval (v2)").click());
    assert.deepEqual(revocations, [revokeTuple]);
    await act(async () =>
      openListeners.forEach((listener) => listener(detail.id)),
    );
    assert.equal(versions.value, "2");

    await act(async () => button("Edit Description").click());
    const animationFrame = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = () => 0;
    try {
      await act(async () => button("Attach Files").click());
    } finally {
      globalThis.requestAnimationFrame = animationFrame;
    }
    await act(async () =>
      openListeners.forEach((listener) => listener(another.id)),
    );
    assert.match(
      first.querySelector<HTMLTextAreaElement>("dialog textarea")?.value ?? "",
      /!\[review\.png\]\(C:\/fixture\/review\.png\)/,
    );
    fail = true;
    await act(async () => metadataChanged(detail.id));
    assert.equal(button("Save").disabled, true);
    assert.equal(button("Cancel").disabled, false);
    fail = false;
    await act(async () => button("Cancel").click());
    assert.equal(first.querySelector("dialog[open]"), null);
    assert.equal(
      first.querySelector(".local-pr-id code")?.textContent,
      another.id,
    );
    for (const suffixPath of ["C:/work/app.git", "C:\\work\\app.git\\.git"]) {
      const distinct = [
        {
          ...detail,
          repositoryPath: "C:/work/app/.git",
          state: "open" as const,
        },
        { ...another, repositoryPath: suffixPath, state: "open" as const },
      ];
      entries.splice(0, entries.length, ...distinct);
      await act(async () => {
        metadataChanged();
        statusFilter.value = "open";
        statusFilter.dispatchEvent(
          new dom.window.Event("change", { bubbles: true }),
        );
      });
      await renderHome(distinct);
      assert.deepEqual(
        [...home.querySelectorAll(".home-local-pr-repo strong")].map(
          (strong) => strong.textContent,
        ),
        ["app", "app.git"],
      );
      for (const [index, name] of ["app", "app.git"].entries()) {
        const pr = distinct[index];
        const option: HTMLOptionElement | null = repoFilter.options.item(
          index + 1,
        );
        assert.ok(option);
        assert.equal(option.textContent, name);
        assert.equal(option.value, pr.repositoryId);
        await act(async () => {
          repoFilter.value = option.value;
          repoFilter.dispatchEvent(
            new dom.window.Event("change", { bubbles: true }),
          );
        });
        const visible: NodeListOf<HTMLButtonElement> = first.querySelectorAll(
          ".local-pr-list-item",
        );
        assert.equal(visible.length, 1);
        assert.equal(visible[0].querySelector("strong")?.textContent, pr.title);
        await act(async () => visible[0].click());
        assert.equal(
          first.querySelector(".local-pr-id code")?.textContent,
          pr.id,
        );
        const more: HTMLElement | null = first.querySelector(
          "summary[aria-label='More Actions']",
        );
        assert.ok(more);
        await act(async () => more.click());
        await act(async () => button("CI Definition Permissions…").click());
        assert.equal(
          first.querySelector("dialog[open] strong")?.textContent,
          name,
        );
        assert.equal(lastCiTarget, pr.id);
        await act(async () => button("Close").click());
      }
    }
    await act(async () => {
      repoFilter.value = detail.repositoryId;
      repoFilter.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    const oldPrRow = first.querySelector<HTMLButtonElement>(
      ".local-pr-list-item",
    );
    assert.ok(oldPrRow);
    await act(async () => oldPrRow.click());
    const versionSelect = first.querySelector<HTMLSelectElement>(
      "select[aria-label='Version']",
    );
    assert.ok(versionSelect);
    await act(async () => {
      versionSelect.value = "1";
      versionSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    const deferred = Promise.withResolvers<void>();
    reviewWait = deferred.promise;
    await act(async () => button("CI").click());
    await act(async () => button("Permissions…").click());
    assert.deepEqual(reviews.at(-1), { prId: detail.id, version: 1 });
    const earlyModal = first.querySelector("dialog[open]");
    assert.ok(earlyModal);
    assert.match(earlyModal.textContent ?? "", /v1/u);
    assert.ok(
      earlyModal.querySelector(
        '[aria-label="Loading CI Definition Permissions"]',
      ),
    );
    assert.equal(earlyModal.querySelector("input[type=checkbox]"), null);
    entries[0] = {
      ...entries[0],
      latestVersion: 3,
      versions: [
        ...entries[0].versions,
        { ...entries[0].versions[0], version: 3, headCommit: "c".repeat(40) },
      ],
    };
    await act(async () => {
      metadataChanged(detail.id);
      deferred.resolve();
    });
    const checkbox = first.querySelector<HTMLInputElement>(
      "dialog[open] input[type=checkbox]",
    );
    assert.ok(checkbox?.checked);
    await act(async () => checkbox.click());
    assert.deepEqual(grants.at(-1), {
      prId: detail.id,
      version: 1,
      headCommit: sha,
      blobId: "b".repeat(40),
      previousBlobId: null,
      allowed: false,
    });
    assert.equal(checkbox.checked, false);
    await act(async () => button("Close").click());
    const ciMenu = first.querySelector<HTMLElement>(
      "summary[aria-label='More Actions']",
    );
    assert.ok(ciMenu);
    ciAllowed = false;
    await act(async () => ciMenu.click());
    await act(async () => button("CI Definition Permissions…").click());
    assert.deepEqual(reviews.at(-1), { prId: detail.id, version: 1 });
    const permissionDialog = first.querySelector("dialog[open]");
    assert.ok(permissionDialog);
    const [changes, definition] =
      permissionDialog.querySelectorAll<HTMLButtonElement>(
        '[aria-label="CI Definition Review"] button',
      );
    assert.ok(changes && definition);
    assert.equal(changes.getAttribute("aria-pressed"), "true");
    assert.match(permissionDialog.textContent ?? "", /npm run typecheck/u);
    await act(async () => definition.click());
    assert.equal(changes.getAttribute("aria-pressed"), "false");
    assert.equal(definition.getAttribute("aria-pressed"), "true");
    assert.equal(
      permissionDialog.querySelector("pre")?.textContent,
      activeRun.source,
    );
    await act(async () => changes.click());
    assert.equal(definition.getAttribute("aria-pressed"), "false");
    assert.match(permissionDialog.textContent ?? "", /npm run typecheck/u);
    ciPrevious = { blobId: "d".repeat(40), source: "commands: [npm run lint]" };
    await act(async () => ciListeners.forEach((listener) => listener()));
    assert.match(permissionDialog.textContent ?? "", /npm run typecheck/u);
    assert.doesNotMatch(permissionDialog.textContent ?? "", /npm run lint/u);
    const reviewedCheckbox = permissionDialog.querySelector<HTMLInputElement>(
      "input[type=checkbox]",
    );
    assert.ok(reviewedCheckbox);
    const reread = Promise.withResolvers<void>();
    reviewWait = reread.promise;
    ciReviewFails = true;
    await act(async () => reviewedCheckbox.click());
    assert.deepEqual(grants.at(-1), {
      prId: detail.id,
      version: 1,
      headCommit: sha,
      blobId: "b".repeat(40),
      previousBlobId: sha,
      allowed: true,
    });
    assert.equal(reviewedCheckbox.disabled, true);
    assert.match(
      permissionDialog.textContent ?? "",
      /comparison definition changed/u,
    );
    await act(async () => reread.resolve());
    assert.equal(reviewedCheckbox.disabled, true);
    ciReviewFails = false;
    await act(async () => button("Retry").click());
    assert.match(permissionDialog.textContent ?? "", /npm run lint/u);
    assert.match(
      permissionDialog.textContent ?? "",
      /comparison definition changed/u,
    );
    assert.equal(reviewedCheckbox.disabled, false);
    ciPermissionReplyLost = true;
    const writesBefore = grants.length;
    await act(async () => reviewedCheckbox.click());
    assert.equal(grants.length, writesBefore + 1);
    assert.equal(grants.at(-1)?.previousBlobId, ciPrevious.blobId);
    assert.equal(reviewedCheckbox.checked, true);
    assert.match(permissionDialog.textContent ?? "", /CI write reply lost/u);
    ciPermissionReplyLost = false;
    await act(async () => button("Close").click());
    for (const [state, label] of [
      ["unconfigured", "Not Configured"],
      ["invalid", "Invalid Definition"],
      ["unavailable", "Definition Unavailable"],
    ] as const) {
      ciDefinition = { state, error: null, source: null };
      await act(async () => button("Reload Pull Requests").click());
      const ciPanel: Element | null = first.querySelector(".local-pr-ci");
      assert.ok(ciPanel);
      assert.ok(ciPanel.textContent?.includes(label));
      assert.doesNotMatch(ciPanel.textContent ?? "", /Not Allowed/u);
      assert.equal(button("Permissions…").disabled, true);
      await act(async () => menu.click());
      await act(async () => button("CI Definition Permissions…").click());
      const unavailableDialog: Element | null =
        first.querySelector("dialog[open]");
      assert.ok(unavailableDialog);
      assert.ok(unavailableDialog.textContent?.includes(label));
      assert.equal(
        unavailableDialog.querySelector("input[type=checkbox]"),
        null,
      );
      await act(async () => button("Close").click());
    }
    await act(async () => menu.click());
    await act(async () => button("CI Definition Permissions…").click());
    assert.match(
      first.querySelector("dialog[open]")?.textContent ?? "",
      /Definition Unavailable/u,
    );
    entries[0] = { ...entries[0], repositoryPath: "C:/b/relocated/.git" };
    ciDefinition = { state: "valid", error: null, source: activeRun.source };
    ciAllowed = true;
    await act(async () => {
      repoFilter.value = "";
      repoFilter.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    assert.equal(first.querySelectorAll(".local-pr-list-item").length, 2);
    const beforeMove = inspectedScopes.length;
    await act(async () => {
      listeners.forEach((listener) =>
        listener({
          kind: "repository-moved",
          repositoryId: detail.repositoryId,
        }),
      );
    });
    const movedChecks = inspectedScopes
      .slice(beforeMove)
      .flatMap(({ entries }) => entries);
    assert.ok(movedChecks.length);
    assert.ok(movedChecks.every((entry) => entry.prId === detail.id));
    assert.equal(
      first.querySelector("dialog[open] strong")?.textContent,
      "relocated",
    );
    assert.equal(
      first.querySelector("dialog[open] pre")?.textContent,
      activeRun.source,
    );
    assert.ok(
      first.querySelector<HTMLInputElement>("dialog[open] input[type=checkbox]")
        ?.checked,
    );
    assert.deepEqual(reviews.at(-1), { prId: detail.id, version: 1 });
    await act(async () => button("Close").click());

    await act(async () =>
      openListeners.forEach((listener) => listener(detail.id)),
    );
    await act(async () => button("Conditions").click());
    await act(async () => button(`Judge: ${condition.text}`).click());
    const judging = first.querySelector("dialog[open]");
    assert.ok(judging);
    const evidence = judging.querySelector<HTMLTextAreaElement>("textarea")!;
    const evidenceDraft = "Evidence typed before resubmission";
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(evidence, evidenceDraft);
      evidence.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(
      judging.querySelector<HTMLButtonElement>('button[type="submit"]')
        ?.disabled,
      false,
    );
    entries[0] = {
      ...entries[0],
      latestVersion: 4,
      versions: [
        ...entries[0].versions,
        { ...entries[0].versions[0], version: 4 },
      ],
    };
    const otherPr = entries[1];
    await act(async () => {
      metadataChanged(detail.id);
      openListeners.forEach((listener) => listener(otherPr.id));
    });
    assert.equal(first.querySelector("dialog[open]"), judging);
    assert.equal(
      first.querySelector<HTMLSelectElement>('select[aria-label="Version"]')
        ?.value,
      "3",
    );
    assert.equal(evidence.value, evidenceDraft);
    const saveCondition = judging.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    assert.equal(saveCondition.disabled, true);
    await act(async () => {
      judging
        .querySelector("form")
        ?.dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
    });
    assert.equal(conditionUpdates.length, 0);
    await act(async () => button("Review Current").click());
    assert.ok(judging.textContent?.includes(revisedCondition.text));
    assert.equal(saveCondition.disabled, true);
    await act(async () => button("Use Current").click());
    assert.equal(evidence.value, evidenceDraft);
    assert.equal(saveCondition.disabled, false);
    await act(async () => {
      judging
        .querySelector("form")
        ?.dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
    });
    assert.deepEqual(conditionUpdates, [
      {
        prId: detail.id,
        version: 4,
        change: {
          action: "judge",
          id: condition.id,
          expectedText: revisedCondition.text,
          judgment: { status: "OK", evidence: evidenceDraft },
        },
      },
    ]);
    assert.equal(first.querySelector("dialog[open]"), null);
    assert.equal(
      first.querySelector(".local-pr-heading h2")?.textContent,
      otherPr.title,
    );

    /** React の追跡値を直接変えず、ネイティブ入力として変更を届ける。 */
    const setInput = (
      input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
      value: string,
    ) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(input),
          "value",
        )!.set!.call(input, value);
        input.dispatchEvent(
          new dom.window.Event(
            input.tagName === "SELECT" ? "change" : "input",
            { bubbles: true },
          ),
        );
      });
    /** 保存で表示版が切り替わった後も、現在の画面の版を読む。 */
    const versionSelector = () =>
      first.querySelector<HTMLSelectElement>('select[aria-label="Version"]')!;
    /** 編集を開き直した後も、閉じた方ではなく操作中のダイアログを使う。 */
    const conditionDialog = () =>
      first.querySelector<HTMLDialogElement>("dialog[open]")!;
    await act(async () =>
      openListeners.forEach((listener) => listener(detail.id)),
    );
    await setInput(versionSelector(), "3");
    await setInput(versionSelector(), "4");
    await act(async () => button("Conditions").click());
    await act(async () => button(`Edit: ${revisedCondition.text}`).click());
    const tagInput = conditionDialog().querySelector<HTMLInputElement>(
      'input[aria-label="Tag"]',
    )!;
    await setInput(tagInput, "Keyboard");
    await act(async () => button("Add Tag").click());
    conditionsByVersion.set(4, [{ ...revisedCondition, text: latestText }]);
    await act(async () => button("Save").click());
    assert.match(conditionDialog().textContent!, /CONDITION_CHANGED/);

    // 新しい対象を読む途中で PR が閉じられても、再開後に読み直して入力を保存できる。
    entries[0] = { ...entries[0], state: "closed" };
    await act(async () => button("Review Current").click());
    assert.match(conditionDialog().textContent!, new RegExp(latestText));
    assert.equal(conditionDialog().textContent?.includes("Use Current"), false);
    entries[0] = { ...entries[0], state: "open" };
    await act(async () => metadataChanged(detail.id));
    await act(async () => button("Review Current").click());
    await act(async () => button("Use Current").click());
    const body = conditionDialog().querySelector("textarea")!;
    assert.equal(body.value, latestText);
    assert.match(conditionDialog().textContent!, /Keyboard ×/);
    let finishConditionSave!: () => void;
    waitForConditionSave = new Promise<void>((resolve) => {
      finishConditionSave = resolve;
    });
    await act(async () => button("Save").click());
    assert.equal(body.matches(":disabled"), true);
    assert.equal(tagInput.matches(":disabled"), true);
    assert.equal(button("Remove Tag: Keyboard").matches(":disabled"), true);
    assert.deepEqual(conditionUpdates.at(-1), {
      prId: detail.id,
      version: 4,
      change: {
        action: "put",
        id: revisedCondition.id,
        expectedText: latestText,
        text: latestText,
        tags: ["Keyboard"],
      },
    });
    await act(async () => finishConditionSave());
    waitForConditionSave = undefined;
    assert.equal(conditionDialog(), null);

    await act(async () => button("Include Common Condition").click());
    /** 再確認で選択肢が消えた場合は、古いラジオ要素を参照しない。 */
    const radio = () =>
      conditionDialog().querySelector<HTMLInputElement>('input[type="radio"]');
    await act(async () => radio()!.click());
    const updatedCommon = { ...common, text: "Check focus in both directions" };
    catalog = [updatedCommon];
    await act(async () => button("Include").click());
    assert.match(conditionDialog().textContent!, /CONDITION_CHANGED/);
    await act(async () => button("Review Current").click());
    await act(async () => button("Use Current").click());
    assert.match(
      conditionDialog().textContent!,
      new RegExp(updatedCommon.text),
    );
    assert.equal(radio()?.checked, false);
    assert.equal(button("Include").matches(":disabled"), true);
    await act(async () => radio()!.click());
    conditionsByVersion.set(4, [
      ...conditionsFor(4),
      {
        ...updatedCommon,
        origin: { kind: "repository", repositoryConditionId: common.id },
        judgment: null,
      },
    ]);
    await act(async () => button("Include").click());
    assert.match(conditionDialog().textContent!, /CONDITION_ALREADY_INCLUDED/);
    await act(async () => button("Review Current").click());
    await act(async () => button("Use Current").click());
    assert.equal(radio(), null);
    assert.equal(button("Include").matches(":disabled"), true);
    await act(async () => button("Cancel").click());

    // 数値で選択していた v4 が旧版になっても、新版に保存したら旧一覧に戻らない。
    await act(async () => button("Add Condition").click());
    const newBody = conditionDialog().querySelector("textarea")!;
    await setInput(newBody, "Verify the accessibility tab");
    entries[0] = {
      ...entries[0],
      latestVersion: 5,
      versions: [
        ...entries[0].versions,
        { ...entries[0].versions[0], version: 5 },
      ],
    };
    await act(async () => metadataChanged(detail.id));
    assert.equal(versionSelector().value, "4");
    await act(async () => button("Review Current").click());
    await act(async () => button("Use Current").click());
    assert.equal(newBody.value, "Verify the accessibility tab");
    await act(async () => button("Save").click());
    assert.equal(conditionUpdates.at(-1)?.version, 5);
    assert.equal(versionSelector().value, "5");
  } finally {
    await act(async () => roots.forEach((root) => root.unmount()));
    await vite.close();
    intersection.restore();
    dom.window.close();
    Object.assign(globalThis, previous);
  }
});

/** Home の明示照合は別 repo や同 repo の購読に捨てられず、購読だけでは再照合しない。 */
test("Home Local PR applies an in-flight explicit inspection before deferred metadata updates", async () => {
  const vite = await createLocalPrTestServer();
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.fromEntries(
    Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)]),
  );
  Object.assign(globalThis, globals);
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const repositoryId = "fixture-repository-id";
  const openRow: LocalPrOverviewItem = {
    id: randomUUID(),
    title: "Saved comparison",
    state: "open",
    latestVersion: 1,
    approvalRequest: "preparing",
    targetBranch: "refs/heads/main",
  };
  const loaders: HomeLocalPrRowsInput[] = [];
  const callbacks = new Set<
    Parameters<HomeLocalPrApi["subscribeHomeLocalPrs"]>[0]
  >();
  const inspected = Promise.withResolvers<LocalPrOverviewItem[]>();
  const metadata = Promise.withResolvers<LocalPrOverviewItem[]>();
  let groupReads = 0;
  let repositoryPath = "C:/fixture/repo/.git";
  let relocated = false;
  const api: HomeLocalPrApi = {
    /** 集計表示に照合通知が届いても件数を再取得しない。 */
    listHomeLocalPrs: async () => {
      groupReads++;
      return [
        {
          repositoryId,
          repositoryPath,
          label: repositoryName(repositoryPath),
          counts: { open: 1, closed: 0, merged: 0 },
        },
      ];
    },
    /** 明示照合と購読後の保存値は別々に完了させる。 */
    listHomeLocalPrRows: (input) => {
      loaders.push(input);
      if (relocated)
        return Promise.resolve([
          {
            ...openRow,
            review: {
              state: input.inspect ? "reviewable" : "unavailable",
              approvalTarget: null,
              approved: false,
            },
          },
        ]);
      return input.inspect ? inspected.promise : metadata.promise;
    },
    /** PR Window への遷移はこのケースでは不要。 */
    openHomeLocalPr: async () => {},
    /** 描画中だけ受信する本番の購読と同じタイミングで通知を届ける。 */
    subscribeHomeLocalPrs: (listener) => {
      callbacks.add(listener);
      return () => callbacks.delete(listener);
    },
  };
  try {
    const { HomeLocalPrPanel } = await vite.ssrLoadModule(
      "/src/home/HomeLocalPrPanel.tsx",
    );
    await act(async () =>
      root.render(
        React.createElement(HomeLocalPrPanel, {
          searchText: "",
          api,
          windowOpen: {
            opening: false,
            error: false,
            /** 一覧購読検証ではウィンドウを開かない。 */
            open: async () => {},
          },
        }),
      ),
    );
    await act(async () =>
      callbacks.forEach((listener) =>
        listener({ repositoryId, reviewOnly: true }),
      ),
    );
    assert.equal(groupReads, 1);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(".home-local-pr-repo")!
        .click(),
    );
    await act(async () => {
      callbacks.forEach((listener) =>
        listener({ repositoryId: "C:/fixture/other/.git" }),
      );
      callbacks.forEach((listener) => listener({ repositoryId }));
      callbacks.forEach((listener) =>
        listener({ repositoryId, reviewOnly: true }),
      );
    });
    assert.deepEqual(
      loaders.map(({ inspect }) => inspect),
      [true],
    );
    const observed: LocalPrOverviewItem = {
      ...openRow,
      review: {
        state: "target-advanced",
        approvalTarget: null,
        approved: false,
      },
    };
    await act(async () => inspected.resolve([observed]));
    assert.match(container.textContent ?? "", /Target Updated/);
    assert.deepEqual(
      loaders.map(({ inspect }) => inspect),
      [true, false],
    );
    await act(async () =>
      metadata.resolve([{ ...observed, approvalRequest: "awaiting-approval" }]),
    );
    assert.match(container.textContent ?? "", /Target Updated/);
    assert.match(container.textContent ?? "", /Awaiting Approval/);
    const beforeMove = loaders.length;
    await act(async () =>
      callbacks.forEach((listener) =>
        listener({ kind: "repository-moved", repositoryId: "other-id" }),
      ),
    );
    assert.equal(loaders.length, beforeMove);
    repositoryPath = "C:/fixture/relocated/.git";
    relocated = true;
    await act(async () =>
      callbacks.forEach((listener) =>
        listener({ kind: "repository-moved", repositoryId }),
      ),
    );
    assert.equal(container.querySelector("h2")?.textContent, "relocated");
    assert.match(container.textContent ?? "", /Preparing/);
    assert.doesNotMatch(container.textContent ?? "", /Target Updated/);
    assert.deepEqual(loaders.slice(beforeMove), [
      { repositoryId, state: "open", inspect: true },
    ]);
  } finally {
    await act(async () => root.unmount());
    await vite.close();
    dom.window.close();
    Object.assign(globalThis, previous);
  }
});

/** 実パッチ上の元スレッドへ返信を残し、版・比較・ファイル・左右をまたいで表示しない。 */
test("local PR Changes keeps comment threads on their reviewed rows", async () => {
  const vite = await createLocalPrTestServer();
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.fromEntries(
    Object.keys(globals).map((key) => [key, Reflect.get(globalThis, key)]),
  );
  Object.assign(globalThis, globals);
  const { createRoot } = await import("react-dom/client");
  const observers = new Map<Element, ResizeObserverCallback>();
  Object.defineProperty(dom.window, "ResizeObserver", {
    value: class {
      /** 仮想リストのサイズ変更コールバックを保持する。 */
      constructor(private readonly callback: ResizeObserverCallback) {}
      /** jsdom では寸法が変わらないため、テストから実測通知を送る。 */
      observe(target: Element) {
        observers.set(target, this.callback);
      }
      /** アンマウントされた行への通知を除く。 */
      unobserve(target: Element) {
        observers.delete(target);
      }
      /** 監視していた要素への通知を破棄する。 */
      disconnect() {
        for (const [target, callback] of observers) {
          if (callback === this.callback) observers.delete(target);
        }
      }
    },
  });
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    clientHeight: {
      /** 仮想スクロールの表示領域を設定する。 */
      get(this: HTMLElement) {
        return this.matches(".local-pr-code") ? 420 : 0;
      },
    },
    offsetHeight: {
      /** 初回測定用のコード行の高さを返す。 */
      get(this: HTMLElement) {
        return this.matches(".local-pr-code") ? this.clientHeight : 19;
      },
    },
    scrollHeight: {
      /** 仮想リストの表示範囲にかかわらず、差分全体のスクロール量を返す。 */
      get(this: HTMLElement) {
        const body = this.querySelector<HTMLElement>(".local-pr-code-body");
        return Math.max(
          this.clientHeight,
          Number.parseInt(body?.style.height ?? "0", 10),
        );
      },
    },
  });
  dom.window.HTMLElement.prototype.scrollTo = function (
    this: HTMLElement,
    options?: ScrollToOptions | number,
  ) {
    if (typeof options === "object") {
      this.scrollTop = Math.min(
        options.top ?? 0,
        this.scrollHeight - this.clientHeight,
      );
      queueMicrotask(() => this.dispatchEvent(new dom.window.Event("scroll")));
    }
  };

  const path = "src/review.ts";
  const otherPath = "src/other.ts";
  const patch = `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1,100 +1,100 @@
 const head = 0;
-const count = 1;
+const count = 2;
 const next = count + 1;
 const end = next;
 export { end };
${Array.from({ length: 95 }, (_, index) => ` // Context ${index + 6}`).join("\n")}
`;
  const author = { kind: "user" } as const;
  const sha = "a".repeat(40);
  const stamp = "2026-12-12T00:00:00.000Z";
  const anchor = {
    mode: "full",
    path,
    side: "after",
    startLine: 2,
    endLine: 3,
  } as const;
  /** 保存コメントと同じ形で、ケースごとに位置・版・返信元を設定する。 */
  const note = (body: string, values?: Partial<LocalPrComment>) => ({
    id: randomUUID(),
    version: 2,
    author,
    createdAt: stamp,
    updatedAt: stamp,
    draft: false,
    replyTo: null,
    anchor,
    body,
    ...values,
  });
  const range = note(
    "**After range**\n\n![Result](https://example.test/result.png)",
  );
  const reply = note("Anchorless reply", { replyTo: range.id, anchor: null });
  const sameRange = note("Independent thread");
  const before = note("Before change", {
    anchor: { ...anchor, side: "before", endLine: 2 },
  });
  const neighbor = note("Next line", { anchor: { ...anchor, startLine: 3 } });
  const file = note("File thread", {
    anchor: { ...anchor, startLine: null, endLine: null },
  });
  const general = note("PR discussion", { anchor: null });
  const otherFile = note("Other file", {
    anchor: { ...anchor, path: otherPath },
  });
  const previousDiff = note("Previous comparison", {
    anchor: { ...anchor, mode: "previous" },
  });
  const previousVersion = note("Earlier review", { version: 1 });
  const longThread = note(
    Array.from({ length: 35 }, (_, index) => `Paragraph ${index + 1}`).join(
      "\n\n",
    ),
    { version: 1, anchor: { ...anchor, startLine: 100, endLine: 100 } },
  );
  const detailId = randomUUID();
  const detail: LocalPrDetail = {
    id: detailId,
    repositoryId: "repo-id",
    repositoryPath: "C:/fixture/repo/.git",
    title: "Review diff",
    markdownLink: `[Review diff](withmate://open/local-pr/${detailId})`,
    description: "",
    targetBranch: "refs/heads/main",
    sourceBranch: "refs/heads/feature",
    createdBy: author,
    createdAt: stamp,
    updatedAt: stamp,
    state: "open",
    latestVersion: 2,
    approvalRequest: "preparing",
    mergedCommit: null,
    currentTargetCommit: sha,
    mergeAvailability: { state: "ready" },
    approval: null,
    comments: [
      range,
      reply,
      sameRange,
      before,
      neighbor,
      file,
      general,
      otherFile,
      previousDiff,
      previousVersion,
      longThread,
    ],
    versions: [1, 2].map((version) => ({
      version,
      headCommit: sha,
      targetCommit: sha,
      mergeBaseCommit: sha,
      submittedAt: stamp,
      submittedBy: author,
    })),
  };
  const editors: LocalPrInput<"open_comment_editor">[] = [];
  const changed = new Set<(change: LocalPrWindowChange) => void>();
  const unrelated = {
    ...detail,
    id: randomUUID(),
    repositoryId: "other-repo",
    repositoryPath: "C:/fixture/other/.git",
    title: "Unrelated comparison",
  };
  const diffRequests: LocalPrInput<"pr_diff">[] = [];
  let diffUnavailable = false;
  /** Git の差分と保存済み PR を返し、エディタへ渡した宛先を記録する。 */
  const execute = async (operation: string, input: unknown) => {
    switch (operation) {
      case "pr_list":
        return {
          ok: true,
          data: { entries: [detail, unrelated], hasMore: false },
        };
      case "pr_get":
        return { ok: true, data: detail };
      case "review_prs":
        return { ok: true, data: { entries: [] } };
      case "pr_ci_status":
        return {
          ok: true,
          data: { allowed: false, runs: [], activeRun: null },
        };
      case "pr_diff": {
        const request = localPrGuiInput.pr_diff.parse(input);
        diffRequests.push(request);
        if (diffUnavailable)
          return {
            ok: false,
            code: "PR_GIT_FAILED",
            message: "The submitted commit is unavailable.",
            effect: "none",
          };
        return {
          ok: true,
          data: {
            beforeCommit: sha,
            afterCommit: sha,
            patch: request.path ? patch.replaceAll(path, request.path) : null,
            files: [path, otherPath].map((path) => ({
              path,
              previousPath: null,
              kind: "modified",
            })),
          },
        };
      }
      case "open_comment_editor":
        editors.push(localPrGuiInput.open_comment_editor.parse(input));
        return { ok: true, data: {} };
      default:
        assert.fail(`Unexpected Local PR renderer operation: ${operation}`);
    }
  };
  /** PR の場所の変更以外の通知はこの確認では扱わない。 */
  const subscribe = () => () => {};
  const api = {
    execute,
    subscribeCiChanged: subscribe,
    /** 開いたままの Changes へ、台帳更新を通知する。 */
    subscribeChanged(callback: (change: LocalPrWindowChange) => void) {
      changed.add(callback);
      return () => changed.delete(callback);
    },
    subscribeOpen: subscribe,
  } as unknown as LocalPrWindowApi;
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const intersection = installIntersectionObserver();
  /** 読み込まれた実 UI のボタンを名前で操作する。 */
  const click = async (name: string, scope: Element = container) => {
    const button = [...scope.querySelectorAll("button")].find(
      (item) =>
        (item.getAttribute("aria-label") ?? item.textContent?.trim()) ===
          name || item.title === name,
    );
    assert.ok(button, name);
    await act(async () => button.click());
  };
  /** 同じ保存コメントを表示しているカードを取り出す。 */
  const card = (comment: LocalPrComment) =>
    container.querySelector(`#local-pr-comment-${comment.id}`);
  /** 行番号が指すコードとコメントを含む、同じ測定単位を特定する。 */
  const row = (label: string) =>
    container
      .querySelector(`[aria-label="${label}"]`)
      ?.closest<HTMLElement>("[data-index]");
  /** jsdom が行わない行の実測を、仮想リストへ通知する。 */
  const measureRow = async (element: HTMLElement, height: number) => {
    const resize = observers.get(element);
    assert.ok(resize);
    await act(async () => {
      resize(
        [
          {
            target: element,
            borderBoxSize: [{ blockSize: height, inlineSize: 640 }],
            contentBoxSize: [],
            devicePixelContentBoxSize: [],
            contentRect: element.getBoundingClientRect(),
          },
        ],
        {} as ResizeObserver,
      );
      await new Promise<void>((resolve) =>
        dom.window.requestAnimationFrame(() => resolve()),
      );
    });
  };
  try {
    await vite.ssrLoadModule("/src/local-pr/LocalPrDescription.tsx");
    const { default: App } = await vite.ssrLoadModule(
      "/src/local-pr/LocalPrWindowApp.tsx",
    );
    await act(async () =>
      root.render(React.createElement(App, { api, initialPrId: detail.id })),
    );
    assert.ok(card(general));
    await click("Changes");
    const rangeRow = row("Select after line 2");
    const nextRow = row("Select after line 3");
    assert.ok(rangeRow && nextRow);
    assert.ok(rangeRow.contains(card(range)));
    assert.ok(rangeRow.contains(card(reply)));
    assert.ok(nextRow.contains(card(neighbor)));
    assert.ok(!nextRow.contains(card(range)));
    assert.ok(row("Select before line 2")?.contains(card(before)));
    assert.ok(!row("Select before line 2")?.contains(card(range)));
    assert.ok(
      card(file)?.compareDocumentPosition(rangeRow) ===
        dom.window.Node.DOCUMENT_POSITION_FOLLOWING,
    );
    assert.equal(
      card(file)
        ?.closest("[data-index]")
        ?.querySelector(".local-pr-line-number"),
      null,
    );
    for (const comment of [general, otherFile, previousVersion, previousDiff])
      assert.equal(card(comment), null);
    for (
      let attempt = 0;
      attempt < 100 && !card(range)?.querySelector("img");
      attempt += 1
    ) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    }
    assert.equal(
      card(range)?.querySelector(".local-pr-description strong")?.textContent,
      "After range",
    );
    assert.equal(
      card(range)?.querySelector("img")?.getAttribute("alt"),
      "Result",
    );
    assert.match(card(range)?.textContent ?? "", /After · Lines 2–3/);

    const box = container.querySelector<HTMLElement>(".local-pr-code-body")!;
    const originalHeight = Number.parseInt(box.style.height, 10);
    await measureRow(rangeRow, 262);
    assert.equal(
      Number.parseInt(box.style.height, 10) - originalHeight,
      262 - 19,
    );

    await click("Collapse Thread", card(range)!);
    assert.ok(card(range)?.querySelector('[aria-expanded="false"]'));
    assert.match(card(range)?.textContent ?? "", /After · Lines 2–3/);
    assert.equal(
      card(range)?.querySelector("img, .local-pr-description"),
      null,
    );
    assert.equal(card(reply), null);
    assert.ok(card(sameRange)?.querySelector('[aria-expanded="true"]'));
    assert.ok(card(before)?.querySelector('[aria-expanded="true"]'));
    await click("Collapse Thread", card(file)!);
    await click("Hide Comments");
    assert.ok(
      container.querySelector('[title="Show Comments"][aria-pressed="false"]'),
    );
    assert.equal(container.querySelector(".local-pr-diff-threads"), null);
    assert.equal(Number.parseInt(box.style.height, 10), originalHeight - 19);
    assert.ok(
      row("Select after line 2")?.querySelector('[data-has-comment="true"]'),
    );
    await click("Select after line 2");
    await click("Comment on Line");
    assert.deepEqual(editors.at(-1), {
      prId: detail.id,
      version: 2,
      anchor: { ...anchor, endLine: 2 },
    });
    await click("Split");
    await click(otherPath);
    assert.equal(card(otherFile), null);
    await click("Show Comments");
    assert.ok(card(otherFile)?.querySelector('[aria-expanded="true"]'));
    await click(path);
    assert.ok(card(file)?.querySelector('[aria-expanded="false"]'));
    assert.ok(card(range)?.querySelector('[aria-expanded="false"]'));
    assert.equal(card(reply), null);
    assert.ok(card(before)?.querySelector('[aria-expanded="true"]'));
    await click("Expand Thread", card(range)!);
    assert.ok(card(range)?.querySelector("img"));
    assert.ok(card(reply));
    assert.equal(card(reply)?.querySelector("[aria-expanded]"), null);
    const splitRow = row("Select before line 2");
    assert.equal(splitRow, row("Select after line 2"));
    assert.ok(
      splitRow?.querySelector(".local-pr-diff-before")?.contains(card(before)),
    );
    assert.ok(
      splitRow?.querySelector(".local-pr-diff-after")?.contains(card(range)),
    );
    await click("Reply", card(reply)!);
    assert.deepEqual(editors.at(-1), {
      prId: detail.id,
      version: 2,
      replyTo: reply.id,
    });
    await click(otherPath);
    assert.ok(row("Select after line 2")?.contains(card(otherFile)));
    assert.equal(card(range), null);
    await click("Since Previous");
    assert.ok(row("Select after line 2")?.contains(card(previousDiff)));
    assert.equal(card(range), null);

    await click("Collapse Thread", card(previousDiff)!);
    await click("Hide Comments");
    await click("Overview");
    assert.match(card(previousDiff)?.textContent ?? "", /Previous comparison/);
    assert.equal(card(previousDiff)?.querySelector("[aria-expanded]"), null);
    await click(`${path} · After · Lines 2–3`, card(previousVersion)!);
    assert.ok(row("Select after line 2")?.contains(card(previousVersion)));
    assert.ok(
      row("Select after line 2")
        ?.querySelector("[data-anchor-start='true'] pre")
        ?.textContent?.includes("const count = 2;"),
    );
    assert.equal(card(range), null);
    await click("Reply", card(previousVersion)!);
    assert.deepEqual(editors.at(-1), {
      prId: detail.id,
      version: 1,
      replyTo: previousVersion.id,
    });
    await click("Split");
    const highlighted = row("Select after line 2")?.querySelector(
      "[data-anchor-start='true'] .local-pr-row-anchor",
    );
    assert.ok(highlighted);
    assert.ok(highlighted.querySelector('[aria-label="Select after line 2"]'));
    assert.match(highlighted.textContent ?? "", /const count = 2;/);

    await click("Overview");
    await click(`${path} · After · Line 100`, card(longThread)!);
    const viewport = container.querySelector<HTMLElement>(".local-pr-code")!;
    assert.ok(row("Select after line 100")?.contains(card(longThread)));
    await click("Collapse Thread", card(longThread)!);
    const tailRow = row("Select after line 100")!;
    await measureRow(tailRow, 55);
    await act(async () =>
      viewport.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true }),
      ),
    );
    assert.equal(
      viewport.scrollTop,
      viewport.scrollHeight - viewport.clientHeight,
    );
    assert.ok(viewport.scrollTop > 0);
    const foldedOffset = viewport.scrollTop;
    await click("Expand Thread", card(longThread)!);
    await measureRow(tailRow, 850);
    assert.equal(viewport.scrollTop, foldedOffset);

    await act(async () => viewport.scrollTo({ top: 0 }));
    await click("Select after line 14");
    await click("Split");
    const selectedLine = row("Select after line 14");
    assert.ok(
      selectedLine?.querySelector(
        '[aria-label="Select after line 14"][aria-pressed="true"]',
      ),
    );
    assert.equal(row("Select after line 100"), undefined);
    await click("Comment on Line");
    assert.deepEqual(editors.at(-1), {
      prId: detail.id,
      version: 1,
      anchor: { ...anchor, startLine: 14, endLine: 14 },
    });

    // 別リポジトリの移動では、開いている差分を再取得しない。
    const diffCount = diffRequests.length;
    await act(async () => {
      changed.forEach((listener) =>
        listener({
          kind: "repository-moved",
          repositoryId: unrelated.repositoryId,
        }),
      );
    });
    assert.equal(diffRequests.length, diffCount);
    // 同じ場所での一時的な失敗と、別の場所への移動で差分を取得できない場合を区別する。
    await act(async () => {
      diffUnavailable = true;
      changed.forEach((listener) =>
        listener({
          kind: "repository-moved",
          repositoryId: detail.repositoryId,
        }),
      );
    });
    const fileList = container.querySelector("#local-pr-changed-files")!;
    assert.ok(fileList.querySelector(".local-pr-file"));
    assert.ok(row("Select after line 14"));
    await act(async () => {
      detail.repositoryPath = "C:/relocated/forecast/.git";
      changed.forEach((listener) =>
        listener({
          kind: "repository-moved",
          repositoryId: detail.repositoryId,
        }),
      );
    });
    assert.equal(
      container.querySelector(".local-pr-repo")?.getAttribute("title"),
      detail.repositoryPath,
    );
    assert.ok(
      fileList.querySelector('[role="alert"] button[aria-label="Retry"]'),
    );
    assert.equal(fileList.querySelector(".local-pr-file"), null);
    assert.equal(row("Select after line 14"), undefined);
    assert.ok(
      container.querySelector<HTMLButtonElement>(
        '[aria-label="Comment on Line"]',
      )?.disabled,
    );
    assert.equal(
      [
        ...container.querySelectorAll(
          '.local-pr-reader-toolbar button[aria-pressed="true"]',
        ),
      ].some((button) => button.textContent === "Split"),
      true,
    );
    diffUnavailable = false;
    await click("Retry", fileList);
    await click("Retry", container.querySelector(".local-pr-diff")!);
    assert.ok(row("Select after line 14"));
    assert.ok(
      row("Select after line 14")?.querySelector('[aria-pressed="true"]'),
    );
  } finally {
    await act(async () => root.unmount());
    await vite.close();
    intersection.restore();
    dom.window.close();
    Object.assign(globalThis, previous);
  }
});

/** 開いた PR の最新版なら任意ブランチへ宛先変更でき、推奨先の表示と古い選択・版ずれ・別 PR の誤送信を防ぐ。 */
test("local PR Change Target works on latest open PRs, highlights parent-merged recommendation, and blocks stale submissions", async () => {
  const vite = await createLocalPrTestServer();
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  Object.assign(dom.window.HTMLDialogElement.prototype, {
    /** JSDOM でモーダルを開いた状態を open 属性で再現する。 */
    showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
    /** 閉じたダイアログが検索に残らないよう open 属性を外す。 */
    close(this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new dom.window.Event("close"));
    },
  });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    ResizeObserver: globalThis.ResizeObserver,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    ResizeObserver: class {
      /** 差分の実寸を持たない DOM でも監視の登録を受け付ける。 */
      observe() {}
      /** 登録の解除を受け付ける。 */
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const { default: LocalPrWindowApp } = await vite.ssrLoadModule(
    "/src/local-pr/LocalPrWindowApp.tsx",
  );
  await vite.ssrLoadModule("/src/local-pr/LocalPrDescription.tsx");
  const author = {
    kind: "main",
    sessionId: "fixture",
    incarnationId: "fixture",
  } as const;
  const submittedHead = "a".repeat(40);
  const movedSource = "b".repeat(40);
  const mainCommit = "c".repeat(40);
  const releaseCommit = "d".repeat(40);
  const hotfixCommit = "e".repeat(40);
  const prId = "3a6d37bc-5c9b-4a57-b3a8-7d6d5594c101";
  const otherPrId = "9d8a2208-0a99-4a8e-8a6b-6f9e2f24d202";
  const pr: LocalPrDetail = {
    id: prId,
    repositoryId: "repo-1",
    repositoryPath: "C:/fixture/repo/.git",
    title: "Retarget UI PR",
    markdownLink: `[Retarget UI PR](withmate://open/local-pr/${prId})`,
    description: "Keep original summary",
    targetBranch: "refs/heads/main",
    sourceBranch: "refs/heads/feature",
    createdBy: author,
    createdAt: "2026-12-14T10:00:00Z",
    updatedAt: "2026-12-14T10:00:00Z",
    state: "open",
    latestVersion: 2,
    approvalRequest: "preparing",
    mergedCommit: null,
    currentTargetCommit: mainCommit,
    review: {
      state: "reviewable",
      approved: false,
      approvalTarget: {
        prId,
        version: 2,
        headCommit: submittedHead,
        targetCommit: mainCommit,
      },
      sourceCommit: movedSource,
    },
    mergeAvailability: { state: "ready" },
    approval: null,
    comments: [],
    versions: [
      {
        version: 1,
        headCommit: "1".repeat(40),
        targetCommit: mainCommit,
        mergeBaseCommit: mainCommit,
        targetBranch: "refs/heads/main",
        submittedAt: "2026-12-14T09:00:00Z",
        submittedBy: author,
      },
      {
        version: 2,
        headCommit: submittedHead,
        targetCommit: mainCommit,
        mergeBaseCommit: mainCommit,
        targetBranch: "refs/heads/main",
        sourceCommit: movedSource,
        submittedAt: "2026-12-14T10:00:00Z",
        submittedBy: author,
      },
    ],
  };
  const otherPr: LocalPrDetail = {
    ...pr,
    id: otherPrId,
    title: "Other PR",
    versions: [{ ...pr.versions[1], version: 1 }],
    latestVersion: 1,
  };
  let branchesResponse = {
    repositoryId: "repo-1" as string | null,
    repositoryPath: pr.repositoryPath,
    branches: [
      { ref: "refs/heads/main", commit: mainCommit },
      { ref: "refs/heads/release/v10", commit: releaseCommit },
      { ref: "refs/heads/hotfix", commit: hotfixCommit },
    ],
    head: mainCommit,
    headBranch: "refs/heads/main",
  };
  const submissions: Array<LocalPrInput<"pr_submit">> = [];
  let submitError: { code: string; message: string } | null = null;
  const listeners = new Set<(change: LocalPrWindowChange) => void>();
  /** 対象 PR の再読込を画面へ通知する。 */
  const notifyMetadata = (id?: string) =>
    listeners.forEach((listener) => listener({ kind: "metadata", prId: id }));
  const api: LocalPrWindowApi = {
    /** 宛先変更に必要な PR 読み取り・ブランチ取得・再提出だけを応答する。 */
    execute: (async (operation: string, input: unknown) => {
      if (operation === "pr_list")
        return {
          ok: true,
          data: { entries: [pr, otherPr], hasMore: false },
        };
      if (operation === "review_prs")
        return { ok: true, data: { entries: [] } };
      if (operation === "pr_get") {
        const targetId = (input as { prId: string }).prId;
        const found = targetId === otherPrId ? otherPr : pr;
        return { ok: true, data: structuredClone(found) };
      }
      if (operation === "pr_branches")
        return { ok: true, data: structuredClone(branchesResponse) };
      if (operation === "pr_submit") {
        const parsed = localPrGuiInput.pr_submit.parse(input);
        submissions.push(parsed);
        if (submitError)
          return { ok: false, ...submitError, effect: "none" as const };
        return { ok: true, data: structuredClone(pr) };
      }
      if (operation === "pr_ci_status")
        return {
          ok: true,
          data: {
            allowed: false,
            headCommit: submittedHead,
            definition: { state: "unconfigured", source: null, error: null },
            runs: [],
            hasMore: false,
          },
        };
      return {
        ok: false,
        code: "UNSUPPORTED",
        message: operation,
        effect: "none",
      };
    }) as LocalPrWindowApi["execute"],
    /** この検証ではファイル添付を使わない。 */
    pickAttachment: async () => [],
    /** この検証ではクリップボードファイルを使わない。 */
    clipboardFilePath: () => "",
    /** この検証ではクリップボード画像を使わない。 */
    saveClipboardImage: async () => "",
    /** この検証では添付を開かない。 */
    openAttachment: async (target) => ({
      status: "opened",
      targetType: "local-path",
      target,
    }),
    /** この検証では画像を検査しない。 */
    inspectImage: async () => {
      throw new Error("unused");
    },
    /** この検証では画像を読み取らない。 */
    readImageChunk: async () => {
      throw new Error("unused");
    },
    /** 保存更新イベントの購読を登録する。 */
    subscribeChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** この検証では CI 更新通知を使わない。 */
    subscribeCiChanged: () => () => {},
    /** この検証では外部オープン通知を使わない。 */
    subscribeOpen: () => () => {},
  };
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  /** 指定ラベルのボタンを検索する。 */
  const findButton = (label: string, scope: ParentNode = container) =>
    [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) =>
        item.textContent?.trim() === label ||
        item.getAttribute("aria-label") === label,
    );
  try {
    await act(async () =>
      root.render(
        React.createElement(LocalPrWindowApp, { api, initialPrId: prId }),
      ),
    );

    // 1. 通常の Open PR の最新版では More Actions に Change Target があり、旧版では無効化される。
    const versionSelect = container.querySelector<HTMLSelectElement>(
      "select[aria-label='Version']",
    )!;
    assert.equal(versionSelect.value, "2");
    await act(async () => {
      versionSelect.value = "1";
      versionSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    assert.equal(findButton("Change Target")?.disabled, true);
    await act(async () => {
      versionSelect.value = "2";
      versionSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    assert.equal(findButton("Change Target")?.disabled, false);

    // 2. ダイアログを開くと現在宛先は (Current) で無効、読込後に選択欄へフォーカスし、別ブランチ選択で提出済み headCommit のまま送信する。
    await act(async () => findButton("Change Target")!.click());
    const dialog = container.querySelector<HTMLDialogElement>("dialog[open]")!;
    assert.ok(dialog);
    const select = dialog.querySelector<HTMLSelectElement>("select")!;
    assert.ok(
      dom.window.document.activeElement === select,
      `expected focus on target select, got ${dom.window.document.activeElement?.tagName}`,
    );
    assert.deepEqual(
      [...select.options].map((option) => [
        option.value,
        option.textContent,
        option.disabled,
      ]),
      [
        ["", "Select Branch", false],
        ["refs/heads/main", "main (Current)", true],
        ["refs/heads/release/v10", "release/v10", false],
        ["refs/heads/hotfix", "hotfix", false],
      ],
    );
    assert.equal(findButton("Change Target", dialog)?.disabled, true);
    await act(async () => {
      select.value = "refs/heads/release/v10";
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.equal(findButton("Change Target", dialog)?.disabled, false);
    await act(async () => findButton("Change Target", dialog)!.click());
    assert.deepEqual(submissions, [
      {
        prId,
        expectedVersion: 2,
        headCommit: submittedHead,
        targetBranch: "refs/heads/release/v10",
        expectedTargetCommit: releaseCommit,
      },
    ]);

    // 3. 選択していたブランチが再読込後に消えた場合は古い選択をクリアして送信させない。
    await act(async () => findButton("Change Target")!.click());
    const staleDialog =
      container.querySelector<HTMLDialogElement>("dialog[open]")!;
    const staleSelect = staleDialog.querySelector<HTMLSelectElement>("select")!;
    await act(async () => {
      staleSelect.value = "refs/heads/hotfix";
      staleSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    branchesResponse = {
      ...branchesResponse,
      branches: branchesResponse.branches.filter(
        (b) => b.ref !== "refs/heads/hotfix",
      ),
    };
    await act(async () => findButton("Refresh Branches", staleDialog)!.click());
    assert.equal(staleSelect.value, "");
    assert.equal(findButton("Change Target", staleDialog)?.disabled, true);

    // 4. 開いている間に PR の版が進んだ場合は警告して送信を止める。
    await act(async () => {
      staleSelect.value = "refs/heads/release/v10";
      staleSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    assert.equal(findButton("Change Target", staleDialog)?.disabled, false);
    pr.latestVersion = 3;
    pr.versions.push({ ...pr.versions[1], version: 3 });
    await act(async () => notifyMetadata(prId));
    assert.match(staleDialog.textContent ?? "", /Pull Request Changed/);
    assert.equal(findButton("Change Target", staleDialog)?.disabled, true);
    await act(async () => findButton("Cancel", staleDialog)!.click());

    // 5. target-missing ではレビューバーに primary の Change Target が出て、失敗時は再取得回復・本文変更付き送信・元ボタン消失後のフォーカス復帰が動く。
    pr.targetBranch = "refs/heads/deleted-branch";
    pr.currentTargetCommit = null;
    pr.review = {
      state: "target-missing",
      approved: false,
      approvalTarget: null,
      sourceCommit: movedSource,
    };
    await act(async () => notifyMetadata(prId));
    const reviewBar = container.querySelector(".local-pr-review-bar")!;
    const primaryBtn = findButton("Change Target", reviewBar);
    assert.ok(primaryBtn && primaryBtn.classList.contains("local-pr-primary"));
    assert.equal(primaryBtn.disabled, false);
    await act(async () => primaryBtn.click());
    const recoverDialog =
      container.querySelector<HTMLDialogElement>("dialog[open]")!;
    const recoverSelect =
      recoverDialog.querySelector<HTMLSelectElement>("select")!;
    const movedReleaseCommit = "f".repeat(40);
    await act(async () => {
      recoverSelect.value = "refs/heads/release/v10";
      recoverSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    submitError = {
      code: "TARGET_CHANGED",
      message: "The target branch moved. Refresh the target and resubmit.",
    };
    branchesResponse = {
      ...branchesResponse,
      branches: [
        { ref: "refs/heads/main", commit: mainCommit },
        { ref: "refs/heads/release/v10", commit: movedReleaseCommit },
      ],
    };
    await act(async () => findButton("Change Target", recoverDialog)!.click());
    assert.ok(recoverDialog.hasAttribute("open"));
    assert.match(recoverDialog.textContent ?? "", /The target branch moved/);
    submitError = null;
    const descArea =
      recoverDialog.querySelector<HTMLTextAreaElement>("textarea");
    assert.ok(descArea);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      setter.call(descArea, "Updated summary for release");
      descArea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      descArea.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    pr.targetBranch = "refs/heads/release/v10";
    pr.currentTargetCommit = movedReleaseCommit;
    pr.review = {
      state: "reviewable",
      approved: false,
      approvalTarget: {
        prId,
        version: 3,
        headCommit: submittedHead,
        targetCommit: movedReleaseCommit,
      },
      sourceCommit: movedSource,
    };
    await act(async () => findButton("Change Target", recoverDialog)!.click());
    assert.equal(container.querySelector("dialog[open]"), null);
    await act(async () => notifyMetadata(prId));
    const lastSubmission: LocalPrInput<"pr_submit"> | undefined =
      submissions.at(-1);
    assert.equal(lastSubmission?.expectedTargetCommit, movedReleaseCommit);
    assert.equal(lastSubmission?.description, "Updated summary for release");
    assert.equal(
      findButton("Change Target", reviewBar)?.classList.contains(
        "local-pr-primary",
      ),
      false,
    );
    assert.ok(
      dom.window.document.activeElement ===
        container.querySelector("#local-pr-more-actions"),
      `expected fallback focus on #local-pr-more-actions, got ${dom.window.document.activeElement?.tagName}#${dom.window.document.activeElement?.id}`,
    );

    // 6. parent-merged では検証済み targetCommit と先端が一致するときだけ (Recommended) で初期選択し、未検証・不一致時は自動選択しない。
    pr.targetBranch = "refs/heads/parent-branch";
    pr.review = {
      state: "parent-merged",
      approved: false,
      approvalTarget: null,
      sourceCommit: movedSource,
      parent: {
        prId: randomUUID(),
        targetBranch: "refs/heads/main",
      },
    };
    await act(async () => notifyMetadata(prId));
    await act(async () => findButton("Change Target", reviewBar)!.click());
    const unverifiedDialog =
      container.querySelector<HTMLDialogElement>("dialog[open]")!;
    const unverifiedSelect =
      unverifiedDialog.querySelector<HTMLSelectElement>("select")!;
    assert.equal(unverifiedSelect.value, "");
    assert.ok(
      [...unverifiedSelect.options].some(
        (option) =>
          option.value === "refs/heads/main" && option.textContent === "main",
      ),
    );
    await act(async () => findButton("Cancel", unverifiedDialog)!.click());

    pr.review = {
      state: "parent-merged",
      approved: false,
      approvalTarget: null,
      sourceCommit: movedSource,
      parent: {
        prId: randomUUID(),
        targetBranch: "refs/heads/main",
        targetCommit: mainCommit,
      },
    };
    await act(async () => notifyMetadata(prId));
    await act(async () => findButton("Change Target", reviewBar)!.click());
    const recDialog =
      container.querySelector<HTMLDialogElement>("dialog[open]")!;
    const recSelect = recDialog.querySelector<HTMLSelectElement>("select")!;
    assert.equal(recSelect.value, "refs/heads/main");
    assert.ok(
      [...recSelect.options].some(
        (option) =>
          option.value === "refs/heads/main" &&
          option.textContent === "main (Recommended)",
      ),
    );
    assert.equal(findButton("Change Target", recDialog)?.disabled, false);

    // 先端コミットが検証済み targetCommit からずれた場合は (Recommended) を外す。
    branchesResponse = {
      ...branchesResponse,
      branches: [
        { ref: "refs/heads/main", commit: "9".repeat(40) },
        { ref: "refs/heads/release/v10", commit: movedReleaseCommit },
      ],
    };
    await act(async () => findButton("Refresh Branches", recDialog)!.click());
    assert.equal(recSelect.value, "");
    assert.ok(
      [...recSelect.options].some(
        (option) =>
          option.value === "refs/heads/main" && option.textContent === "main",
      ),
    );

    // 7. 別リポジトリのブランチ一覧が返った場合は送信不可にする。
    branchesResponse = { ...branchesResponse, repositoryId: "other-repo" };
    await act(async () => findButton("Refresh Branches", recDialog)!.click());
    assert.match(recDialog.textContent ?? "", /Repository Changed/);
    assert.equal(findButton("Change Target", recDialog)?.disabled, true);

    // 8. 別 PR を選択するとダイアログが閉じて別 PR に誤送信されない。
    const otherItem = [
      ...container.querySelectorAll<HTMLButtonElement>(".local-pr-list-item"),
    ].find((item) => item.textContent?.includes("Other PR"))!;
    await act(async () => otherItem.click());
    assert.equal(container.querySelector("dialog[open]"), null);
  } finally {
    await act(async () => root.unmount());
    await vite.close();
    dom.window.close();
    Object.assign(globalThis, previous);
  }
});
