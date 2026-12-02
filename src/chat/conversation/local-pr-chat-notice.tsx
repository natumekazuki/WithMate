import { useState } from "react";
import type { LocalPrChatLink } from "../../../src-shared/local-pr/local-pr-chat.js";
import { getWithMateApi } from "../../app/renderer-withmate-api.js";
import { LocalPrIcon } from "../../local-pr/LocalPrIcon.js";
import { ErrorDetailsButton } from "../../ui/error-details.js";
import { ComposerIcon } from "../composer/composer-icon.js";

const actions = {
  created: "Created",
  resubmitted: "Resubmitted",
  description_updated: "Description Updated",
  commented: "Commented",
  replied: "Replied",
  merged: "Merged",
  closed: "Closed",
};

/** PR のタイトルだけを表示し、確定した操作を形の異なるアイコンと読み上げ名で伝える。 */
export function LocalPrChatNotice({
  link,
  ownerSessionId,
}: {
  link: LocalPrChatLink;
  ownerSessionId: string;
}) {
  const [failure, setFailure] = useState("");
  const api = getWithMateApi();
  const label = `Open Pull Request: ${link.title} (${actions[link.action]})`;
  return (
    <div className="coordination-notice">
      <button
        type="button"
        className="related-session-route coordination-notice-link local-pr-chat-link"
        data-action={link.action}
        aria-label={label}
        title={link.title}
        onClick={() => {
          setFailure("");
          void api
            ?.openSessionLocalPr(ownerSessionId, link.prId)
            .catch((error) =>
              setFailure(
                error instanceof Error ? error.message : String(error),
              ),
            );
        }}
      >
        {link.action === "description_updated" ? (
          <ComposerIcon name="edit" />
        ) : link.action === "created" ||
          link.action === "commented" ||
          link.action === "replied" ? (
          <LocalPrIcon
            name={
              link.action === "created"
                ? "add"
                : link.action === "commented"
                  ? "comment"
                  : "reply"
            }
          />
        ) : (
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path
              d={
                link.action === "closed"
                  ? "M6 6l12 12M18 6 6 18"
                  : link.action === "merged"
                    ? "m5 12 4 4L19 6"
                    : "M19 11a7 7 0 1 0-2 6m2-11v5h-5"
              }
            />
          </svg>
        )}
        <span className="related-session-title">{link.title}</span>
        <span aria-hidden="true">›</span>
      </button>
      {failure ? (
        <ErrorDetailsButton
          message={failure}
          label="Could Not Open Pull Request"
        />
      ) : null}
    </div>
  );
}
