import http from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { z } from "zod";
import { createMetricsServer, MetricsRegistry } from "./metrics.ts";

const defaultCheckoutUrl =
  process.env.CHECKOUT_API_URL ?? "http://checkout-api.shop-live.svc.cluster.local:8081";

const CHECKOUT_TIMEOUT_MS = 4_000;

const orderSchema = z.object({
  sku: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/u),
  quantity: z.number().int().min(1).max(10),
});

const logger = pino({ name: "storefront", level: process.env.LOG_LEVEL ?? "info" });

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 4096) throw new Error("payload_too_large");
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function checkCheckout(checkoutUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${checkoutUrl}/healthz`, {
      signal: AbortSignal.timeout(CHECKOUT_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function renderHomePage(checkoutOk: boolean, recordedAt: string): string {
  const state = checkoutOk ? "healthy" : "degraded";
  return [
    "<!doctype html>",
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Brightwave Demo Shop</title></head>',
    "<body>",
    "<h1>Brightwave Demo Shop</h1>",
    "<p>Demo storefront. Test orders only.</p>",
    `<p>Checkout status: <strong>${state}</strong> (checked ${recordedAt})</p>`,
    '<p><a href="https://github.com/orblane-demo">Browse the orblane-demo repositories</a></p>',
    "</body>",
    "</html>",
  ].join("\n");
}

function matchRoute(method: string | undefined, pathname: string): string {
  if (method === "GET" && pathname === "/") return "/";
  if (method === "GET" && pathname === "/healthz") return "/healthz";
  if (method === "GET" && pathname === "/v1/storefront/status") return "/v1/storefront/status";
  if (method === "POST" && pathname === "/orders") return "/orders";
  return "unmatched";
}

export function createStorefrontServer(
  checkoutUrl: string = defaultCheckoutUrl,
  metrics: MetricsRegistry = new MetricsRegistry("storefront"),
): http.Server {
  const target = checkoutUrl.replace(/\/+$/u, "");

  return http.createServer(async (req, res) => {
    const started = performance.now();
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const route = matchRoute(req.method, pathname);
    res.on("finish", () => {
      metrics.observe(req.method, route, res.statusCode, (performance.now() - started) / 1000);
    });

    const now = new Date().toISOString();

    if (route === "/") {
      const ok = await checkCheckout(target);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderHomePage(ok, now));
      return;
    }

    if (route === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ service: "storefront", status: "ok", recordedAt: now }));
      return;
    }

    if (route === "/v1/storefront/status") {
      const ok = await checkCheckout(target);
      res.writeHead(ok ? 200 : 502, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          service: "storefront",
          status: ok ? "ok" : "degraded",
          checkoutReachable: ok,
          recordedAt: now,
        }),
      );
      return;
    }

    if (route === "/orders") {
      let parsed: z.infer<typeof orderSchema>;
      try {
        const body = await readJsonBody(req);
        const result = orderSchema.safeParse(body);
        if (!result.success) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_order" }));
          return;
        }
        parsed = result.data;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_json" }));
        return;
      }

      try {
        const upstream = await fetch(`${target}/v1/checkout/orders`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(parsed),
          signal: AbortSignal.timeout(CHECKOUT_TIMEOUT_MS),
        });
        if (upstream.status >= 400 && upstream.status < 500) {
          logger.warn({ status: upstream.status }, "checkout rejected order as invalid");
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_order", recordedAt: now }));
          return;
        }
        if (!upstream.ok) {
          logger.warn({ status: upstream.status }, "checkout unavailable");
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "checkout_unavailable", recordedAt: now }));
          return;
        }
        const accepted = (await upstream.json()) as Record<string, unknown>;
        logger.info({ orderId: accepted.orderId, sku: parsed.sku }, "order forwarded");
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ service: "storefront", ...accepted }));
      } catch {
        logger.error("checkout request timed out or failed");
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "checkout_unreachable", recordedAt: now }));
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 8080);
  const metricsPort = Number(process.env.METRICS_PORT ?? 9080);
  const metrics = new MetricsRegistry("storefront", process.env.RELEASE);
  createStorefrontServer(defaultCheckoutUrl, metrics).listen(port, () => {
    logger.info({ port }, "storefront listening");
  });
  createMetricsServer(metrics).listen(metricsPort, () => {
    logger.info({ metricsPort }, "storefront metrics listening");
  });
}
