import type { CoordinationResult } from "../../src-shared/coordination/coordination-contract.js";
import { coordinationLinkTitle } from "../../src-shared/coordination/coordination-markdown-link.js";
import {
  getSessionIncarnationId,
  type SessionSummary,
} from "../../src-shared/session/session-state.js";
import type { CoordinationOpenLinkTarget } from "../../src-shared/window/withmate-open-link.js";
import { isCoordinationDeletedError } from "./coordination-errors.js";

/** 現存する保存レコードを表示できる Main Window と、共有に使う相談名。 */
export type CoordinationLinkDestination = {
  mainId: string;
  mainIncarnationId: string;
  title: string;
};

/** GUI の参照経路と準備済み Main だけを使う。Agent の取得は回答を受領し得る。 */
export async function resolveCoordinationLink(
  target: CoordinationOpenLinkTarget,
  readDetail: (id: string) => Promise<CoordinationResult>,
  readMain: (id: string) => Promise<SessionSummary | null>,
): Promise<CoordinationLinkDestination | string> {
  const result = await readDetail(target.id).catch((error: unknown) => {
    if (isCoordinationDeletedError(error)) return null;
    throw error;
  });
  if (!result || !("record" in result))
    return "The linked Consultation was deleted or could not be found.";
  const { record, initiatorTarget } = result;
  const { initiator } = target;
  if (
    record.id !== target.id ||
    !initiatorTarget ||
    initiatorTarget.kind !== initiator.kind ||
    initiatorTarget.sessionId !== initiator.sessionId ||
    initiatorTarget.incarnationId !== initiator.incarnationId
  )
    return "The linked Consultation does not match its saved owner.";
  const [mainId, mainIncarnationId] =
    initiatorTarget.kind === "main"
      ? [initiatorTarget.sessionId, initiatorTarget.incarnationId]
      : [initiatorTarget.mainSessionId, initiatorTarget.mainIncarnationId];
  const main = await readMain(mainId);
  if (
    !main ||
    main.sessionKind !== "default" ||
    getSessionIncarnationId(main) !== mainIncarnationId ||
    (main.rootSessionId ?? main.id) !== record.crewRootSessionId
  )
    return "The linked Consultation's owning Session has changed or is unavailable.";
  return { mainId, mainIncarnationId, title: coordinationLinkTitle(record) };
}
