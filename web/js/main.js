/**
 * pSCRAM Workbench Application Bootstrap (Native ES Modules).
 */

import "./minijs/index.js";
import { escapeHtml } from "./core/highlight.js";
import {
  authState,
  getStoredAccessToken,
  updateAuthUI,
  waitForLogin,
  refreshAuthTokens,
  authFetch,
  api,
  startAuthRefreshLoop,
  initAuthControls,
  setPermissions,
  hasCap,
  refreshPermissions,
  isWasmDemo,
  getDemoBackend,
  applyDemoModeGating,
} from "./core/auth.js";
import { initModalControls } from "./core/ui_helpers.js";
import { state, activeTab } from "./core/state.js";
import { initMediaControls } from "./features/media.js";
import { loadDirectory, initFileExplorer } from "./features/files.js";
import { openPathInTab, createUntitledNotebook, saveActiveTab, initViewers } from "./features/viewers.js";
import { refreshKernelList, initNotebook } from "./features/notebook.js";
import { initScriptTools } from "./features/script_tools.js";
import { openCommandPalette, openGrepModal, initManagers } from "./features/managers.js";
import { toggleCellAgy, openFileAgyPanel, initAgyControls } from "./features/agy.js";
import { initDebugger } from "./features/debugger.js";
import { initEditorTools } from "./features/editor_tools.js";

