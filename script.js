/* =========================================================
   FruitLife AI | script.js
   Works with the provided index.html + style.css

   BACKEND SETUP
   -------------
   1. Set DEMO_MODE = false once your AI server is running.
   2. Set API_URL to your prediction endpoint.
   3. The page sends a POST (multipart/form-data) with every
      image under the field name "images".
   4. Expected JSON response (any of these shapes work):

      { "results": [
          { "filename": "apple.jpg",
            "fruit": "Apple",
            "confidence": 0.94,              // 0-1 or 0-100
            "remaining_days": 6,
            "freshness_status": "Fresh",     // Fresh / Ripe / Overripe / Rotten ...
            "storage_tips": "Keep in the fridge..." }   // string or array
      ] }

      or a plain array of those objects, or a single object.
   ========================================================= */

const CONFIG = {
  DEMO_MODE: false,                              // true = fake results, no server needed
  API_URL: "http://localhost:8000/predict",     // <-- change to your backend endpoint
  FIELD_NAME: "images",
  MAX_SIZE_MB: 10,
  MAX_BATCH: 10,
  TIMEOUT_MS: 60000,
  ALLOWED_TYPES: ["image/jpeg", "image/png", "image/webp"],

  /* ---- Instant fruit identification (runs as soon as a photo is added) ----
     Uses the Google Gemini vision API. Get a free key at https://aistudio.google.com/apikey
     Leave ID_API_KEY empty to switch instant identification off.
     SECURITY: a key placed in browser JavaScript is visible to anyone who opens the page.
     Fine for local testing / a college demo (restrict the key to your domain in Google AI Studio),
     but for a public site call the API from your backend instead. */
  ID_API_KEY: "",                               // never commit a real key
  ID_MODEL: "auto",                              // "auto" = pick a current Gemini model for your key
  ID_MIN_CONFIDENCE: 0.5,                        // below this the photo is treated as "not recognised"
  ID_IMAGE_MAX_PX: 768,                          // images are shrunk before sending (faster, cheaper)
  ID_TIMEOUT_MS: 25000,                          // per model; slow models are skipped
  SUPPORTED_FRUITS: ["Apple", "Banana", "Jujube", "Orange", "Pomegranate"],
};

/* ---------- Element references ---------- */
const $ = (id) => document.getElementById(id);

const el = {
  singleTab: $("singleTab"),
  batchTab: $("batchTab"),
  modeIcon: $("modeIcon"),
  uploadTitle: $("uploadTitle"),
  uploadDescription: $("uploadDescription"),
  uploadLimit: $("uploadLimit"),

  uploadBtn: $("uploadBtn"),
  cameraPanel: $("cameraPanel"),
  cameraPlaceholder: $("cameraPlaceholder"),
  cameraVideo: $("cameraVideo"),
  captureCanvas: $("captureCanvas"),
  liveIndicator: $("liveIndicator"),
  startCameraBtn: $("startCameraBtn"),
  switchCameraBtn: $("switchCameraBtn"),
  captureBtn: $("captureBtn"),
  stopCameraBtn: $("stopCameraBtn"),
  cameraHelp: $("cameraHelp"),

  fruitInput: $("fruitInput"),
  dropZone: $("dropZone"),
  selectionCount: $("selectionCount"),

  queueCount: $("queueCount"),
  clearBtn: $("clearBtn"),
  previewContainer: $("previewContainer"),

  errorMessage: $("errorMessage"),
  actionHint: $("actionHint"),
  analyzeBtn: $("analyzeBtn"),
  loading: $("loading"),

  resultsSection: $("resultsSection"),
  summaryContainer: $("summaryContainer"),
  resultsContainer: $("resultsContainer"),
};

/* ---------- State ---------- */
const state = {
  mode: "single",          // "single" | "batch"
  items: [],               // { id, file, url }
  stream: null,
  facingMode: "environment",
  busy: false,
  nextId: 1,
};

const EMPTY_QUEUE_HTML = `
  <div class="empty-queue"><span>▧</span><b>Your images will appear here</b>
  <small>Capture a photo or upload an image to get started.</small></div>`;

