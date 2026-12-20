/**
 * Shared UI components: inline Lucide SVG icons (no emojis), theme toggle,
 * sticky glass header with avatar dropdown, sliding tab indicator, toasts,
 * accessible modal with focus trap & ESC, confirm modal, skeletons, empty states,
 * and the mandatory/editable SSC+HSC GPA modal.
 */
import { saveStudentGpa, updateUserProfile } from "./db.js";
import {
  $,
  calculateGpaMarks,
  el,
  formatError,
  getInitials,
  isValidGpaInput,
  sanitizeHttpUrl,
  sanitizeName,
} from "./utils.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_PATHS = {
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  checkCircle: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  book: '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/>',
  history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  trophy: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
  logOut: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  printer: '<path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6"/><rect x="6" y="14" width="12" height="8" rx="1"/>',
  medal: '<path d="M7.21 15 2.66 7.14a2 2 0 0 1 .13-2.2L4.4 2.8A2 2 0 0 1 6 2h12a2 2 0 0 1 1.6.8l1.6 2.14a2 2 0 0 1 .14 2.2L16.79 15"/><path d="M11 12 5.12 2.2"/><path d="m13 12 5.88-9.8"/><path d="M8 7h8"/><circle cx="12" cy="17" r="5"/><path d="M12 18v-2h-.5"/>',
  strike: '<path d="M16 4H9a3 3 0 0 0-2.83 4"/><path d="M14 12a4 4 0 0 1 0 8H6"/><line x1="4" x2="20" y1="12" y2="12"/>',
  cloudOff: '<path d="m2 2 20 20"/><path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193"/><path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  edit: '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>',
  arrowUp: '<path d="m18 15-6-6-6 6"/>',
  arrowDown: '<path d="m6 9 6 6 6-6"/>',
  gradCap: '<path d="M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z"/><path d="M22 10v6"/><path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5"/>',
};

/** @type {Map<string, SVGElement>} */
const iconTemplateCache = new Map();

/**
 * Renders a static Lucide-style inline SVG icon (only accepts known icon keys).
 * Uses cloned cached SVG templates for fast rendering across full-page exams.
 * @param {keyof typeof ICON_PATHS} name
 * @param {number} [size=18]
 */
export function icon(name, size = 18) {
  let tpl = iconTemplateCache.get(name);
  if (!tpl) {
    tpl = document.createElementNS(SVG_NS, "svg");
    tpl.setAttribute("viewBox", "0 0 24 24");
    tpl.setAttribute("fill", "none");
    tpl.setAttribute("stroke", "currentColor");
    tpl.setAttribute("stroke-width", "2");
    tpl.setAttribute("stroke-linecap", "round");
    tpl.setAttribute("stroke-linejoin", "round");
    tpl.setAttribute("aria-hidden", "true");
    const parser = new DOMParser();
    const doc = parser.parseFromString(
      `<svg xmlns="${SVG_NS}">${ICON_PATHS[name] || ""}</svg>`,
      "image/svg+xml"
    );
    for (const child of Array.from(doc.documentElement.childNodes)) {
      tpl.appendChild(document.importNode(child, true));
    }
    iconTemplateCache.set(name, tpl);
  }
  const svg = /** @type {SVGElement} */ (tpl.cloneNode(true));
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  return svg;
}

/** @returns {'light'|'dark'} */
export function getTheme() {
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/** @param {'light'|'dark'} theme */
export function setTheme(theme) {
  if (theme === "dark") {
    document.documentElement.setAttribute("data-theme", "dark");
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
  try {
    localStorage.setItem("jud_theme", theme);
  } catch {
    // ignore storage errors
  }
  document.querySelectorAll("[data-theme-toggle]").forEach((btn) => syncThemeButton(btn));
}

function syncThemeButton(btn) {
  const dark = getTheme() === "dark";
  btn.replaceChildren(icon(dark ? "sun" : "moon", 18));
  btn.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
  btn.setAttribute("title", dark ? "Light mode" : "Dark mode");
}

/** @param {HTMLElement|null} btn */
export function wireThemeButton(btn) {
  if (!btn) return;
  btn.setAttribute("data-theme-toggle", "");
  syncThemeButton(btn);
  btn.onclick = (event) => {
    const nextTheme = getTheme() === "dark" ? "light" : "dark";
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setTheme(nextTheme);
      return;
    }

    const rect = btn.getBoundingClientRect();
    const x = Number.isFinite(event.clientX) && event.clientX > 0 ? event.clientX : rect.left + rect.width / 2;
    const y = Number.isFinite(event.clientY) && event.clientY > 0 ? event.clientY : rect.top + rect.height / 2;
    const root = document.documentElement;
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y)) + 24;
    root.style.setProperty("--theme-origin-x", `${x}px`);
    root.style.setProperty("--theme-origin-y", `${y}px`);
    root.style.setProperty("--theme-reveal-radius", `${radius}px`);

    // View Transitions keeps the current page visible underneath the expanding
    // new-theme snapshot; no blank overlay or intermediate empty screen.
    if (typeof document.startViewTransition === "function") {
      const transition = document.startViewTransition(() => setTheme(nextTheme));
      transition.finished.finally(() => {
        root.style.removeProperty("--theme-origin-x");
        root.style.removeProperty("--theme-origin-y");
        root.style.removeProperty("--theme-reveal-radius");
      });
    } else {
      setTheme(nextTheme);
      root.classList.add("theme-colour-transition");
      window.setTimeout(() => root.classList.remove("theme-colour-transition"), 700);
    }
  };
}

