import type { APIContext } from "astro";
import { env as cfEnv } from "cloudflare:workers";

export const prerender = false;

type KV = {
  put: (k: string, v: string, o?: { expirationTtl?: number; metadata?: Record<string, string> }) => Promise<void>;
};

function clean(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return Array.from(Array.from(value).filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127).join("").trim()).slice(0, max).join("");
}

const recent = new Map<string, { count: number; until: number }>();

function limited(ip: string): boolean {
  const now = Date.now();
  if (recent.size > 1000) {
    for (const [key, value] of recent) if (value.until <= now) recent.delete(key);
    if (recent.size > 5000) recent.clear();
  }
  const current = recent.get(ip);
  if (!current || current.until <= now) {
    recent.set(ip, { count: 1, until: now + 60_000 });
    return false;
  }
  current.count += 1;
  return current.count > 60;
}

export async function POST({ request }: APIContext) {
  const store = (cfEnv as any).SESSION as KV | undefined;
  if (!store) return new Response(JSON.stringify({ ok: false, error: "storage unavailable" }), { status: 503 });

  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response(null, { status: 403 });

  const ua = request.headers.get("user-agent") || "";
  if (/bot|crawler|spider|headless/i.test(ua)) return new Response(null, { status: 204 });

  if (limited(request.headers.get("cf-connecting-ip") || "unknown")) {
    return new Response(null, { status: 429 });
  }

  let body: Record<string, unknown>;
  try {
    const text = await request.text();
    if (text.length > 4096) return new Response(null, { status: 413 });
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Response(null, { status: 400 });
    body = parsed as Record<string, unknown>;
  } catch {
    return new Response(JSON.stringify({ ok: false }), { status: 400 });
  }

  const path = clean(body.path, 80) || "/";
  if (!path.startsWith("/")) return new Response(JSON.stringify({ ok: false }), { status: 400 });
  if (path.startsWith("/stats-")) return new Response(null, { status: 204 });

  let referrer = "";
  try {
    if (typeof body.referrer === "string" && body.referrer) referrer = clean(new URL(body.referrer).hostname, 60);
  } catch {}

  const hit = {
    at: new Date().toISOString(),
    path,
    referrer,
    campaign: clean(body.campaign, 40),
    source: clean(body.source, 30),
    medium: clean(body.medium, 20),
  };
  // Keep metadata within Cloudflare KV's 1024-byte limit.
  for (const field of ["path", "referrer", "campaign", "source", "medium"] as const) {
    while (new TextEncoder().encode(JSON.stringify(hit)).length > 1000 && hit[field].length > 0) {
      hit[field] = Array.from(hit[field]).slice(0, -1).join("");
    }
  }

  const key = "analytics:hit:" + hit.at + ":" + crypto.randomUUID();
  try {
    await store.put(key, JSON.stringify(hit), { expirationTtl: 60 * 60 * 24 * 180, metadata: hit });
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "storage unavailable" }), { status: 503 });
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "cache-control": "no-store" } });
}
