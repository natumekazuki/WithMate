import {
  localPrChatReadSchema,
  SESSION_LOCAL_PR_LINKS,
  SESSION_LOCAL_PR_OPEN,
  type LocalPrChatApi,
} from "../../src-shared/local-pr/local-pr-chat.js";
import {
  localPrWindowTargetSchema,
  type LocalPrWindowTarget,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type {
  IpcHandleRegistrar,
  MainIpcSessionQueryDeps,
} from "./contracts.js";
import { assertOwningSessionWindowSender } from "./shared.js";

/** Local PR の会話内リンクだけを Session Window のメインフレームに公開する。 */
export function registerSessionLocalPrHandlers(
  ipc: IpcHandleRegistrar,
  session: MainIpcSessionQueryDeps,
  read: LocalPrChatApi["readSessionLocalPrLinks"],
  open: (target: LocalPrWindowTarget) => Promise<void>,
): void {
  /** ウィンドウだけでなく、そのメインフレームと対象の所有 Session を照合する。 */
  const authorize = (
    event: Parameters<typeof assertOwningSessionWindowSender>[0],
    owner: string,
  ) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)
      throw new Error("Local PR links require the Session main frame.");
    assertOwningSessionWindowSender(event, owner, session);
  };
  ipc.handle(SESSION_LOCAL_PR_LINKS, async (event, raw) => {
    const request = localPrChatReadSchema.parse(raw);
    const sessionId = request.target.sessionId;
    const owner =
      (await session.getConversationOwnerSessionId?.(sessionId)) ?? sessionId;
    authorize(event, owner);
    const result = await read(request);
    authorize(event, owner);
    return result;
  });
  ipc.handle(SESSION_LOCAL_PR_OPEN, (event, owner: string, prId) => {
    authorize(event, owner);
    return open(localPrWindowTargetSchema.parse({ prId }));
  });
}
