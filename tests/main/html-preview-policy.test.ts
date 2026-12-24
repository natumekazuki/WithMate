import assert from "node:assert/strict";
import test from "node:test";
import { assertHtmlPreviewMount } from "../../src-electron/files/html-preview-policy.js";
import { HTML_PREVIEW_MAX_BYTES } from "../../src-shared/file-explorer/session-html-preview-contract.js";

/** 有効な ID と上限ちょうどの HTML は許容し、不正な ID や UTF-8 バイト長で50 MiBを超える本文を拒否する。 */
test("HTML preview mount validates identity and UTF-8 byte length", () => {
  const source = {
    kind: "link" as const,
    request: { sessionId: "session", target: "preview.html" },
  };
  assert.doesNotThrow(() =>
    assertHtmlPreviewMount({ id: "preview-1", html: "<p>日本語</p>", source }),
  );
  assert.throws(
    () => assertHtmlPreviewMount({ id: "../other", html: "", source }),
    /invalid/,
  );
  const withinLimit = "x".repeat(HTML_PREVIEW_MAX_BYTES);
  assert.doesNotThrow(() =>
    assertHtmlPreviewMount({ id: "limit", html: withinLimit, source }),
  );
  assert.throws(
    () =>
      assertHtmlPreviewMount({ id: "limit", html: withinLimit + "x", source }),
    /50 MiB/,
  );
  assert.throws(
    () =>
      assertHtmlPreviewMount({
        id: "multibyte",
        html: "語".repeat(Math.ceil(HTML_PREVIEW_MAX_BYTES / 3)),
        source,
      }),
    /50 MiB/,
  );
});
