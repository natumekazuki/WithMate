import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  client,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type PlanEntry,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { detectSessionFileResourceKind } from "../../../src-shared/file-explorer/file-content-detection.js";
import {
  projectProviderOutput,
  type ProviderOutputTextUnit,
} from "../../../src-shared/session/provider-output.js";
import type {
  LiveRunStep,
  ProviderUsage,
} from "../../../src-shared/session/runtime-state.js";
import { createProviderAgentRuntimeBindingRedactor } from "../provider-agent-runtime-binding.js";
import {
  ProviderProgressDelivery,
  ProviderProgressMap,
} from "../provider-progress.js";
import type {
  ProviderPromptComposition,
  RunSessionTurnInput,
  RunSessionTurnProgressHandler,
  RunSessionTurnResult,
} from "../provider-runtime.js";
import { antigravityElicitation } from "./antigravity-elicitation.js";
import {
  AntigravityDiffs,
  type PendingAntigravityDiff,
} from "./antigravity-diffs.js";
import type { AntigravitySteer } from "./antigravity-steer.js";

/** テキスト・参照と、広告された機能で送れる画像を ACP の入力に変換する。 */
export async function antigravityPromptBlocks(
  input: RunSessionTurnInput,
  prompt: ProviderPromptComposition,
  supportsImage: boolean,
  signal: AbortSignal,
): Promise<ContentBlock[]> {
  if (prompt.imagePaths.length && !supportsImage) {
    // 画像だけを落として異なる入力を送信しない。
    throw new Error(
      "The current Antigravity runtime does not support image prompts.",
    );
  }
  const blocks: ContentBlock[] = [{ type: "text", text: prompt.inputBodyText }];
  for (const attachment of input.attachments) {
    // ACP の参照先は、共通 resolver が許可済みの絶対パスだけを使う。
    const uri = pathToFileURL(attachment.absolutePath).href;
    if (attachment.kind !== "image") {
      blocks.push({ type: "resource_link", name: attachment.displayPath, uri });
      continue;
    }
    const bytes = await readFile(attachment.absolutePath, { signal });
    const { kind, mimeType } = detectSessionFileResourceKind(
      attachment.absolutePath,
      bytes,
    );
    if (kind !== "image") {
      // 画像でないデータを画像 MIME で送らない。
      throw new Error("Unsupported Antigravity image attachment.");
    }
    blocks.push({
      type: "image",
      data: bytes.toString("base64"),
      mimeType,
      uri,
    });
  }
  return blocks;
}

/** ACP の部分更新を承認に引き継ぐため、表示と判定に使う既知の操作だけを保持する。 */
type ApprovalToolMetadata = Pick<
  RequestPermissionRequest["toolCall"],
  "title" | "kind" | "rawInput" | "name" | "locations"
>;

/** 1 Turn の受信内容と未処理の承認を所有し、別 Session や再開時のイベントを混ぜない。 */
export class AntigravityTurn {
  private redactor;
  private readonly delivery;
  private readonly steps = new ProviderProgressMap<LiveRunStep>();
  // 省略状態も既存の tool step に付随させ、別に tool ID や生通知を蓄積しない。
  private readonly pendingDiffs = new WeakMap<
    LiveRunStep,
    PendingAntigravityDiff
  >();
  private pending = Promise.resolve();
  private readonly progressFailure = new AbortController();
  readonly signal: AbortSignal;
  private readonly lifetime = new AbortController();
  private sessionId: string | null;
  private running = false;
  private assistantText = "";
  private readonly messages: Array<{ messageId?: string; text: string }> = [];
  private reasoningText = "";
  private complete = false;
  private usage: ProviderUsage | null = null;
  private readonly acceptedElicitations: string[] = [];
  private diffs?: AntigravityDiffs;
  private readonly approvalTools = new Map<string, ApprovalToolMetadata>();
  private readonly rejectedToolIds = new Set<string>();
  steer?: AntigravitySteer;

