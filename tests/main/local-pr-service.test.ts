import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type {
  LocalPrInput,
  LocalPrOperation,
  LocalPrResult,
  LocalPrVersion,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { formatMarkdownImageReference } from "../../src-shared/files/composer-image-reference.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import { MainSessionTurnQueueFacade } from "../../src-electron/app/main-session-turn-queue-facade.js";
import { LocalPrApplication } from "../../src-electron/local-pr/local-pr-application.js";
import {
  enqueueLocalPrDiscussion,
  openLocalPrDiscussionWindow,
} from "../../src-electron/local-pr/local-pr-session-bridge.js";
import {
  LocalPrService,
  resolveLocalPrRepository,
  type LocalPrCoreOperation,
  type LocalPrChangeEvent,
  type LocalPrStore,
} from "../../src-electron/local-pr/local-pr-service.js";
import { SessionTurnQueueService } from "../../src-electron/session/session-turn-queue-service.js";
import { SessionManagementApplication } from "../../src-electron/session/session-management-application.js";
import { APP_DATABASE_V6_FILENAME } from "../../src-electron/storage/database-schema-v6.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";

const actor = {
  kind: "main",
  sessionId: "review-session",
  incarnationId: "generation",
} as const;
const gitNullDevice = process.platform === "win32" ? "NUL" : "/dev/null";

/** 指定された fixture の内部だけで Git を実行し、ローカルの署名なしコミットを使う。 */
function git(root: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", `core.hooksPath=${gitNullDevice}`, ...args],
    {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: gitNullDevice,
      },
    },
  ).trimEnd();
}

/** 成功レスポンスに型を絞り込み、予期しないエラーは失敗メッセージに残す。 */
function value<T extends LocalPrCoreOperation>(result: LocalPrResult<T>) {
  if (!result.ok) assert.fail(JSON.stringify(result));
  return result.data;
}

/** 拒否応答に安定した理由と処理の効果の両方が含まれることを確認する。 */
function rejected(
  result: LocalPrResult<LocalPrCoreOperation>,
  code: string,
  effect = "none",
) {
  assert.equal(result.ok, false, JSON.stringify(result));
  if (!result.ok)
    assert.deepEqual(
      [result.code, result.effect],
      [code, effect],
      result.message,
    );
}

/** 使い捨てのデータで Git、リンクされたソース worktree、実際のストレージ Worker を用意する。 */
async function fixture(
  t: TestContext,
  options: { conflict?: boolean; detachedTarget?: boolean } = {},
) {
  const folder = await mkdtemp(path.join(tmpdir(), "withmate-pr-"));
  const root = path.join(folder, "repo");
  const source = path.join(folder, "source");
  await mkdir(root);
  let worker: ReturnType<typeof createV6StorageWorkerBundle> | undefined;
  /** 一時リポジトリを削除する前に、実 SQLite を所有する Worker を閉じる。 */
  t.after(async () => {
    await worker?.client.close();
    await rm(folder, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  });
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "core.autocrlf", "false");
  git(root, "config", "user.name", "Local PR Fixture");
  git(root, "config", "user.email", "local-pr@example.invalid");
  git(root, "config", "commit.gpgsign", "false");
  await writeFile(path.join(root, "base.txt"), "base\n");
  await writeFile(path.join(root, "deleted.txt"), "remove me\n");
  await writeFile(
    path.join(root, "old name.txt"),
    Array.from({ length: 15 }, (_, i) => `line ${i + 1}\n`).join(""),
  );
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  const base = git(root, "rev-parse", "HEAD");
  git(root, "worktree", "add", "-qb", "topic", source);
  await rename(
    path.join(source, "old name.txt"),
    path.join(source, "new name.txt"),
  );
  const text = await readFile(path.join(source, "new name.txt"), "utf8");
  await writeFile(
    path.join(source, "new name.txt"),
    text.replace("line 4\n", "changed line 4\n"),
  );
  await rm(path.join(source, "deleted.txt"));
  await writeFile(path.join(source, "[literal].txt"), "literal name\n");
  await writeFile(path.join(source, "l.txt"), "other file\n");
  if (options.conflict)
    await writeFile(path.join(source, "base.txt"), "source\n");
  git(source, "add", ".");
  git(source, "commit", "-qm", "topic");
  const head = git(source, "rev-parse", "HEAD");
  if (options.conflict) {
    await writeFile(path.join(root, "base.txt"), "target\n");
    git(root, "commit", "-qam", "target");
  }
  if (options.detachedTarget) git(root, "switch", "-qc", "parking");
  const repository = await resolveLocalPrRepository(source);
  const changed: string[] = [];
  const changeEvents: LocalPrChangeEvent[] = [];
  const dbPath = path.join(folder, APP_DATABASE_V6_FILENAME);
  let storeOverride: ((store: LocalPrStore) => LocalPrStore) | undefined;
  const service = new LocalPrService({
    /** 再起動後もその時点の Worker を現在の実行所有者として返す。 */
    getActiveOwner: () => worker ?? null,
    /** 実ストアを既定とし、障害を再現するケースでは差し替えを許す。 */
    getStore: () =>
      worker
        ? (storeOverride?.(worker.stores.localPr) ?? worker.stores.localPr)
        : null,
    /** 変更通知が届いたリポジトリの識別子を保存する。 */
    onChanged: (id, event) => {
      changed.push(id);
      changeEvents.push(event);
    },
  });
  /** 同じ一時 DB を新しい Worker で開き、永続化を再起動越しに確認できるようにする。 */
  const restart = async () => {
    await worker?.client.close();
    worker = createV6StorageWorkerBundle({ dbPath, userDataPath: folder });
    await worker.initialize();
  };
  await restart();
  /** 同じリポジトリと呼び出し元で、操作ごとに型付けされた要求を送る。 */
  const execute = <T extends LocalPrCoreOperation>(
    operation: T,
    input: LocalPrInput<T>,
    origin: "agent" | "gui" = "agent",
  ) => service.execute(repository, actor, origin, operation, input);
  /** 固定した topic の先端をもとに、main 向けの新しいローカル PR を起票する。 */
  const create = async (title = "Review fixture") =>
    value<"pr_create">(
      await execute("pr_create", {
        title,
        headCommit: head,
        targetBranch: "refs/heads/main",
        sourceBranch: "refs/heads/topic",
      }),
    );
  return {
    root,
    source,
    base,
    head,
    repository,
    service,
    changed,
    changeEvents,
    execute,
    create,
    restart,
    /** 現在の Worker のストアを直接参照して、受付や再起動後の保存結果を検査する。 */
    get stores() {
      return worker!.stores;
    },
    /** 指定ケースだけ実ストアを包み、障害解除時に元の経路に戻す。 */
    override: (fn: typeof storeOverride) => {
      storeOverride = fn;
    },
  };
}

