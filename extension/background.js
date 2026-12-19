/**
 * Service worker: capture the tab, optionally ask the user to drag a region,
 * then hand the PNG to the offscreen document for crop, upload, and copy.
 */

const BADGE_CLEAR_MS = 2000;

let busy = false;

chrome.action.onClicked.addListener(() => {
  startCapture("region");
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "capture-region") startCapture("region");
  if (command === "capture-full") startCapture("full");
});

async function startCapture(mode) {
  if (busy) return;
  busy = true;

  let tab = null;

  try {
    await setBadge("…", "#2563eb");

    const config = await readConfig();
    if (!config.endpoint || !config.apiKey) {
      await chrome.runtime.openOptionsPage();
      await flashBadge("ERR", "#b91c1c");
      return;
    }

    tab = await getActiveTab();
    if (!tab || tab.id == null) {
      throw new Error("No active tab");
    }

    // Capture first so the selection overlay is never part of the image.
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: "png",
    });

    let rect = null;
    if (mode === "region") {
      rect = await selectRegionOnTab(tab.id);
      if (!rect) {
        // User cancelled (Esc or a tiny drag).
        await chrome.action.setBadgeText({ text: "" });
        return;
      }
    }

    await ensureOffscreenDocument();

    const result = await chrome.runtime.sendMessage({
      type: "process-and-upload",
      dataUrl,
      rect,
      config,
    });

    if (!result || !result.ok) {
      throw new Error((result && result.error) || "Upload failed");
    }

    if (!result.copied) {
      const fallbackCopied = await copyViaTab(tab.id, result.url);
      if (!fallbackCopied) {
        throw new Error("Uploaded, but could not copy the URL");
      }
    }

    await flashBadge("OK", "#15803d");
    await showToast(tab.id, "Copied! Expires in 30 min");
  } catch (err) {
    const message = err && err.message ? err.message : "Capture failed";
    await flashBadge("ERR", "#b91c1c");
    if (tab && tab.id != null) {
      await showToast(tab.id, message);
    }
  } finally {
    busy = false;
  }
}

async function readConfig() {
  const stored = await chrome.storage.local.get({
    endpoint: "",
    apiKey: "",
    quality: 0.85,
    maxDimension: 2000,
  });
  return {
    endpoint: String(stored.endpoint || "").replace(/\/+$/, ""),
    apiKey: String(stored.apiKey || ""),
    quality: Number(stored.quality) || 0.85,
    maxDimension: Number(stored.maxDimension) || 2000,
  };
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  return tabs[0] || null;
}

/**
 * Inject a self-contained overlay. Resolves with CSS-pixel rect or null.
 */
async function selectRegionOnTab(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: regionOverlay,
  });
  return result || null;
}

/**
 * Runs in the page. Must be fully self-contained (no outer closures).
 */
function regionOverlay() {
  return new Promise((resolve) => {
    const existing = document.getElementById("__temp_shot_overlay");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.id = "__temp_shot_overlay";
    Object.assign(overlay.style, {
      position: "fixed",
      inset: "0",
      zIndex: "2147483646",
      cursor: "crosshair",
      userSelect: "none",
      background: "rgba(0, 0, 0, 0.45)",
    });

    const selection = document.createElement("div");
    Object.assign(selection.style, {
      position: "fixed",
      border: "2px solid #60a5fa",
      boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.45)",
      background: "transparent",
      display: "none",
      pointerEvents: "none",
    });

    overlay.appendChild(selection);
    document.documentElement.appendChild(overlay);

    let startX = 0;
    let startY = 0;
    let dragging = false;

    function cleanup() {
      overlay.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mousemove", onMouseMove, true);
      window.removeEventListener("mouseup", onMouseUp, true);
      window.removeEventListener("keydown", onKeyDown, true);
      overlay.remove();
    }

    function finish(value) {
      cleanup();
      resolve(value);
    }

    function currentRect(x, y) {
      const left = Math.min(startX, x);
      const top = Math.min(startY, y);
      const w = Math.abs(x - startX);
      const h = Math.abs(y - startY);
      return { left, top, w, h };
    }

    function draw(x, y) {
      const r = currentRect(x, y);
      // Dim the full page until a drag starts, then dim only outside the rect.
      overlay.style.background = "transparent";
      selection.style.display = "block";
      selection.style.left = `${r.left}px`;
      selection.style.top = `${r.top}px`;
      selection.style.width = `${r.w}px`;
      selection.style.height = `${r.h}px`;
    }

    function onMouseDown(event) {
      if (event.button !== 0) return;
      event.preventDefault();
      dragging = true;
      startX = event.clientX;
      startY = event.clientY;
      draw(startX, startY);
    }

    function onMouseMove(event) {
      if (!dragging) return;
      event.preventDefault();
      draw(event.clientX, event.clientY);
    }

    function onMouseUp(event) {
      if (!dragging) return;
      dragging = false;
      const r = currentRect(event.clientX, event.clientY);
      if (r.w < 5 || r.h < 5) {
        finish(null);
        return;
      }
      finish({
        x: r.left,
        y: r.top,
        w: r.w,
        h: r.h,
        vw: window.innerWidth,
      });
    }

    function onKeyDown(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        finish(null);
      }
    }

    overlay.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("mouseup", onMouseUp, true);
    window.addEventListener("keydown", onKeyDown, true);
  });
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });
  if (contexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS", "CLIPBOARD"],
    justification:
      "Crop and encode the screenshot, upload it, and copy the public URL.",
  });
}

async function copyViaTab(tabId, url) {
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (text) =>
        navigator.clipboard.writeText(text).then(
          () => true,
          () => false
        ),
      args: [url],
    });
    return Boolean(result);
  } catch (_err) {
    return false;
  }
}

async function showToast(tabId, message) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (text) => {
        const existing = document.getElementById("__temp_shot_toast");
        if (existing) existing.remove();

        const toast = document.createElement("div");
        toast.id = "__temp_shot_toast";
        toast.textContent = text;
        Object.assign(toast.style, {
          position: "fixed",
          right: "16px",
          bottom: "16px",
          zIndex: "2147483647",
          background: "rgba(17, 24, 39, 0.94)",
          color: "#fff",
          padding: "10px 14px",
          borderRadius: "8px",
          font: "13px/1.4 system-ui, sans-serif",
          boxShadow: "0 8px 24px rgba(0, 0, 0, 0.28)",
          maxWidth: "280px",
        });
        document.documentElement.appendChild(toast);
        setTimeout(() => toast.remove(), 2500);
      },
      args: [message],
    });
  } catch (_err) {
    // Restricted pages (chrome://, Web Store) cannot run scripts; badge is enough.
  }
}

async function setBadge(text, color) {
  await chrome.action.setBadgeText({ text });
  if (color) {
    await chrome.action.setBadgeBackgroundColor({ color });
  }
}

async function flashBadge(text, color) {
  await setBadge(text, color);
  setTimeout(() => {
    chrome.action.setBadgeText({ text: "" });
  }, BADGE_CLEAR_MS);
}