/**
 * Displays a transient toast notification.
 * @param {string} message
 * @param {'info'|'success'|'warning'|'danger'} [variant='info']
 * @param {number} [durationMs=4000]
 */
export function toast(message, variant = "info", durationMs = 4000) {
  const region = $("toastRegion");
  if (!region) return;
  const iconName =
    variant === "success"
      ? "checkCircle"
      : variant === "warning" || variant === "danger"
        ? "alert"
        : "info";
  const item = el(
    "div",
    { class: `toast toast-${variant}`, role: variant === "danger" ? "alert" : "status" },
    icon(iconName, 18),
    el("span", { style: { flex: "1" }, text: message }),
    el(
      "button",
      {
        type: "button",
        class: "btn btn-ghost btn-icon-sm",
        "aria-label": "Dismiss notification",
        style: { width: "26px", height: "26px", minHeight: "26px" },
        onClick: () => item.remove(),
      },
      icon("x", 14)
    )
  );
  region.appendChild(item);
  if (durationMs > 0) {
    setTimeout(() => item.remove(), durationMs);
  }
}

/**
 * Sets or clears loading spinner state on a button.
 * @param {HTMLButtonElement|null} btn
 * @param {boolean} loading
 */
export function setButtonLoading(btn, loading) {
  if (!btn) return;
  btn.disabled = loading;
  btn.classList.toggle("is-loading", loading);
}

/**
 * Builds an avatar element using validated photoURL or initials fallback.
 * @param {string} name
 * @param {string|null|undefined} photoURL
 */
export function createAvatar(name, photoURL) {
  const wrap = el("span", { class: "avatar", "aria-hidden": "true" });
  const safeUrl = (typeof photoURL === "string" && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(photoURL) && photoURL.length <= 60000) ? photoURL : sanitizeHttpUrl(photoURL);
  if (safeUrl) {
    const img = el("img", { src: safeUrl, alt: "", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => {
      wrap.replaceChildren(document.createTextNode(getInitials(name)));
    });
    wrap.appendChild(img);
  } else {
    wrap.textContent = getInitials(name);
  }
  return wrap;
}

/**
 * Renders the shared sticky navigation header.
 * @param {HTMLElement|null} container
 * @param {{ user: any, isAdmin: boolean, active: 'home'|'history'|'leaderboard'|'admin'|'exam'|'result', onSignOut: Function }} opts
 */
export function renderHeader(container, { user, isAdmin, active, onSignOut }) {
  if (!container) return;
  const displayName = sanitizeName(user?.displayName || user?.email);
  const homeHref = isAdmin ? "./index.html?view=student" : "./index.html";

  const navLinks = [
    { key: "home", label: "My Exams", href: homeHref, icon: "book" },
    { key: "history", label: "History", href: "./history.html", icon: "history" },
    { key: "leaderboard", label: "Leaderboard", href: "./leaderboard.html", icon: "trophy" },
  ];
  if (isAdmin) {
    navLinks.push({ key: "admin", label: "Admin", href: "./admin.html", icon: "shield" });
  }

  const nav = el(
    "nav",
    { class: "site-nav", "aria-label": "Primary navigation" },
    navLinks.map((item) =>
      el("a", {
        href: item.href,
        text: item.label,
        "aria-current": active === item.key ? "page" : null,
      })
    )
  );

  const themeBtn = el("button", { type: "button", class: "btn btn-ghost btn-icon" });
  wireThemeButton(themeBtn);

  const dropdown = el(
    "div",
    { class: "dropdown", role: "menu", hidden: true },
    el(
      "div",
      { class: "dropdown-head" },
      el("strong", { text: displayName }),
      el("span", { text: user?.email || "" })
    ),
    navLinks.map((item) =>
      el(
        "a",
        { class: "dropdown-item", href: item.href, role: "menuitem" },
        icon(item.icon, 16),
        el("span", { text: item.label })
      )
    ),
    el(
      "button",
      {
        type: "button",
        class: "dropdown-item",
        role: "menuitem",
        onClick: () => {
          dropdown.hidden = true;
          openEditProfileModal(user, () => renderHeader(container, { user, isAdmin, active, onSignOut }));
        },
      },
      icon("edit", 16),
      el("span", { text: "Profile & GPA" })
    ),
    el(
      "button",
      {
        type: "button",
        class: "dropdown-item danger",
        role: "menuitem",
        onClick: async () => {
          dropdown.hidden = true;
          const confirmed = await confirmModal({
            title: "Sign out?",
            message: "Are you sure you want to sign out of your JU-D account?",
            confirmLabel: "Yes, sign out",
            cancelLabel: "Stay signed in",
            danger: true,
          });
          if (confirmed) await onSignOut();
        },
      },
      icon("logOut", 16),
      el("span", { text: "Sign out" })
    )
  );

  const menuBtn = el(
    "button",
    {
      type: "button",
      class: "user-menu-btn",
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      onClick: (e) => {
        e.stopPropagation();
        const open = dropdown.hidden;
        dropdown.hidden = !open;
        menuBtn.setAttribute("aria-expanded", String(open));
      },
    },
    createAvatar(displayName, user?.avatarDataUrl || user?.photoURL),
    el("span", { class: "user-menu-name", text: displayName }),
    icon("chevronDown", 14)
  );

  const menuWrap = el("div", { class: "user-menu" }, menuBtn, dropdown);

  if (container._judHeaderAbort) {
    container._judHeaderAbort.abort();
  }
  const abortCtrl = new AbortController();
  container._judHeaderAbort = abortCtrl;

  const closeMenu = (e) => {
    if (!menuWrap.contains(e.target)) {
      dropdown.hidden = true;
      menuBtn.setAttribute("aria-expanded", "false");
    }
  };
  document.addEventListener("click", closeMenu, { signal: abortCtrl.signal });
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        dropdown.hidden = true;
        menuBtn.setAttribute("aria-expanded", "false");
      }
    },
    { signal: abortCtrl.signal }
  );

  const brand = el(
    "a",
    { class: "brand", href: isAdmin ? "./admin.html" : "./index.html" },
    el("img", { class: "brand-mark-img", src: "./assets/images/jud-logo.svg", alt: "" }),
    el("span", { text: "JU-D Exam Portal" })
  );

  container.replaceChildren(
    el(
      "div",
      { class: "container site-header-inner" },
      brand,
      nav,
      el("div", { class: "header-actions" }, themeBtn, menuWrap)
    )
  );
}

