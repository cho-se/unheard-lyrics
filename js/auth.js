import {
  API_BASE_URL,
  STORAGE_TOKEN_KEY,
  AVATAR_PRESETS,
  resolveAvatarSrc,
} from "./config.js?v=20261228c";
import { t, onLanguageChange } from "./i18n.js?v=20261228c";

const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const MAX_WEBP_BYTES = 50 * 1024;

let currentUser = null;
let selectedPreset = "star-guitar";
let pendingCustomWebpBlob = null;
let pendingCustomPreviewUrl = null;
let pendingAfterAuthCallback = null;
let lastFocusedBeforeModal = null;
let accModalCloseTimer = 0;
const authListeners = new Set();

export function getCurrentUser() {
  return currentUser;
}

export function getAuthToken() {
  return localStorage.getItem(STORAGE_TOKEN_KEY) || null;
}

export function onAuthChange(fn) {
  authListeners.add(fn);
}

function notifyAuthChange() {
  authListeners.forEach((fn) => fn(currentUser));
}

async function compressImageToWebp(file) {
  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image_decode_failed"));
      el.src = bitmapUrl;
    });

    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas_unavailable");

    const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
    const sx = ((img.naturalWidth || img.width) - side) / 2;
    const sy = ((img.naturalHeight || img.height) - side) / 2;

    ctx.fillStyle = "#0A0A0A";
    ctx.fillRect(0, 0, 128, 128);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, 128, 128);

    for (const q of [0.86, 0.72, 0.58, 0.42, 0.28]) {
      const blob = await new Promise((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/webp", q)
      );
      if (blob && blob.type === "image/webp" && blob.size <= MAX_WEBP_BYTES) {
        return blob;
      }
    }
    throw new Error("webp_too_large");
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

function downloadKeyFile(username, token) {
  const lines = [
    "UNHEARD ACCOUNT KEY",
    "===================",
    `Username : @${username}`,
    `Token    : ${token}`,
    `Ecosystem: https://cho-se.github.io/unheard/`,
    "",
    "Keep this file safe. There is no email or password recovery.",
  ];
  const blob = new Blob([lines.join("\n") + "\n"], {
    type: "text/plain;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "unheard-key.txt";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyToClipboard(text, btn, defaultLabelKey = "btnCopyKey", copiedKey = "btnCopied") {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }

  if (btn) {
    btn.textContent = t(copiedKey);
    btn.disabled = true;
    setTimeout(() => {
      btn.disabled = false;
      btn.textContent = t(defaultLabelKey);
    }, 1600);
  }
}

function setStatus(el, msg, isError = true) {
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = "";
    el.classList.remove("is-error", "is-ok");
    return;
  }
  el.hidden = false;
  el.textContent = msg;
  el.classList.toggle("is-error", isError);
  el.classList.toggle("is-ok", !isError);
}

function renderHeaderAccountBtn() {
  const btn = document.getElementById("account-trigger-btn");
  if (!btn) return;
  btn.replaceChildren();

  if (currentUser) {
    btn.classList.add("has-session");
    const img = document.createElement("img");
    img.className = "avatar-mini";
    img.src = resolveAvatarSrc(currentUser.avatar_url, Boolean(currentUser._bust));
    img.alt = `@${currentUser.username}`;
    img.width = 22;
    img.height = 22;

    const span = document.createElement("span");
    span.textContent = `@${currentUser.username}`;
    btn.append(img, span);
  } else {
    btn.classList.remove("has-session");
    const span = document.createElement("span");
    span.textContent = t("btnAccount");
    btn.appendChild(span);
  }
}

function clearPendingPhoto() {
  pendingCustomWebpBlob = null;
  if (pendingCustomPreviewUrl) {
    URL.revokeObjectURL(pendingCustomPreviewUrl);
    pendingCustomPreviewUrl = null;
  }
  const wrap = document.getElementById("custom-photo-preview");
  const input = document.getElementById("register-photo-input");
  if (wrap) wrap.hidden = true;
  if (input) input.value = "";
}

function renderPresetGrid() {
  const grid = document.getElementById("avatar-preset-grid");
  if (!grid) return;
  grid.replaceChildren();

  AVATAR_PRESETS.forEach((p) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const selected = !pendingCustomWebpBlob && selectedPreset === p.id;
    btn.className = `preset-btn${selected ? " is-selected" : ""}`;
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", String(selected));
    btn.setAttribute("aria-label", t(p.labelKey));
    btn.title = t(p.labelKey);

    const img = document.createElement("img");
    img.src = p.src;
    img.alt = t(p.labelKey);
    img.width = 40;
    img.height = 40;
    btn.appendChild(img);

    btn.addEventListener("click", () => {
      selectedPreset = p.id;
      clearPendingPhoto();
      renderPresetGrid();
    });
    grid.appendChild(btn);
  });
}

function showAccountView(view) {
  const map = {
    auth: document.getElementById("acc-view-auth"),
    key: document.getElementById("acc-view-key"),
    profile: document.getElementById("acc-view-profile"),
  };
  Object.entries(map).forEach(([k, el]) => {
    if (el) el.hidden = k !== view;
  });
}

function switchAuthTab(tab) {
  const btnRes = document.getElementById("tab-btn-restore");
  const btnReg = document.getElementById("tab-btn-register");
  const panRes = document.getElementById("panel-restore");
  const panReg = document.getElementById("panel-register");
  const isRes = tab === "restore";

  if (btnRes && btnReg && panRes && panReg) {
    btnRes.classList.toggle("is-active", isRes);
    btnReg.classList.toggle("is-active", !isRes);
    btnRes.setAttribute("aria-selected", String(isRes));
    btnReg.setAttribute("aria-selected", String(!isRes));
    panRes.hidden = !isRes;
    panReg.hidden = isRes;
  }
  setStatus(document.getElementById("restore-status"), "");
  setStatus(document.getElementById("register-status"), "");
}

function populateProfileView() {
  if (!currentUser) return;
  const token = getAuthToken() || "";
  const img = document.getElementById("profile-view-avatar");
  const handle = document.getElementById("profile-view-handle");
  const code = document.getElementById("profile-view-token");

  if (img) img.src = resolveAvatarSrc(currentUser.avatar_url, Boolean(currentUser._bust));
  if (handle) handle.textContent = `@${currentUser.username}`;
  if (code) code.textContent = token;
  setStatus(document.getElementById("profile-status"), "");
}

export function openAccountModal(withNotice = false) {
  const backdrop = document.getElementById("account-modal-backdrop");
  const notice = document.getElementById("auth-required-banner");
  if (!backdrop) return;

  clearTimeout(accModalCloseTimer);
  lastFocusedBeforeModal = document.activeElement;
  backdrop.hidden = false;
  void backdrop.offsetWidth;
  backdrop.classList.add("is-open");
  document.body.classList.add("modal-open");

  if (notice) {
    notice.hidden = !withNotice;
  }

  if (currentUser) {
    populateProfileView();
    showAccountView("profile");
  } else {
    showAccountView("auth");
    switchAuthTab("restore");
  }

  document.getElementById("acc-modal-close")?.focus();
}

export function closeAccountModal() {
  const backdrop = document.getElementById("account-modal-backdrop");
  if (!backdrop || backdrop.hidden) return;
  backdrop.classList.remove("is-open");

  if (document.getElementById("upload-modal-backdrop")?.hidden !== false) {
    document.body.classList.remove("modal-open");
  }

  clearTimeout(accModalCloseTimer);
  accModalCloseTimer = window.setTimeout(() => {
    backdrop.hidden = true;
  }, 190);

  if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === "function") {
    lastFocusedBeforeModal.focus();
  }
}