/* =========================================================
   Helpers
   ========================================================= */
const maxImages = () => (state.mode === "single" ? 1 : CONFIG.MAX_BATCH);

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

let errorTimer;
function showError(message) {
  el.errorMessage.textContent = message;
  // restart the shake animation
  el.errorMessage.style.animation = "none";
  void el.errorMessage.offsetWidth;
  el.errorMessage.style.animation = "";
  clearTimeout(errorTimer);
  errorTimer = setTimeout(clearError, 7000);
}
function clearError() { el.errorMessage.textContent = ""; }

/* =========================================================
   Mode switching (single / batch)
   ========================================================= */
function setMode(mode) {
  state.mode = mode;
  const single = mode === "single";

  el.singleTab.classList.toggle("active", single);
  el.batchTab.classList.toggle("active", !single);
  el.singleTab.setAttribute("aria-selected", String(single));
  el.batchTab.setAttribute("aria-selected", String(!single));

  el.modeIcon.textContent = single ? "◉" : "▦";
  el.uploadTitle.textContent = single ? "One fruit" : "Many fruits";
  el.uploadDescription.textContent = single
    ? "Add one fruit image using your camera or device."
    : `Add up to ${CONFIG.MAX_BATCH} fruit images using your camera or device.`;
  el.uploadLimit.textContent = single ? "1 IMAGE" : `UP TO ${CONFIG.MAX_BATCH} IMAGES`;

  if (single) el.fruitInput.removeAttribute("multiple");
  else el.fruitInput.setAttribute("multiple", "");

  // trim queue if switching to single
  while (state.items.length > maxImages()) removeItem(state.items[0].id, true);
  renderQueue();
  clearError();
}

/* =========================================================
   Queue management
   ========================================================= */
function validateFile(file) {
  if (!CONFIG.ALLOWED_TYPES.includes(file.type)) {
    return `"${file.name}" is not supported. Use JPG, PNG or WEBP.`;
  }
  if (file.size > CONFIG.MAX_SIZE_MB * 1024 * 1024) {
    return `"${file.name}" is ${formatSize(file.size)}. Maximum is ${CONFIG.MAX_SIZE_MB} MB.`;
  }
  return null;
}

function addFiles(fileList) {
  clearError();
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const problems = [];
  const newItems = [];
  let added = 0;

  for (const file of files) {
    const problem = validateFile(file);
    if (problem) { problems.push(problem); continue; }

    if (state.mode === "single") {
      // replace the current image
      state.items.forEach((it) => URL.revokeObjectURL(it.url));
      state.items = [];
    } else if (state.items.length >= maxImages()) {
      problems.push(`Batch limit reached (${CONFIG.MAX_BATCH} images). Extra files were skipped.`);
      break;
    }

    const item = { id: state.nextId++, file, url: URL.createObjectURL(file), ident: null };
    state.items.push(item);
    newItems.push(item);
    added++;
  }

  if (problems.length) showError(problems[0]);
  if (added) hideResults();
  renderQueue();
  newItems.forEach(identifyItem);   // instant fruit identification
}

function removeItem(id, silent = false) {
  const idx = state.items.findIndex((it) => it.id === id);
  if (idx === -1) return;
  URL.revokeObjectURL(state.items[idx].url);
  state.items.splice(idx, 1);
  if (!silent) renderQueue();
}

function clearAll() {
  state.items.forEach((it) => URL.revokeObjectURL(it.url));
  state.items = [];
  el.fruitInput.value = "";
  clearError();
  hideResults();
  renderQueue();
}

