import type { AuxiliarySession } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { LocalPrParticipant } from "../../src-shared/local-pr/local-pr-contract.js";
import {
  getSessionIncarnationId,
  type SessionSummary,
} from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";

/** 対象のメタデータだけを読み、置換された Session や別の親の会話をリンクしない。 */
export async function readLocalPrParticipant(
  target: SessionTarget,
  readMain: (id: string) => Promise<SessionSummary | null>,
  readAuxiliary: (id: string) => Promise<AuxiliarySession | null>,
): Promise<LocalPrParticipant | null> {
  const main = await readMain(
    target.kind === "main" ? target.sessionId : target.mainSessionId,
  );
  const mainIncarnation =
    target.kind === "main" ? target.incarnationId : target.mainIncarnationId;
  if (
    !main ||
    main.sessionKind !== "default" ||
    getSessionIncarnationId(main) !== mainIncarnation
  )
    return null;

  const title = main.taskTitle.trim() || "Untitled";
  if (target.kind === "main")
    return { title, name: main.character, iconPath: main.characterIconPath };
  if (main.accessMode !== "active") return null;
  const auxiliary = await readAuxiliary(target.sessionId);
  if (
    !auxiliary ||
    auxiliary.parentSessionId !== main.id ||
    auxiliary.createdAt !== target.incarnationId
  )
    return null;
  return {
    title: `${title} / ${auxiliary.title.trim() || "Untitled"}`,
    name: auxiliary.characterRuntimeSnapshot?.name ?? main.character,
    iconPath:
      auxiliary.characterIconPath ??
      auxiliary.characterRuntimeSnapshot?.iconFilePath ??
      main.characterIconPath,
  };
}

/** 保存先の正確な世代を確認してから、読み取り専用の Window 移動だけを実行する。 */
export async function openLocalPrDiscussionWindow(
  target: SessionTarget,
  readCurrentTarget: (
    target: SessionTarget,
  ) => Promise<LocalPrParticipant | null>,
  openWindow: (
    mainSessionId: string,
    auxiliarySessionId?: string,
  ) => Promise<unknown>,
  assertCurrent: () => void | Promise<void>,
): Promise<void> {
  if (!(await readCurrentTarget(target)))
    throw new Error("The recorded Session is no longer available.");
  await assertCurrent();
  if (target.kind === "main") await openWindow(target.sessionId);
  else await openWindow(target.mainSessionId, target.sessionId);
}