export function requireAuth(callback) {
  if (currentUser && getAuthToken()) {
    callback();
    return;
  }
  pendingAfterAuthCallback = callback;
  openAccountModal(true);
}

function runPendingAuthCallback() {
  if (pendingAfterAuthCallback && currentUser) {
    const fn = pendingAfterAuthCallback;
    pendingAfterAuthCallback = null;
    fn();
  }
}

async function uploadAvatarBlob(token, blob) {
  const res = await fetch(`${API_BASE_URL}/api/profile/avatar`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "image/webp",
    },
    body: blob,
  });
  if (!res.ok) throw new Error("avatar_upload_failed");
  return res.json();
}

export async function verifySession() {
  const token = getAuthToken();
  if (!token) {
    currentUser = null;
    renderHeaderAccountBtn();
    notifyAuthChange();
    return;
  }

  try {
    const res = await fetch(`${API_BASE_URL}/api/auth/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      localStorage.removeItem(STORAGE_TOKEN_KEY);
      currentUser = null;
    } else if (res.ok) {
      currentUser = await res.json();
    }
  } catch {
    // Keep offline resilient
  }
  renderHeaderAccountBtn();
  notifyAuthChange();
}

export async function initAuth() {
  renderPresetGrid();
  renderHeaderAccountBtn();

  onLanguageChange(() => {
    renderPresetGrid();
    renderHeaderAccountBtn();
  });

  const backdrop = document.getElementById("account-modal-backdrop");
  document.getElementById("account-trigger-btn")?.addEventListener("click", () => {
    pendingAfterAuthCallback = null;
    openAccountModal(false);
  });
  document.getElementById("acc-modal-close")?.addEventListener("click", () => {
    pendingAfterAuthCallback = null;
    closeAccountModal();
  });
  backdrop?.addEventListener("click", (e) => {
    if (e.target === backdrop) {
      pendingAfterAuthCallback = null;
      closeAccountModal();
    }
  });

  document.getElementById("tab-btn-restore")?.addEventListener("click", () => switchAuthTab("restore"));
  document.getElementById("tab-btn-register")?.addEventListener("click", () => switchAuthTab("register"));

  // Restore form
  const resForm = document.getElementById("restore-form");
  const resStatus = document.getElementById("restore-status");
  const resBtn = document.getElementById("restore-submit-btn");

  resForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setStatus(resStatus, "");
    const input = document.getElementById("restore-token-input");
    const rawToken = (input?.value || "").trim().toUpperCase();
    if (!rawToken) {
      setStatus(resStatus, t("errInvalidToken"), true);
      return;
    }

    if (resBtn) {
      resBtn.disabled = true;
      resBtn.textContent = t("btnSubmitting");
    }

    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/verify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rawToken}` },
      });
      if (res.status === 401) {
        setStatus(resStatus, t("errInvalidToken"), true);
        return;
      }
      if (!res.ok) throw new Error("verify_failed");

      currentUser = await res.json();
      localStorage.setItem(STORAGE_TOKEN_KEY, rawToken);
      if (input) input.value = "";
      renderHeaderAccountBtn();
      notifyAuthChange();
      closeAccountModal();
      runPendingAuthCallback();
    } catch {
      setStatus(resStatus, t("errNetwork"), true);
    } finally {
      if (resBtn) {
        resBtn.disabled = false;
        resBtn.textContent = t("btnSubmitRestore");
      }
    }
  });

  // Register custom photo
  const regPhotoBtn = document.getElementById("register-photo-btn");
  const regPhotoInput = document.getElementById("register-photo-input");
  const regStatus = document.getElementById("register-status");

  regPhotoBtn?.addEventListener("click", () => regPhotoInput?.click());
  regPhotoInput?.addEventListener("change", async () => {
    const file = regPhotoInput.files?.[0];
    if (!file) return;
    setStatus(regStatus, "");
    try {
      const blob = await compressImageToWebp(file);
      clearPendingPhoto();
      pendingCustomWebpBlob = blob;
      pendingCustomPreviewUrl = URL.createObjectURL(blob);

      const wrap = document.getElementById("custom-photo-preview");
      const img = document.getElementById("custom-photo-img");
      const note = document.getElementById("custom-photo-note");
      if (img) img.src = pendingCustomPreviewUrl;
      if (note) {
        note.textContent = t("photoReadyNote", {
          size: Math.max(1, Math.round(blob.size / 1024)),
        });
      }
      if (wrap) wrap.hidden = false;
      renderPresetGrid();
    } catch (err) {
      const key =
        err instanceof Error && err.message === "webp_too_large"
          ? "errPhotoTooLarge"
          : "errPhotoProcess";
      setStatus(regStatus, t(key), true);
    }
  });

  // Register submit
  const regForm = document.getElementById("register-form");
  const regBtn = document.getElementById("register-submit-btn");

  regForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setStatus(regStatus, "");
    const input = document.getElementById("register-username-input");
    const clean = (input?.value || "").trim().replace(/^@/, "");
    if (!USERNAME_RE.test(clean)) {
      setStatus(regStatus, t("errInvalidUsername"), true);
      return;
    }

    if (regBtn) {
      regBtn.disabled = true;
      regBtn.textContent = t("btnSubmitting");
    }

    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: clean,
          avatar_preset: selectedPreset,
        }),
      });
      if (res.status === 409) {
        setStatus(regStatus, t("errUsernameTaken"), true);
        return;
      }
      if (res.status === 400) {
        setStatus(regStatus, t("errInvalidUsername"), true);
        return;
      }
      if (!res.ok) throw new Error("register_failed");

      const data = await res.json();
      const token = data.token;
      localStorage.setItem(STORAGE_TOKEN_KEY, token);

      let user = data.user || {
        id: data.id,
        username: data.username,
        avatar_url: data.avatar_url,
      };

      if (pendingCustomWebpBlob) {
        const av = await uploadAvatarBlob(token, pendingCustomWebpBlob);
        user = { ...user, avatar_url: av.avatar_url, _bust: true };
      }

      currentUser = user;
      clearPendingPhoto();
      if (input) input.value = "";
      renderHeaderAccountBtn();
      notifyAuthChange();

      const keyEl = document.getElementById("created-key-code");
      if (keyEl) keyEl.textContent = token;
      showAccountView("key");
    } catch {
      setStatus(regStatus, t("errNetwork"), true);
    } finally {
      if (regBtn) {
        regBtn.disabled = false;
        regBtn.textContent = t("btnSubmitRegister");
      }
    }
  });

  document.getElementById("btn-copy-created-key")?.addEventListener("click", (e) => {
    copyToClipboard(getAuthToken() || "", e.currentTarget, "btnCopyKey", "btnCopied");
  });
  document.getElementById("btn-download-created-key")?.addEventListener("click", () => {
    const token = getAuthToken();
    if (currentUser && token) downloadKeyFile(currentUser.username, token);
  });
  document.getElementById("btn-finish-created-key")?.addEventListener("click", () => {
    closeAccountModal();
    runPendingAuthCallback();
  });

  // Profile actions
  const profPhotoBtn = document.getElementById("profile-photo-btn");
  const profPhotoInput = document.getElementById("profile-photo-input");
  const profStatus = document.getElementById("profile-status");

  profPhotoBtn?.addEventListener("click", () => profPhotoInput?.click());
  profPhotoInput?.addEventListener("change", async () => {
    const file = profPhotoInput.files?.[0];
    const token = getAuthToken();
    if (!file || !token || !currentUser) return;
    setStatus(profStatus, "");
    profPhotoBtn.disabled = true;
    try {
      const blob = await compressImageToWebp(file);
      const updated = await uploadAvatarBlob(token, blob);
      currentUser = { ...currentUser, avatar_url: updated.avatar_url, _bust: true };
      renderHeaderAccountBtn();
      populateProfileView();
      notifyAuthChange();
      setStatus(profStatus, t("msgAvatarUpdated"), false);
    } catch (err) {
      const key =
        err instanceof Error && err.message === "webp_too_large"
          ? "errPhotoTooLarge"
          : "errPhotoProcess";
      setStatus(profStatus, t(key), true);
    } finally {
      profPhotoBtn.disabled = false;
      profPhotoInput.value = "";
    }
  });

  document.getElementById("btn-copy-profile-key")?.addEventListener("click", (e) => {
    copyToClipboard(getAuthToken() || "", e.currentTarget, "btnCopyKey", "btnCopied");
  });
  document.getElementById("btn-download-profile-key")?.addEventListener("click", () => {
    const token = getAuthToken();
    if (currentUser && token) downloadKeyFile(currentUser.username, token);
  });
  document.getElementById("btn-logout-account")?.addEventListener("click", () => {
    localStorage.removeItem(STORAGE_TOKEN_KEY);
    currentUser = null;
    renderHeaderAccountBtn();
    notifyAuthChange();
    closeAccountModal();
  });

  await verifySession();
}
