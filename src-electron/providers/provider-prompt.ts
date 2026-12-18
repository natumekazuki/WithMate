import {
  resolveRunWorkspacePath,
  type ProviderPromptComposition,
  type RunSessionTurnInput,
} from "./provider-runtime.js";
import { normalizeAllowedAdditionalDirectories } from "../files/additional-directories.js";
import { buildCharacterRuntimePromptSection } from "../../src-shared/character/character-runtime-snapshot.js";
import { conversationInputSpeaker } from "../../src-shared/session/conversation-page.js";
import {
  projectSessionInputSender,
  type SessionSteerOrigin,
  type SessionTurnQueueOrigin,
} from "../../src-shared/session/session-turn-queue.js";
import type { SessionScheduleActor } from "../../src-shared/session/session-schedule.js";
import {
  formatLocalPrReviewNotice,
  type LocalPrReviewNotice,
} from "../../src-shared/local-pr/local-pr-review-notice.js";

/** 起点の種別から Prompt に記載する送信元ラベルを決める。 */
function formatPromptOriginSender(
  origin: SessionTurnQueueOrigin | SessionSteerOrigin | null | undefined,
  fallbackLabel: string,
): string {
  const speaker = conversationInputSpeaker(origin);
  if (speaker.kind === "app") return speaker.name;
  if (speaker.kind === "agent") return "Session";
  if (speaker.kind === "user") return "GUI user";
  return fallbackLabel;
}

/** 通常の会話と成果物でキャラクター表現を使い分ける指示を、有効時だけ組み立てる。 */
function buildCharacterOutputBoundarySection(enabled: boolean): string {
  if (!enabled) {
    return "";
  }

  return [
    "# Output Boundary",
    "",
    "会話・Session間の連絡・非公開メモはCharacterの文体で、成果物は明示指定または提出先の文体と形式で書く。",
  ].join("\n");
}

/** プロンプトに使うフォルダー情報を整形し、専用ワークスペースでは SessionFolder の省略値を補う。 */
function buildFolderContextSection(
  input: RunSessionTurnInput,
  workspacePath: string,
  additionalDirectories: readonly string[],
): string {
  const sessionFolderPath =
    input.sessionFolderPath?.trim() ||
    (input.session.workspaceLabel.trim() === "SessionFolder"
      ? workspacePath
      : "");

  return [
    "# Workspace",
    "",
    workspacePath.trim() || "利用不可",
    "",
    "# SessionFolder",
    "",
    sessionFolderPath || "利用不可",
    "",
    "# Crew Folder",
    "",
    input.crewFolderPath?.trim() || "利用不可",
    "",
    "共有資料はCrew Folder、Session固有の添付・一時物はSessionFolderへ。",
    "",
    "# Additional Directories",
    "",
    additionalDirectories.length > 0
      ? additionalDirectories
          .map((directoryPath) => `- ${directoryPath}`)
          .join("\n")
      : "なし",
  ].join("\n");
}

const providerInputHeadings = {
  gui: { initial: "User Input", retry: "Retried User Input" },
  session: { initial: "Session Input", retry: "Retried Session Input" },
  schedule: { initial: "Scheduled Input", retry: "Retried Scheduled Input" },
  command: { initial: "Command Result Input", retry: "Retried Command Result" },
  "command-check-in": {
    initial: "Command Check-In Input",
    retry: "Retried Command Check-In",
  },
  "local-pr-review": {
    initial: "Local PR Review Notification",
    retry: "Retried Local PR Review Notification",
  },
  "local-pr-ci": {
    initial: "Local PR CI Result",
    retry: "Retried Local PR CI Result",
  },
} satisfies Record<
  SessionTurnQueueOrigin["kind"],
  { initial: string; retry: string }
>;