function initShellChrome() {
  const sidebar = document.getElementById("sidebar");
  const resizer = document.getElementById("sidebar-resizer");
  const backdrop = document.getElementById("mobile-drawer-backdrop");
  const mobileMq = window.matchMedia("(max-width: 820px)");
  const SIDEBAR_DEFAULT_W = 270;
  const SIDEBAR_MIN_W = 160;
  const SIDEBAR_STORAGE_KEY = "ml_sidebar_width";

  const isMobile = () => mobileMq.matches;
  const maxSidebarWidth = () => Math.max(260, Math.min(680, Math.floor(window.innerWidth * 0.65)));

  function applySidebarWidth(widthPx, persist = false) {
    if (!sidebar || isMobile()) return;
    const clamped = Math.round(Math.max(SIDEBAR_MIN_W, Math.min(maxSidebarWidth(), widthPx)));
    sidebar.style.width = `${clamped}px`;
    if (resizer) resizer.setAttribute("aria-valuenow", String(clamped));
    if (persist) {
      try { localStorage.setItem(SIDEBAR_STORAGE_KEY, String(clamped)); } catch { /* ignore */ }
    }
  }

  function syncMobileBackdrop() {
    if (!backdrop) return;
    if (!isMobile()) {
      backdrop.classList.add("hidden");
      return;
    }
    const sidebarOpen = sidebar && !sidebar.classList.contains("hidden");
    const varsDrawer = document.getElementById("vars-drawer");
    const varsOpen = varsDrawer && !varsDrawer.classList.contains("hidden");
    backdrop.classList.toggle("hidden", !(sidebarOpen || varsOpen));
  }

  function closeMobileDrawers() {
    if (!isMobile()) return;
    if (sidebar) sidebar.classList.add("hidden");
    if (resizer) resizer.classList.add("hidden");
    const varsDrawer = document.getElementById("vars-drawer");
    if (varsDrawer && !varsDrawer.classList.contains("hidden")) {
      varsDrawer.classList.add("hidden");
      document.getElementById("btn-toggle-vars")?.classList.remove("active");
      state.varsOpen = false;
    }
    syncMobileBackdrop();
  }

  function toggleSidebar() {
    if (!sidebar) return;
    const willOpen = sidebar.classList.contains("hidden");
    if (isMobile() && willOpen) {
      // Close competing vars drawer on mobile before opening sidebar
      const varsDrawer = document.getElementById("vars-drawer");
      if (varsDrawer && !varsDrawer.classList.contains("hidden")) {
        varsDrawer.classList.add("hidden");
        document.getElementById("btn-toggle-vars")?.classList.remove("active");
        state.varsOpen = false;
      }
    }
    sidebar.classList.toggle("hidden", !willOpen);
    if (resizer) resizer.classList.toggle("hidden", !willOpen || isMobile());
    syncMobileBackdrop();
  }

  window.MlnbShell = {
    isMobile,
    closeMobileDrawers,
    syncMobileBackdrop,
  };

  // Restore saved desktop sidebar width; collapse sidebar initially on mobile
  const savedWidth = Number(localStorage.getItem(SIDEBAR_STORAGE_KEY));
  if (isMobile()) {
    sidebar?.classList.add("hidden");
    resizer?.classList.add("hidden");
  } else {
    if (Number.isFinite(savedWidth) && savedWidth >= SIDEBAR_MIN_W) {
      applySidebarWidth(savedWidth, false);
    }
  }
  syncMobileBackdrop();

  document.getElementById("btn-toggle-sidebar").onclick = toggleSidebar;
  document.getElementById("btn-close-sidebar-mobile")?.addEventListener("click", closeMobileDrawers);
  backdrop?.addEventListener("click", closeMobileDrawers);

  // Sync layout cleanly when crossing mobile/desktop breakpoint or resizing window
  const handleViewportChange = () => {
    if (isMobile()) {
      if (sidebar) sidebar.style.width = "";
      resizer?.classList.add("hidden");
    } else {
      const stored = Number(localStorage.getItem(SIDEBAR_STORAGE_KEY));
      applySidebarWidth(Number.isFinite(stored) && stored >= SIDEBAR_MIN_W ? stored : SIDEBAR_DEFAULT_W, false);
      if (sidebar && !sidebar.classList.contains("hidden")) {
        resizer?.classList.remove("hidden");
      }
    }
    syncMobileBackdrop();
  };
  if (mobileMq.addEventListener) mobileMq.addEventListener("change", handleViewportChange);
  window.addEventListener("resize", () => {
    if (!isMobile() && sidebar && sidebar.style.width) {
      applySidebarWidth(parseFloat(sidebar.style.width), false);
    }
    syncMobileBackdrop();
  });

  document.getElementById("btn-theme").onclick = () => {
    const html = document.documentElement;
    const next = html.dataset.theme === "dark" ? "light" : "dark";
    html.dataset.theme = next;
    localStorage.setItem("ml_theme", next);
  };
  const savedTheme = localStorage.getItem("ml_theme");
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;

  // Sidebar drag resizer (Pointer Events + touch + iframe-safe + double-click reset + keyboard)
  if (resizer && sidebar) {
    let dragging = false;
    let activePointerId = null;

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove("dragging");
      document.body.classList.remove("is-resizing");
      if (activePointerId !== null) {
        try { resizer.releasePointerCapture(activePointerId); } catch { /* ignore */ }
        activePointerId = null;
      }
      if (sidebar.style.width) {
        applySidebarWidth(parseFloat(sidebar.style.width), true);
      }
      if (e) e.preventDefault?.();
    };

    resizer.addEventListener("pointerdown", (e) => {
      if (isMobile()) return;
      if (e.button !== undefined && e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault();
      dragging = true;
      activePointerId = e.pointerId;
      resizer.classList.add("dragging");
      document.body.classList.add("is-resizing");
      try { resizer.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });

    resizer.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const rect = sidebar.getBoundingClientRect();
      applySidebarWidth(e.clientX - rect.left, false);
    });

    resizer.addEventListener("pointerup", endDrag);
    resizer.addEventListener("pointercancel", endDrag);

    resizer.addEventListener("dblclick", () => {
      if (!isMobile()) applySidebarWidth(SIDEBAR_DEFAULT_W, true);
    });

    resizer.addEventListener("keydown", (e) => {
      if (isMobile()) return;
      const step = e.shiftKey ? 60 : 20;
      const cur = sidebar.getBoundingClientRect().width || SIDEBAR_DEFAULT_W;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        applySidebarWidth(cur - step, true);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        applySidebarWidth(cur + step, true);
      } else if (e.key === "Home") {
        e.preventDefault();
        applySidebarWidth(SIDEBAR_DEFAULT_W, true);
      }
    });
  }

  // Global keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    const key = e.key.toLowerCase();
    if (key === "escape" && isMobile()) {
      closeMobileDrawers();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && key === "p") {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && key === "p") {
      e.preventDefault();
      openCommandPalette("");
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && key === "f") {
      e.preventDefault();
      openGrepModal();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && key === "s") {
      e.preventDefault();
      saveActiveTab();
    } else if ((e.ctrlKey || e.metaKey) && key === "b") {
      e.preventDefault();
      toggleSidebar();
    } else if ((e.ctrlKey || e.metaKey) && key === "k") {
      const tab = activeTab();
      if (!tab) return;
      if (tab.kind === "notebook") {
        e.preventDefault();
        const cell = tab.doc.cells.find((c) => c.id === tab.activeCellId) || tab.doc.cells[0];
        if (cell) toggleCellAgy(tab, cell, true);
      } else if (tab.kind === "file") {
        e.preventDefault();
        openFileAgyPanel(tab);
      }
    }
  });
}