  /** 保存済み thread と外部 Cancel を引き継ぎ、以降に受信する表示用データを秘匿化する。 */
  constructor(
    private readonly input: RunSessionTurnInput,
    private readonly controller: AbortController,
    onProgress?: RunSessionTurnProgressHandler,
  ) {
    this.sessionId = input.session.threadId || null;
    this.redactor = createProviderAgentRuntimeBindingRedactor(
      input.agentRuntimeBinding,
    );
    this.signal = AbortSignal.any([
      controller.signal,
      this.progressFailure.signal,
    ]);
    this.delivery = new ProviderProgressDelivery(onProgress, (error) =>
      this.progressFailure.abort(error),
    );
  }

  /** 最新の部分結果を保存形式に変換する。ACP v1 の本文 chunk には最終回答を特定する情報がない。 */
  result(): RunSessionTurnResult {
    const units: ProviderOutputTextUnit[] = this.messages.map(
      ({ messageId, text }, index) => ({
        id: `agy-text-${index}`,
        ...(messageId ? { messageId } : {}),
        text,
        role: "unclassified",
        phase: null,
        completion:
          this.complete || index < this.messages.length - 1
            ? "complete"
            : "partial",
        final: false,
        evidence: null,
      }),
    );
    const changedFiles = this.diffs?.changedFiles() ?? [];
    return {
      threadId: this.sessionId,
      ...projectProviderOutput(
        units,
        this.complete && !units.length ? "none" : "unknown",
        this.redactor.sanitizeText,
        "\n\n",
      ),
      usage: this.usage,
      artifact: {
        title: "Antigravity",
        activitySummary: [],
        operationTimeline: this.redactor.sanitize([...this.steps.values()]),
        changedFiles: this.redactor.sanitize(changedFiles),
        runChecks: this.diffs?.partial
          ? [{ label: "File differences", value: "Partial" }]
          : [],
      },
    };
  }

