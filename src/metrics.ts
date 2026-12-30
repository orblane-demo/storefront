import http from "node:http";

export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] as const;

const RELEASE_RE = /^[A-Za-z0-9._-]{1,64}$/u;
const KNOWN_METHODS = new Set(["GET", "POST"]);

export function normalizeRelease(raw: string | undefined): string {
  return raw && RELEASE_RE.test(raw) ? raw : "dev";
}

export function normalizeMethod(raw: string | undefined): string {
  return raw && KNOWN_METHODS.has(raw) ? raw : "OTHER";
}

export function statusClass(statusCode: number): string {
  if (statusCode >= 200 && statusCode < 300) return "2xx";
  if (statusCode >= 300 && statusCode < 400) return "3xx";
  if (statusCode >= 400 && statusCode < 500) return "4xx";
  if (statusCode >= 500 && statusCode < 600) return "5xx";
  return "other";
}

interface HistogramEntry {
  counts: number[];
  sum: number;
  count: number;
}

export class MetricsRegistry {
  readonly service: string;
  readonly release: string;
  private readonly requests = new Map<string, { method: string; route: string; statusClass: string; value: number }>();
  private readonly durations = new Map<string, HistogramEntry>();

  constructor(service: string, release: string = process.env.RELEASE ?? "dev") {
    this.service = service;
    this.release = normalizeRelease(release);
  }

  observe(method: string | undefined, route: string, statusCode: number, durationSeconds: number): void {
    const m = normalizeMethod(method);
    const sc = statusClass(statusCode);
    const reqKey = `${m}|${route}|${sc}`;
    const existing = this.requests.get(reqKey);
    if (existing) {
      existing.value += 1;
    } else {
      this.requests.set(reqKey, { method: m, route, statusClass: sc, value: 1 });
    }

    let hist = this.durations.get(route);
    if (!hist) {
      hist = { counts: DURATION_BUCKETS.map(() => 0), sum: 0, count: 0 };
      this.durations.set(route, hist);
    }
    const clamped = durationSeconds >= 0 && Number.isFinite(durationSeconds) ? durationSeconds : 0;
    for (let i = 0; i < DURATION_BUCKETS.length; i += 1) {
      if (clamped <= DURATION_BUCKETS[i]) {
        hist.counts[i] += 1;
      }
    }
    hist.sum += clamped;
    hist.count += 1;
  }

  render(): string {
    const lines: string[] = [
      "# HELP shop_build_info Build and release metadata for this service.",
      "# TYPE shop_build_info gauge",
      `shop_build_info{service="${this.service}",release="${this.release}"} 1`,
      "# HELP shop_http_requests_total Total HTTP requests by route pattern and status class.",
      "# TYPE shop_http_requests_total counter",
    ];

    for (const key of [...this.requests.keys()].sort()) {
      const entry = this.requests.get(key)!;
      lines.push(
        `shop_http_requests_total{service="${this.service}",method="${entry.method}",route="${entry.route}",status_class="${entry.statusClass}"} ${entry.value}`,
      );
    }

    lines.push(
      "# HELP shop_http_request_duration_seconds HTTP request latency in seconds.",
      "# TYPE shop_http_request_duration_seconds histogram",
    );

    for (const route of [...this.durations.keys()].sort()) {
      const hist = this.durations.get(route)!;
      for (let i = 0; i < DURATION_BUCKETS.length; i += 1) {
        lines.push(
          `shop_http_request_duration_seconds_bucket{service="${this.service}",route="${route}",le="${DURATION_BUCKETS[i]}"} ${hist.counts[i]}`,
        );
      }
      lines.push(
        `shop_http_request_duration_seconds_bucket{service="${this.service}",route="${route}",le="+Inf"} ${hist.count}`,
      );
      lines.push(
        `shop_http_request_duration_seconds_sum{service="${this.service}",route="${route}"} ${hist.sum.toFixed(6)}`,
      );
      lines.push(
        `shop_http_request_duration_seconds_count{service="${this.service}",route="${route}"} ${hist.count}`,
      );
    }

    return `${lines.join("\n")}\n`;
  }
}

/** The path without its query. A URL parser throws on an address such as `//`. */
export function pathOf(url: string | undefined): string {
  return (url ?? "/").split("?", 1)[0];
}

export function createMetricsServer(registry: MetricsRegistry): http.Server {
  return http.createServer((req, res) => {
    const pathname = pathOf(req.url);
    if (req.method === "GET" && pathname === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(registry.render());
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });
}