async function init() {
  initModalControls();
  initAuthControls();
  initShellChrome();
  initMediaControls();
  initFileExplorer();
  initViewers();
  initNotebook();
  initScriptTools();
  initManagers();
  initAgyControls();
  initDebugger();
  initEditorTools();

    if (isWasmDemo()) {
      const kLabel = document.getElementById("kernel-label");
      if (kLabel) kLabel.textContent = "Loading WASM...";
      const backend = await getDemoBackend();
      await backend?.ensureReady();
      applyDemoModeGating();
      document.getElementById("btn-demo-reset")?.addEventListener("click", () => {
        if (window.confirm("Reset the demo workspace back to the original sample files?")) {
          backend?.resetDemoWorkspace();
        }
      });
    }

    try {
      const headers = {};
      const existingTok = getStoredAccessToken();
      if (existingTok) headers["Authorization"] = `Bearer ${existingTok}`;
      const statusRes = await authFetch("/api/auth/status", { headers });
      const authStatus = await statusRes.json().catch(() => ({}));
      authState.required = !!authStatus.auth_required;
      authState.requiredGroup = authStatus.required_group || null;
      if (authStatus.permissions) {
        setPermissions(authStatus.permissions);
      }
      if (isWasmDemo()) {
        applyDemoModeGating();
      }
      if (authState.required) {
        if (authStatus.authenticated && authStatus.user) {
          authState.user = authStatus.user;
          updateAuthUI();
        } else {
          const refreshed = await refreshAuthTokens();
          if (!refreshed) {
            await waitForLogin();
          }
          await refreshPermissions();
        }
        startAuthRefreshLoop();
      } else if (!authStatus.permissions) {
        await refreshPermissions();
      }
    } catch { /* ignore */ }

    try {
      const info = await api("/api/info");
      state.rootName = info.root_name || "workspace";
      state.rootPath = info.root_path || "";
      if (info.wasm_demo) {
        const kLabel = document.getElementById("kernel-label");
        if (kLabel) kLabel.textContent = "Minilang 2.17 (WASM)";
      }
      if (Array.isArray(info.languages) && info.languages.length > 0) {
        state.languages = info.languages;
      }
    } catch { /* ignore */ }

    const langSel = document.getElementById("tb-lang-select");
    if (langSel) {
      langSel.innerHTML = state.languages
        .filter((l) => l.supports_notebook)
        .map((l) => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.name)}</option>`)
        .join("");
    }

    await loadDirectory("");

    // Auto-open notebooks/welcome.mnb if it exists, otherwise start an empty notebook
    try {
      await api(`/api/file?path=${encodeURIComponent("notebooks/welcome.mnb")}`);
      await openPathInTab("notebooks/welcome.mnb");
    } catch {
      await createUntitledNotebook();
    }
    if (hasCap("kernel:exec")) {
      refreshKernelList();
    }
}

init();