  /** 保存対象の native Session を確定する。prompt を送るまでは履歴再生等のイベントを受け付けない。 */
  setSession(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /** ACP に拒否を返した操作が、同じ Turn で失敗として通知されたかを確認する。 */
  get hasFailedRejectedTool(): boolean {
    return [...this.rejectedToolIds].some(
      (id) => this.steps.get(id)?.status === "failed",
    );
  }

  /** Hook を有効にし、この接続の一時 credential も表示用のコピーから除く。 */
  attachSteer(steer: AntigravitySteer): void {
    this.steer = steer;
    this.redactor = createProviderAgentRuntimeBindingRedactor(
      this.input.agentRuntimeBinding,
      steer.redactionValues,
    );
  }

  /** 以降のイベントと承認を当該 prompt のものとして受け付ける。 */
  start(workspace: string, additionalDirectories: readonly string[]): void {
    this.diffs = new AntigravityDiffs(workspace, additionalDirectories);
    this.running = true;
  }

  /** 取得できたターン使用量だけを保存し、契約枠や未取得の実行と混ぜない。 */
  acceptTerminal(response: PromptResponse): void {
    this.complete = response.stopReason === "end_turn";
    if (this.complete && !this.signal.aborted) {
      // ブロッキングの要求に回答した後、同じ prompt の正常終端を確認した分だけ履歴へ渡す。
      for (const requestId of this.acceptedElicitations)
        this.input.onElicitationDelivered?.(requestId);
    }
    const usage = response.usage;
    if (
      usage &&
      [usage.inputTokens, usage.outputTokens, usage.totalTokens].every(
        (value) => Number.isSafeInteger(value) && value >= 0,
      )
    ) {
      // 回答側の usage はコンテキストの現在値ではなく、native の使用量を保持する。
      this.usage = {
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedReadTokens ?? 0,
        outputTokens: usage.outputTokens,
        ...(usage.thoughtTokens != null
          ? { reasoningOutputTokens: usage.thoughtTokens }
          : {}),
        totalTokens: usage.totalTokens,
      };
    }
  }

  /** 終端後の承認を失効させ、受信済み進捗の配送を待つ。 */
  async stop(): Promise<void> {
    this.running = false;
    this.steer?.finish();
    this.lifetime.abort();
    await this.delivery.drain();
  }

  /** ACP の client に、公開する通知と承認ハンドラだけを登録する。 */
  client() {
    return client()
      .onRequest("session/request_permission", ({ params, signal }) => {
        if (
          !this.running ||
          signal.aborted ||
          params.sessionId !== this.sessionId
        )
          return { outcome: { outcome: "cancelled" } };
        // 質問などの先行処理を待つ前に操作・本文位置・入力世代を固定する。
        const toolCall = {
          ...params.toolCall,
          ...this.mergeApprovalTool(params.toolCall),
        };
        const textPosition = this.redactor.sanitizeText(
          this.assistantText,
        ).length;
        const inputsCurrent = this.input.captureApprovalInput?.();
        return this.enqueueInteraction(() =>
          this.permission(
            { ...params, toolCall },
            signal,
            textPosition,
            inputsCurrent,
          ),
        );
      })
      .onRequest("elicitation/create", ({ params, signal }) =>
        this.enqueueInteraction(() => this.elicitation(params, signal)),
      )
      .onNotification("session/update", ({ params }) => {
        if (this.running && params.sessionId === this.sessionId) {
          this.update(params.update);
        }
      });
  }

  /** 承認と質問を同じ待機列に入れ、GUI にまだ返答がない要求を上書きしない。 */
  private enqueueInteraction<T>(callback: () => Promise<T>): Promise<T> {
    const completion = this.pending.then(callback);
    this.pending = completion.then(
      () => undefined,
      () => undefined,
    );
    return completion;
  }

  /** 当該 Session の質問を GUI に渡し、取消後は値を返さない。 */
  private async elicitation(
    params: CreateElicitationRequest,
    nativeSignal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    const signal = AbortSignal.any([
      this.signal,
      this.lifetime.signal,
      nativeSignal,
    ]);
    if (
      signal.aborted ||
      !this.running ||
      !("sessionId" in params) ||
      params.sessionId !== this.sessionId
    ) {
      // `requestId` だけでセッションを確定できない要求は別の応答先に振らない。
      return { action: "cancel" };
    }
    const request = antigravityElicitation(params);
    if (!request) return { action: "decline" };
    const visible = this.redactor.sanitize(request);
    if (
      visible.url !== request.url ||
      visible.fields.some(
        (field, index) => field.name !== request.fields[index]?.name,
      )
    ) {
      // 秘匿化で意味が変わった URL やフィールド名を送達の対象にしない。
      return { action: "decline" };
    }
    const response = await this.input.onElicitationRequest?.(visible, signal);
    if (signal.aborted || !response || response.action === "cancel")
      return { action: "cancel" };
    if (response.action !== "accept") return { action: "decline" };
    this.acceptedElicitations.push(request.requestId);
    return {
      action: "accept",
      ...(request.mode === "form" && response.content
        ? { content: response.content }
        : {}),
    };
  }

  /** native が提示した今回限りの選択だけを返す。許可できない要求は拒否または取消にする。 */
  private async permission(
    params: RequestPermissionRequest,
    nativeSignal: AbortSignal,
    textPosition: number,
    inputsCurrent?: () => boolean,
  ): Promise<RequestPermissionResponse> {
    const signal = AbortSignal.any([
      this.signal,
      this.lifetime.signal,
      nativeSignal,
    ]);
    if (
      signal.aborted ||
      !this.running ||
      params.sessionId !== this.sessionId
    ) {
      // 別 Session、終端後、または失効済みの要求には回答しない。
      return { outcome: { outcome: "cancelled" } };
    }
    const mode = this.input.executionOptions.approvalMode;
    const { toolCall, options } = params;
    const approval = options.find((option) => option.kind === "allow_once");
    const reject = options.find((option) => option.kind === "reject_once");
    let decision: "approve" | "deny" = "deny";
    if (approval && mode === "never") {
      // Auto Run でも永続許可を登録せず、この native 要求にだけ答える。
      decision = "approve";
    } else if (approval && mode === "on-request") {
      // User / WithMate Auto Review は Main／Auxiliary の既存の仲介へ渡す。
      decision = await (this.input.onApprovalRequest?.(
        this.redactor.sanitize({
          requestId: randomUUID(),
          provider: "antigravity",
          kind: toolCall.kind ?? "tool",
          title: "Antigravity permission",
          summary: toolCall.title ?? "Antigravity tool",
          details:
            toolCall.rawInput == null
              ? undefined
              : JSON.stringify(toolCall.rawInput),
          decisionMode: "direct-decision",
          textPosition,
        }),
        signal,
        toolCall.rawInput == null
          ? undefined
          : {
              operation: this.redactor.sanitize(params),
              /** Native 要求またはこの Turn が終わった後には判定を受理しない。 */
              isCurrent: () =>
                this.running && !signal.aborted && (inputsCurrent?.() ?? true),
            },
      ) ?? "deny");
    }
    const selected = decision === "approve" ? approval : reject;
    if (signal.aborted || !selected)
      return { outcome: { outcome: "cancelled" } };
    if (decision === "deny")
      this.rejectedToolIds.add(`agy-tool:${toolCall.toolCallId}`);
    return { outcome: { outcome: "selected", optionId: selected.optionId } };
  }

  /** ACP v1 では null／未指定は直前に報告したフィールドを変えない。 */
  private mergeApprovalTool(
    toolCall: Pick<RequestPermissionRequest["toolCall"], "toolCallId"> &
      ApprovalToolMetadata,
  ): ApprovalToolMetadata {
    const previous = this.approvalTools.get(toolCall.toolCallId);
    return {
      title: toolCall.title ?? previous?.title,
      kind: toolCall.kind ?? previous?.kind,
      name: toolCall.name ?? previous?.name,
      rawInput: toolCall.rawInput ?? previous?.rawInput,
      locations: toolCall.locations ?? previous?.locations,
    };
  }

  /** ストリームの本文・思考・tool 状態を共通進捗へ写す。未取得の終端状態は推定しない。 */
  private update(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        // Hook の返却ではなく、同じ native prompt からの受付通知を使う。
        if (update.content.type === "text")
          this.steer?.observe(update.content.text);
        return;
      case "agent_message_chunk":
        // 受信順の本文だけを連結する。tool の本文は回答に足さない。
        if (update.content.type !== "text") return;
        this.appendText(update.messageId ?? undefined, update.content.text);
        break;
      case "agent_thought_chunk":
        // 思考は本文と別のチャネルに置く。
        if (update.content.type !== "text") return;
        this.reasoningText += update.content.text;
        break;
      case "tool_call":
      case "tool_call_update": {
        this.steer?.observeImageRead(update);
        // update は部分フィールドなので、前回の項目を保持しながら更新する。
        const id = `agy-tool:${update.toolCallId}`;
        const previous = this.steps.get(id);
        const toolKind = update.kind ?? previous?.type ?? "tool";
        const status = update.status ?? previous?.status ?? "pending";
        if (status === "completed" || status === "failed")
          this.approvalTools.delete(update.toolCallId);
        else
          this.approvalTools.set(
            update.toolCallId,
            this.mergeApprovalTool(update),
          );
        // 試行途中・失敗した tool の差分を完了済みの変更として記録しない。
        const pendingDiff =
          previous?.status !== "completed" && previous?.status !== "failed"
            ? this.diffs?.update(
                previous ? this.pendingDiffs.get(previous) : undefined,
                update.content,
                toolKind,
                status,
              )
            : undefined;
        if (previous) this.pendingDiffs.delete(previous);
        const content =
          update.content?.flatMap((item) =>
            item.type === "content" && item.content.type === "text"
              ? [item.content.text]
              : [],
          ) ?? [];
        const step: LiveRunStep = {
          id,
          summary: update.title ?? previous?.summary ?? "Antigravity tool",
          type: toolKind === "execute" ? "command_execution" : toolKind,
          status,
          details: content.length ? content.join("\n") : previous?.details,
        };
        if (pendingDiff) this.pendingDiffs.set(step, pendingDiff);
        this.steps.set(id, step);
        break;
      }
      case "plan":
        // 旧形式の plan は Session 内で 1 個のスナップショット。
        this.replacePlan("checklist", update.entries);
        break;
      case "plan_update":
        // 新形式は plan ID ごとに上書きする。
        if (update.plan.type === "items")
          this.replacePlan(update.plan.planId, update.plan.entries);
        else this.setPlan(update.plan.planId, update.plan.content);
        break;
      case "plan_removed":
        // 取り除かれた checklist は次の進捗から表示しない。
        this.steps.delete(`agy-plan:${update.planId}`);
        break;
      case "usage_update":
        // ACP が明示したコンテキストの値だけを独立した経路に送る。
        if (
          Number.isSafeInteger(update.used) &&
          update.used >= 0 &&
          Number.isSafeInteger(update.size) &&
          update.size > 0
        ) {
          void Promise.resolve()
            .then(() =>
              this.input.onSessionContextTelemetry?.({
                provider: "antigravity",
                sessionId: this.input.session.id,
                updatedAt: new Date().toISOString(),
                currentTokens: update.used,
                tokenLimit: update.size,
              }),
            )
            .catch(() => undefined);
        }
        return;
      default:
        // 未投影のイベントを回答や成功として表示しない。
        return;
    }
    this.publish();
  }