/**
 * Profile editor shared by every authenticated page.
 * @param {any} user
 * @param {Function} onSaved
 */
function openEditProfileModal(user, onSaved) {
  const currentName = sanitizeName(user?.displayName || user?.email);
  let currentPhoto = user?.avatarDataUrl || sanitizeHttpUrl(user?.photoURL) || "";
  const nameInput = el("input", {
    type: "text", class: "input", maxlength: "120", value: currentName,
    autocomplete: "name", placeholder: "Your display name",
  });
  const photoInput = el("input", {
    type: "url", class: "input", value: sanitizeHttpUrl(user?.photoURL) || "",
    placeholder: "https://example.com/profile.jpg",
  });
  const fileInput = el("input", {
    type: "file", class: "input", accept: "image/png,image/jpeg,image/webp",
  });
  let sourceImage = null;
  let cropZoom = 1;
  let cropX = 0;
  let cropY = 0;
  let cropRotation = 0;
  const cropCanvas = el("canvas", { class: "profile-crop-canvas", width: "256", height: "256" });
  const cropPanel = el("div", { class: "profile-crop-panel" },
    el("div", { class: "profile-crop-heading" }, el("strong", { text: "Adjust your photo" }), el("span", { class: "muted text-xs", text: "Move and zoom directly on the photo" })),
    el("div", { class: "profile-crop-stage" }, cropCanvas, el("div", { class: "profile-crop-guide", "aria-hidden": "true" })),
    el("p", { class: "profile-crop-hint muted text-xs", text: "Drag the photo to move it · Scroll or pinch to zoom" }),
    el("div", { class: "row", style: { gap: "8px", flexWrap: "wrap" } },
      el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "− Zoom", onClick: () => { cropZoom = Math.max(1, Math.round((cropZoom - 0.15) * 100) / 100); renderCrop(); } }),
      el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "+ Zoom", onClick: () => { cropZoom = Math.min(4, Math.round((cropZoom + 0.15) * 100) / 100); renderCrop(); } }),
      el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Rotate 90°", onClick: () => { cropRotation = (cropRotation + 90) % 360; renderCrop(); } }),
      el("button", { type: "button", class: "btn btn-ghost btn-sm", text: "Reset", onClick: () => { cropZoom = 1; cropX = 0; cropY = 0; cropRotation = 0; renderCrop(); } })
    )
  );
  cropPanel.hidden = true;
  const renderCrop = () => {
    if (!sourceImage) return;
    clampCrop();
    const ctx = cropCanvas.getContext("2d");
    ctx.clearRect(0, 0, 256, 256);
    ctx.save();
    ctx.translate(128 + cropX, 128 + cropY);
    ctx.rotate(cropRotation * Math.PI / 180);
    const rotated = cropRotation % 180 !== 0;
    const w = rotated ? sourceImage.height : sourceImage.width;
    const h = rotated ? sourceImage.width : sourceImage.height;
    const scale = Math.max(256 / w, 256 / h) * cropZoom;
    ctx.scale(scale, scale);
    ctx.drawImage(sourceImage, -sourceImage.width / 2, -sourceImage.height / 2);
    ctx.restore();
    currentPhoto = cropCanvas.toDataURL("image/jpeg", 0.76);
    if (currentPhoto.length > 60000) {
      const compact = document.createElement("canvas");
      compact.width = 160; compact.height = 160;
      compact.getContext("2d").drawImage(cropCanvas, 0, 0, 160, 160);
      currentPhoto = compact.toDataURL("image/jpeg", 0.68);
    }
    photoInput.value = "";
    syncPreview();
  };
  const activePointers = new Map();
  let dragOrigin = null;
  let pinchOrigin = null;
  const clampCrop = () => {
    if (!sourceImage) return;
    const rotated = cropRotation % 180 !== 0;
    const w = rotated ? sourceImage.height : sourceImage.width;
    const h = rotated ? sourceImage.width : sourceImage.height;
    const scale = Math.max(256 / w, 256 / h) * cropZoom;
    const maxX = Math.max(0, (w * scale - 256) / 2);
    const maxY = Math.max(0, (h * scale - 256) / 2);
    cropX = Math.max(-maxX, Math.min(maxX, cropX));
    cropY = Math.max(-maxY, Math.min(maxY, cropY));
  };
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  cropCanvas.style.touchAction = "none"; cropCanvas.style.cursor = "grab";
  cropCanvas.addEventListener("pointerdown", (event) => {
    if (!sourceImage) return;
    event.preventDefault(); cropCanvas.setPointerCapture(event.pointerId);
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activePointers.size === 1) dragOrigin = { x: event.clientX, y: event.clientY, cropX, cropY };
    else if (activePointers.size === 2) {
      const pts = [...activePointers.values()];
      pinchOrigin = { distance: distance(pts[0], pts[1]), zoom: cropZoom }; dragOrigin = null;
    }
    cropCanvas.style.cursor = "grabbing";
  });
  cropCanvas.addEventListener("pointermove", (event) => {
    if (!activePointers.has(event.pointerId)) return;
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activePointers.size >= 2 && pinchOrigin) {
      const pts = [...activePointers.values()];
      cropZoom = Math.max(1, Math.min(4, pinchOrigin.zoom * distance(pts[0], pts[1]) / Math.max(1, pinchOrigin.distance)));
      renderCrop();
    } else if (dragOrigin) {
      const rect = cropCanvas.getBoundingClientRect();
      cropX = dragOrigin.cropX + (event.clientX - dragOrigin.x) * 256 / Math.max(1, rect.width);
      cropY = dragOrigin.cropY + (event.clientY - dragOrigin.y) * 256 / Math.max(1, rect.height);
      clampCrop(); renderCrop();
    }
  });
  const endPointer = (event) => {
    activePointers.delete(event.pointerId); pinchOrigin = null;
    if (activePointers.size === 1) {
      const [pt] = activePointers.values(); dragOrigin = { x: pt.x, y: pt.y, cropX, cropY };
    } else { dragOrigin = null; cropCanvas.style.cursor = "grab"; }
  };
  cropCanvas.addEventListener("pointerup", endPointer);
  cropCanvas.addEventListener("pointercancel", endPointer);
  cropCanvas.addEventListener("wheel", (event) => {
    if (!sourceImage) return;
    event.preventDefault();
    cropZoom = Math.max(1, Math.min(4, cropZoom * (event.deltaY < 0 ? 1.08 : 0.92)));
    renderCrop();
  }, { passive: false });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 8 * 1024 * 1024) {
      toast("Choose a JPG, PNG or WebP image smaller than 8 MB.", "danger");
      fileInput.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => toast("Could not read this image.", "danger");
    reader.onload = () => {
      const image = new Image();
      image.onerror = () => toast("Could not open this image.", "danger");
      image.onload = () => {
        sourceImage = image;
        cropZoom = 1; cropX = 0; cropY = 0; cropRotation = 0;
        cropPanel.hidden = false;
        renderCrop();
        toast("Photo loaded. Adjust the crop, then save your profile.", "success");
      };
      image.src = String(reader.result || "");
    };
    reader.readAsDataURL(file);
  });
  const preview = el(
    "div", { class: "row profile-preview", style: { alignItems: "center", gap: "12px" } },
    createAvatar(currentName, currentPhoto),
    el("strong", { text: currentName })
  );
  const syncPreview = () => {
    const name = sanitizeName(nameInput.value) || "Student";
    const photo = currentPhoto || sanitizeHttpUrl(photoInput.value);
    preview.replaceChildren(createAvatar(name, photo), el("strong", { text: name }));
  };
  nameInput.addEventListener("input", syncPreview);
  photoInput.addEventListener("input", () => { currentPhoto = ""; syncPreview(); });
  const gpa = user?.gpa || null;
  const gpaValues = el("p", {
    class: "text-xs muted profile-gpa-values",
    text: gpa
      ? "SSC " + Number(gpa.ssc).toFixed(2) + " · HSC " + Number(gpa.hsc).toFixed(2) + " · GPA Marks " + Number(gpa.gpaMarks).toFixed(2) + " / 10"
      : "Add your SSC and HSC GPA details here.",
  });
  const gpaBox = el("div", { class: "profile-gpa-box" },
    el("div", { class: "row-between" },
      el("strong", { text: "Admission GPA" }),
      el("button", {
        type: "button", class: "btn btn-secondary btn-sm", text: gpa ? "Update GPA" : "Add GPA",
        onClick: () => openGpaModal({
          initial: user?.gpa || null,
          required: false,
          onSave: async (calc) => {
            await saveStudentGpa(user.uid, calc);
            user.gpa = calc;
            gpaValues.textContent = "SSC " + calc.ssc.toFixed(2) + " · HSC " + calc.hsc.toFixed(2) + " · GPA Marks " + calc.gpaMarks.toFixed(2) + " / 10";
          },
        }),
      })
    ),
    gpaValues
  );
  const content = el(
    "div", { class: "stack-3" },
    preview,
    el("div", { class: "field" },
      el("label", { class: "field-label", text: "Display name" }), nameInput),
    el("div", { class: "field" },
      el("label", { class: "field-label", text: "Profile picture upload" }), fileInput, cropPanel),
    el("p", { class: "text-xs muted", text: "Crop, zoom, reposition and rotate your photo before saving." }),
    el("details", { class: "profile-url-fallback" },
      el("summary", { class: "field-label", text: "Or use a profile picture URL" }), photoInput),
    gpaBox
  );
  let modal;
  const saveBtn = el("button", {
    type: "button", class: "btn btn-primary", text: "Save profile",
    onClick: async () => {
      saveBtn.disabled = true;
      saveBtn.classList.add("is-loading");
      try {
        const result = await updateUserProfile({ name: nameInput.value, photoURL: currentPhoto.startsWith("data:image/jpeg;base64,") ? null : photoInput.value, avatarDataUrl: currentPhoto.startsWith("data:image/jpeg;base64,") ? currentPhoto : null });
        toast(
          result.failedEntries
            ? `Profile saved. Updated ${result.syncedEntries} leaderboard entries; ${result.failedEntries} could not be synced.`
            : "Profile and leaderboard updated successfully.",
          result.failedEntries ? "warning" : "success",
          5500
        );
        modal.close();
        user.photoURL = result.photoURL;
        user.avatarDataUrl = result.avatarDataUrl;
        if (onSaved) onSaved();
      } catch (err) {
        toast(formatError(err), "danger", 6000);
        saveBtn.disabled = false;
        saveBtn.classList.remove("is-loading");
      }
    },
  });
  modal = openModal({
    title: "Profile & GPA",
    subtitle: "Manage your personal details, profile picture, and admission GPA.",
    content,
    actions: [
      el("button", { type: "button", class: "btn btn-secondary", text: "Cancel", onClick: () => modal.close() }),
      saveBtn,
    ],
  });
}

