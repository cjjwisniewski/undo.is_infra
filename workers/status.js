const STALE_AFTER_MS = 11 * 60 * 1000;
const MAX_HEARTBEAT_BYTES = 4 * 1024;

const EXPECTED_HOSTS = [
  { hostId: "intelligence-1", id: "docker-host", label: "Docker Host", role: "Core Services" },
  { hostId: "glados-core-1", id: "vm-host", label: "VM Host", role: "Infrastructure" },
  { hostId: "adventure-2", id: "valheim", label: "Valheim", role: "Game Server" },
  { hostId: "adventure-1", id: "minecraft", label: "Minecraft", role: "Game Server" },
];

const EXPECTED_HOST_IDS = new Set(EXPECTED_HOSTS.map((h) => h.hostId));

function corsHeaders(origin) {
  const allowed =
    origin === "https://www.undo.is" || origin === "https://status.undo.is"
      ? origin
      : "https://www.undo.is";

  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin",
    "Cache-Control": "no-store",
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

function jsonResponse(data, status, origin, headOnly = false) {
  return new Response(headOnly ? null : JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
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
      hosts: EXPECTED_HOSTS.map(({ id, label, role }) => ({
        id,
        label,
        role,
        status: "offline",
        uptime: null,
      })),
    },
    200,
    origin,
    headOnly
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

      let rawBody;
      try {
        rawBody = await request.text();
      } catch {
        return jsonResponse({ error: "Invalid body" }, 400, origin);
      }

      if (new TextEncoder().encode(rawBody).byteLength > MAX_HEARTBEAT_BYTES) {
        return jsonResponse({ error: "Payload too large" }, 413, origin);
      }

      let payload;
      try {
        payload = JSON.parse(rawBody);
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

      await env.STATUS_KV.put("latest", JSON.stringify(record));
      return jsonResponse({ ok: true, updated_at: record.updated_at }, 200, origin);
    }

    if (url.pathname === "/api/status" || url.pathname === "/api/status/") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse({ error: "Method not allowed" }, 405, origin);
      }
      const headOnly = request.method === "HEAD";

      let raw;
      try {
        raw = await env.STATUS_KV.get("latest");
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

      const hosts = EXPECTED_HOSTS.map(({ hostId, id, label, role }) => {
        const reported = data.hosts?.[hostId];
        const online = !stale && reported?.status === "online";
        return {
          id,
          label,
          role,
          status: online ? "online" : "offline",
          uptime: online ? reported.uptime ?? null : null,
        };
      });

      const anyOnline = hosts.some((h) => h.status === "online");
      const allCoreOnline = hosts
        .filter((h) => h.id !== "minecraft")
        .every((h) => h.status === "online");

      const overall = stale || !anyOnline ? "offline" : allCoreOnline ? "operational" : "degraded";

      return jsonResponse(
        {
          overall,
          stale,
          updated_at: data.updated_at,
          hosts,
        },
        200,
        origin,
        headOnly
      );
    }

    if (url.hostname === "status.undo.is") {
      return Response.redirect("https://www.undo.is/status/", 302);
    }

    return jsonResponse({ error: "Not found" }, 404, origin);
  },
};
