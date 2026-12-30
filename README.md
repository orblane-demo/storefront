# storefront

Web entry point for the Brightwave demo shop.
Serves a status page on `GET /`, liveness on `GET /healthz`, and accepts test orders on `POST /orders`, validating each request with `zod` and forwarding it to `checkout-api` with a 4-second timeout.

## Run locally

Start `notifications-api` (port 8082) and `checkout-api` (port 8081) first, then start `storefront`:

```bash
npm ci --ignore-scripts
CHECKOUT_API_URL=http://127.0.0.1:8081 npm start
```

## Example

```bash
curl -sS -X POST http://127.0.0.1:8080/orders \
  -H 'content-type: application/json' \
  -d '{"sku":"demo-widget-1","quantity":2}'
```

## Metrics

Prometheus text metrics are served on a separate private port (`METRICS_PORT`, default `9080`) at `GET /metrics`.
It exports `shop_http_requests_total` (by fixed route pattern and status class), `shop_http_request_duration_seconds` histogram buckets, and `shop_build_info` (using `RELEASE`, default `dev`), with no raw paths or order identifiers.
