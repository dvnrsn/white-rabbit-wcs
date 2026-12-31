import type { APIContext } from "astro";
import { env as cfEnv } from "cloudflare:workers";
import { sendEmail } from "../../lib/email";

export const prerender = false;

type KV = {
  put: (k: string, v: string, o?: { expirationTtl?: number; metadata?: { email: string; name: string; at: string } }) => Promise<void>;
  get: (k: string) => Promise<string | null>;
};

function wantsJson(request: Request): boolean {
  const accept = request.headers.get("accept") || "";
  const type = request.headers.get("content-type") || "";
  return accept.includes("application/json") || type.includes("application/json");
}

function reply(request: Request, status: number, payload: Record<string, unknown>, redirect: string) {
  if (!wantsJson(request)) {
    return Response.redirect(new URL(redirect, request.url), 303);
  }
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function validEmail(email: string): boolean {
  if (email.length > 120) return false;
  const parts = email.split("@");
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  if (!local || local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (!/^[a-z0-9._+-]+$/i.test(local)) return false;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain)) return false;
  return true;
}

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const memory = new Map<string, { count: number; until: number }>();

export async function POST(context: APIContext) {
  const { request } = context;
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) {
    return reply(request, 403, { ok: false, error: "Invalid request origin." }, "/join/?error=1");
  }

  let name = "";
  let email = "";
  try {
    const text = await request.text();
    if (text.length > 4096) {
      return reply(request, 413, { ok: false, error: "Request is too large." }, "/join/?error=1");
    }
    const type = request.headers.get("content-type") || "";
    let fields: Record<string, unknown>;
    if (type.includes("application/json")) {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid body");
      fields = parsed as Record<string, unknown>;
    } else if (type.includes("multipart/form-data") || type.includes("application/x-www-form-urlencoded")) {
      const form = await new Response(text, { headers: { "content-type": type } }).formData();
      const parsed = new Map<string, unknown>();
      form.forEach((value, key) => { parsed.set(key, value); });
      fields = {
        name: parsed.get("name"),
        email: parsed.get("email"),
        website: parsed.get("website"),
      };
      if (fields.name === undefined) delete fields.name;
      if (fields.website === undefined) delete fields.website;
    } else {
      throw new Error("Unsupported body");
    }

    if (fields.website !== undefined && fields.website !== "") {
      return reply(request, 200, { ok: true }, "/join/?joined=1");
    }
    if (typeof fields.email !== "string" || (fields.name !== undefined && typeof fields.name !== "string")) {
      return reply(request, 400, { ok: false, error: "Please enter a valid email." }, "/join/?error=1");
    }
    name = (typeof fields.name === "string" ? fields.name : "").split("").filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127).join("").trim().slice(0, 80);
    email = fields.email.trim().toLowerCase();
  } catch {
    return reply(request, 400, { ok: false, error: "Invalid request" }, "/join/?error=1");
  }

  if (!validEmail(email)) {
    return reply(request, 400, { ok: false, error: "Please enter a valid email." }, "/join/?error=1");
  }

  const store = (cfEnv as any).SESSION as KV | undefined;
  if (!store) {
    return reply(request, 503, { ok: false, error: "Signups are temporarily unavailable. Please try again later." }, "/join/?error=1");
  }

  try {
    const ip = request.headers.get("cf-connecting-ip") || context.clientAddress || "unknown";
    const now = Date.now();
    const hour = Math.floor(now / 3_600_000);
    const day = new Date(now).toISOString().slice(0, 10);
    const ipKey = "list:rate:" + await hash(day + ":" + hour + ":" + ip);

    for (const [k, v] of memory) if (v.until <= now) memory.delete(k);
    const local = memory.get(ipKey);
    if ((local?.count || 0) >= 5) {
      return reply(request, 429, { ok: false, error: "Too many signup attempts. Please try again later." }, "/join/?error=limit");
    }

    const stored = Number(await store.get(ipKey)) || 0;
    if (stored >= 5) {
      return reply(request, 429, { ok: false, error: "Too many signup attempts. Please try again later." }, "/join/?error=limit");
    }
    memory.set(ipKey, { count: Math.max(local?.count || 0, stored) + 1, until: (hour + 1) * 3_600_000 });

    const key = "list:sub:" + email;
    if (await store.get(key)) {
      return reply(request, 200, { ok: true }, "/join/?joined=1");
    }

    await store.put(ipKey, String(stored + 1), { expirationTtl: 7200 });
    const record = { email, name, at: new Date(now).toISOString() };
    const encoded = JSON.stringify(record);
    await store.put(key, encoded, new TextEncoder().encode(encoded).length <= 1000 ? { metadata: record } : undefined);

    const binding = (cfEnv as any).SEND_EMAIL as { send: (msg: unknown) => Promise<void> } | undefined;
    if (binding) {
      try {
        await sendEmail(binding, {
          fromAddr: "noreply@whiterabbitwcs.com",
          fromName: "White Rabbit Society",
          to: "whiterabbitwcs@gmail.com",
          subject: "New Pocket Watch list signup",
          text: ["A new White Rabbit Society email-list signup.", "", "Name: " + (name || "(none)"), "Email: " + email, "At: " + record.at].join("\n"),
        });
      } catch {
        console.error("Pocket Watch signup notification failed; subscriber remains stored.");
      }
    }

    return reply(request, 200, { ok: true }, "/join/?joined=1");
  } catch {
    return reply(request, 503, { ok: false, error: "Signups are temporarily unavailable. Please try again later." }, "/join/?error=1");
  }
}