function renderQueue() {
  const n = state.items.length;

  el.queueCount.textContent = n;
  el.selectionCount.textContent = n ? `${n} image${n > 1 ? "s" : ""} selected` : "No images selected";

  if (!n) {
    el.previewContainer.innerHTML = EMPTY_QUEUE_HTML;
  } else {
    el.previewContainer.innerHTML = state.items.map((it) => `
      <figure class="preview-card" data-id="${it.id}">
        <img src="${it.url}" alt="${escapeHTML(it.file.name)}">
        <button type="button" class="remove-btn" data-remove="${it.id}" aria-label="Remove image">✕</button>
        ${identBadgeHTML(it)}
        <figcaption style="padding:8px 12px;font-size:.74rem;color:var(--ink-soft);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
          ${escapeHTML(it.file.name)} · ${formatSize(it.file.size)}
        </figcaption>
      </figure>`).join("");
  }

  el.analyzeBtn.disabled = n === 0 || state.busy;
  el.actionHint.textContent = n === 0
    ? "Add an image to enable analysis."
    : state.mode === "single"
      ? "Ready. Click Analyze to scan your fruit."
      : `Ready. ${n} image${n > 1 ? "s" : ""} will be analyzed together.`;
}

/* =========================================================
   Instant fruit identification (Gemini vision API)
   ========================================================= */
function identBadgeHTML(it) {
  const s = it.ident;
  if (!s) return "";
  if (s.status === "pending") {
    return `<div class="id-badge pending" data-ident="${it.id}"><span class="dot"></span>${escapeHTML(s.msg || "Identifying fruit…")}</div>`;
  }
  if (s.status === "error") {
    return `<div class="id-badge error" data-ident="${it.id}"><span class="dot"></span>${escapeHTML(s.message)}</div>`;
  }
  if (s.status === "unsupported") {
    return `<div class="id-badge unsupported" data-ident="${it.id}"><span class="dot"></span>${escapeHTML(s.label)}<span class="id-sub">${escapeHTML(s.reason)}</span></div>`;
  }
  return `<div class="id-badge" data-ident="${it.id}"><span class="dot"></span>${escapeHTML(s.fruit)} <em>${Math.round(s.confidence * 100)}%</em>${s.reason ? `<span class="id-sub">${escapeHTML(s.reason)}</span>` : ""}</div>`;
}

function refreshBadge(it) {
  const old = el.previewContainer.querySelector(`[data-ident="${it.id}"]`);
  const card = el.previewContainer.querySelector(`.preview-card[data-id="${it.id}"]`);
  if (!card) return;
  const html = identBadgeHTML(it);
  if (old) old.outerHTML = html;
  else card.querySelector("figcaption").insertAdjacentHTML("beforebegin", html);
}

/* Shrink the photo and return { mime, data(base64) } */
function imageToBase64(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, CONFIG.ID_IMAGE_MAX_PX / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve({ mime: "image/jpeg", data: c.toDataURL("image/jpeg", 0.85).split(",")[1] });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read the image.")); };
    img.src = url;
  });
}

/* fetch with its own timeout, so a hung request can never block the page */
function timedFetch(url, opts, ms, label) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...opts, signal: c.signal })
    .catch((e) => {
      if (e.name === "AbortError") {
        const err = new Error(`${label} timed out after ${Math.round(ms / 1000)}s.`);
        err.code = "TIMEOUT";
        throw err;
      }
      throw e;
    })
    .finally(() => clearTimeout(t));
}

/* Google renames/retires Gemini models often, so ask the API which ones this key can use.
   ID_MODEL = "auto" -> candidates are the plain "flash" models, newest first. */
let modelList = null;
async function getModels() {
  if (CONFIG.ID_MODEL && CONFIG.ID_MODEL !== "auto") return [CONFIG.ID_MODEL];
  if (modelList) return modelList;
  const res = await timedFetch(
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
    { headers: { "x-goog-api-key": CONFIG.ID_API_KEY } }, 15000, "Listing Gemini models"
  );
  if (!res.ok) {
    console.error("[FruitLife] model list failed", res.status, await res.text().catch(() => ""));
    throw new Error(`Could not list Gemini models (HTTP ${res.status}). Check ID_API_KEY.`);
  }
  const all = (await res.json()).models || [];
  const ver = (n) => parseFloat(n.match(/gemini-([\d.]+)-flash/)[1]);
  const names = all
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((n) => /^gemini-[\d.]+-flash$/.test(n))
    .sort((a, b) => ver(b) - ver(a));
  if (!names.length) throw new Error("No Gemini flash model is available for this key.");
  console.info("[FruitLife] candidate models:", names.join(", "));
  modelList = names;
  return names;
}

