import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import test from "node:test";
import { startEditor } from "../scripts/editor-server.mjs";

async function findFreePort() {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("一時ポートを取得できませんでした");
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

test("serves the built editor safely without replacing the current page", async () => {
  const port = await findFreePort();
  const server = startEditor("fixture-travel", port);
  await once(server, "listening");
  const origin = `http://127.0.0.1:${port}`;

  try {
    const currentPage = await fetch(`${origin}/`);
    assert.equal(currentPage.status, 200);
    assert.match(await currentPage.text(), /window\.EDITOR_TOKEN = "[0-9a-f]{48}"/);

    const page = await fetch(`${origin}/editor-next/`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html; charset=utf-8/);
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.match(html, /新しい編集画面/);
    const bootstrap = html.match(/window\.EDITOR_SESSION = Object\.freeze\((\{[^\n]+\})\)/);
    assert.ok(bootstrap, "the editor session is bootstrapped in the HTML document");
    const session = JSON.parse(bootstrap[1]);
    assert.equal(session.projectId, "fixture-travel");
    assert.equal(session.origin, origin);
    assert.match(session.token, /^[0-9a-f]{48}$/);
    assert.equal(new URL(page.url).searchParams.has("token"), false);

    const scriptPath = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];
    assert.ok(scriptPath?.startsWith("/editor-next/assets/"), "Vite bundles stay under /editor-next/assets/");
    const script = await fetch(new URL(scriptPath, origin));
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type"), /javascript/);
    assert.doesNotMatch(await script.text(), new RegExp(session.token));

    const traversal = await fetch(`${origin}/editor-next/%2e%2e%2f%2e%2e%2fpackage.json`);
    assert.equal(traversal.status, 404);
    assert.doesNotMatch(await traversal.text(), /"name": "ai-video-studio"/);

    const unknownFile = await fetch(`${origin}/editor-next/not-found.js`);
    assert.equal(unknownFile.status, 404);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