/** 承認者に提示した正確な先端コミットを指定する要求を組み立てる。 */
function tuple(
  prId: string,
  { version, headCommit, targetCommit }: LocalPrVersion,
) {
  return { prId, version, headCommit, targetCommit };
}

/** 左右の投稿を別の Session に1件ずつ送り、受付再試行と再起動後の宛先リンクを確認する。 */
test("Local PR posts to two sessions once and restores the recorded destinations", async (t) => {
  const f = await fixture(t);
  const { repository } = f;
  /** 同じリポジトリにある独立した受信 Session を作る。 */
  const createRecipient = async (
    id: string,
    title: string,
    parent?: string,
  ) => {
    const session = await f.stores.session.insertSession({
      ...buildNewSession({
        id,
        taskTitle: title,
        workspaceLabel: "Review Fixture",
        workspacePath: f.source,
        branch: "topic",
        characterId: "fixture",
        character: "Fixture",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: "on-request",
      }),
      model: "fixture-model",
      reasoningEffort: "high",
      sessionRole: parent ? "executor" : "overall-coordinator",
      ...(parent
        ? {
            rootSessionId: parent,
            parentSessionId: parent,
            createdBySessionId: parent,
          }
        : {}),
    });
    return {
      kind: "main",
      sessionId: id,
      incarnationId: getSessionIncarnationId(session),
    } as const;
  };
  const recipient = await createRecipient("before-reviewer", "Before Review");
  const other = await createRecipient(
    "after-reviewer",
    "After Review",
    recipient.sessionId,
  );
  const unrelated = await createRecipient("unrelated", "Unrelated");
  const opened: string[] = [];
  let unavailableSession: string | undefined;
  let loseAck = true;
  let loseLookup = false;
  let rejectPreview = false;
  const store = f.stores.queue;
  const queueService = new SessionTurnQueueService({
    store,
    /** セッションを実行中として、送信を開始せずキューに留める。 */
    isRunInFlight: () => true,
    /** この経路は相談のキュー受付までなので、実際のプロバイダー実行を拒否する。 */
    dispatch: async () => {
      throw new Error(
        "The fixture verifies queue acceptance without making a provider request.",
      );
    },
  });
  /** テストを抜ける際はキューの待機処理も終了する。 */
  t.after(() => queueService.close());
  const queue = new MainSessionTurnQueueFacade({
    store,
    service: queueService,
    /** 停止済みのアプリ状態ではなく、稼働中の受付を想定する。 */
    assertActive() {},
    /** 受付自体は許可し、保存したキュー項目を観測できるようにする。 */
    assertAccepting() {},
    /** 宛先情報を現在の Worker の実セッション保存先から取得する。 */
    getSession: (id) => f.stores.session.getSession(id),
    /** テストが本番利用者の設定に依存しないよう既定設定を返す。 */
    getAppSettings: async () => createDefaultAppSettings(),
    /** 受付に使うセッションが起票側の worktree を参照していることを確認する。 */
    validateWorkspace: async (session) => {
      assert.equal(session.workspacePath, f.source);
    },
    /** 実通信せず、宛先セッションで選択済みのモデルを有効として返す。 */
    validateProvider: async () => ({
      provider: {
        id: "codex",
        label: "Codex",
        defaultModelId: "fixture-model",
        defaultReasoningEffort: "high",
        models: [
          {
            id: "fixture-model",
            label: "Fixture Model",
            reasoningEfforts: ["high"],
          },
        ],
      },
    }),
    /** 宛先の送信前検査が確定失敗しても、同じ投稿をやり直せる状態を作る。 */
    preview: async () => ({
      errors: rejectPreview ? ["Fixture preview rejected"] : [],
      attachments: [],
    }),
  });
  let loseAgentAck = true;
  /** このテストで呼ばれてはいけない管理操作を検出する。 */
  const unused = () => {
    throw new Error("Unexpected Session operation.");
  };
  const normalSend = new SessionManagementApplication({
    /** 合成 Session の保存済み親子関係と世代を Worker から読み取る。 */
    readSessionScope: (sender, selection) =>
      f.stores.session.readSessionManagementScope(sender, selection),
    /** PR 操作を起こした実行中の Turn を表す。 */
    currentTurn: async () => ({ turnId: "907", receipt: null, origin: null }),
    /** 本番の受理と同じ手順で Agent の来歴・設定を保存し、最初の応答だけを失わせる。 */
    enqueue: async (target, input, sender, turnId, assertCurrent) => {
      const receipt = await queue.enqueueSessionMessage(
        input,
        {
          kind: "session",
          actorKind: sender.kind,
          actorSessionId: sender.id,
          actorIncarnationId: sender.incarnationId,
          actorTurnId: turnId,
          operation: "send",
          targetSessionId: target.id,
          targetIncarnationId: target.incarnationId,
        },
        assertCurrent,
      );
      if (loseAgentAck) {
        loseAgentAck = false;
        throw new Error("Agent receipt response lost.");
      }
      return receipt;
    },
    operatingPolicy: unused,
    getInstructions: unused,
    setInstructions: unused,
    crewFolder: unused,
    directories: unused,
    updateMetadata: unused,
    getReceipt: unused,
    cancelReceipt: unused,
    stopTurn: unused,
    steer: unused,
    readExecution: unused,
    coordinate: unused,
    createChild: unused,
    catalog: unused,
  });
  const app = new LocalPrApplication<typeof repository>({
    /** アプリケーションからの主要操作をテスト用 Git と実ストレージを持つサービスへ渡す。 */
    core: (repo, caller, origin, operation, input, title) =>
      f.service.execute(repo, caller, origin, operation, input, title),
    /** GUI では保存されたリポジトリを選ぶ。 */
    resolveRepository: (id) => resolveLocalPrRepository(id, true),
    /** 指定の作者だけを保存済みの Session から読み取る。 */
    readCommentAuthorTitle: async (target) => {
      const session = await f.stores.session.getSession(target.sessionId);
      return session &&
        getSessionIncarnationId(session) === target.incarnationId
        ? session.taskTitle
        : null;
    },
    /** 相談先として同じ incarnation の受信セッションだけを提示する。 */
    sessionChoices: async () => ({
      ok: true,
      data: {
        sessions: [{ target: recipient, title: "Review Agent" }],
        hasMore: false,
      },
    }),
    /** 保存済みの配送を宛先の現在の書込権限に依存せず照合する。 */
    readDiscussionReceipt: ({ target, requestId }) =>
      f.stores.queue.readStoredReceipt(target, requestId),
    /** 相談先の identity と PR の所属リポジトリがともに一致することを確認する。 */
    assertDiscussionTarget: async (target, ownerRepository) => {
      assert.equal(ownerRepository.repositoryId, repository.repositoryId);
      const session = await f.stores.session.getSession(target.sessionId);
      assert.ok(
        session && getSessionIncarnationId(session) === target.incarnationId,
      );
      assert.equal(session.accessMode, "active");
      return session.taskTitle;
    },
    /** 生成したレビュー相談を、宛先を再確認しながら実際のキューへ登録する。 */
    sendDiscussion: (request, message, assertCurrent) =>
      enqueueLocalPrDiscussion(
        {
          /** 受理した後に応答だけを失い、再確認も一度だけ失敗させる。 */
          enqueueSessionTurn: async (...args) => {
            const accepted = await queue.enqueueSessionTurn(...args);
            if (loseAck) {
              loseAck = false;
              loseLookup = true;
              throw new Error("Receipt response lost");
            }
            return accepted;
          },
          /** 再試行では同じ要求の保存済み受付が読める。 */
          getSessionTurnQueueReceipt: async (...args) => {
            if (loseLookup) {
              loseLookup = false;
              throw new Error("Receipt lookup interrupted");
            }
            return queue.getSessionTurnQueueReceipt(...args);
          },
        },
        request,
        message,
        (target) => f.stores.session.getSession(target.sessionId),
        assertCurrent,
      ),
    /** リンク操作だけが正確な保存済み宛先を開く。 */
    openDiscussionTarget: (target, assertCurrent) =>
      openLocalPrDiscussionWindow(
        target,
        async (recorded) => {
          if (recorded.sessionId === unavailableSession) return null;
          const live = await f.stores.session.getSession(recorded.sessionId);
          return live &&
            getSessionIncarnationId(live) === recorded.incarnationId
            ? live
            : null;
        },
        async (mainId) => {
          opened.push(mainId);
        },
        assertCurrent,
      ),
  });
  /** GUI は Session を持たず、Agent は保存済みの対象に紐付く。 */
  const execute = <T extends LocalPrOperation>(
    session: typeof actor | typeof recipient,
    origin: "gui" | "agent",
    operation: T,
    input: LocalPrInput<T>,
  ) =>
    app.execute(
      origin === "gui" ? null : repository,
      origin === "gui" ? { kind: "user" } : session,
      origin,
      operation,
      input,
      () => undefined,
      {
        senderTitle: "Before Review",
        /** PR の宛先を通常送信と同じ親子認可・世代照合へ通し、受理結果まで確認する。 */
        prepareDelivery: async (
          { target, model, reasoningEffort },
          requestId,
        ) => {
          const planned = await normalSend.prepareEnqueue(
            { target, model, reasoningEffort, requestId },
            {
              actor: session,
              /** この fixture は送信元 Turn の失効を注入しない。 */
              assertCurrent: () => undefined,
            },
            async (entry) => {
              assert.equal(entry.workspacePath, f.source);
              assert.equal(
                (await f.stores.session.getSession(entry.id))?.accessMode,
                "active",
              );
            },
          );
          return {
            title: planned.title,
            /** 受付喪失は成功に変換しない。 */
            send: async (message) => {
              await planned.send(message);
              return null;
            },
          };
        },
      },
    );
  const description = `## What changed\n\n${formatMarkdownImageReference(path.join(f.root, "Design Notes.png"))}`;
  const created = await execute(recipient, "agent", "pr_create", {
    title: "Review with screenshots",
    description,
    targetBranch: "refs/heads/main",
    sourceBranch: "refs/heads/topic",
    headCommit: f.head,
  });
  assert.ok(created.ok);
  const { id: prId } = created.data;
  const anchor = {
    mode: "full",
    path: "new name.txt",
    side: "before",
    startLine: 4,
    endLine: 5,
  } as const;
  const draft = value<"save_draft">(
    await execute(actor, "gui", "save_draft", {
      prId,
      version: 1,
      body: "Old draft without a recipient.",
    }),
  );
  const overviewDraft = value<"save_draft">(
    await execute(actor, "gui", "save_draft", {
      prId,
      version: 1,
      body: "A review note for the whole PR.",
    }),
  );
  assert.equal(overviewDraft.anchor, null);
  assert.ok(
    (
      await execute(actor, "gui", "publish_drafts", {
        prId,
        commentIds: [overviewDraft.id],
      })
    ).ok,
  );
  const overviewNote = value<"pr_get">(
    await f.execute("pr_get", { prId }, "gui"),
  ).comments.find((item) => item.id === overviewDraft.id);
  assert.ok(overviewNote && !overviewNote.draft && !overviewNote.recipient);
  assert.equal((await store.listActive(recipient)).length, 0);
  const request = {
    prId,
    version: 1,
    target: recipient,
    anchor,
    body: "Cover this failure case.",
    requestId: "131cd4f2-3be4-4151-a256-c80df17145f0",
  };
  rejected(
    await execute(actor, "gui", "post_comment", { ...request, body: " " }),
    "PR_INVALID_REQUEST",
  );
  rejected(
    await execute(actor, "gui", "post_comment", { ...request, target: actor }),
    "PR_POST_TARGET_NOT_SAVED",
  );
  rejected(
    await execute(recipient, "agent", "post_comment", request),
    "PR_FORBIDDEN",
  );

  // キュー受理後に応答も照会も失うと、成功は返さない。同じ ID なら保存済み受付を利用する。
  const unknown = await execute(actor, "gui", "post_comment", request);
  rejected(unknown, "PR_DISCUSSION_UNKNOWN", "unknown");
  assert.match(unknown.ok ? "" : unknown.message, /Comment was posted/);
  const beforeSession = (await f.stores.session.getSession(
    recipient.sessionId,
  ))!;
  await f.stores.session.updateSession({
    ...beforeSession,
    accessMode: "legacy_readonly",
  });
  const sent = value<"post_comment">(
    await execute(actor, "gui", "post_comment", request),
  );
  await f.stores.session.updateSession(beforeSession);
  assert.equal(sent.id, request.requestId);
  assert.deepEqual(sent.recipient, {
    target: recipient,
    title: "Before Review",
  });
  assert.deepEqual(
    value<"post_comment">(await execute(actor, "gui", "post_comment", request)),
    sent,
  );
  rejected(
    await execute(actor, "gui", "post_comment", { ...request, target: other }),
    "COMMENT_REQUEST_CONFLICT",
  );
  const received = await store.getReceipt(recipient, request.requestId);
  assert.equal(received?.state, "queued");
  assert.equal(received?.accepted?.origin?.kind, "gui");
  assert.equal(
    received?.accepted?.request.userMessage,
    `Cover this failure case.\n\nLocal PR ${prId} v1 · new name.txt · Before · Lines 4–5`,
  );
  assert.equal((await store.listActive(recipient)).length, 1);
  assert.equal((await store.listActive(other)).length, 0);

  // Agent 側から読めるのは公開本文と元の位置まで。Session の宛先は GUI だけが持つ。
  const published = value<"pr_get">(
    await execute(recipient, "agent", "pr_get", { prId }),
  );
  const selected = published.comments.find((comment) => comment.id === sent.id);
  assert.ok(selected?.anchor);
  assert.deepEqual(selected.anchor, anchor);
  assert.equal(selected.recipient, undefined);
  const diff = value<"pr_diff">(
    await execute(recipient, "agent", "pr_diff", {
      prId,
      version: selected.version,
      mode: selected.anchor.mode,
      path: selected.anchor.path,
    }),
  );
  assert.deepEqual([diff.beforeCommit, diff.afterCommit], [f.base, f.head]);
  assert.match(diff.patch ?? "", /^-line 4$/m);
  const reply = await execute(recipient, "agent", "pr_comment", {
    prId,
    version: selected.version,
    replyTo: selected.id,
    body: "Test added; submitting a new version.",
  });
  assert.ok(reply.ok);
  assert.deepEqual(reply.data.author, recipient);
  assert.deepEqual(reply.data.anchor, anchor);
  const guiView = value<"pr_get">(
    await execute(actor, "gui", "pr_get", { prId }),
  );
  assert.equal(
    guiView.comments.find((comment) => comment.id === reply.data.id)
      ?.senderTitle,
    "Before Review",
  );
  const agentView = value<"pr_get">(
    await execute(recipient, "agent", "pr_get", { prId }),
  );
  assert.equal(
    agentView.comments.find((comment) => comment.id === reply.data.id)
      ?.senderTitle,
    undefined,
  );
  await writeFile(path.join(f.source, "l.txt"), "Regression test on retry\n");
  git(f.source, "commit", "-qam", "Cover failure and retry");
  const newHead = git(f.source, "rev-parse", "HEAD");
  const submitted = await execute(recipient, "agent", "pr_submit", {
    prId,
    expectedVersion: 1,
    headCommit: newHead,
    expectedTargetCommit: f.base,
  });
  assert.ok(submitted.ok);
  // 親で版を切り替えた後でも、先に開いていた v1・右側のコメントとして保存する。
  const savedDraft = value<"save_draft">(
    await execute(actor, "gui", "save_draft", {
      prId,
      version: 1,
      anchor: { ...anchor, side: "after" as const, endLine: 4 },
      body: "Check the after-side fallback.",
    }),
  );
  const otherRequest = {
    prId,
    version: savedDraft.version,
    anchor: savedDraft.anchor!,
    body: savedDraft.body,
    target: other,
    draftId: savedDraft.id,
    requestId: savedDraft.id,
  };
  assert.equal((await store.listActive(other)).length, 0);
  rejected(
    await execute(actor, "gui", "post_comment", {
      ...otherRequest,
      target: actor,
    }),
    "PR_POST_TARGET_NOT_SAVED",
  );
  assert.deepEqual(
    value<"pr_get">(await f.execute("pr_get", { prId }, "gui")).comments.find(
      (comment) => comment.id === savedDraft.id,
    ),
    savedDraft,
  );
  rejectPreview = true;
  const failed = await execute(actor, "gui", "post_comment", otherRequest);
  rejected(failed, "PR_DISCUSSION_REJECTED", "unknown");
  assert.match(failed.ok ? "" : failed.message, /Comment was posted/);
  assert.equal((await store.listActive(other)).length, 0);
  const afterSession = (await f.stores.session.getSession(other.sessionId))!;
  await f.stores.session.updateSession({
    ...afterSession,
    accessMode: "legacy_readonly",
  });
  const savedOnly = await execute(actor, "gui", "post_comment", otherRequest);
  rejected(savedOnly, "PR_DISCUSSION_TARGET", "unknown");
  assert.match(savedOnly.ok ? "" : savedOnly.message, /Comment was posted/);
  assert.equal(
    await store.readStoredReceipt(other, otherRequest.requestId),
    null,
  );
  await f.stores.session.updateSession(afterSession);
  rejectPreview = false;
  loseAck = true;
  rejected(
    await execute(actor, "gui", "post_comment", otherRequest),
    "PR_DISCUSSION_UNKNOWN",
    "unknown",
  );
  const second = value<"post_comment">(
    await execute(actor, "gui", "post_comment", otherRequest),
  );
  assert.equal(second.id, savedDraft.id);
  assert.equal(second.createdAt, savedDraft.createdAt);
  assert.equal(second.draft, false);
  assert.deepEqual(
    value<"post_comment">(
      await execute(actor, "gui", "post_comment", otherRequest),
    ),
    second,
  );
  assert.equal(
    (await store.getReceipt(other, otherRequest.requestId))?.accepted?.request
      .userMessage,
    `Check the after-side fallback.\n\nLocal PR ${prId} v1 · new name.txt · After · Line 4`,
  );
  assert.equal((await store.listActive(other)).length, 1);
  assert.equal((await store.listActive(recipient)).length, 1);
  assert.deepEqual(opened, []);
  const userReply = {
    prId,
    version: 1,
    replyTo: sent.id,
    recipient: { kind: "user" as const },
    body: "I checked this for you.",
    requestId: "69e5c1a7-11b6-4cc8-9b12-458bf3aa2559",
  };
  assert.ok((await execute(recipient, "agent", "pr_comment", userReply)).ok);
  assert.ok((await execute(recipient, "agent", "pr_comment", userReply)).ok);
  assert.equal((await store.listActive(other)).length, 1);
  assert.equal((await store.listActive(recipient)).length, 1);
  const sessionReply = {
    ...userReply,
    body: "Please check the same location, B.",
    requestId: "b8a4f417-4484-4cb4-a023-6bed992b5ef8",
    recipient: {
      kind: "session" as const,
      target: other,
      model: "fixture-model",
      reasoningEffort: "high",
    },
  };
  // 世代違い・親子でない宛先・親→子の設定不足は、PR 保存前に拒否する。
  for (const invalid of [
    { ...sessionReply.recipient, target: { ...other, incarnationId: "stale" } },
    { ...sessionReply.recipient, target: unrelated },
    { ...sessionReply.recipient, model: undefined },
  ]) {
    rejected(
      await execute(recipient, "agent", "pr_comment", {
        ...sessionReply,
        recipient: invalid,
      }),
      "PR_DISCUSSION_TARGET",
    );
  }
  assert.equal(await store.getReceipt(other, sessionReply.requestId), null);
  rejectPreview = true;
  const agentSavedOnly = await execute(
    recipient,
    "agent",
    "pr_comment",
    sessionReply,
  );
  rejected(agentSavedOnly, "PR_DISCUSSION_UNKNOWN", "unknown");
  await f.stores.session.updateSession({
    ...afterSession,
    accessMode: "legacy_readonly",
  });
  const agentBlocked = await execute(
    recipient,
    "agent",
    "pr_comment",
    sessionReply,
  );
  rejected(agentBlocked, "PR_DISCUSSION_TARGET", "unknown");
  assert.match(
    agentBlocked.ok ? "" : agentBlocked.message,
    /Comment was posted/,
  );
  assert.equal(
    await store.readStoredReceipt(other, sessionReply.requestId),
    null,
  );
  await f.stores.session.updateSession(afterSession);
  rejectPreview = false;
  const lost = await execute(recipient, "agent", "pr_comment", sessionReply);
  rejected(lost, "PR_DISCUSSION_UNKNOWN", "unknown");
  await f.stores.session.updateSession({
    ...afterSession,
    accessMode: "legacy_readonly",
  });
  assert.ok((await execute(recipient, "agent", "pr_comment", sessionReply)).ok);
  await f.stores.session.updateSession(afterSession);
  const agentReceipt = await store.getReceipt(other, sessionReply.requestId);
  assert.equal(agentReceipt?.accepted?.origin?.kind, "session");
  assert.equal(
    agentReceipt?.accepted?.origin?.actorSessionId,
    recipient.sessionId,
  );
  assert.equal(agentReceipt?.accepted?.origin?.actorTurnId, "907");
  assert.equal(
    agentReceipt?.accepted?.request.userMessage,
    `Please check the same location, B.\n\nLocal PR ${prId} v1 · new name.txt · Before · Lines 4–5`,
  );
  assert.equal((await store.listActive(other)).length, 2);
  assert.equal((await store.listActive(recipient)).length, 1);
  assert.equal((await store.listActive(unrelated)).length, 0);
  const pins = tuple(
    prId,
    submitted.data.versions.find((v) => v.version === 2)!,
  );
  assert.deepEqual(pins, {
    prId,
    version: 2,
    headCommit: newHead,
    targetCommit: f.base,
  });
  assert.equal(submitted.data.approval, null);
  rejected(await execute(recipient, "agent", "approve", pins), "PR_FORBIDDEN");
  assert.ok((await execute(actor, "gui", "approve", pins)).ok);
  await queueService.close();
  await f.restart();
  assert.equal(
    (await f.stores.queue.getReceipt(recipient, request.requestId))?.id,
    received?.id,
  );
  const result = value<"pr_get">(await f.execute("pr_get", { prId }, "gui"));
  const publicView = value<"pr_get">(
    await f.service.execute(null, { kind: "user" }, "gui", "pr_get", { prId }),
  );
  assert.equal(publicView.repositoryId, f.repository.repositoryId);
  assert.equal(
    publicView.comments.some((comment) => comment.draft),
    true,
  );
  assert.ok(publicView.comments.some((comment) => comment.id === sent.id));
  assert.equal(result.description, description);
  assert.equal(result.approval?.headCommit, newHead);
  assert.equal(
    result.comments.filter((comment) => comment.recipient).length,
    5,
  );
  const toUser = result.comments.find(
    (comment) => comment.id === userReply.requestId,
  );
  assert.deepEqual(toUser?.recipient, { kind: "user" });
  assert.equal(toUser?.senderTitle, "Before Review");
  assert.deepEqual(
    result.comments.find((comment) => comment.id === sessionReply.requestId)
      ?.recipient,
    { target: other, title: "After Review" },
  );
  assert.equal(
    result.comments.find((comment) => comment.id === draft.id)?.draft,
    true,
  );
  assert.deepEqual(
    result.comments.find((comment) => comment.id === reply.data.id)?.recipient,
    { kind: "user" },
  );
  assert.equal(
    result.comments.filter((comment) => comment.id === savedDraft.id).length,
    1,
  );
  /** Session 非依存の同じウィンドウ入口で、公開済みの宛先だけに移動する。 */
  const navigate = (commentId: string) =>
    app.execute(
      null,
      { kind: "user" },
      "gui",
      "open_comment_session",
      { prId, commentId },
      () => {},
    );
  const view = await app.execute(
    null,
    { kind: "user" },
    "gui",
    "pr_get",
    { prId },
    () => {},
  );
  assert.ok(view.ok);
  assert.deepEqual(opened, []);
  const queueCounts = await Promise.all([
    f.stores.queue.listActive(recipient),
    f.stores.queue.listActive(other),
  ]);
  const firstLink = await navigate(sent.id);
  const secondLink = await navigate(second.id);
  assert.ok(firstLink.ok && secondLink.ok);
  assert.deepEqual(opened, ["before-reviewer", "after-reviewer"]);
  const legacyLink = await navigate(draft.id);
  assert.ok(!legacyLink.ok && legacyLink.code === "PR_DISCUSSION_TARGET");
  unavailableSession = recipient.sessionId;
  const unavailable = await navigate(sent.id);
  assert.ok(!unavailable.ok && unavailable.code === "PR_DISCUSSION_TARGET");
  assert.deepEqual(opened, ["before-reviewer", "after-reviewer"]);
  assert.deepEqual(
    await Promise.all([
      f.stores.queue.listActive(recipient),
      f.stores.queue.listActive(other),
    ]),
    queueCounts,
  );
});