/**
 * Animates a sliding underline indicator beneath the active tab.
 * @param {HTMLElement|null} tablist
 */
export function updateTabIndicator(tablist) {
  if (!tablist) return;
  const indicator = tablist.querySelector(".tab-indicator");
  const active = tablist.querySelector('[role="tab"][aria-selected="true"]');
  if (!indicator || !active) return;
  indicator.style.width = `${active.offsetWidth}px`;
  indicator.style.transform = `translateX(${active.offsetLeft}px)`;
}

/**
 * Opens an accessible modal dialog with focus trap and ESC handling.
 * @param {{ title: string, subtitle?: string, content: Node|Node[], actions?: Node[], dismissible?: boolean, size?: 'md'|'lg', onClose?: Function }} opts
 */
export function openModal({
  title,
  subtitle = "",
  content,
  actions = [],
  dismissible = true,
  size = "md",
  onClose,
}) {
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = `modal-title-${Math.random().toString(36).slice(2, 8)}`;

  const close = () => {
    document.removeEventListener("keydown", onKeyDown);
    backdrop.remove();
    if (prevFocus && document.contains(prevFocus)) prevFocus.focus();
    if (onClose) onClose();
  };

  const closeBtn = dismissible
    ? el(
        "button",
        {
          type: "button",
          class: "btn btn-ghost btn-icon-sm",
          "aria-label": "Close dialog",
          onClick: close,
        },
        icon("x", 18)
      )
    : null;

  const dialog = el(
    "div",
    {
      class: size === "lg" ? "modal modal-lg" : "modal",
      role: "dialog",
      "aria-modal": "true",
      "aria-labelledby": titleId,
      tabindex: "-1",
      onClick: (e) => e.stopPropagation(),
    },
    el(
      "div",
      { class: "modal-head" },
      el(
        "div",
        {},
        el("h2", { id: titleId, text: title }),
        subtitle ? el("p", { class: "muted text-sm mt-2", text: subtitle }) : null
      ),
      closeBtn
    ),
    el("div", { class: "modal-body" }, Array.isArray(content) ? content : [content]),
    actions.length ? el("div", { class: "modal-foot" }, actions) : null
  );

  const backdrop = el(
    "div",
    {
      class: "modal-backdrop",
      // Keep dialogs open when the backdrop is clicked. Close via the X button or Escape.
      onClick: (e) => e.stopPropagation(),
    },
    dialog
  );

  const getFocusable = () =>
    Array.from(
      dialog.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    );

  const onKeyDown = (e) => {
    if (e.key === "Escape" && dismissible) {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "Tab") {
      const nodes = getFocusable();
      if (!nodes.length) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  document.body.appendChild(backdrop);
  document.addEventListener("keydown", onKeyDown);
  const focusable = getFocusable();
  (focusable[0] || dialog).focus();

  return { close, dialog, backdrop };
}

/**
 * Shows a confirmation modal and resolves to true (confirm) or false (cancel).
 * @param {{ title: string, message: string, confirmLabel?: string, cancelLabel?: string, danger?: boolean }} opts
 */
export function confirmModal({
  title,
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  danger = false,
}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const modal = openModal({
      title,
      content: el("p", { class: "muted text-sm", text: message }),
      actions: [
        el("button", {
          type: "button",
          class: "btn btn-secondary",
          text: cancelLabel,
          onClick: () => {
            // Settle before close(): openModal invokes onClose synchronously.
            finish(false);
            modal.close();
          },
        }),
        el("button", {
          type: "button",
          class: danger ? "btn btn-danger" : "btn btn-primary",
          text: confirmLabel,
          onClick: () => {
            // Settle before close(): otherwise onClose() wins and reports false.
            finish(true);
            modal.close();
          },
        }),
      ],
      onClose: () => finish(false),
    });
  });
}