  /** 最初の hook 確認も通常の進捗へ流し、受付可能な Turn を UI へ投影する。 */
  publish(): void {
    const steps = this.steps.takeProgress(this.redactor, false);
    void this.delivery.deliver(
      {
        sessionId: this.input.session.id,
        threadId: this.sessionId ?? "",
        ...(this.steer
          ? { turnId: this.steer.turnId, inputAvailable: this.steer.available }
          : {}),
        assistantText: this.redactor.sanitizeText(this.assistantText),
        reasoningText: this.redactor.sanitizeText(this.reasoningText),
        steps: steps.snapshot,
        backgroundTasks: [],
        usage: this.usage,
        errorMessage: "",
        approvalRequest: null,
        elicitationRequest: null,
      },
      {
        snapshot: false,
        steps: steps.changes,
        backgroundTasks: { upserts: [], removes: [] },
      },
    );
  }

  /** native message ID が変わったときだけ区切り、ID がない連続 chunk は一つの本文として扱う。 */
  private appendText(messageId: string | undefined, text: string): void {
    const last = this.messages.at(-1);
    if (last && last.messageId === messageId) {
      // 同じメッセージの chunk の間に表示上の区切りを入れない。
      last.text += text;
    } else {
      // 明示的に別の native メッセージへ移った場合だけ段落を分ける。
      if (this.assistantText && text) this.assistantText += "\n\n";
      this.messages.push({ messageId, text });
    }
    this.assistantText += text;
  }

