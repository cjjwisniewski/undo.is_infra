const STALE_AFTER_MS = 11 * 60 * 1000;
const MAX_HEARTBEAT_BYTES = 4 * 1024;
const STATUS_CACHE_CONTROL = "public, max-age=15, s-maxage=30";

const EXPECTED_HOSTS = [
  { hostId: "intelligence-1", id: "docker-host", label: "Docker Host", role: "Core Services", core: true },
  { hostId: "glados-core-1", id: "vm-host", label: "VM Host", role: "Infrastructure", core: true },
  { hostId: "adventure-2", id: "valheim", label: "Valheim", role: "Game Server", core: false },
  { hostId: "adventure-1", id: "minecraft", label: "Minecraft", role: "Game Server", core: false },
];

const EXPECTED_HOST_IDS = new Set(EXPECTED_HOSTS.map((h) => h.hostId));

function corsHeaders(origin, cacheControl = "no-store") {
  const allowed =
    origin === "https://www.undo.is" || origin === "https://status.undo.is"
      ? origin
      : "https://www.undo.is";

  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
    "Cache-Control": cacheControl,
  };
}

async function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(bytesA, bytesB);
  }
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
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

function jsonResponse(data, status, origin, headOnly = false, cacheControl = "no-store") {
  return new Response(headOnly ? null : JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin, cacheControl),
    },
  });
}

function sanitizeHosts(rawHosts) {
  const sanitized = {};
  if (!rawHosts || typeof rawHosts !== "object" || Array.isArray(rawHosts)) {
    return sanitized;
  }

  for (const hostId of EXPECTED_HOST_IDS) {
    const entry = rawHosts[hostId];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const status = entry.status === "online" ? "online" : "offline";
    const uptime =
      typeof entry.uptime === "number" && Number.isFinite(entry.uptime) && entry.uptime >= 0
        ? entry.uptime
        : null;
    sanitized[hostId] = { status, uptime };
  }

  return sanitized;
}

function offlineResponse(origin, headOnly = false) {
  return jsonResponse(
    {
      overall: "offline",
      stale: true,
      updated_at: null,
      hosts: EXPECTED_HOSTS.map(({ id, label, role, core }) => ({
        id,
        label,
        role,
        core,
        status: "offline",
        uptime: null,
      })),
    },
    200,
    origin,
    headOnly,
    "no-store"
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === "/api/heartbeat" || url.pathname === "/api/status/heartbeat") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405, origin);
      }

      const auth = request.headers.get("Authorization") || "";
      if (!env.HEARTBEAT_TOKEN || !(await constantTimeEqual(auth, `Bearer ${env.HEARTBEAT_TOKEN}`))) {
        return jsonResponse({ error: "Unauthorized" }, 401, origin);
      }

      const contentLength = Number.parseInt(request.headers.get("Content-Length") || "0", 10);
      if (contentLength > MAX_HEARTBEAT_BYTES) {
        return jsonResponse({ error: "Payload too large" }, 413, origin);
      }

      const bodyResult = await readBodyWithinLimit(request, MAX_HEARTBEAT_BYTES);
      if (!bodyResult.ok) {
        return jsonResponse({ error: "Payload too large" }, 413, origin);
      }

      let payload;
      try {
        payload = JSON.parse(bodyResult.text);
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400, origin);
      }

      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return jsonResponse({ error: "Invalid JSON" }, 400, origin);
      }

      const record = {
        hosts: sanitizeHosts(payload.hosts),
        updated_at: Date.now(),
      };

      try {
        await env.STATUS_KV.put("latest", JSON.stringify(record));
      } catch (err) {
        console.error("STATUS_KV write failed:", err?.message || err);
        return jsonResponse({ error: "Storage unavailable" }, 503, origin);
      }

      return jsonResponse({ ok: true, updated_at: record.updated_at }, 200, origin);
    }

    if (url.pathname === "/api/status" || url.pathname === "/api/status/") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse({ error: "Method not allowed" }, 405, origin);
      }
      const headOnly = request.method === "HEAD";
      const bypassCache = url.searchParams.has("ts");

      let raw;
      try {
        raw = bypassCache
          ? await env.STATUS_KV.get("latest")
          : await env.STATUS_KV.get("latest", { cacheTtl: 60 });
      } catch (err) {
        console.error("STATUS_KV read failed:", err?.message || err);
        return offlineResponse(origin, headOnly);
      }

      if (!raw) {
        return offlineResponse(origin, headOnly);
      }

      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        console.error("STATUS_KV contained malformed JSON");
        return offlineResponse(origin, headOnly);
      }

      if (!data || typeof data !== "object") {
        return offlineResponse(origin, headOnly);
      }

      const now = Date.now();
      const stale =
        typeof data.updated_at !== "number" || now - data.updated_at > STALE_AFTER_MS;

      const hosts = EXPECTED_HOSTS.map(({ hostId, id, label, role, core }) => {
        const reported = data.hosts?.[hostId];
        const online = !stale && reported?.status === "online";
        return {
          id,
          label,
          role,
          core,
          status: online ? "online" : "offline",
          uptime: online ? reported.uptime ?? null : null,
        };
      });

      const anyOnline = hosts.some((h) => h.status === "online");
      const allCoreOnline = hosts
        .filter((h) => h.core)
        .every((h) => h.status === "online");

      const overall = stale || !anyOnline ? "offline" : allCoreOnline ? "operational" : "degraded";
      const cacheControl = bypassCache ? "no-store" : STATUS_CACHE_CONTROL;

      return jsonResponse(
        {
          overall,
          stale,
          updated_at: data.updated_at,
          hosts,
        },
        200,
        origin,
        headOnly,
        cacheControl
      );
    }

    if (url.hostname === "status.undo.is") {
      return Response.redirect("https://www.undo.is/status/", 302);
    }

    return jsonResponse({ error: "Not found" }, 404, origin);
  },
};
