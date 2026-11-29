import { useMemo, useState } from "react";
import type { LocalPrWindowApi } from "../../src-shared/local-pr/local-pr-contract.js";
import { LocalPrAttachmentEditor } from "./LocalPrAttachmentEditor.js";
import {
  resolveOpenPathFeedback,
  showOpenPathFeedback,
} from "../file-explorer/open-path-result.js";
import { MessageRichText } from "../ui/markdown/MessageRichText.js";
import { ComposerIcon } from "../chat/composer/composer-icon.js";
import {
  useMarkdownImageResolver,
  type MarkdownImageApi,
} from "../ui/markdown/image-resource-loader.js";

// 共通 Markdown ローダーの型を満たし、ローカル画像の所属は Main が PR から検証する。
const imageContext = { sessionId: "" };

/** PR の説明を Markdown で描画し、添付の読み取りと外部で開く操作を PR 用の API に委ねる。 */
export function LocalPrDescription({
  api,
  text,
  revision,
  prId,
}: {
  api: LocalPrWindowApi;
  text: string;
  revision: number;
  prId?: string;
}) {
  const imageApi = useMemo<MarkdownImageApi>(
    () => ({
      /** 画像参照の情報を、PR の所有元に紐付いた API から取得する。 */
      inspectSessionImage: ({ target }) => api.inspectImage(target, prId),
      /** 検査時と同じリビジョンを指定し、必要な範囲の添付画像を読む。 */
      readSessionImageChunk: ({ target, offset, length, expectedRevision }) =>
        api.readImageChunk({ target, offset, length, expectedRevision, prId }),
    }),
    [api, prId],
  );
  const resolveImageSource = useMarkdownImageResolver(
    imageApi,
    imageContext,
    revision,
  );
  return (
    <MessageRichText
      className="local-pr-description"
      text={text}
      resolveImageSource={resolveImageSource}
      onOpenPath={(target) => {
        void resolveOpenPathFeedback(
          () => api.openAttachment(target),
          "The path could not be opened.",
        ).then(showOpenPathFeedback);
      }}
    />
  );
}

/** 同じ説明を編集欄と Markdown プレビューで切り替え、添付の取得中は切り替えを止める。 */
export function LocalPrDescriptionEditor({
  api,
  text,
  onChange,
  disabled,
  onAttachmentBusy,
}: {
  api: LocalPrWindowApi;
  text: string;
  onChange: (text: string) => void;
  disabled: boolean;
  onAttachmentBusy: (busy: boolean) => void;
}) {
  const [preview, setPreview] = useState(false);
  const [picking, setPicking] = useState(false);
  return (
    <div className="local-pr-description-editor">
      <div className="local-pr-description-toolbar">
        <span id="local-pr-description-label">Description</span>
        <div
          className="session-file-preview-segmented"
          role="group"
          aria-label="Description Mode"
        >
          <button
            type="button"
            aria-label="Write Markdown"
            title="Write Markdown"
            disabled={disabled || picking}
            aria-pressed={!preview}
            className={`local-pr-icon-control${!preview ? " is-active" : ""}`}
            onClick={() => setPreview(false)}
          >
            <ComposerIcon name="edit" />
          </button>
          <button
            type="button"
            aria-label="Preview"
            title="Preview"
            disabled={disabled || picking}
            aria-pressed={preview}
            className={`local-pr-icon-control${preview ? " is-active" : ""}`}
            onClick={() => setPreview(true)}
          >
            <ComposerIcon name="preview" />
          </button>
        </div>
      </div>
      {preview ? (
        <div aria-label="Description Preview">
          {text.trim() ? (
            <LocalPrDescription api={api} text={text} revision={0} />
          ) : (
            <p>No description.</p>
          )}
        </div>
      ) : (
        <LocalPrAttachmentEditor
          api={api}
          text={text}
          onChange={onChange}
          disabled={disabled}
          onBusyChange={(value) => {
            setPicking(value);
            onAttachmentBusy(value);
          }}
        />
      )}
    </div>
  );
}