/** 名前変更、文字どおりのメタ文字、片側の欠落、返信、GUI の下書きは、最初に固定した比較版にひも付き続ける。 */
test("Local PR persists fixed comparisons and private drafts across storage restart and Git GC", async (t) => {
  const f = await fixture(t);
  const main = await resolveLocalPrRepository(f.root);
  assert.equal(f.repository.repositoryId, main.repositoryId);
  assert.notEqual(f.repository.root, main.root);
  const pr = await f.create();
  const request = { prId: pr.id, version: 1, mode: "full" } as const;
  const diff = value<"pr_diff">(await f.execute("pr_diff", request));
  assert.deepEqual([diff.beforeCommit, diff.afterCommit], [f.base, f.head]);
  assert.deepEqual(
    diff.files.find((file) => file.path === "new name.txt"),
    {
      path: "new name.txt",
      previousPath: "old name.txt",
      kind: "renamed",
    },
  );
  const renamed = value<"pr_diff">(
    await f.execute("pr_diff", { ...request, path: "new name.txt" }),
  );
  assert.deepEqual(renamed.files, [
    { path: "new name.txt", previousPath: "old name.txt", kind: "renamed" },
  ]);
  assert.match(renamed.patch!, /rename from old name\.txt/);
  assert.match(renamed.patch!, /rename to new name\.txt/);
  assert.match(renamed.patch!, /\+changed line 4/);
  const literal = value<"pr_diff">(
    await f.execute("pr_diff", { ...request, path: "[literal].txt" }),
  );
  assert.match(literal.patch!, /\+literal name/);
  assert.doesNotMatch(literal.patch!, /other file/);
  rejected(
    await f.execute("pr_diff", { ...request, path: ":(glob)*" }),
    "FILE_NOT_CHANGED",
  );
  rejected(
    await f.execute("pr_diff", { ...request, mode: "previous" }),
    "NO_PREVIOUS_VERSION",
  );
  const line = {
    mode: "full",
    path: "new name.txt",
    side: "before",
    startLine: 4,
    endLine: 5,
  } as const;
  const file = { ...line, startLine: null, endLine: null };
  const published = value<"pr_comment">(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "rename range",
      anchor: line,
    }),
  );
  const publicBeforeDraft = value<"pr_get">(
    await f.execute("pr_get", { prId: pr.id }),
  );
  const draft = value<"save_draft">(
    await f.execute(
      "save_draft",
      { prId: pr.id, version: 1, body: "private", anchor: file },
      "gui",
    ),
  );
  assert.equal(draft.draft, true);
  assert.deepEqual(draft.anchor, file);
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "body",
      replyTo: draft.id,
    }),
    "REPLY_NOT_FOUND",
  );
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "invalid side",
      anchor: { ...file, path: "deleted.txt", side: "after" },
    }),
    "INVALID_ANCHOR",
  );
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "not shown",
      anchor: { ...line, startLine: 13, endLine: 14 },
    }),
    "INVALID_ANCHOR",
  );
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "moved reply",
      replyTo: published.id,
      anchor: file,
    }),
    "INVALID_ANCHOR",
  );

  // fixture 内でソース側の先端コミットを指す唯一のブランチを削除し、reflog と loose object を整理する。
  git(f.source, "switch", "--detach", f.base);
  git(f.root, "branch", "-D", "topic");
  git(f.root, "reflog", "expire", "--expire=now", "--all");
  git(f.root, "gc", "--prune=now");
  await f.restart();
  const fromMain = value<"pr_get">(
    await f.service.execute(main, actor, "gui", "pr_get", { prId: pr.id }),
  );
  assert.deepEqual(
    fromMain.comments.map(({ id }) => id).sort(),
    [published.id, draft.id].sort(),
  );
  const fromAgent = value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.deepEqual(fromAgent, publicBeforeDraft);
  assert.deepEqual(value<"pr_diff">(await f.execute("pr_diff", request)), diff);
  const reply = value<"pr_comment">(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "reply",
      replyTo: published.id,
    }),
  );
  assert.deepEqual(reply.anchor, line);
  rejected(
    await f.execute(
      "publish_drafts",
      { prId: pr.id, commentIds: [draft.id, published.id] },
      "gui",
    ),
    "DRAFT_NOT_FOUND",
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).comments.length,
    2,
  );
  assert.equal(
    value<"publish_drafts">(
      await f.execute(
        "publish_drafts",
        { prId: pr.id, commentIds: [draft.id] },
        "gui",
      ),
    ).comments[0].draft,
    false,
  );
  rejected(
    await f.execute(
      "discard_draft",
      { prId: pr.id, commentId: draft.id },
      "gui",
    ),
    "DRAFT_NOT_FOUND",
  );
  assert.ok(f.changed.every((id) => id === f.repository.repositoryId));
});

