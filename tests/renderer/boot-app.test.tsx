import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import BootApp from "../../src/app/BootApp.js";

/** 起動画面は処理中の領域を示し、単一の status で可視の起動文言と支援技術向けの処理名を伝える。 */
test("BootApp は起動中の領域と処理名を支援技術へ伝える", () => {
  const html = renderToStaticMarkup(React.createElement(BootApp));

  assert.match(html, /<section[^>]*aria-busy="true"/);
  assert.match(
    html,
    /role="status" aria-atomic="true">.*?Starting WithMate.*?<span class="sr-only">Preparing Startup<\/span>/,
  );
  assert.equal((html.match(/role="status"/g) ?? []).length, 1);
});
