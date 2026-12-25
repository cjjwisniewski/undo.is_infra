const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_SEC = 10 * 60;
const RATE_LIMIT_MAX_REQUESTS = 5;
const OUTBOUND_TIMEOUT_MS = 8000;
const ALLOWED_ORIGIN = "https://www.undo.is";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
    "Cache-Control": "no-store",
    ...extra,
  };
}

function jsonResponse(data, status, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(extraHeaders),
    },
  });
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripHeaderBreaks(value) {
  return String(value).replace(/[\r\n]+/g, " ").trim();
}

function neutralizeDiscordMarkdown(value) {
  return String(value).replace(/\]\(/g, "] (");
}

async function sha256Hex(value) {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function checkRateLimit(env, ip) {
  if (!env.RATE_LIMIT_KV || !ip) return { allowed: true, retryAfter: 0 };

  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const bucket = Math.floor(nowSec / RATE_LIMIT_WINDOW_SEC);
    const retryAfter = Math.max(1, (bucket + 1) * RATE_LIMIT_WINDOW_SEC - nowSec);
    const key = `rl:${await sha256Hex(ip)}:${bucket}`;
    const raw = await env.RATE_LIMIT_KV.get(key);
    const count = raw ? Number.parseInt(raw, 10) || 0 : 0;

    if (count >= RATE_LIMIT_MAX_REQUESTS) {
      return { allowed: false, retryAfter };
    }

    await env.RATE_LIMIT_KV.put(key, String(count + 1), {
      expirationTtl: RATE_LIMIT_WINDOW_SEC * 2,
    });

    return { allowed: true, retryAfter: 0 };
  } catch (err) {
    console.error("Rate limit KV error:", err?.message || err);
    return { allowed: true, retryAfter: 0 };
  }
}

async function readBodyWithinLimit(request, maxBytes) {
  if (!request.body) return { ok: true, text: "" };

  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, text: "" };
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, text: new TextDecoder().decode(merged) };
}

async function sendViaResend(env, { to, from, replyTo, subject, text, html }) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
    body: JSON.stringify({
      from,
      to: [to],
      reply_to: replyTo,
      subject,
      text,
      html,
    }),
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result?.message || `Resend HTTP ${response.status}`);
  }
  return result;
}