/** 承認は正確なソースとターゲットにひも付き、追跡対象に未コミットの編集がある間はネイティブ Git を起動しない。 */
test("Local PR rejects stale approval, dirty or locked checkout, and merges with current approval", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const v1 = tuple(pr.id, pr.versions[0]);
  const oldComment = value<"pr_comment">(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 1,
      body: "First review",
    }),
  );
  rejected(await f.execute("approve", v1), "GUI_REQUIRED");
  rejected(await f.execute("revoke", v1), "GUI_REQUIRED");
  rejected(await f.execute("pr_merge", v1), "APPROVAL_REQUIRED");
  value(await f.execute("approve", v1, "gui"));
  await writeFile(path.join(f.root, "target.txt"), "target advance\n");
  git(f.root, "add", "target.txt");
  git(f.root, "commit", "-qm", "target advances");
  const target = git(f.root, "rev-parse", "HEAD");
  rejected(await f.execute("pr_merge", v1), "TARGET_CHANGED");
  const submitted = value<"pr_submit">(
    await f.execute("pr_submit", {
      prId: pr.id,
      expectedVersion: 1,
      headCommit: f.head,
      expectedTargetCommit: target,
    }),
  );
  assert.equal(submitted.latestVersion, 2);
  assert.ok(
    f.changeEvents.some(
      (event) =>
        event.kind === "submitted" &&
        event.pr.id === pr.id &&
        event.pr.latestVersion === 2,
    ),
  );
  assert.equal(submitted.approval, null);
  assert.equal(submitted.versions[1].mergeBaseCommit, f.base);
  const increment = value<"pr_diff">(
    await f.execute("pr_diff", { prId: pr.id, version: 2, mode: "previous" }),
  );
  assert.deepEqual(increment, {
    repositoryId: f.repository.repositoryId,
    beforeCommit: f.head,
    afterCommit: f.head,
    files: [],
    patch: null,
  });
  const v2 = tuple(pr.id, submitted.versions[1]);
  rejected(
    await f.execute("pr_comment", {
      prId: pr.id,
      version: 2,
      body: "wrong version",
      replyTo: oldComment.id,
    }),
    "REPLY_NOT_FOUND",
  );
  rejected(await f.execute("approve", v1, "gui"), "VERSION_CHANGED");
  value(await f.execute("approve", v2, "gui"));
  value(await f.execute("revoke", v2, "gui"));
  rejected(await f.execute("pr_merge", v2), "APPROVAL_REQUIRED");
  value(await f.execute("approve", v2, "gui"));

  const dirty = path.join(f.root, "base.txt");
  await writeFile(dirty, "unsaved edit\n");
  rejected(await f.execute("pr_merge", v2), "WORKTREE_DIRTY", "unknown");
  assert.equal(await readFile(dirty, "utf8"), "unsaved edit\n");
  git(f.root, "add", "base.txt");
  rejected(await f.execute("pr_merge", v2), "WORKTREE_DIRTY", "unknown");
  assert.equal(git(f.root, "show", ":base.txt"), "unsaved edit");
  await writeFile(dirty, "base\n");
  git(f.root, "add", "base.txt");
  const missing = path.join(f.root, "old name.txt");
  const contents = await readFile(missing);
  const index = await readFile(path.join(f.root, ".git", "index"));
  await rm(missing);
  rejected(await f.execute("pr_merge", v2), "WORKTREE_DIRTY", "unknown");
  await assert.rejects(readFile(missing), { code: "ENOENT" });
  assert.deepEqual(await readFile(path.join(f.root, ".git", "index")), index);
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  await writeFile(missing, contents);
  const indexLock = path.join(f.root, ".git", "index.lock");
  await writeFile(indexLock, "another Git command");
  rejected(await f.execute("pr_merge", v2), "GIT_FAILED", "unknown");
  assert.equal(await readFile(indexLock, "utf8"), "another Git command");
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  await rm(indexLock);

  // 衝突する未追跡ファイルは Git に拒否させ、無関係な未追跡の作業は維持する。
  const untracked = path.join(f.root, "l.txt");
  await writeFile(untracked, "untracked user content\n");
  rejected(await f.execute("pr_merge", v2), "GIT_FAILED", "unknown");
  assert.equal(await readFile(untracked, "utf8"), "untracked user content\n");
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  await rm(untracked);
  await writeFile(path.join(f.root, "scratch.txt"), "unrelated draft\n");
  // 対策がなければ、Git は明示的に要求した `ort` より先にこの戦略を試す。
  git(f.root, "config", "branch.main.mergeOptions", "-s ours");

  // ソースブランチが進んでも、ユーザーがレビューしたコミットを置き換えてはならない。
  await writeFile(path.join(f.source, "not-submitted.txt"), "moving branch\n");
  git(f.source, "add", "not-submitted.txt");
  git(f.source, "commit", "-qm", "not part of this PR version");
  const merged = value<"pr_merge">(await f.execute("pr_merge", v2));
  assert.equal(merged.state, "merged");
  assert.equal(git(f.root, "rev-parse", "HEAD"), merged.mergedCommit);
  assert.equal(
    git(f.root, "show", "-s", "--format=%P", "HEAD"),
    `${target} ${f.head}`,
  );
  assert.equal(git(f.root, "status", "--porcelain"), "?? scratch.txt");
  assert.equal(
    await readFile(path.join(f.root, "scratch.txt"), "utf8"),
    "unrelated draft\n",
  );
  assert.equal(
    await readFile(path.join(f.root, "l.txt"), "utf8"),
    "other file\n",
  );
  await assert.rejects(readFile(path.join(f.root, "not-submitted.txt")), {
    code: "ENOENT",
  });
  await f.restart();
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).mergedCommit,
    merged.mergedCommit,
  );
});