/**
 * Renders card skeleton placeholders.
 * @param {HTMLElement} container
 * @param {number} [count=3]
 */
export function renderExamSkeletons(container, count = 3) {
  const nodes = [];
  for (let i = 0; i < count; i += 1) {
    nodes.push(
      el(
        "div",
        { class: "exam-card", "aria-hidden": "true" },
        el("div", { class: "skeleton skeleton-line", style: { width: "90px" } }),
        el("div", { class: "skeleton skeleton-title" }),
        el("div", { class: "skeleton skeleton-line" }),
        el("div", { class: "skeleton skeleton-line", style: { width: "65%" } }),
        el(
          "div",
          { class: "exam-card-foot" },
          el("div", { class: "skeleton skeleton-line", style: { width: "100px" } }),
          el("div", { class: "skeleton skeleton-btn" })
        )
      )
    );
  }
  container.replaceChildren(...nodes);
}

/**
 * Builds an empty state element with an inline SVG illustration.
 * @param {{ title: string, description: string, action?: Node|null }} opts
 */
export function createEmptyState({ title, description, action = null }) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 80 80");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");
  const parser = new DOMParser();
  const doc = parser.parseFromString(
    `<svg xmlns="${SVG_NS}">
      <rect x="12" y="14" width="56" height="52" rx="12" stroke="currentColor" stroke-width="2" stroke-dasharray="4 4"/>
      <rect x="22" y="28" width="24" height="6" rx="3" fill="currentColor" opacity="0.35"/>
      <rect x="22" y="40" width="36" height="5" rx="2.5" fill="currentColor" opacity="0.22"/>
      <rect x="22" y="50" width="28" height="5" rx="2.5" fill="currentColor" opacity="0.22"/>
    </svg>`,
    "image/svg+xml"
  );
  for (const child of Array.from(doc.documentElement.childNodes)) {
    svg.appendChild(document.importNode(child, true));
  }
  return el(
    "div",
    { class: "empty-state" },
    svg,
    el("h3", { text: title }),
    el("p", { text: description }),
    action
  );
}

