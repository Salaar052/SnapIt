/**
 * Options page: persist Worker URL, API key, quality, and max dimension.
 */

/** Production Worker (recommended); users override via storage after Save. */
const RECOMMENDED_ENDPOINT = "https://snapit.salaardev.workers.dev";

const DEFAULTS = {
  endpoint: "",
  apiKey: "",
  quality: 0.85,
  maxDimension: 2000,
};

const form = document.getElementById("form");
const endpointInput = document.getElementById("endpoint");
const apiKeyInput = document.getElementById("apiKey");
const qualityInput = document.getElementById("quality");
const maxDimensionInput = document.getElementById("maxDimension");
const statusEl = document.getElementById("status");
const testButton = document.getElementById("test");

document.addEventListener("DOMContentLoaded", restore);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const values = readAndValidate();
    await chrome.storage.local.set(values);
    setStatus("Saved.", "ok");
  } catch (err) {
    setStatus(err.message, "err");
  }
});

testButton.addEventListener("click", async () => {
  try {
    const endpoint = normalizeEndpoint(endpointInput.value);
    setStatus("Testing…", "");
    const response = await fetch(`${endpoint}/`);
    const text = (await response.text()).trim();
    if (!response.ok) {
      throw new Error(`Worker returned ${response.status}`);
    }
    setStatus(`Connected: ${text || "ok"}`, "ok");
  } catch (err) {
    setStatus(err.message || "Connection failed", "err");
  }
});

async function restore() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  endpointInput.value = stored.endpoint || RECOMMENDED_ENDPOINT;
  apiKeyInput.value = stored.apiKey || "";
  qualityInput.value = stored.quality ?? DEFAULTS.quality;
  maxDimensionInput.value = stored.maxDimension ?? DEFAULTS.maxDimension;
}

function readAndValidate() {
  const endpoint = normalizeEndpoint(endpointInput.value);
  const apiKey = apiKeyInput.value.trim();
  if (!apiKey) {
    throw new Error("API key is required.");
  }

  const quality = Number(qualityInput.value);
  if (!Number.isFinite(quality) || quality < 0.1 || quality > 1) {
    throw new Error("Quality must be between 0.1 and 1.");
  }

  const maxDimension = Number(maxDimensionInput.value);
  if (!Number.isFinite(maxDimension) || maxDimension < 100) {
    throw new Error("Max dimension must be at least 100.");
  }

  return {
    endpoint,
    apiKey,
    quality,
    maxDimension: Math.round(maxDimension),
  };
}

/**
 * Require https and strip a trailing slash so uploads hit `${endpoint}/upload`.
 */
function normalizeEndpoint(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("Worker URL is required.");
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_err) {
    throw new Error("Enter a valid Worker URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Worker URL must use https.");
  }

  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path === "/" ? "" : path}`;
}

function setStatus(message, kind) {
  statusEl.textContent = message;
  statusEl.className = kind || "";
}
