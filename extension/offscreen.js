/**
 * Offscreen document: crop/encode the screenshot, upload it, and copy the URL.
 *
 * The service worker cannot use OffscreenCanvas + clipboard the same way, so
 * this page owns BLOBS and CLIPBOARD work.
 */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== "process-and-upload") {
    return;
  }

  processAndUpload(message)
    .then(sendResponse)
    .catch((err) => {
      sendResponse({
        ok: false,
        error: err && err.message ? err.message : "Unexpected offscreen error",
      });
    });

  // Keep the message channel open for the async response.
  return true;
});

async function processAndUpload(message) {
  const { dataUrl, rect, config } = message;
  if (!dataUrl) {
    return { ok: false, error: "Missing screenshot data" };
  }

  const quality = clampQuality(config && config.quality);
  const maxDimension = clampMaxDimension(config && config.maxDimension);
  const endpoint = (config && config.endpoint) || "";
  const apiKey = (config && config.apiKey) || "";

  if (!endpoint || !apiKey) {
    return { ok: false, error: "Worker URL or API key is not configured" };
  }

  const blob = await encodeScreenshot(dataUrl, rect, quality, maxDimension);
  const upload = await uploadBlob(endpoint, apiKey, blob);
  if (!upload.ok) {
    return upload;
  }

  const copied = copyWithExecCommand(upload.url);
  return { ok: true, url: upload.url, copied };
}

/**
 * Decode the PNG, crop to the selected region (or keep the full frame),
 * downscale, and encode as WebP (JPEG fallback).
 */
async function encodeScreenshot(dataUrl, rect, quality, maxDimension) {
  const response = await fetch(dataUrl);
  const pngBlob = await response.blob();
  const bitmap = await createImageBitmap(pngBlob);

  try {
    const crop = computeCrop(bitmap, rect);
    const output = fitWithin(crop.sw, crop.sh, maxDimension);

    const canvas = new OffscreenCanvas(output.w, output.h);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(
      bitmap,
      crop.sx,
      crop.sy,
      crop.sw,
      crop.sh,
      0,
      0,
      output.w,
      output.h
    );

    let encoded = await canvas.convertToBlob({
      type: "image/webp",
      quality,
    });

    // Some builds ignore the requested type and return PNG instead.
    if (!encoded || encoded.type !== "image/webp") {
      encoded = await canvas.convertToBlob({
        type: "image/jpeg",
        quality,
      });
    }

    if (!encoded) {
      throw new Error("Could not encode the screenshot");
    }
    return encoded;
  } finally {
    bitmap.close();
  }
}

/**
 * Convert the CSS-pixel selection into bitmap pixels.
 * scale = bitmap.width / rect.vw accounts for devicePixelRatio.
 */
function computeCrop(bitmap, rect) {
  if (!rect || !rect.vw) {
    return { sx: 0, sy: 0, sw: bitmap.width, sh: bitmap.height };
  }

  const scale = bitmap.width / rect.vw;
  let sx = Math.round(rect.x * scale);
  let sy = Math.round(rect.y * scale);
  let sw = Math.round(rect.w * scale);
  let sh = Math.round(rect.h * scale);

  sx = clamp(sx, 0, bitmap.width - 1);
  sy = clamp(sy, 0, bitmap.height - 1);
  sw = clamp(sw, 1, bitmap.width - sx);
  sh = clamp(sh, 1, bitmap.height - sy);

  return { sx, sy, sw, sh };
}

function fitWithin(width, height, maxDimension) {
  const longest = Math.max(width, height);
  if (longest <= maxDimension) {
    return { w: width, h: height };
  }
  const scale = maxDimension / longest;
  return {
    w: Math.max(1, Math.round(width * scale)),
    h: Math.max(1, Math.round(height * scale)),
  };
}

async function uploadBlob(endpoint, apiKey, blob) {
  const contentType =
    blob.type === "image/jpeg" || blob.type === "image/png"
      ? blob.type
      : "image/webp";
  let response;
  try {
    response = await fetch(`${endpoint}/upload`, {
      method: "POST",
      headers: {
        "X-API-Key": apiKey,
        "Content-Type": contentType,
      },
      body: blob,
    });
  } catch (_err) {
    return { ok: false, error: "Could not reach the Worker. Check the URL." };
  }

  if (response.status === 401) {
    return { ok: false, error: "Bad API key" };
  }
  if (response.status === 413) {
    return { ok: false, error: "Image is too large" };
  }
  if (response.status === 415) {
    return { ok: false, error: "Worker rejected the image type" };
  }
  if (!response.ok) {
    return { ok: false, error: `Upload failed (${response.status})` };
  }

  let payload;
  try {
    payload = await response.json();
  } catch (_err) {
    return { ok: false, error: "Worker returned an invalid response" };
  }

  if (!payload || !payload.url) {
    return { ok: false, error: "Worker response did not include a URL" };
  }

  return { ok: true, url: payload.url };
}

function copyWithExecCommand(text) {
  const textarea = document.getElementById("clipboard");
  textarea.value = text;
  textarea.focus();
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch (_err) {
    return false;
  }
}

function clampQuality(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0.85;
  return Math.min(1, Math.max(0.1, n));
}

function clampMaxDimension(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return 2000;
  return Math.round(n);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
