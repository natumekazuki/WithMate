import {
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";

import {
  calculateImageFitZoom,
  ImageZoomControls,
  useCtrlWheelZoom,
  type ImageZoom,
} from "../image-viewport.js";
import { useViewportPan } from "../viewport-pan.js";
import {
  handleMarkdownLinkContextMenu,
  isAllowedMarkdownHref,
  openMarkdownLink,
} from "./markdown-links.js";
import { MarkdownRenderContext } from "./markdown-context.js";
import type { MermaidImageError } from "./mermaid-images.js";

// MermaidDiagram の strict レンダラーが生成した SVG だけを受け付ける。
/** 図ごとの拡大・パン状態を持ち、リンク操作と個別画像のエラーを図の閲覧から分離する。 */
export function MermaidViewport({
  svg,
  onOpenPath,
  imageErrors = [],
}: {
  svg: string;
  onOpenPath?: (target: string) => void;
  imageErrors?: MermaidImageError[];
}) {
  const { linkFileContext, onLinkContextMenuResult } = useContext(
    MarkdownRenderContext,
  );
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const diagramHtml = useMemo(() => ({ __html: svg }), [svg]);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<ImageZoom>("fit");
  const [fitZoom, setFitZoom] = useState(100);
  const [linkError, setLinkError] = useState("");
  const suppressLinkClickRef = useRef(false);
  const effectiveZoom = typeof zoom === "number" ? zoom : fitZoom;
  const pan = useViewportPan(svg);
  useCtrlWheelZoom(viewportRef, fitZoom, setZoom);

  /** SVGリンクでの文書遷移を抑え、パンや補助クリックを除いた有効な外向きリンクだけを開く。 */
  const handleLinkClick = (event: MouseEvent<HTMLDivElement>) => {
    const suppressClick = suppressLinkClickRef.current;
    suppressLinkClickRef.current = false;
    const link = (event.target as Element).closest?.("a");
    if (!link || !event.currentTarget.contains(link) || event.defaultPrevented)
      return;
    // 補助ボタンでのクリックも含め、SVG のアンカーで Electron の文書を遷移させてはいけない。
    event.preventDefault();
    if (event.button !== 0 || suppressClick) return;
    const target = (
      link.getAttribute("href") ??
      link.getAttribute("xlink:href") ??
      ""
    ).trim();
    if (!target || !isAllowedMarkdownHref(target)) {
      setLinkError("This diagram link has no supported destination.");
      return;
    }
    setLinkError("");
    if (target.startsWith("#")) return;
    openMarkdownLink(
      target.startsWith("//") ? `https:${target}` : target,
      onOpenPath,
      linkFileContext,
    );
  };

  /** SVG 内のアンカーだけを通常の Markdown リンクメニューへ委ねる。 */
  const handleLinkMenu = (event: MouseEvent<HTMLDivElement>) => {
    const link = (event.target as Element).closest?.("a");
    if (!link || !event.currentTarget.contains(link)) return;
    const target = (
      link.getAttribute("href") ??
      link.getAttribute("xlink:href") ??
      ""
    ).trim();
    void handleMarkdownLinkContextMenu(
      {
        currentTarget: link,
        clientX: event.clientX,
        clientY: event.clientY,
        /** SVG のリンクメニューを開く場合だけブラウザー側のメニューを抑える。 */
        preventDefault: () => event.preventDefault(),
      },
      target.startsWith("//") ? `https:${target}` : target,
      undefined,
      linkFileContext,
    ).then((result) => {
      if (result && result.status !== "dismissed")
        onLinkContextMenuResult?.(result);
    });
  };

  useLayoutEffect(() => {
    const diagram = canvasRef.current?.querySelector("svg");
    if (!diagram) return;
    const { width, height } = diagram.viewBox.baseVal;
    setSize({ width, height });
  }, [svg]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    /** ビューポートの現在寸法からFitの倍率を求め、手動倍率の選択は変更しない。 */
    const updateFit = () =>
      setFitZoom(
        calculateImageFitZoom(
          viewport.clientWidth,
          viewport.clientHeight,
          size.width,
          size.height,
        ),
      );
    updateFit();
    const observer = new ResizeObserver(updateFit);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [size]);

  useLayoutEffect(() => {
    if (zoom !== "fit" || !viewportRef.current) return;
    viewportRef.current.scrollLeft = 0;
    viewportRef.current.scrollTop = 0;
  }, [zoom, fitZoom]);

  return (
    <div className="message-mermaid">
      <ImageZoomControls
        controller={{ zoom, setZoom, effectiveZoom }}
        target="diagram"
        fitAriaLabel="Fit diagram to preview"
        className="message-mermaid-controls"
      />
      <div
        ref={viewportRef}
        className={`message-mermaid-viewport${pan.isPanning ? " is-panning" : ""}`}
        onPointerDown={(event) => {
          pan.startPan(event);
          suppressLinkClickRef.current = event.defaultPrevented;
        }}
        onPointerMove={pan.movePan}
        onPointerUp={pan.stopPan}
        onPointerCancel={pan.stopPan}
        onLostPointerCapture={pan.handlePanCaptureLoss}
        onClick={handleLinkClick}
        onAuxClick={handleLinkClick}
        onContextMenu={handleLinkMenu}
        title="Ctrl + left-drag to pan"
        role="region"
        aria-label="Mermaid diagram"
        tabIndex={0}
        style={{ height: size.height || undefined }}
      >
        <div
          ref={canvasRef}
          className="message-mermaid-canvas"
          style={
            size.width > 0
              ? {
                  width: (size.width * effectiveZoom) / 100,
                  height: (size.height * effectiveZoom) / 100,
                }
              : undefined
          }
          dangerouslySetInnerHTML={diagramHtml}
        />
      </div>
      {linkError ? (
        <p className="message-mermaid-error" role="alert">
          {linkError}
        </p>
      ) : null}
      {imageErrors.length ? (
        <ul
          className="message-mermaid-error message-mermaid-image-errors"
          role="alert"
        >
          {imageErrors.map((error) => (
            <li key={error.nodeId}>
              <strong>{error.nodeId}</strong>: {error.target} — {error.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