async function sendViaDiscord(env, { name, email, domain, subject, message }) {
  const safeName = neutralizeDiscordMarkdown(name);
  const safeEmail = neutralizeDiscordMarkdown(email);
  const safeDomain = domain ? neutralizeDiscordMarkdown(domain) : "";
  const safeSubject = neutralizeDiscordMarkdown(subject);
  const safeMessage = neutralizeDiscordMarkdown(message);

  const fields = [
    { name: "Name", value: safeName, inline: true },
    { name: "Email", value: safeEmail, inline: true },
    ...(safeDomain ? [{ name: "Domain", value: safeDomain, inline: true }] : []),
    { name: "Subject", value: safeSubject, inline: false },
  ];

  const embed = {
    title: safeDomain ? `Domain Inquiry: ${safeDomain}` : "New Contact Form Message",
    color: 0x38bdf8,
    fields,
    description: safeMessage.length > 3900 ? `${safeMessage.slice(0, 3900)}...` : safeMessage,
    footer: { text: "www.undo.is" },
    timestamp: new Date().toISOString(),
  };

  const response = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
    body: JSON.stringify({
      username: "undo.is Contact",
      allowed_mentions: { parse: [] },
      embeds: [embed],
    }),
  });

  if (!response.ok) {
    throw new Error(`Discord webhook HTTP ${response.status}`);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const secFetchSite = request.headers.get("Sec-Fetch-Site") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    if (url.pathname !== "/api/contact" && url.pathname !== "/api/contact/") {
      return jsonResponse({ error: "Not found" }, 404);
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    // Require same-origin browser submissions (defends against CSRF and unoriginated scripts)
    if (origin !== ALLOWED_ORIGIN || (secFetchSite && secFetchSite !== "same-origin")) {
      return jsonResponse({ error: "Forbidden origin" }, 403);
    }

    const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      return jsonResponse({ error: "Content-Type must be application/json" }, 415);
    }

    const contentLength = Number.parseInt(request.headers.get("Content-Length") || "0", 10);
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Request too large" }, 413);
    }

    const bodyResult = await readBodyWithinLimit(request, MAX_BODY_BYTES);
    if (!bodyResult.ok) {
      return jsonResponse({ error: "Request too large" }, 413);
    }

    let payload;
    try {
      payload = JSON.parse(bodyResult.text);
    } catch {
      return jsonResponse({ error: "Invalid JSON payload" }, 400);
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonResponse({ error: "Invalid JSON payload" }, 400);
    }

    // Honeypot check: silently accept bot submissions without delivering
    if (typeof payload.website === "string" && payload.website.trim().length > 0) {
      return jsonResponse({ ok: true }, 200);
    }

    if (
      typeof payload.name !== "string" ||
      typeof payload.email !== "string" ||
      typeof payload.message !== "string" ||
      (payload.subject !== undefined && typeof payload.subject !== "string") ||
      (payload.domain !== undefined && typeof payload.domain !== "string")
    ) {
      return jsonResponse({ error: "Invalid field types." }, 400);
    }

    const name = stripHeaderBreaks(payload.name);
    const email = stripHeaderBreaks(payload.email).toLowerCase();
    const rawSubject = stripHeaderBreaks(payload.subject || "") || "Website Contact";
    const rawDomain = stripHeaderBreaks(payload.domain || "").toLowerCase();
    const message = payload.message.trim();

    if (!name || name.length > 100) {
      return jsonResponse({ error: "Please enter your name (max 100 characters)." }, 400);
    }
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      return jsonResponse({ error: "Please enter a valid email address." }, 400);
    }
    if (rawSubject.length > 140) {
      return jsonResponse({ error: "Subject must be 140 characters or fewer." }, 400);
    }
    if (rawDomain && (rawDomain.length > 120 || !DOMAIN_RE.test(rawDomain))) {
      return jsonResponse({ error: "Invalid domain parameter." }, 400);
    }
    if (message.length < 10 || message.length > 4000) {
      return jsonResponse(
        { error: "Please enter a message between 10 and 4000 characters." },
        400
      );
    }

    const ip = request.headers.get("CF-Connecting-IP") || "";
    const rl = await checkRateLimit(env, ip);
    if (!rl.allowed) {
      return jsonResponse(
        { error: "Too many messages sent recently. Please try again in a few minutes." },
        429,
        { "Retry-After": String(rl.retryAfter) }
      );
    }

    const hasResend = Boolean(env.RESEND_API_KEY);
    const hasDiscord = Boolean(env.DISCORD_WEBHOOK_URL);

    if (!hasResend && !hasDiscord) {
      console.error("Neither RESEND_API_KEY nor DISCORD_WEBHOOK_URL is configured");
      return jsonResponse(
        { error: "Contact delivery is not configured yet. Please try again later." },
        503
      );
    }

    const subject = `[undo.is] ${rawSubject}`;
    const to = env.TO_EMAIL || "cameron@undo.is";
    const fromEmail = env.FROM_EMAIL || "contact@undo.is";
    const from = `undo.is Contact <${fromEmail}>`;

    const text = [
      `New message from www.undo.is`,
      ``,
      `Name: ${name}`,
      `Email: ${email}`,
      ...(rawDomain ? [`Domain: ${rawDomain}`] : []),
      `Subject: ${rawSubject}`,
      ``,
      `Message:`,
      message,
    ].join("\n");

    const html = `
      <div style="font-family: system-ui, -apple-system, sans-serif; color: #0f172a; line-height: 1.6; max-width: 640px;">
        <h2 style="margin: 0 0 12px;">New message from www.undo.is</h2>
        <p style="margin: 4px 0;"><strong>Name:</strong> ${escapeHtml(name)}</p>
        <p style="margin: 4px 0;"><strong>Email:</strong> ${escapeHtml(email)}</p>
        ${rawDomain ? `<p style="margin: 4px 0;"><strong>Domain:</strong> ${escapeHtml(rawDomain)}</p>` : ""}
        <p style="margin: 4px 0;"><strong>Subject:</strong> ${escapeHtml(rawSubject)}</p>
        <hr style="border: none; border-top: 1px solid #cbd5e1; margin: 16px 0;" />
        <p style="white-space: pre-wrap; margin: 0;">${escapeHtml(message)}</p>
      </div>
    `.trim();

    const deliveries = [];
    if (hasResend) {
      deliveries.push(
        sendViaResend(env, { to, from, replyTo: email, subject, text, html }).catch((err) => {
          console.error("Resend delivery failed:", err?.message || err);
          throw err;
        })
      );
    }
    if (hasDiscord) {
      deliveries.push(
        sendViaDiscord(env, { name, email, domain: rawDomain, subject: rawSubject, message }).catch(
          (err) => {
            console.error("Discord delivery failed:", err?.message || err);
            throw err;
          }
        )
      );
    }

    const results = await Promise.allSettled(deliveries);
    const anySucceeded = results.some((r) => r.status === "fulfilled");
    const failedCount = results.filter((r) => r.status === "rejected").length;

    if (!anySucceeded) {
      return jsonResponse(
        { error: "Unable to send your message right now. Please try again later." },
        502
      );
    }

    if (failedCount > 0) {
      console.warn(`Partial contact delivery failure: ${failedCount}/${results.length} channel(s) failed`);
    }

    return jsonResponse({ ok: true }, 200);
  },
};