/** 未編集の再送だけが、今回のGUI操作ではなく元の本文の起点を引き継ぐ。 */
function originalRetryOrigin(
  provenance: NonNullable<RunSessionTurnInput["inputProvenance"]>,
) {
  const { retrySource, originalChanged } = provenance;
  return retrySource &&
    !retrySource.userEdited &&
    !retrySource.changedSinceAcceptance &&
    originalChanged === false
    ? retrySource.origin
    : undefined;
}

/** 本文の起点を見出しへ反映する。 */
function providerInputHeading(
  provenance: RunSessionTurnInput["inputProvenance"],
): string {
  if (!provenance) return providerInputHeadings.gui.initial;
  const retryOrigin = originalRetryOrigin(provenance);
  if (retryOrigin) return providerInputHeadings[retryOrigin.kind].retry;
  const { origin } = provenance;
  return origin ? providerInputHeadings[origin.kind].initial : "Queued Input";
}

const reviewEvents = {
  approved: "GUI approval recorded",
  "approval-revoked": "GUI approval revoked",
  "merge-conflict": "Merge conflict observed",
  "target-changed": "Target changed",
  "parent-merged": "Parent PR merged",
} satisfies Record<LocalPrReviewNotice["changes"][number], string>;

/** 現在の承認判定ではなく、通知が記録した変化と対象を示す。 */
function localPrReviewFacts(
  notice: LocalPrReviewNotice,
  receiptId?: string,
): string {
  // Steer の通知は現在の Turn を開始した受付とは異なる。観測時の情報は通知自身の受付から読む。
  return [
    `Event: ${notice.changes.map((change) => reviewEvents[change]).join(" · ")}`,
    `PR: ${notice.prId}`,
    `Version: ${notice.version}`,
    ...(receiptId ? [`Receipt: ${receiptId}`] : []),
  ].join("\n");
}

