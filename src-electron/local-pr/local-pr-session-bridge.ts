import type { Session } from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";

/** 保存先の正確な世代を確認してから、読み取り専用の Window 移動だけを実行する。 */
export async function openLocalPrDiscussionWindow(
  target: SessionTarget,
  readCurrentTarget: (target: SessionTarget) => Promise<Session | null>,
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
