import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { createMetricsServer, MetricsRegistry } from "./metrics.ts";
import { createStorefrontServer } from "./server.ts";

test("storefront serves HTML /, /healthz, /v1/storefront/status, POST /orders, and private /metrics", async () => {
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

  const metrics = new MetricsRegistry("storefront", "sha-test123");
  const storefront = createStorefrontServer(`http://127.0.0.1:${cAddr.port}`, metrics);
  const metricsServer = createMetricsServer(metrics);
  storefront.listen(0, "127.0.0.1");
  metricsServer.listen(0, "127.0.0.1");
  await Promise.all([once(storefront, "listening"), once(metricsServer, "listening")]);
  const sAddr = storefront.address();
  const mAddr = metricsServer.address();
  assert.ok(sAddr && typeof sAddr !== "string");
  assert.ok(mAddr && typeof mAddr !== "string");
  const base = `http://127.0.0.1:${sAddr.port}`;
  const metricsBase = `http://127.0.0.1:${mAddr.port}`;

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

    // Main app port must not expose /metrics, and raw paths must never leak into labels.
    const appMetrics = await fetch(`${base}/metrics`);
    assert.equal(appMetrics.status, 404);
    const unknown = await fetch(`${base}/customers/cust-42/ord-test-1`);
    assert.equal(unknown.status, 404);

    const scrape = await fetch(`${metricsBase}/metrics`);
    assert.equal(scrape.status, 200);
    assert.match(scrape.headers.get("content-type") ?? "", /text\/plain/u);
    const body = await scrape.text();
    assert.match(body, /shop_build_info\{service="storefront",release="sha-test123"\} 1/u);
    assert.match(
      body,
      /shop_http_requests_total\{service="storefront",method="POST",route="\/orders",status_class="2xx"\} 1/u,
    );
    assert.match(
      body,
      /shop_http_requests_total\{service="storefront",method="POST",route="\/orders",status_class="4xx"\} 2/u,
    );
    assert.match(
      body,
      /shop_http_requests_total\{service="storefront",method="GET",route="unmatched",status_class="4xx"\} 2/u,
    );
    assert.match(
      body,
      /shop_http_request_duration_seconds_bucket\{service="storefront",route="\/orders",le="\+Inf"\} 3/u,
    );
    assert.match(body, /shop_http_request_duration_seconds_sum\{service="storefront",route="\/orders"\}/u);
    assert.match(body, /shop_http_request_duration_seconds_count\{service="storefront",route="\/orders"\} 3/u);
    assert.doesNotMatch(body, /cust-42|ord-test-1|demo-widget-1/u);
  } finally {
    metricsServer.close();
    storefront.close();
    fakeCheckout.close();
  }
});

test("an address that is no valid URL gets 404 and the server keeps answering", async () => {
  for (const server of [createStorefrontServer(), createMetricsServer(new MetricsRegistry("storefront"))]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const status = await new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port, path: "//" }, (res) => {
          res.resume();
          resolve(res.statusCode);
        }).on("error", reject);
      });
      assert.equal(status, 404);
    }
    server.close();
  }
});