/** 空白だけの入力は省き、入力の識別情報・出所・返信先を本文と分けてプロバイダーに渡す。 */
export function composeProviderInput(
  userMessage: string,
  provenance?: RunSessionTurnInput["inputProvenance"],
  preserveWhitespace = false,
  metadata?: Pick<RunSessionTurnInput, "replyTo" | "mainConversationFrame">,
): string {
  if (!userMessage.trim()) return "";
  const sections: string[] = [];
  const currentOrigin = provenance?.origin;
  const originalOrigin = provenance?.retrySource?.origin;
  const currentReview =
    currentOrigin?.kind === "local-pr-review"
      ? currentOrigin.localPrReview
      : undefined;
  const originalReview =
    originalOrigin?.kind === "local-pr-review"
      ? originalOrigin.localPrReview
      : undefined;
  const bodyOrigin = provenance?.retrySource
    ? originalRetryOrigin(provenance)
    : provenance?.originalChanged === false
      ? currentOrigin
      : undefined;
  const bodyReview =
    bodyOrigin?.kind === "local-pr-review"
      ? bodyOrigin.localPrReview
      : undefined;
  // 旧形式や編集された本文は、保存済みの通知情報で置き換えない。
  const canonicalReview =
    bodyReview && userMessage.trim() === formatLocalPrReviewNotice(bodyReview)
      ? bodyReview
      : undefined;
  /** 未指定の項目を省き、残りを一行ずつ JSON 値として表す。 */
  const fields = (values: Record<string, string | number | undefined>) =>
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join("\n");
  if (metadata?.mainConversationFrame !== undefined) {
    sections.push(
      "# Conversation Thread\n\nthread: " +
        JSON.stringify(metadata.mainConversationFrame),
    );
  }
  if (provenance && !(canonicalReview && !provenance.retrySource)) {
    const origin = provenance.origin;
    const lines: string[] = [];
    /** 予約登録主体を、GUI ユーザーと Session 個体の区別が残る表記へ整形する。 */
    const formatScheduleRegistrar = (registrar: SessionScheduleActor) =>
      registrar.kind === "user"
        ? "GUI user"
        : "Session " +
          JSON.stringify(registrar.sessionId) +
          " / Incarnation " +
          JSON.stringify(registrar.incarnationId) +
          " / Kind " +
          JSON.stringify(registrar.kind) +
          (registrar.kind === "auxiliary"
            ? " / Owner Main Session " +
              JSON.stringify(registrar.mainSessionId) +
              " / Owner Main Incarnation " +
              JSON.stringify(registrar.mainIncarnationId)
            : "");
    /** 返信や別Sessionへの照会に使う、送信元の個体を残す。 */
    const sessionSender = (
      actor: SessionTurnQueueOrigin | SessionSteerOrigin,
      prefix = "",
    ) =>
      fields({
        [prefix + "Character"]:
          projectSessionInputSender(actor).character?.name,
        [prefix + "Session"]: actor.actorSessionId,
        [prefix + "Incarnation"]: actor.actorIncarnationId,
        [prefix + "Kind"]: actor.actorKind,
        ...(actor.operation === "steer"
          ? { "Source Turn": actor.actorTurnId }
          : {}),
        [prefix + "Owner Main Session"]:
          "actorMainSessionId" in actor ? actor.actorMainSessionId : undefined,
        [prefix + "Owner Main Incarnation"]:
          "actorMainIncarnationId" in actor
            ? actor.actorMainIncarnationId
            : undefined,
      });
    if (origin?.kind === "schedule" && origin.schedule) {
      lines.push(
        "Registered by: " + formatScheduleRegistrar(origin.schedule.registrar),
      );
    }
    if (currentReview && currentReview !== canonicalReview)
      lines.push(
        "Local PR review:",
        localPrReviewFacts(currentReview, provenance.receiptId),
      );
    if (origin?.kind === "session") {
      lines.push("Sender: Session", sessionSender(origin));
      if (origin.operation === "steer") lines.push('Operation: "steer"');
    }
    if (provenance.originalChanged !== false)
      lines.push(`Changed since acceptance: ${provenance.originalChanged}`);
    if (provenance.retrySource) {
      const source = provenance.retrySource;
      lines.push(
        "Retry requested by: GUI user",
        "Original sender: " +
          formatPromptOriginSender(source.origin, "unknown"),
      );
      if (source.origin.kind === "session") {
        lines.push(sessionSender(source.origin, "Original "));
      } else if (source.origin.kind === "schedule" && source.origin.schedule) {
        lines.push(
          "Original registered by: " +
            formatScheduleRegistrar(source.origin.schedule.registrar),
        );
      }
      if (originalReview && originalReview !== canonicalReview)
        lines.push(
          "Original Local PR review:",
          localPrReviewFacts(originalReview, provenance.receiptId),
        );
      if (
        provenance.originalChanged === true ||
        source.userEdited ||
        source.changedSinceAcceptance
      )
        lines.push("Starting input edited by: GUI user");
    }
    if (provenance.coordination) {
      const { id, operation, actorKind, answerId, answerRevision } =
        provenance.coordination;
      if (origin?.kind !== "session")
        lines.push(`Sender: ${actorKind === "user" ? "GUI user" : "Session"}`);
      lines.push(
        fields({
          "Coordination ID": id,
          "Coordination operation": operation,
          ...(operation === "answer"
            ? { "Answer ID": answerId, "Answer revision": answerRevision }
            : {}),
        }),
      );
    }
    if (lines.length)
      sections.push(
        ["# Input Provenance", "", ...lines.filter(Boolean)].join("\n"),
      );
  }
  if (metadata?.replyTo) {
    const { target, ...reference } = metadata.replyTo;
    sections.push("# Reply To\n\n" + fields({ ...target, ...reference }));
  }
  sections.push(
    "# " +
      providerInputHeading(provenance) +
      "\n\n" +
      (canonicalReview
        ? localPrReviewFacts(canonicalReview, provenance?.receiptId)
        : preserveWhitespace
          ? userMessage
          : userMessage.trim()),
  );
  return sections.join("\n\n");
}

