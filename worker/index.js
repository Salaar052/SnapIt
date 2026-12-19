/**
 * Temporary screenshot host.
 *
 * POST /upload  — authenticated image upload, stored in R2 with a TTL
 * GET|HEAD /i/:key — public image fetch; expired objects return 410 and are deleted
 * OPTIONS * — CORS preflight
 * GET / — health check
 * scheduled — cron sweep that deletes expired (or metadata-less) objects
 */

const KEY_RE = /^[a-f0-9]{24}\.(webp|jpg|png)$/;

const ALLOWED_TYPES = {
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "image/png": "png",
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "X-API-Key, Content-Type",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return corsPreflight();
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("ok", {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    if (request.method === "POST" && url.pathname === "/upload") {
      return handleUpload(request, env);
    }

    if (
      (request.method === "GET" || request.method === "HEAD") &&
      url.pathname.startsWith("/i/")
    ) {
      const key = url.pathname.slice("/i/".length);
      return handleImage(request, env, ctx, key);
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(_event, env, _ctx) {
    await sweepExpired(env);
  },
};

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

async function handleUpload(request, env) {
  const providedKey = request.headers.get("X-API-Key") || "";
  const expectedKey = env.API_KEY || "";

  if (!(await apiKeysMatch(providedKey, expectedKey))) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  const contentType = normalizeContentType(request.headers.get("Content-Type"));
  const ext = ALLOWED_TYPES[contentType];
  if (!ext) {
    return jsonResponse(
      { error: "Unsupported Media Type. Use image/webp, image/jpeg, or image/png." },
      415
    );
  }

  const maxBytes = maxUploadBytes(env);

  // Reject oversized uploads from the declared length before reading the body.
  const declaredLength = request.headers.get("Content-Length");
  if (declaredLength !== null) {
    const length = Number(declaredLength);
    if (!Number.isFinite(length) || length < 0 || length > maxBytes) {
      return jsonResponse({ error: "Payload Too Large" }, 413);
    }
  }

  const body = await request.arrayBuffer();
  if (body.byteLength > maxBytes) {
    return jsonResponse({ error: "Payload Too Large" }, 413);
  }
  if (body.byteLength === 0) {
    return jsonResponse({ error: "Empty body" }, 400);
  }

  const ttlMinutes = ttlMinutesFromEnv(env);
  const uploadedAt = Date.now();
  const expiresAt = uploadedAt + ttlMinutes * 60 * 1000;
  const key = randomObjectKey(ext);

  await env.BUCKET.put(key, body, {
    httpMetadata: { contentType },
    customMetadata: {
      expiresAt: String(expiresAt),
      uploadedAt: String(uploadedAt),
    },
  });

  const publicBase = publicBaseUrl(env, request);
  return jsonResponse(
    {
      url: `${publicBase}/i/${key}`,
      key,
      expiresAt: new Date(expiresAt).toISOString(),
      ttlMinutes,
    },
    200
  );
}

// ---------------------------------------------------------------------------
// Public image fetch
// ---------------------------------------------------------------------------

async function handleImage(request, env, ctx, key) {
  if (!KEY_RE.test(key)) {
    return imageResponse("Not Found", 404);
  }

  const object = await env.BUCKET.get(key);
  if (!object) {
    return imageResponse("Not Found", 404);
  }

  const expiresAtRaw = object.customMetadata && object.customMetadata.expiresAt;
  const expiresAt = Number(expiresAtRaw);
  const expired =
    !expiresAtRaw || !Number.isFinite(expiresAt) || Date.now() >= expiresAt;

  if (expired) {
    ctx.waitUntil(env.BUCKET.delete(key));
    return imageResponse("Gone", 410);
  }

  const contentType =
    (object.httpMetadata && object.httpMetadata.contentType) ||
    contentTypeFromKey(key);

  // Force revalidation on every request so caches cannot serve past expiry.
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    Pragma: "no-cache",
    "X-Robots-Tag": "noindex",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
  };

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  return new Response(object.body, { status: 200, headers });
}

// ---------------------------------------------------------------------------
// Cron cleanup
// ---------------------------------------------------------------------------

async function sweepExpired(env) {
  const now = Date.now();
  let cursor;

  do {
    const listed = await env.BUCKET.list({
      cursor,
      include: ["customMetadata"],
    });

    const expiredKeys = [];
    for (const obj of listed.objects) {
      const expiresAtRaw = obj.customMetadata && obj.customMetadata.expiresAt;
      const expiresAt = Number(expiresAtRaw);
      if (!expiresAtRaw || !Number.isFinite(expiresAt) || now >= expiresAt) {
        expiredKeys.push(obj.key);
      }
    }

    if (expiredKeys.length > 0) {
      await env.BUCKET.delete(expiredKeys);
    }

    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Constant-time API key check: SHA-256 both values, then timingSafeEqual.
 * Hashing first makes the compared buffers a fixed length.
 */
async function apiKeysMatch(provided, expected) {
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

function randomObjectKey(ext) {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return `${hex}.${ext}`;
}

function normalizeContentType(header) {
  if (!header) return "";
  return header.split(";")[0].trim().toLowerCase();
}

function maxUploadBytes(env) {
  const mb = Number(env.MAX_UPLOAD_MB);
  const safeMb = Number.isFinite(mb) && mb > 0 ? mb : 10;
  return safeMb * 1024 * 1024;
}

function ttlMinutesFromEnv(env) {
  const minutes = Number(env.TTL_MINUTES);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 30;
}

function publicBaseUrl(env, request) {
  const configured = (env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  return new URL(request.url).origin;
}

function contentTypeFromKey(key) {
  if (key.endsWith(".webp")) return "image/webp";
  if (key.endsWith(".jpg")) return "image/jpeg";
  return "image/png";
}

function corsPreflight() {
  return new Response(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

function jsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function imageResponse(body, status) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Pragma: "no-cache",
      "Access-Control-Allow-Origin": "*",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
  });
}