/**
 * Opens the SSC + HSC GPA modal with live validation and live GPA marks preview.
 * @param {{ initial?: { ssc?: number, hsc?: number } | null, required?: boolean, title?: string, subtitle?: string, onSave: (calc: { ssc:number, hsc:number, gpaMarks:number, gpaMarksMilli:number }) => Promise<void> }} opts
 */
export function openGpaModal({
  initial = null,
  required = false,
  title = "Save your GPA",
  subtitle = "Enter or update your SSC and HSC GPA (0.00 to 5.00). You can update it anytime.",
  onSave,
}) {
  const sscInput = el("input", {
    id: "modalSscInput",
    class: "input mono",
    type: "number",
    min: "0",
    max: "5",
    step: "0.01",
    inputmode: "decimal",
    placeholder: "e.g. 5.00",
    value: initial?.ssc != null ? Number(initial.ssc).toFixed(2) : "",
    required: true,
  });
  const hscInput = el("input", {
    id: "modalHscInput",
    class: "input mono",
    type: "number",
    min: "0",
    max: "5",
    step: "0.01",
    inputmode: "decimal",
    placeholder: "e.g. 5.00",
    value: initial?.hsc != null ? Number(initial.hsc).toFixed(2) : "",
    required: true,
  });

  const sscErr = el("span", { class: "field-error" });
  const hscErr = el("span", { class: "field-error" });
  const formErr = el("div", { class: "banner banner-danger text-xs", hidden: true });
  const previewVal = el("strong", { text: "0.00 / 10" });
  const previewFormula = el("span", { class: "text-xs", text: "SSC × 0.75 + HSC × 1.25" });

  const saveBtn = el(
    "button",
    { type: "submit", class: "btn btn-primary" },
    el("span", { class: "btn-label", text: "Save GPA" })
  );

  const updatePreview = () => {
    const sscOk = isValidGpaInput(sscInput.value);
    const hscOk = isValidGpaInput(hscInput.value);
    sscErr.textContent = sscInput.value && !sscOk ? "Enter 0.00 to 5.00 (max 2 decimals)." : "";
    hscErr.textContent = hscInput.value && !hscOk ? "Enter 0.00 to 5.00 (max 2 decimals)." : "";
    sscInput.setAttribute("aria-invalid", String(Boolean(sscInput.value && !sscOk)));
    hscInput.setAttribute("aria-invalid", String(Boolean(hscInput.value && !hscOk)));

    if (sscOk && hscOk) {
      const calc = calculateGpaMarks(sscInput.value, hscInput.value);
      previewVal.textContent = `${calc.gpaMarks.toFixed(2)} / 10`;
      previewFormula.textContent = `${calc.ssc.toFixed(2)} × 0.75 + ${calc.hsc.toFixed(2)} × 1.25`;
      saveBtn.disabled = false;
    } else {
      previewVal.textContent = "— / 10";
      previewFormula.textContent = "SSC × 0.75 + HSC × 1.25";
      saveBtn.disabled = true;
    }
  };

  sscInput.addEventListener("input", updatePreview);
  hscInput.addEventListener("input", updatePreview);
  updatePreview();

  const form = el(
    "form",
    { class: "stack-4", novalidate: true },
    el(
      "div",
      { class: "gpa-grid" },
      el(
        "div",
        { class: "field" },
        el("label", { class: "field-label", for: "modalSscInput", text: "SSC GPA" }),
        sscInput,
        sscErr
      ),
      el(
        "div",
        { class: "field" },
        el("label", { class: "field-label", for: "modalHscInput", text: "HSC GPA" }),
        hscInput,
        hscErr
      )
    ),
    el(
      "div",
      { class: "gpa-preview-box" },
      el("div", {}, el("div", { class: "text-xs font-semibold", text: "Calculated GPA Marks" }), previewFormula),
      previewVal
    ),
    formErr
  );

  const actions = [];
  let modalHandle;

  if (!required) {
    actions.push(
      el("button", {
        type: "button",
        class: "btn btn-secondary",
        text: "Cancel",
        onClick: () => modalHandle.close(),
      })
    );
  }
  saveBtn.setAttribute("form", "gpaModalForm");
  form.id = "gpaModalForm";
  actions.push(saveBtn);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!isValidGpaInput(sscInput.value) || !isValidGpaInput(hscInput.value)) {
      updatePreview();
      return;
    }
    const calc = calculateGpaMarks(sscInput.value, hscInput.value);
    formErr.hidden = true;
    setButtonLoading(saveBtn, true);
    try {
      await onSave(calc);
      modalHandle.close();
      toast(`GPA saved (${calc.gpaMarks.toFixed(2)} / 10).`, "success");
    } catch (err) {
      formErr.textContent = formatError(err);
      formErr.hidden = false;
    } finally {
      setButtonLoading(saveBtn, false);
    }
  });

  modalHandle = openModal({
    title,
    subtitle,
    content: form,
    actions,
    dismissible: !required,
  });

  return modalHandle;
}

