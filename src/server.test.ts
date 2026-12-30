import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { createStorefrontServer } from "./server.ts";

test("storefront serves HTML /, /healthz, /v1/storefront/status, and POST /orders", async () => {
  const received: unknown[] = [];
  const fakeCheckout = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ service: "checkout-api", status: "ok" }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/checkout/orders") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { sku: string };
      if (payload.sku === "reject-400") {
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_order" }));
        return;
      }
      received.push(payload);
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ orderId: "ord-test-1", recordedAt: new Date().toISOString() }));
      return;
    }
    res.writeHead(404).end();
  });
  fakeCheckout.listen(0, "127.0.0.1");
  await once(fakeCheckout, "listening");
  const cAddr = fakeCheckout.address();
  assert.ok(cAddr && typeof cAddr !== "string");

  const storefront = createStorefrontServer(`http://127.0.0.1:${cAddr.port}`);
  storefront.listen(0, "127.0.0.1");
  await once(storefront, "listening");
  const sAddr = storefront.address();
  assert.ok(sAddr && typeof sAddr !== "string");
  const base = `http://127.0.0.1:${sAddr.port}`;

  try {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /Demo storefront\. Test orders only\./u);
    assert.match(html, /https:\/\/github\.com\/orblane-demo/u);

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as { status: string }).status, "ok");

    const status = await fetch(`${base}/v1/storefront/status`);
    assert.equal(status.status, 200);
    assert.equal(((await status.json()) as { checkoutReachable: boolean }).checkoutReachable, true);

    const bad = await fetch(`${base}/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "bad sku!", quantity: 1 }),
    });
    assert.equal(bad.status, 400);

    const downstream4xx = await fetch(`${base}/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "reject-400", quantity: 1 }),
    });
    assert.equal(downstream4xx.status, 400);

    const ok = await fetch(`${base}/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sku: "demo-widget-1", quantity: 2 }),
    });
    assert.equal(ok.status, 202);
    assert.equal(((await ok.json()) as { orderId: string }).orderId, "ord-test-1");
    assert.deepEqual(received, [{ sku: "demo-widget-1", quantity: 2 }]);
  } finally {
    storefront.close();
    fakeCheckout.close();
  }
});
