import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

test("build emits the Agent Message Center client and server artifacts", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("dist/client/.vite/manifest.json", root), "utf8"),
  );
  const consoleEntry = manifest["app/components/message-center-console.tsx"];
  assert.ok(consoleEntry, "client manifest must contain the message center console");
  assert.equal(consoleEntry.isDynamicEntry, true);

  const [clientBundle, serverBundle] = await Promise.all([
    readFile(new URL(`dist/client/${consoleEntry.file}`, root), "utf8"),
    readFile(new URL("dist/server/index.js", root), "utf8"),
    access(new URL("dist/client/og.png", root)),
    access(new URL("dist/server/ssr/index.js", root)),
  ]);

  assert.match(clientBundle, /main-content/u);
  assert.match(clientBundle, /Agent Message Center/u);
  assert.match(clientBundle, /添加 Agent/u);
  assert.match(clientBundle, /事件自动化/u);
  assert.match(clientBundle, /Sessions/u);
  assert.match(clientBundle, /连接 Runner/u);
  assert.match(clientBundle, /发布事件/u);
  assert.doesNotMatch(clientBundle, /Your site is taking shape|Building your site/u);
  assert.match(serverBundle, /api\/v1\/health|vinext/iu);
});

test("keeps navigation, search and details accessible", async () => {
  const [component, css, layout] = await Promise.all([
    readFile(new URL("app/components/message-center-console.tsx", root), "utf8"),
    readFile(new URL("app/globals.css", root), "utf8"),
    readFile(new URL("app/layout.tsx", root), "utf8"),
  ]);

  assert.match(component, /href="#main-content"/u);
  assert.match(component, /id="main-content"/u);
  assert.match(component, /aria-label="主导航"/u);
  assert.match(component, /aria-live="polite"/u);
  assert.match(component, /aria-current=\{view === item\.id \? "page" : undefined\}/u);
  assert.match(component, /role="dialog"/u);
  assert.match(component, /aria-modal="true"/u);
  assert.match(css, /prefers-reduced-motion:\s*reduce/u);
  assert.match(css, /@media\s*\([^)]*max-width/iu);
  assert.match(layout, /export async function generateMetadata\(\): Promise<Metadata>/u);
  assert.match(layout, /const title = "Agent Message Center"/u);
  assert.match(layout, /await headers\(\)/u);
  assert.match(layout, /let metadataBase:\s*URL/u);
  assert.match(layout, /metadataBase = new URL\(`\$\{protocol\}:\/\/\$\{host\}`\)/u);
  assert.match(layout, /metadataBase = new URL\("http:\/\/localhost:3000"\)/u);
  assert.match(layout, /return \{\s*metadataBase,/u);
  assert.match(layout, /openGraph:\s*\{/u);
  assert.match(layout, /twitter:\s*\{/u);
  assert.match(layout, /themeColor:\s*"#2563eb"/u);
});