/** 照合済みの GUI 承認があれば、Git が選んだプログラムを実行でき、使われない設定を理由に拒否しない。 */
test("Local PR uses the checkout's Git driver and filter only after approval", async (t) => {
  const f = await fixture(t, { conflict: true });
  const target = git(f.root, "rev-parse", "HEAD");
  const driverLog = path.join(f.root, "driver-ran.txt");
  const filterLog = path.join(f.root, "filter-ran.txt");
  const unusedLog = path.join(f.root, "unused-program-ran.txt");
  await writeFile(
    path.join(f.root, ".git", "info", "attributes"),
    "base.txt merge=fixture\nl.txt filter=fixture\n",
  );
  git(
    f.root,
    "config",
    "merge.fixture.driver",
    "echo driver > driver-ran.txt; cp -- %B %A",
  );
  git(f.root, "config", "filter.fixture.clean", "cat");
  git(
    f.root,
    "config",
    "filter.fixture.smudge",
    "echo filter > filter-ran.txt; cat",
  );
  git(f.root, "config", "filter.fixture.required", "true");
  git(
    f.root,
    "config",
    "merge.unused.driver",
    "echo unused > unused-program-ran.txt",
  );
  git(
    f.root,
    "config",
    "filter.unused.smudge",
    "echo unused > unused-program-ran.txt; cat",
  );
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);

  // エージェントは自ら承認できず、GUI 承認より前に選択されたプログラムを実行させることもできない。
  rejected(await f.execute("approve", approved, "agent"), "GUI_REQUIRED");
  rejected(await f.execute("pr_merge", approved, "agent"), "APPROVAL_REQUIRED");
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  for (const file of [driverLog, filterLog, unusedLog])
    await assert.rejects(readFile(file), { code: "ENOENT" });
  value(await f.execute("approve", approved, "gui"));
  for (const file of [driverLog, filterLog])
    await assert.rejects(readFile(file), { code: "ENOENT" });

  const merged = value<"pr_merge">(
    await f.execute("pr_merge", approved, "agent"),
  );
  assert.equal(merged.state, "merged");
  assert.equal(merged.mergedCommit, git(f.root, "rev-parse", "HEAD"));
  assert.equal(
    git(f.root, "show", "-s", "--format=%P", "HEAD"),
    `${target} ${f.head}`,
  );
  assert.equal(git(f.root, "show", "HEAD:base.txt"), "source");
  assert.equal(
    await readFile(path.join(f.root, "l.txt"), "utf8"),
    "other file\n",
  );
  assert.match(await readFile(driverLog, "utf8"), /^driver\r?\n$/u);
  assert.match(await readFile(filterLog, "utf8"), /^filter\r?\n$/u);
  await assert.rejects(readFile(unusedLog), { code: "ENOENT" });
  await f.restart();
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).mergedCommit,
    merged.mergedCommit,
  );
});