async function identifyFruit(file, onStage = () => {}) {
  onStage("Preparing image…");
  const { mime, data } = await imageToBase64(file);
  const list = CONFIG.SUPPORTED_FRUITS.join(", ");
  const prompt =
    `You are a fruit identification system. Look at the photo and identify the main fruit. ` +
    `Supported fruits: ${list}. ` +
    `Reply with JSON only: {"fruit": string, "supported": boolean, "confidence": number 0-1, "reason": string, ` +
    `"freshness": string, "remaining_days": number, "tips": string[]}. ` +
    `"fruit" is the common English name of the fruit you see (use exactly one of the supported names when it matches, ` +
    `otherwise name the real fruit, or "None" if there is no fruit). "supported" is true only if it is one of the supported fruits. ` +
    `"reason" is a short (max 12 words) visual cue such as colour or shape. ` +
    `"freshness" is one of Fresh, Ripe, Overripe, Rotten, judged from skin colour, spots and bruising. ` +
    `"remaining_days" is an integer estimate of days until it is no longer good to eat (0 if rotten). ` +
    `"tips" is an array of 2 short storage tips for this fruit in this condition. ` +
    `If the photo shows several different fruits, a drawing, a screenshot or no fruit, set supported to false and lower the confidence.`;

  const body = (fast) => JSON.stringify({
    contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mime, data } }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      ...(fast ? { thinkingConfig: { thinkingBudget: 0 } } : {}),   // skip slow "thinking"
    },
  });
  const call = (model, fast) => timedFetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": CONFIG.ID_API_KEY }, body: body(fast) },
    CONFIG.ID_TIMEOUT_MS, model
  );

  try {
    onStage("Finding a Gemini model…");
    const models = (await getModels()).slice(0, 3);
    let lastErr = null;

    for (const model of models) {
      onStage(`Asking ${model}…`);
      const t0 = performance.now();
      try {
        let res = await call(model, true);
        if (res.status === 400) res = await call(model, false);       // model does not accept thinkingConfig
        console.info(`[FruitLife] ${model}: HTTP ${res.status} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);

        if (res.status === 404) { lastErr = new Error(`${model} is not available (404).`); continue; }
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          console.error("[FruitLife] Gemini error", res.status, detail);
          if (res.status === 400 || res.status === 401 || res.status === 403) throw new Error(`API key rejected (HTTP ${res.status}). Check ID_API_KEY.`);
          if (res.status === 429) throw new Error("ID limit reached. Try again shortly.");
          throw new Error(`Identification failed (HTTP ${res.status}).`);
        }

        const json = await res.json();
        const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
        let out;
        try { out = JSON.parse(text.replace(/^```json|```$/g, "").trim()); }
        catch (_) { console.error("[FruitLife] unreadable reply:", text); throw new Error("The AI reply could not be read. Try again."); }

        const name = String(out.fruit || "None").trim();
        const match = CONFIG.SUPPORTED_FRUITS.find((f) => f.toLowerCase() === name.toLowerCase());
        const conf = Math.max(0, Math.min(1, Number(out.confidence) || 0));
        const days = Number(out.remaining_days);
        return {
          fruit: match || name,
          supported: !!match && out.supported !== false && conf >= CONFIG.ID_MIN_CONFIDENCE,
          confidence: conf,
          reason: String(out.reason || ""),
          status: out.freshness ? String(out.freshness) : null,
          days: Number.isFinite(days) ? Math.max(0, Math.round(days)) : null,
          tips: Array.isArray(out.tips) ? out.tips.map(String).slice(0, 3) : [],
        };
      } catch (e) {
        if (e.code === "TIMEOUT") { console.warn("[FruitLife]", e.message); lastErr = e; continue; }   // try the next model
        throw e;
      }
    }
    throw lastErr || new Error("Identification failed.");
  } catch (err) {
    if (err instanceof TypeError) {
      console.error("[FruitLife] network error:", err);
      throw new Error("Cannot reach Google (network blocked?). Try another network.");
    }
    throw err;
  }
}

function identifyItem(it) {
  if (!CONFIG.ID_API_KEY) return Promise.resolve();   // identification switched off
  it.identPromise = runIdentify(it);
  return it.identPromise;
}

async function runIdentify(it) {
  it.ident = { status: "pending" };
  refreshBadge(it);
  try {
    const r = await identifyFruit(it.file, (msg) => {
      if (!state.items.includes(it)) return;
      it.ident = { status: "pending", msg };
      refreshBadge(it);
    });
    if (!state.items.includes(it)) return;        // removed meanwhile
    it.ident = r.supported
      ? { status: "done", fruit: r.fruit, confidence: r.confidence, reason: r.reason, freshness: r.status, days: r.days, tips: r.tips }
      : { status: "unsupported", label: r.fruit && r.fruit !== "None" ? `${r.fruit} (not supported)` : "No supported fruit found", reason: `Use: ${CONFIG.SUPPORTED_FRUITS.join(", ")}` };
  } catch (err) {
    it.ident = { status: "error", message: err.message || "Identification failed." };
  }
  if (state.items.includes(it)) refreshBadge(it);
}

el.previewContainer.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-remove]");
  if (btn) removeItem(Number(btn.dataset.remove));
});

/* =========================================================
   Upload input + drag & drop
   ========================================================= */
el.fruitInput.addEventListener("change", () => {
  addFiles(el.fruitInput.files);
  el.fruitInput.value = ""; // allow re-selecting the same file
});

["dragenter", "dragover"].forEach((evt) =>
  el.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    el.dropZone.classList.add("dragover");
  })
);
["dragleave", "drop"].forEach((evt) =>
  el.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    el.dropZone.classList.remove("dragover");
  })
);
el.dropZone.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));

// stop the browser from opening a file dropped outside the drop zone
["dragover", "drop"].forEach((evt) =>
  window.addEventListener(evt, (e) => {
    if (!el.dropZone.contains(e.target)) e.preventDefault();
  })
);

/* =========================================================
   Camera
   ========================================================= */
function setCameraUI(active) {
  el.cameraVideo.classList.toggle("hidden", !active);
  el.liveIndicator.classList.toggle("hidden", !active);
  el.cameraPlaceholder.classList.toggle("hidden", active);
  el.switchCameraBtn.disabled = !active;
  el.captureBtn.disabled = !active;
  el.stopCameraBtn.disabled = !active;
}

async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    el.cameraHelp.textContent = "Camera is not available. Use HTTPS or localhost, or upload an image instead.";
    showError("This browser or connection does not allow camera access.");
    return;
  }
  stopCamera(false);
  el.cameraPanel.classList.remove("hidden");
  el.cameraHelp.textContent = "Requesting camera permission…";

  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: state.facingMode }, width: { ideal: 1280 }, height: { ideal: 960 } },
      audio: false,
    });
    el.cameraVideo.srcObject = state.stream;
    await el.cameraVideo.play().catch(() => {});
    setCameraUI(true);
    el.cameraHelp.textContent = "Camera is live. Keep the fruit centred and well lit, then capture.";
  } catch (err) {
    setCameraUI(false);
    el.cameraPanel.classList.add("hidden");
    const messages = {
      NotAllowedError: "Camera permission was denied. Allow access in your browser settings and try again.",
      NotFoundError: "No camera was found on this device.",
      NotReadableError: "The camera is being used by another app.",
      OverconstrainedError: "The requested camera is not available.",
    };
    const msg = messages[err.name] || "Could not start the camera.";
    el.cameraHelp.textContent = msg;
    showError(msg);
  }
}

function stopCamera(updateText = true) {
  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
  }
  el.cameraVideo.srcObject = null;
  setCameraUI(false);
  el.cameraPanel.classList.add("hidden");
  if (updateText) el.cameraHelp.textContent = "Camera access requires HTTPS or localhost and your permission.";
}

function switchCamera() {
  state.facingMode = state.facingMode === "environment" ? "user" : "environment";
  startCamera();
}

function captureImage() {
  const video = el.cameraVideo;
  if (!state.stream || !video.videoWidth) {
    showError("Camera is not ready yet. Please wait a moment.");
    return;
  }
  const canvas = el.captureCanvas;
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);

  canvas.toBlob((blob) => {
    if (!blob) { showError("Could not capture the image. Try again."); return; }
    const file = new File([blob], `capture-${Date.now()}.jpg`, { type: "image/jpeg" });
    addFiles([file]);
    if (state.mode === "single") stopCamera(false);   // one photo is enough, close the camera
    el.cameraHelp.textContent = "Image captured and added to the queue.";
  }, "image/jpeg", 0.92);
}

el.startCameraBtn.addEventListener("click", startCamera);
el.uploadBtn.addEventListener("click", () => el.fruitInput.click());   // opens the gallery / file picker
el.switchCameraBtn.addEventListener("click", switchCamera);
el.captureBtn.addEventListener("click", captureImage);
el.stopCameraBtn.addEventListener("click", () => stopCamera());
window.addEventListener("beforeunload", () => stopCamera(false));
document.addEventListener("visibilitychange", () => {
  if (document.hidden && state.stream) stopCamera();
});

/* =========================================================
   Analysis
   ========================================================= */
async function analyze() {
  if (state.busy || !state.items.length) return;
  clearError();
  hideResults();
  setBusy(true);

  try {
    let raw;
    if (CONFIG.DEMO_MODE) raw = await demoPredict(state.items);
    else {
      try { raw = await callBackend(state.items); }
      catch (err) {
        if (err.code !== "NO_SERVER") throw err;
        if (!CONFIG.ID_API_KEY) {
          throw new Error("The prediction server (" + CONFIG.API_URL + ") is not running. Start it, or paste your Gemini key in ID_API_KEY (script.js) to get results without a server.");
        }
        raw = await resultsFromIdentification(state.items);   // no backend: use the AI identification
      }
    }
    const results = normalizeResults(raw, state.items);
    if (!results.length) throw new Error("The server returned no results.");
    renderResults(results);
  } catch (err) {
    const msg = err.name === "AbortError"
      ? "The server took too long to respond. Please try again."
      : err.message || "Something went wrong while analyzing.";
    showError(msg);
  } finally {
    setBusy(false);
  }
}

function setBusy(busy) {
  state.busy = busy;
  el.loading.classList.toggle("hidden", !busy);
  el.analyzeBtn.disabled = busy || state.items.length === 0;
  el.analyzeBtn.firstChild.textContent = busy ? "Analyzing… " : "Analyze freshness ";
}

async function callBackend(items) {
  const form = new FormData();
  items.forEach((it) => form.append(CONFIG.FIELD_NAME, it.file, it.file.name));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.TIMEOUT_MS);

  try {
    const res = await fetch(CONFIG.API_URL, { method: "POST", body: form, signal: controller.signal });
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json()).detail || ""; } catch (_) {}
      throw new Error(`Server error (${res.status}). ${typeof detail === "string" ? detail : ""}`.trim());
    }
    return await res.json();
  } catch (err) {
    if (err instanceof TypeError) {
      const e = new Error("Cannot reach the AI server. Check that it is running and that CORS is enabled.");
      e.code = "NO_SERVER";
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* Build results from the Gemini identification when no backend server is available */
async function resultsFromIdentification(items) {
  await Promise.all(items.map((it) => (!it.ident || it.ident.status === "error") ? identifyItem(it) : it.identPromise));
  const bad = items.find((it) => it.ident && it.ident.status === "error");
  if (bad) throw new Error(bad.ident.message);
  return {
    results: items.map((it) => {
      const s = it.ident || {};
      if (s.status !== "done") return { filename: it.file.name, fruit: s.label || "Not a fruit" };   // shown as rejected
      return {
        filename: it.file.name,
        fruit: s.fruit,
        confidence: s.confidence,
        remaining_days: s.days,
        freshness_status: s.freshness,
        storage_tips: s.tips,
      };
    }),
  };
}

/* Fake results so you can test the interface without a backend */
function demoPredict(items) {
  const fruits = ["Banana", "Apple", "Mango", "Orange", "Grapes", "Papaya", "Guava", "Pomegranate"];
  const tips = [
    "Store at room temperature away from direct sunlight.",
    "Keep in the refrigerator crisper drawer to slow ripening.",
    "Keep away from ethylene-producing fruits.",
  ];
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve({
        results: items.map((it) => {
          const days = Math.floor(Math.random() * 9);
          return {
            filename: it.file.name,
            fruit: fruits[Math.floor(Math.random() * fruits.length)],
            confidence: 0.82 + Math.random() * 0.17,
            remaining_days: days,
            freshness_status: days >= 5 ? "Fresh" : days >= 2 ? "Ripe" : days >= 1 ? "Overripe" : "Rotten",
            storage_tips: tips,
          };
        }),
      });
    }, 1800);
  });
}

/* Accept several response shapes and convert to one clean format */
function normalizeResults(raw, items) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw && Array.isArray(raw.results)) list = raw.results;
  else if (raw && Array.isArray(raw.predictions)) list = raw.predictions;
  else if (raw && typeof raw === "object") list = [raw];

  return list.map((r, i) => {
    let conf = Number(r.confidence ?? r.score ?? r.probability);
    if (Number.isFinite(conf)) conf = conf <= 1 ? conf * 100 : conf;
    else conf = null;

    const days = Number(r.remaining_days ?? r.remainingDays ?? r.shelf_life_days ?? r.days_left);
    let tips = r.storage_tips ?? r.storageTips ?? r.tips ?? r.recommendation ?? [];
    if (typeof tips === "string") tips = [tips];

    return {
      image: items[i] ? items[i].url : null,
      filename: r.filename ?? (items[i] ? items[i].file.name : `Image ${i + 1}`),
      fruit: r.fruit ?? r.fruit_name ?? r.label ?? r.class
        ?? (items[i] && items[i].ident && items[i].ident.fruit) ?? "Unknown fruit",
      confidence: conf,
      days: Number.isFinite(days) ? days : null,
      status: r.freshness_status ?? r.freshness ?? r.status ?? null,
      tips: Array.isArray(tips) ? tips : [],
      supported: r.supported,
      reason: r.reason ?? "",
    };
  });
}

/* =========================================================
   Rendering results
   ========================================================= */
function statusClass(status, days) {
  const s = String(status || "").toLowerCase();
  if (/(rotten|spoil|expired|bad|unsafe)/.test(s)) return "danger";
  if (/(over|\bripe|medium|moderate|warning|soon|cannot)/.test(s)) return "warning";
  if (/(fresh|good|unripe|healthy)/.test(s)) return "";
  if (days !== null) return days <= 1 ? "danger" : days <= 3 ? "warning" : "";
  return "";
}

const isRejected = (r) => r.supported === false || (r.supported === undefined && r.days === null && !r.status);

function renderResults(allResults) {
  const rejected = allResults.filter(isRejected);
  const results = allResults.filter((r) => !isRejected(r));
  const withDays = results.filter((r) => r.days !== null);
  const avgDays = withDays.length ? (withDays.reduce((s, r) => s + r.days, 0) / withDays.length).toFixed(1) : "–";
  const attention = results.filter((r) => statusClass(r.status, r.days) !== "").length;
  const uniqueFruits = new Set(results.map((r) => r.fruit.toLowerCase())).size;
  const rejectedHTML = rejected.map((r) => `
      <article class="result-card rejected-card">
        ${r.image ? `<img src="${r.image}" alt="Not a fruit">` : ""}
        <h3>Not a recognised fruit</h3>
        <p>${escapeHTML(r.filename)}</p>
        <div style="padding:0 18px 16px;color:var(--ink-soft);font-size:.86rem">
          <span class="badge warning">Rejected</span>
          <p style="margin:10px 0 0">This image was not accepted. Upload a clear photo of a fruit.</p>
        </div>
      </article>`).join("");

  el.summaryContainer.innerHTML = `
    <div class="summary-card"><strong>${allResults.length}</strong><span>Images analyzed</span></div>
    <div class="summary-card"><strong>${uniqueFruits}</strong><span>Fruit type${uniqueFruits > 1 ? "s" : ""} identified</span></div>
    <div class="summary-card"><strong>${avgDays}${avgDays === "–" ? "" : " d"}</strong><span>Average shelf life left</span></div>
    <div class="summary-card"><strong>${attention}</strong><span>Need attention soon</span></div>
    ${rejected.length ? `<div class="summary-card"><strong>${rejected.length}</strong><span>Rejected (not fruit)</span></div>` : ""}`;

  el.resultsContainer.innerHTML = results.map((r, i) => {
    const cls = statusClass(r.status, r.days);
    const pct = r.days === null ? 0 : Math.min(100, Math.round((r.days / 10) * 100));
    const tipsHTML = r.tips.length
      ? `<ul style="margin:0;padding:0 18px 16px 36px;font-size:.84rem;color:var(--ink-soft)">
           ${r.tips.map((t) => `<li>${escapeHTML(t)}</li>`).join("")}
         </ul>`
      : "";

    return `
      <article class="result-card" style="animation-delay:${i * 80}ms">
        ${r.image ? `<img src="${r.image}" alt="${escapeHTML(r.fruit)}">` : ""}
        <h3>${escapeHTML(r.fruit)}</h3>
        <p>${escapeHTML(r.filename)}${r.confidence !== null ? ` · ${r.confidence.toFixed(1)}% confidence` : ""}</p>
        <div style="padding:0 18px 12px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          ${r.status ? `<span class="badge ${cls}">${escapeHTML(r.status)}</span>` : ""}
          ${r.days !== null
            ? `<strong style="font-size:1.05rem">${r.days} day${r.days === 1 ? "" : "s"} left</strong>`
            : `<span style="color:var(--ink-soft);font-size:.84rem">Shelf life not provided</span>`}
        </div>
        ${r.reason ? `<p><b>Observed:</b> ${escapeHTML(r.reason)}</p>` : ""}
        ${r.days !== null ? `<progress max="100" value="${pct}"></progress>` : ""}
        ${tipsHTML}
      </article>`;
  }).join("") + rejectedHTML;

  el.resultsSection.classList.remove("hidden");
  el.resultsSection.scrollIntoView({ behavior: "smooth", block: "start" });
}

function hideResults() {
  el.resultsSection.classList.add("hidden");
  el.summaryContainer.innerHTML = "";
  el.resultsContainer.innerHTML = "";
}

/* =========================================================
   Wire up events + initial state
   ========================================================= */
el.singleTab.addEventListener("click", () => setMode("single"));
el.batchTab.addEventListener("click", () => setMode("batch"));
el.clearBtn.addEventListener("click", clearAll);
el.analyzeBtn.addEventListener("click", analyze);

setMode("single");
setCameraUI(false);
/* Smooth scroll to the part of the page that a button opens */
function scrollToPart(selector, block = "start") {
  // wait a moment so a hidden panel is visible before scrolling
  setTimeout(() => document.querySelector(selector)?.scrollIntoView({ behavior: "smooth", block }), 150);
}
el.singleTab.addEventListener("click", () => scrollToPart(".mode-banner"));
el.batchTab.addEventListener("click", () => scrollToPart(".mode-banner"));
el.startCameraBtn.addEventListener("click", () => scrollToPart("#cameraPanel"));
el.fruitInput.addEventListener("change", () => scrollToPart(".queue-section", "center"));
el.dropZone.addEventListener("drop", () => scrollToPart(".queue-section", "center"));
el.analyzeBtn.addEventListener("click", () => scrollToPart("#loading:not(.hidden)", "center"));

// The loading box disappears after results are drawn, so align the results again then
new MutationObserver(() => {
  const loading = document.getElementById("loading");
  if (loading.classList.contains("hidden") && !el.resultsSection.classList.contains("hidden")) {
    scrollToPart("#resultsSection");
  }
}).observe(document.getElementById("loading"), { attributes: true, attributeFilter: ["class"] });