/** Turn のシステム指示と入力を分けて組み立て、結合版と画像・追加ディレクトリも返す。 */
export function composeProviderPrompt(
  input: RunSessionTurnInput,
): ProviderPromptComposition {
  const workspacePath = resolveRunWorkspacePath(input);
  const additionalDirectories = normalizeAllowedAdditionalDirectories(
    workspacePath,
    input.session.allowedAdditionalDirectories,
  );
  const folderContextBody = buildFolderContextSection(
    input,
    workspacePath,
    additionalDirectories,
  );
  const isCharacterAuthoringSession =
    input.session.sessionKind === "character-authoring";
  const characterDefinitionBody = buildCharacterRuntimePromptSection(
    input.session.characterRuntimeSnapshot,
  );
  const hasCharacterSnapshot = characterDefinitionBody.trim().length > 0;
  const characterPromptBody = input.appSettings.characterDefinitionEnabled
    ? characterDefinitionBody
    : "";
  const outputBoundaryBody = buildCharacterOutputBoundarySection(
    !isCharacterAuthoringSession && hasCharacterSnapshot,
  );
  const { queuedMessageCount = 0, unresolvedCoordinationCount = 0 } =
    input.turnContextSummary ?? {};
  const role =
    input.runtimeOwner?.kind === "auxiliary"
      ? (input.auxiliaryRole ?? "auxiliary")
      : (input.session.sessionRole ?? "standalone");
  const currentDate = input.appSettings.currentDateEnabled
    ? input.currentDateTime
    : undefined;
  const turnContext = [
    ...(queuedMessageCount ? [`Queued messages: ${queuedMessageCount}`] : []),
    ...(unresolvedCoordinationCount
      ? [
          `Unresolved Coordinations with answers: ${unresolvedCoordinationCount}`,
        ]
      : []),
  ];
  const turnContextSection = turnContext.length
    ? ["# WithMate Turn Context", "", ...turnContext].join("\n")
    : "";
  const systemPromptBody = [
    outputBoundaryBody,
    characterPromptBody,
    folderContextBody,
    // 指示を無効にするのは空文字列だけ。空でない本文の空白はそのまま保持する。
    input.sessionInstructions
      ? "# Session Instructions\n\n" + input.sessionInstructions
      : "",
  ]
    .filter((section) => section.trim().length > 0)
    .join("\n\n");
  const referencedImages = input.attachments.filter(
    (attachment) => attachment.kind === "image",
  );
  const inputSections: string[] = [];
  const userMessageText = input.userMessage.trim();
  if (!isCharacterAuthoringSession) {
    inputSections.push(
      [
        "# Session Context",
        "",
        `Role: ${role}`,
        ...(currentDate ? [`Current Date: ${currentDate}`] : []),
      ].join("\n"),
    );
  }
  if (turnContextSection) inputSections.push(turnContextSection);

  if (userMessageText) {
    inputSections.push(
      composeProviderInput(
        userMessageText,
        input.inputProvenance,
        false,
        input,
      ),
    );
  }
  const inputPromptBody = inputSections.join("\n\n");
  const inputPromptText = inputPromptBody;
  const composedPromptText = [systemPromptBody, inputPromptText]
    .filter((section) => section.trim().length > 0)
    .join("\n\n");

  return {
    systemBodyText: systemPromptBody,
    inputBodyText: inputPromptBody,
    logicalPrompt: {
      systemText: systemPromptBody,
      inputText: inputPromptText,
      composedText: composedPromptText,
    },
    imagePaths: referencedImages.map((attachment) => attachment.absolutePath),
    additionalDirectories,
  };
}

/** プロバイダーの自由形式のエラー文に中断・キャンセルを示す語が含まれるかを判定する。 */
export function isCanceledProviderMessage(message: string): boolean {
  return /abort|aborted|cancel|canceled|cancelled/i.test(message);
}