/** Git がマージを開始しなくても、worktree の検査中に clean フィルターが動く場合がある。 */
test("Local PR reports possible filter effects when the target checkout is dirty", async (t) => {
  const f = await fixture(t);
  await writeFile(
    path.join(f.root, ".git", "info", "attributes"),
    "base.txt filter=fixture\n",
  );
  git(
    f.root,
    "config",
    "filter.fixture.clean",
    "echo filter-ran > deleted.txt; cat",
  );
  await writeFile(path.join(f.root, "base.txt"), "edit\n");
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  rejected(await f.execute("pr_merge", approved), "APPROVAL_REQUIRED");
  assert.equal(
    await readFile(path.join(f.root, "deleted.txt"), "utf8"),
    "remove me\n",
  );

  value(await f.execute("approve", approved, "gui"));
  rejected(await f.execute("pr_merge", approved), "WORKTREE_DIRTY", "unknown");
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.base);
  assert.equal(git(f.root, "show", ":deleted.txt"), "remove me");
  assert.equal(await readFile(path.join(f.root, "base.txt"), "utf8"), "edit\n");
  assert.match(
    await readFile(path.join(f.root, "deleted.txt"), "utf8"),
    /^filter-ran\r?\n$/u,
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).state,
    "open",
  );
});

/** アプリは必要に応じてチェックアウトを求め、その後は他の作業を変更せず、選ばれたリンク先 worktree を使う。 */
test("Local PR requires a manual checkout, then merges in the linked worktree", async (t) => {
  const f = await fixture(t, { detachedTarget: true });
  const pr = await f.create();
  await writeFile(path.join(f.root, "base.txt"), "unrelated work\n");
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  rejected(await f.execute("pr_merge", approved), "TARGET_NOT_CHECKED_OUT");
  assert.equal(git(f.root, "rev-parse", "refs/heads/main"), f.base);
  git(f.source, "switch", "main");
  const workspace = await resolveLocalPrRepository(f.root);
  const merged = value<"pr_merge">(
    await f.service.execute(workspace, actor, "agent", "pr_merge", approved),
  );
  assert.equal(
    git(f.root, "rev-parse", "refs/heads/main"),
    merged.mergedCommit,
  );
  assert.equal(git(f.source, "rev-parse", "HEAD"), merged.mergedCommit);
  assert.equal(
    await readFile(path.join(f.source, "l.txt"), "utf8"),
    "other file\n",
  );
  assert.equal(git(f.root, "symbolic-ref", "HEAD"), "refs/heads/parking");
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.base);
  assert.equal(
    await readFile(path.join(f.root, "base.txt"), "utf8"),
    "unrelated work\n",
  );
});

