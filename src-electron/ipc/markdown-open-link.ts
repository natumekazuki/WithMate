import {
  WITHMATE_OPEN_LINK_CHANNEL,
  isWithMateCoordinationLink,
  isWithMateScheduleLink,
  isWithMateSessionLink,
  parseWithMateOpenLink,
  type CoordinationOpenLinkTarget,
  type ScheduleOpenLinkTarget,
  type SessionOpenLinkTarget,
  type WithMateOpenLinkResult,
} from "../../src-shared/window/withmate-open-link.js";
import {
  localPrWindowTargetSchema,
  type LocalPrWindowTarget,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { assertNotHtmlPreviewSender } from "../files/html-preview-isolation.js";
import type { IpcMainInvokeEvent } from "electron";
import type { IpcHandleRegistrar } from "./contracts.js";

/** Markdownから可能な操作を、認可済みの表示ルートだけに限定する。 */
export function registerMarkdownOpenLinkHandler(
  ipc: IpcHandleRegistrar,
  authorize: (event: IpcMainInvokeEvent) => void | Promise<void>,
  openLocalPr: (
    target: LocalPrWindowTarget,
    assertCurrent: () => void | Promise<void>,
  ) => Promise<WithMateOpenLinkResult>,
  openSession: (
    target: SessionOpenLinkTarget,
    assertCurrent: () => void | Promise<void>,
  ) => Promise<WithMateOpenLinkResult>,
  openCoordination: (
    target: CoordinationOpenLinkTarget,
    assertCurrent: () => void | Promise<void>,
  ) => Promise<WithMateOpenLinkResult>,
  openSchedule: (
    target: ScheduleOpenLinkTarget,
    assertCurrent: () => void | Promise<void>,
  ) => Promise<WithMateOpenLinkResult>,
): void {
  ipc.handle(WITHMATE_OPEN_LINK_CHANNEL, async (event, value: unknown) => {
    assertNotHtmlPreviewSender(event);
    const frame = event.senderFrame;
    const url = frame?.url;
    /** 保存先の照会中に、元の文書が閉じたり切り替わったりした要求を失効させる。 */
    const assertCurrent = () => {
      if (!frame || frame !== event.sender.mainFrame || frame.url !== url)
        throw new Error("WithMate links require the current app document.");
      return authorize(event);
    };
    await assertCurrent();
    const target =
      typeof value === "string" ? parseWithMateOpenLink(value) : null;
    if (!target)
      return {
        status: "failed",
        message:
          typeof value === "string" && isWithMateSessionLink(value)
            ? "This Session link is invalid."
            : typeof value === "string" && isWithMateCoordinationLink(value)
              ? "This Consultation link is invalid."
              : typeof value === "string" && isWithMateScheduleLink(value)
                ? "This Schedule link is invalid."
                : "This WithMate link is not supported.",
      };
    switch (target.kind) {
      case "local-pr": {
        const parsed = localPrWindowTargetSchema.safeParse({
          prId: target.prId,
        });
        if (!parsed.success)
          return {
            status: "failed",
            message: "This Pull Request link is invalid.",
          };
        return openLocalPr(parsed.data, assertCurrent);
      }
      case "session":
        return openSession(target, assertCurrent);
      case "coordination":
        return openCoordination(target, assertCurrent);
      case "schedule":
        return openSchedule(target, assertCurrent);
    }
  });
}