/**
 * Renders the reusable question review list (used on result.html for both student and admin).
 * @param {HTMLElement} container
 * @param {Array<any>} snapshot
 * @param {Array<string>} [markedIds=[]]
 */
export function renderReviewSection(container, snapshot, markedIds = []) {
  const markedSet = new Set(markedIds || []);
  let activeFilter = "all";
  let searchTerm = "";

  const counts = {
    all: snapshot.length,
    correct: snapshot.filter((q) => q.isCorrect).length,
    wrong: snapshot.filter((q) => q.userAnswer && !q.isCorrect).length,
    skipped: snapshot.filter((q) => !q.userAnswer).length,
    marked: snapshot.filter((q) => markedSet.has(String(q.id))).length,
  };

  const filters = [
    { key: "all", label: `All (${counts.all})` },
    { key: "correct", label: `Correct (${counts.correct})` },
    { key: "wrong", label: `Wrong (${counts.wrong})` },
    { key: "skipped", label: `Skipped (${counts.skipped})` },
    { key: "marked", label: `Marked (${counts.marked})` },
  ];

  const chipGroup = el("div", { class: "chip-group", role: "group", "aria-label": "Filter reviewed questions" });
  const searchInput = el("input", {
    type: "search",
    class: "input",
    placeholder: "Search questions or explanations...",
    "aria-label": "Search questions",
  });
  const listWrap = el("div", { class: "stack-3" });
  const renderLimit = Number.POSITIVE_INFINITY;

  const renderList = () => {
    const term = searchTerm.trim().toLowerCase();
    const filtered = snapshot.filter((q) => {
      if (activeFilter === "correct" && !q.isCorrect) return false;
      if (activeFilter === "wrong" && !(q.userAnswer && !q.isCorrect)) return false;
      if (activeFilter === "skipped" && q.userAnswer) return false;
      if (activeFilter === "marked" && !markedSet.has(String(q.id))) return false;
      if (term) {
        const hay = `${q.question || ""} ${q.explanation || ""} ${q.subject || ""}`.toLowerCase();
        if (!hay.includes(term)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      listWrap.replaceChildren(
        createEmptyState({
          title: "No matching questions",
          description: "Try a different filter tab or clear your search query.",
        })
      );
      return;
    }

    const slice = filtered.slice(0, renderLimit);
    const nodes = slice.map((q) => {
      const index = snapshot.indexOf(q) + 1;
      const statusChip = q.isCorrect
        ? el("span", { class: "chip-static chip-success", text: "Correct" })
        : q.userAnswer
          ? el("span", { class: "chip-static chip-danger", text: "Wrong" })
          : el("span", { class: "chip-static chip-warning", text: "Skipped" });

      const options = Array.isArray(q.optionsInOrder) ? q.optionsInOrder : [];
      const optNodes = options.map((opt, idx) => {
        const displayLetter = String.fromCharCode(65 + idx);
        const isCorrectOpt = opt.key === q.correctAnswer;
        const isSelectedOpt = opt.key === q.userAnswer;
        const cls = isCorrectOpt
          ? "review-option is-correct"
          : isSelectedOpt
            ? "review-option is-wrong"
            : "review-option";
        const tag = isCorrectOpt && isSelectedOpt
          ? "Your answer · Correct"
          : isCorrectOpt
            ? "Correct answer"
            : isSelectedOpt
              ? "Your answer"
              : "";
        return el(
          "div",
          { class: cls },
          el("span", { class: "mono font-semibold", text: `${displayLetter}.` }),
          el("span", { style: { flex: "1", whiteSpace: "pre-wrap" }, text: opt.text || "" }),
          tag ? el("span", { class: "text-xs font-semibold", text: tag }) : null
        );
      });

      const safeImg = sanitizeHttpUrl(q.image);
      let imgNode = null;
      if (safeImg) {
        const img = el("img", { src: safeImg, alt: `Question ${index} figure`, referrerpolicy: "no-referrer" });
        img.addEventListener("error", () => {
          imgNode.replaceChildren(el("div", { class: "question-image-fallback", text: "Image could not be loaded." }));
        });
        imgNode = el("div", { class: "question-image-wrap" }, img);
      }

      const details = el(
        "details",
        { class: "review-card", open: true },
        el(
          "summary",
          { class: "review-summary" },
          el(
            "div",
            { class: "stack-2", style: { minWidth: "0", flex: "1" } },
            el(
              "div",
              { class: "row-wrap", style: { gap: "8px" } },
              el("span", { class: "mono text-xs muted font-semibold", text: `Q${index}` }),
              q.subject ? el("span", { class: "text-xs muted", text: q.subject }) : null,
              markedSet.has(String(q.id)) ? el("span", { class: "chip-static chip-review", text: "Marked" }) : null,
              q.deletedAfterStart ? el("span", { class: "chip-static chip-warning", text: "Removed from bank" }) : null
            ),
            el("span", { style: { fontWeight: "500", whiteSpace: "pre-wrap" }, text: q.question || "" })
          ),
          statusChip
        ),
        el(
          "div",
          { class: "review-body" },
          imgNode,
          el("div", { class: "stack-2" }, optNodes),
          q.explanation
            ? el(
                "div",
                { class: "review-explanation" },
                el("strong", { text: "Explanation: " }),
                el("span", { text: q.explanation })
              )
            : null
        )
      );
      return details;
    });

    listWrap.replaceChildren(...nodes);
  };

  filters.forEach((f) => {
    const btn = el("button", {
      type: "button",
      class: "chip",
      "aria-pressed": String(f.key === activeFilter),
      text: f.label,
      onClick: () => {
        activeFilter = f.key;
        chipGroup.querySelectorAll(".chip").forEach((c, idx) => {
          c.setAttribute("aria-pressed", String(filters[idx].key === activeFilter));
        });
        renderList();
      },
    });
    chipGroup.appendChild(btn);
  });

  searchInput.addEventListener("input", () => {
    searchTerm = searchInput.value;
    renderList();
  });

  const expandAllBtn = el("button", {
    type: "button",
    class: "btn btn-ghost btn-sm no-print",
    text: "Expand all",
    onClick: () => {
      listWrap.querySelectorAll("details.review-card").forEach((d) => { d.open = true; });
      expandAllBtn.textContent = "Expand all";
    },
  });

  container.replaceChildren(
    el(
      "div",
      { class: "stack-4" },
      el(
        "div",
        { class: "row-between no-print", style: { flexWrap: "wrap" } },
        el("h2", { text: "Question Review" }),
        expandAllBtn
      ),
      el(
        "div",
        { class: "row-wrap no-print" },
        el("div", { class: "search-wrap" }, searchInput),
        chipGroup
      ),
      listWrap
    )
  );
  renderList();
}

(function ensureJudBranding(){
 if(document.getElementById("historyList")) document.body.classList.add("history-page");
 const logo="./assets/images/jud-logo.svg";
 if(!document.querySelector('link[rel="icon"]')){const l=document.createElement("link");l.rel="icon";l.type="image/svg+xml";l.href=logo;document.head.appendChild(l);}
 const mark=document.querySelector(".auth-hero-mark");
 if(mark){const img=document.createElement("img");img.className="auth-hero-mark-img";img.src=logo;img.alt="";img.setAttribute("aria-hidden","true");mark.replaceWith(img);}
 if(!document.getElementById("examRunnerShell") && !document.querySelector(".site-footer")){
  const f=document.createElement("footer");f.className="site-footer";
  f.innerHTML='<div class="site-footer-inner"><div class="footer-socials"><a class="footer-social-link" href="https://github.com/tausif-rahaman-raiyan" target="_blank" rel="noopener noreferrer"><img src="https://cdn-icons-png.flaticon.com/512/733/733553.png" alt=""><span>GitHub</span></a><a class="footer-social-link" href="https://www.instagram.com/tausifrahamanraiyan/" target="_blank" rel="noopener noreferrer"><img src="https://cdn-icons-png.flaticon.com/512/174/174855.png" alt=""><span>Instagram</span></a></div><p class="footer-copy">© 2026 Tausif Rahaman Raiyan. All Rights Reserved.</p><p class="footer-suggestion">For any suggestion — <a href="https://forms.gle/dVK1b66hMPAYAQqB6" target="_blank" rel="noopener noreferrer">Share your feedback</a></p></div>';
  document.body.appendChild(f);
 }
 const s=document.createElement("style");s.textContent='body.history-page{min-height:100vh;display:flex;flex-direction:column}body.history-page .app-shell{flex:1 0 auto;display:flex;flex-direction:column}body.history-page .app-shell #mainContent{flex:1 0 auto}body.history-page .site-footer{flex-shrink:0}.brand-mark-img{width:36px;height:36px;object-fit:contain;flex:0 0 auto;border-radius:8px;background:transparent;transition:filter .2s ease}.auth-hero-mark-img{width:76px;height:76px;object-fit:contain;display:block;border-radius:12px;background:transparent;transition:filter .2s ease}body{min-height:100svh;display:flex;flex-direction:column}body>#authShell,body>#homeShell{flex:1 0 auto}.auth-page{min-height:0}.site-footer{width:100%;box-sizing:border-box;flex:0 0 auto;margin-top:auto;border-top:1px solid var(--border);background:var(--surface);padding:10px 12px calc(9px + env(safe-area-inset-bottom))}.site-footer-inner{width:min(var(--container-max),100%);margin:0 auto;display:flex;flex-direction:column;align-items:center;gap:5px;text-align:center}.footer-socials{display:flex;align-items:center;justify-content:center;gap:18px;flex-wrap:wrap}.footer-social-link{display:inline-flex;align-items:center;gap:8px;color:var(--text);font-size:var(--text-sm);font-weight:600}.footer-social-link:hover{color:var(--primary);text-decoration:none}.footer-social-link img{width:18px;height:18px;object-fit:contain}.footer-copy,.footer-suggestion{font-size:var(--text-xs);color:var(--text-muted)}.footer-suggestion a{font-weight:600;text-decoration:underline;text-underline-offset:3px}';document.head.appendChild(s);
})();