  /** チェックリスト全体を保持し、項目ごとの状態を一つの plan 操作にまとめる。 */
  private replacePlan(planId: string, entries: PlanEntry[]): void {
    const id = `agy-plan:${planId}`;
    if (!entries.length) {
      // 空のスナップショットは既存のチェックリストを消す。
      this.steps.delete(id);
      return;
    }
    this.setPlan(
      planId,
      entries.map((item) => `${item.status}: ${item.content}`).join("\n"),
      entries.every((item) => item.status === "completed")
        ? "completed"
        : "in_progress",
    );
  }

  /** テキストの plan では完了状態を補わず、同じ ID の最新内容を保持する。 */
  private setPlan(
    planId: string,
    details: string,
    status: LiveRunStep["status"] = "in_progress",
  ): void {
    const id = `agy-plan:${planId}`;
    this.steps.set(id, { id, status, type: "plan", summary: "Plan", details });
  }

  /** エラー出力には実行用認可情報の値を残さない。 */
  errorMessage(error: unknown): string {
    return this.redactor.sanitizeText(
      error instanceof Error ? error.message : String(error),
      2_000,
    );
  }

  /** 進捗配送エラーによる中断と、利用者または管理側からの取消を区別する。 */
  get canceled(): boolean {
    return this.controller.signal.aborted;
  }
}