/** Git はブランチ名の `=` を許容する。この場合も `branch.mergeOptions` ではなく通常の戦略を使う必要がある。 */
test("Local PR applies the submitted files to a branch whose name contains equals", async (t) => {
  const f = await fixture(t);
  const branch = "release=stable";
  git(f.root, "branch", "-m", branch);
  git(f.root, "config", `branch.${branch}.mergeOptions`, "-s ours");
  const pr = value<"pr_create">(
    await f.execute("pr_create", {
      title: "Release",
      targetBranch: `refs/heads/${branch}`,
      headCommit: f.head,
    }),
  );
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  const merged = value<"pr_merge">(await f.execute("pr_merge", approved));
  assert.equal(merged.state, "merged");
  assert.equal(
    git(f.root, "show", "-s", "--format=%P", "HEAD"),
    `${f.base} ${f.head}`,
  );
  assert.equal(
    await readFile(path.join(f.root, "l.txt"), "utf8"),
    "other file\n",
  );
  assert.equal(
    git(f.root, "config", `branch.${branch}.mergeOptions`),
    "-s ours",
  );
});

/** PR をマージ済みにせず、Git の競合をユーザーが解消できるよう残す。 */
test("Local PR does not treat a Git merge conflict as a merged PR", async (t) => {
  const f = await fixture(t, { conflict: true });
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  rejected(await f.execute("pr_merge", approved), "MERGE_CONFLICT", "unknown");
  assert.equal(git(f.root, "rev-parse", "HEAD"), approved.targetCommit);
  assert.equal(git(f.root, "rev-parse", "MERGE_HEAD"), f.head);
  assert.match(git(f.root, "status", "--porcelain"), /UU base\.txt/u);
  assert.match(
    await readFile(path.join(f.root, "base.txt"), "utf8"),
    /<<<<<<< HEAD\ntarget\n=======\nsource\n>>>>>>>/u,
  );
  rejected(await f.execute("pr_merge", approved), "WORKTREE_BUSY");
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).state,
    "open",
  );
});

