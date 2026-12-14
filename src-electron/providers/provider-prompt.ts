import {
  resolveRunWorkspacePath,
  type ProviderPromptComposition,
  type RunSessionTurnInput,
} from "./provider-runtime.js";
import { normalizeAllowedAdditionalDirectories } from "../files/additional-directories.js";
import { buildCharacterRuntimePromptSection } from "../../src-shared/character/character-runtime-snapshot.js";
import { LOCAL_USER_ID } from "../../src-shared/character/character-participant.js";
import {
  isCommandNotificationOriginKind,
  localPrNotificationName,
  projectSessionInputSender,
  type SessionTurnQueueOrigin,
} from "../../src-shared/session/session-turn-queue.js";
import type { SessionScheduleActor } from "../../src-shared/session/session-schedule.js";
import { LOCAL_PR_AGENT_WORKFLOW } from "../../src-shared/local-pr/local-pr-agent-operations.js";
import { WITHMATE_ARTIFACT_PREVIEW_INSTRUCTION } from "../../src-shared/text/assistant-file-references.js";

/** 通常の会話と成果物でキャラクター表現を使い分ける指示を、有効時だけ組み立てる。 */
function buildCharacterOutputBoundarySection(enabled: boolean): string {
  if (!enabled) {
    return "";
  }

  return [
    "# Output Boundary",
    "",
    "会話・他Sessionへのmessage・非公開メモには自身のCharacter表現を使う。コード・文書・提出用草案などの成果物は、明示指定がなければrepository・提出先の文体と形式を優先し、Character表現を混ぜない。",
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
function providerInputHeading(
  provenance: RunSessionTurnInput["inputProvenance"],
): string {
  if (!provenance) return providerInputHeadings.gui.initial;
  const { origin, retrySource, originalChanged } = provenance;
  if (
    retrySource &&
    !retrySource.userEdited &&
    !retrySource.changedSinceAcceptance &&
    originalChanged === false
  )
    return providerInputHeadings[retrySource.origin.kind].retry;
  return origin ? providerInputHeadings[origin.kind].initial : "Queued Input";
}

/** 空白だけの入力は省き、入力の識別情報・出所・返信先を本文と分けてプロバイダーに渡す。 */
export function composeProviderInput(
  userMessage: string,
  provenance?: RunSessionTurnInput["inputProvenance"],
  preserveWhitespace = false,
  metadata?: Pick<
    RunSessionTurnInput,
    "replyTo" | "messageIdentity" | "mainConversationFrame"
  >,
): string {
  if (!userMessage.trim()) return "";
  const sections: string[] = [];
  /** 未指定の項目を省き、残りを一行ずつ JSON 値として表す。 */
  const fields = (values: Record<string, string | number | undefined>) =>
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join("\n");
  if (metadata?.messageIdentity)
    sections.push("# Message Identity\n\n" + fields(metadata.messageIdentity));
  if (metadata?.mainConversationFrame !== undefined) {
    sections.push(
      "# Conversation Thread\n\nthread: " +
        JSON.stringify(metadata.mainConversationFrame),
    );
  }
  if (provenance) {
    const origin = provenance.origin;
    const sender = projectSessionInputSender(origin);
    /** 出所の欠けた値を null として明示し、文字列も JSON の引用を保つ。 */
    const value = (item: string | boolean | null | undefined) =>
      JSON.stringify(item ?? null);
    const lines = [
      "# Input Provenance",
      "",
      "Sender: " +
        (origin?.kind === "gui"
          ? "GUI user (" + LOCAL_USER_ID + ")"
          : origin?.kind === "session"
            ? "Session"
            : (localPrNotificationName(origin?.kind) ??
              (origin?.kind === "schedule"
                ? "WithMate Schedule"
                : isCommandNotificationOriginKind(origin?.kind)
                  ? "WithMate Command"
                  : "unknown"))),
    ];
    /** 予約登録主体を、GUI ユーザーと Session 個体の区別が残る表記へ整形する。 */
    const formatScheduleRegistrar = (registrar: SessionScheduleActor) =>
      registrar.kind === "user"
        ? "GUI user (" + LOCAL_USER_ID + ")"
        : "Session " +
          value(registrar.sessionId) +
          " / Incarnation " +
          value(registrar.incarnationId) +
          " / Kind " +
          value(registrar.kind) +
          (registrar.kind === "auxiliary"
            ? " / Owner Main Session " +
              value(registrar.mainSessionId) +
              " / Owner Main Incarnation " +
              value(registrar.mainIncarnationId)
            : "") +
          " / Turn " +
          value(registrar.turnId);
    if (origin?.kind === "schedule" && origin.schedule) {
      lines.push(
        "Schedule: " + value(origin.schedule.id),
        "Occurrence (UTC): " + value(origin.schedule.occurrenceAt),
        "Attempt: " + origin.schedule.attempt,
        "Registered by: " + formatScheduleRegistrar(origin.schedule.registrar),
      );
      if (origin.schedule.previousReceiptId)
        lines.push(
          "Retry of receipt: " + value(origin.schedule.previousReceiptId),
        );
    }
    if (origin?.kind === "local-pr-review" && origin.localPrReview)
      lines.push("Local PR review: " + JSON.stringify(origin.localPrReview));
    if (origin?.kind === "session") {
      if (sender.character)
        lines.push(
          "Character: " +
            value(sender.character.name) +
            " / ID: " +
            value(sender.character.id),
        );
      lines.push(
        "Session: " + value(origin.actorSessionId),
        "Incarnation: " + value(origin.actorIncarnationId),
        "Kind: " + value(origin.actorKind),
        "Source Turn: " + value(origin.actorTurnId),
      );
      if ("actorMainSessionId" in origin && origin.actorMainSessionId)
        lines.push("Owner Main Session: " + value(origin.actorMainSessionId));
    }
    lines.push(
      "Operation: " + value(origin?.operation),
      "Changed since acceptance: " + value(provenance.originalChanged),
    );
    if (provenance.retrySource) {
      const source = provenance.retrySource;
      const sourceSender = projectSessionInputSender(source.origin);
      lines.push(
        "Retry requested by: GUI user (" + LOCAL_USER_ID + ")",
        "Original sender: " +
          (source.origin.kind === "session"
            ? "Session"
            : (localPrNotificationName(source.origin.kind) ??
              (source.origin.kind === "schedule"
                ? "WithMate Schedule"
                : isCommandNotificationOriginKind(source.origin.kind)
                  ? "WithMate Command"
                  : "GUI user (" + LOCAL_USER_ID + ")"))),
      );
      if (source.origin.kind === "session") {
        if (sourceSender.character)
          lines.push(
            "Original character: " +
              value(sourceSender.character.name) +
              " / ID: " +
              value(sourceSender.character.id),
          );
        lines.push(
          "Original session: " + value(source.origin.actorSessionId),
          "Original incarnation: " + value(source.origin.actorIncarnationId),
          "Original source Turn: " + value(source.origin.actorTurnId),
        );
      } else if (source.origin.kind === "schedule" && source.origin.schedule) {
        lines.push(
          "Original schedule: " + value(source.origin.schedule.id),
          "Original occurrence (UTC): " +
            value(source.origin.schedule.occurrenceAt),
          "Original attempt: " + source.origin.schedule.attempt,
          "Original registered by: " +
            formatScheduleRegistrar(source.origin.schedule.registrar),
        );
      }
      if (
        source.origin.kind === "local-pr-review" &&
        source.origin.localPrReview
      )
        lines.push(
          "Original Local PR review: " +
            JSON.stringify(source.origin.localPrReview),
        );
      lines.push(
        "Original receipt: " + value(source.receiptId),
        "Failed Turn: " + value(source.turnId),
        "Original input changed before dispatch: " +
          value(source.changedSinceAcceptance),
      );
      if (
        provenance.originalChanged === true ||
        source.userEdited ||
        source.changedSinceAcceptance
      )
        lines.push(
          "Starting input edited by: GUI user (" + LOCAL_USER_ID + ")",
        );
    }
    if (provenance.coordinationOperation)
      lines.push(
        "Coordination operation: " + value(provenance.coordinationOperation),
      );
    if (provenance.coordination)
      lines.push(
        "Coordination:",
        JSON.stringify(provenance.coordination, null, 2),
      );
    sections.push(lines.join("\n"));
  }
  if (metadata?.replyTo) {
    const { target, ...reference } = metadata.replyTo;
    const { kind, ...identity } = target;
    sections.push("# Reply To\n\n" + fields({ ...identity, ...reference }));
  }
  sections.push(
    "# " +
      providerInputHeading(provenance) +
      "\n\n" +
      (preserveWhitespace ? userMessage : userMessage.trim()),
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
  const systemPromptBody = [
    characterPromptBody,
    outputBoundaryBody,
    !isCharacterAuthoringSession ? WITHMATE_ARTIFACT_PREVIEW_INSTRUCTION : "",
    folderContextBody,
    !isCharacterAuthoringSession
      ? [
          "# WithMate Local PR",
          "",
          LOCAL_PR_AGENT_WORKFLOW,
          "Use session.pr_* tools or withmate-session pr-* commands. Missing tools or approval do not authorize a direct merge.",
        ].join("\n")
      : "",
    !isCharacterAuthoringSession
      ? "# Session Role\n\n" +
        (input.runtimeOwner?.kind === "auxiliary"
          ? (input.auxiliaryRole ?? "auxiliary")
          : (input.session.sessionRole ?? "standalone"))
      : "",
    // 指示を無効にするのは空文字列だけ。空でない本文の空白はそのまま保持する。
    input.sessionInstructions
      ? "# Session Instructions\n\n" + input.sessionInstructions
      : "",
    queuedMessageCount || unresolvedCoordinationCount
      ? [
          "# WithMate Turn Context",
          "",
          ...(queuedMessageCount
            ? [`Queued messages: ${queuedMessageCount}`]
            : []),
          ...(unresolvedCoordinationCount
            ? [
                `Unresolved Coordinations with answers: ${unresolvedCoordinationCount}`,
              ]
            : []),
          "Inspect only if needed: session.get_turn_context or withmate-session get-turn-context.",
        ].join("\n")
      : "",
  ]
    .filter((section) => section.trim().length > 0)
    .join("\n\n");
  const referencedImages = input.attachments.filter(
    (attachment) => attachment.kind === "image",
  );
  const inputSections: string[] = [];
  const userMessageText = input.userMessage.trim();
  if (
    !isCharacterAuthoringSession &&
    input.appSettings.currentDateEnabled &&
    input.currentDateTime
  ) {
    inputSections.push("# Current Date\n\n" + input.currentDateTime);
  }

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
