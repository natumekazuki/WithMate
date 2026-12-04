import { useCallback, useMemo, useState } from "react";
import type { LocalPrWindowApi } from "../../src-shared/local-pr/local-pr-contract.js";
import { LocalPrAttachmentEditor } from "./LocalPrAttachmentEditor.js";
import {
  resolveOpenPathFeedback,
  showOpenPathFeedback,
} from "../file-explorer/open-path-result.js";
import { MessageRichText } from "../ui/markdown/MessageRichText.js";
import { ComposerIcon } from "../chat/composer/composer-icon.js";
import { findLocalPrCommentImages } from "../../src-shared/local-pr/local-pr-comment-images.js";
import {
  useMarkdownImageResolver,
  type MarkdownImageApi,
} from "../ui/markdown/image-resource-loader.js";

// 共通 Markdown ローダーの型を満たし、ローカル画像の所属は Main が PR から検証する。
const imageContext = { sessionId: "" };

/** 表示中の説明またはコメントに紐付けた画像リーダーを作る。 */
function useLocalPrImageResolver(
  api: LocalPrWindowApi,
  revision: string | number,
  prId?: string,
  commentId?: string,
  draft = false,
) {
  const imageApi = useMemo<MarkdownImageApi>(
    () => ({
      /** 画像参照の情報を、PR の所有元に紐付いた API から取得する。 */
      inspectSessionImage: ({ target }) =>
        draft
          ? api.inspectImage(target, prId).catch(() => api.inspectImage(target))
          : api.inspectImage(target, prId, commentId),
      /** 検査時と同じリビジョンを指定し、必要な範囲の添付画像を読む。 */
      readSessionImageChunk: ({ target, offset, length, expectedRevision }) => {
        const request = {
          target,
          offset,
          length,
          expectedRevision,
          prId,
          commentId,
        };
        return draft
          ? api
              .readImageChunk(request)
              .catch(() => api.readImageChunk({ ...request, prId: undefined }))
          : api.readImageChunk(request);
      },
    }),
    [api, prId, commentId, draft],
  );
  return useMarkdownImageResolver(imageApi, imageContext, revision);
}

/** PR の説明を Markdown で描画し、添付の読み取りと外部で開く操作を PR 用の API に委ねる。 */
export function LocalPrDescription({
  api,
  text,
  revision,
  prId,
  draft,
}: {
  api: LocalPrWindowApi;
  text: string;
  revision: string | number;
  prId?: string;
  draft?: boolean;
}) {
  const resolveImageSource = useLocalPrImageResolver(
    api,
    revision,
    prId,
    undefined,
    draft,
  );
  /** 添付リンクは共通のパス操作の結果として表示する。 */
  const openAttachment = useCallback(
    (target: string) => {
      void resolveOpenPathFeedback(
        () => api.openAttachment(target),
        "The path could not be opened.",
      ).then(showOpenPathFeedback);
    },
    [api],
  );
  return (
    <MessageRichText
      className="local-pr-description"
      text={text}
      resolveImageSource={resolveImageSource}
      onOpenPath={openAttachment}
    />
  );
}

/** 公開コメントのローカル画像だけを展開し、それ以外の文章やコードは原文のまま表示する。 */
export function LocalPrCommentBody({
  api,
  text,
  revision,
  prId,
  commentId,
}: {
  api: LocalPrWindowApi;
  text: string;
  revision: number;
  prId: string;
  commentId: string;
}) {
  const resolveImageSource = useLocalPrImageResolver(
    api,
    revision,
    prId,
    commentId,
  );
  const images = useMemo(() => findLocalPrCommentImages(text, true), [text]);
  if (!images.length) return <p>{text}</p>;
  return (
    <div>
      {images.map(({ start, end }, index) => (
        <div key={start}>
          <p>{text.slice(images[index - 1]?.end ?? 0, start)}</p>
          <MessageRichText
            className="local-pr-description"
            text={text.slice(start, end)}
            resolveImageSource={resolveImageSource}
          />
        </div>
      ))}
      <p>{text.slice(images.at(-1)?.end)}</p>
    </div>
  );
}

/** 同じ説明を編集欄と Markdown プレビューで切り替え、添付の取得中は切り替えを止める。 */
export function LocalPrDescriptionEditor({
  api,
  prId,
  text,
  onChange,
  disabled,
  onAttachmentBusy,
}: {
  api: LocalPrWindowApi;
  prId?: string;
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
            <LocalPrDescription
              api={api}
              text={text}
              revision={0}
              prId={prId}
              draft={!!prId}
            />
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