/** ネイティブ Git が何もしなかった場合は、必要なマージコミットを作成したことにならない。 */
test("Local PR reports that an already-included submission did not produce a merge commit", async (t) => {
  const f = await fixture(t);
  git(f.root, "merge", "--no-ff", "--no-edit", f.head);
  const target = git(f.root, "rev-parse", "HEAD");
  assert.notEqual(target, f.head);
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  rejected(
    await f.execute("pr_merge", approved),
    "ALREADY_UP_TO_DATE",
    "unknown",
  );
  assert.equal(git(f.root, "rev-parse", "HEAD"), target);
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).state,
    "open",
  );
});

/** チェックアウト後に実際の Git エラーで ref の確定が中断した場合は、成功を報告せず、無条件のロールバックも行わない。 */
test("Local PR preserves the observed worktree and reports unknown when Git cannot commit the ref", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  const reflog = path.join(f.root, ".git", "logs", "refs", "heads", "main");
  await rename(reflog, reflog + ".saved");
  await mkdir(reflog);
  await writeFile(path.join(reflog, "blocker"), "occupied\n");
  rejected(
    await f.execute("pr_merge", approved),
    "MERGE_EFFECT_UNKNOWN",
    "unknown",
  );
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.base);
  assert.equal(git(f.root, "rev-parse", "MERGE_HEAD"), f.head);
  assert.match(git(f.root, "diff", "--cached", "--name-only"), /^l\.txt$/mu);
  assert.equal(
    await readFile(path.join(f.root, "l.txt"), "utf8"),
    "other file\n",
  );
  assert.equal(
    await readFile(path.join(reflog, "blocker"), "utf8"),
    "occupied\n",
  );
  assert.equal(
    value<"pr_get">(await f.execute("pr_get", { prId: pr.id })).state,
    "open",
  );
});

/** ref の確定後に保存が切断された場合、結果を確かめずに再試行したり、副作用のない拒否として報告したりしない。 */
test("Local PR reports an uncertain overall effect when Git succeeds but review persistence does not", async (t) => {
  const f = await fixture(t);
  const pr = await f.create();
  const approved = tuple(pr.id, pr.versions[0]);
  value(await f.execute("approve", approved, "gui"));
  f.override((store) => ({
    listLocalPrs: store.listLocalPrs,
    readLocalPr: store.readLocalPr,
    createLocalPr: store.createLocalPr,
    /** Git の ref が更新された後で、レビュー結果の保存だけを失敗させる。 */
    saveLocalPr: async () => {
      throw new Error("test store disconnect");
    },
  }));
  rejected(
    await f.execute("pr_merge", approved),
    "MERGE_EFFECT_UNKNOWN",
    "unknown",
  );
  const branch = git(f.root, "rev-parse", "HEAD");
  assert.notEqual(branch, f.base);
  assert.equal(git(f.root, "status", "--porcelain"), "");
  f.override(undefined);
  const observed = value<"pr_get">(await f.execute("pr_get", { prId: pr.id }));
  assert.equal(observed.state, "open");
  assert.equal(observed.currentTargetCommit, branch);
  rejected(await f.execute("pr_merge", approved), "TARGET_CHANGED");
});
