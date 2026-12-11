/**
 * ChameleonBG v2.0.9 — Full 3-Panel Visual Studio Controller (`studio.js`)
 *
 * Hardening improvements in v2.0.1:
 * 1. Zero Unsafe HTML Construction: Replaces all `.innerHTML` usage with safe DOM APIs
 *    (`createElement`, `textContent`, `replaceChildren()`) so hostile page labels or filenames
 *    cannot inject markup or execute scripts.
 * 2. Origin-Scoped & Conflict-Safe Saving: Uses `targetSiteKey` (`https://example.com:8443`),
 *    supports `matchScope` (`"origin" | "hostname" | "subdomain"`), checks `expectedRevision`,
 *    and exposes conflict resolution actions (`Overwrite Remote` / `Load Latest Saved`) when
 *    concurrent edits occur in another tab.
 * 3. Surfaces style restoration conflicts, unsupported frame notices, and configurable media size limits.
 */

/* global ChameleonStorageService, chrome */
(() => {
  "use strict";

  const STUDIO_THEME_KEY = "chameleonStudioColorMode";
  let studioThemeMode = "dark";
  try { studioThemeMode = localStorage.getItem(STUDIO_THEME_KEY) === "light" ? "light" : "dark"; } catch (_) {}
  document.documentElement.dataset.studioTheme = studioThemeMode;

  function applyStudioTheme(mode) {
    studioThemeMode = mode === "light" ? "light" : "dark";
    document.documentElement.dataset.studioTheme = studioThemeMode;
    const toggle = document.getElementById("btnStudioThemeToggle");
    if (toggle) {
      const nextMode = studioThemeMode === "dark" ? "light" : "dark";
      toggle.replaceChildren(document.createTextNode(studioThemeMode === "dark" ? "☀ " : "☾ "));
      const label = document.createElement("span");
      label.textContent = nextMode === "light" ? "Light" : "Dark";
      toggle.append(label);
      toggle.setAttribute("aria-label", `Switch to ${nextMode} mode`);
      toggle.setAttribute("aria-pressed", String(studioThemeMode === "light"));
      toggle.title = `Switch Studio to ${nextMode} mode`;
    }
    const settingsSelect = document.getElementById("setStudioThemeMode");
    if (settingsSelect) settingsSelect.value = studioThemeMode;
    try { localStorage.setItem(STUDIO_THEME_KEY, studioThemeMode); } catch (_) {}
    window.ChameleonDom3dView?.onThemeChanged();
  }

  const params = new URLSearchParams(window.location.search);
  let targetTabId = params.get("tabId") ? Number(params.get("tabId")) : null;
  let studioTabId = null;
  let targetSiteKey = params.get("siteKey") || params.get("host") || "https://example-site.local";
  if (!/^https?:\/\/|^file:\/\//i.test(targetSiteKey)) {
    targetSiteKey = `https://${targetSiteKey}`;
  }
  let targetHostname = ChameleonStorageService.deriveSiteIdentity(targetSiteKey).hostname;
  let currentView = params.get("view") || "editor";
  const startPickerOnLaunch = params.get("startPicker") === "1";
  if (startPickerOnLaunch) {
    params.delete("startPicker");
    const remainingQuery = params.toString();
    history.replaceState(null, "", `${window.location.pathname}${remainingQuery ? `?${remainingQuery}` : ""}${window.location.hash}`);
  }

  let savedSiteConfig = {
    siteKey: targetSiteKey,
    hostname: targetHostname,
    matchScope: "origin",
    enabled: true,
    revision: 0,
    components: {}
  };
  let workingSiteConfig = JSON.parse(JSON.stringify(savedSiteConfig));
  const MAX_HISTORY_STEPS = 20;
  const undoStack = [];
  const redoStack = [];
  let studioAutoSaveEnabled = true;
  let autoSaveTimer = null;
  let siteEpoch = 0;
  let retargetSeq = 0;
  let activeSavePromise = null;
  let pendingConflictRemoteConfig = null;
  let pendingThemeDefaultMedia = null;
  let pendingThemeDefaultStyles = null;

  let detectedComponents = [];
  let frameNotices = [];
  let selectedCompId = "root_page";
  let selectedGroupId = null;
  let editorSideView = "appearance";
  const areaGroupOpenStates = new Map();
  let centerMapViewMode = "outline";
  let libraryPrefsBannerDismissedForVisit = false;
  const LIBRARY_PREFS_NOTE_HIDDEN_KEY = "chameleon_hide_library_prefs_note";
  function syncLibraryPrefsBannerVisibility() {
    const banner = document.getElementById("libraryPreferencesBanner");
    const toggleBtn = document.getElementById("btnToggleLibraryPrefsNote");
    let permHidden = false;
    try { permHidden = localStorage.getItem(LIBRARY_PREFS_NOTE_HIDDEN_KEY) === "1"; } catch (_) {}
    const shouldHide = permHidden || libraryPrefsBannerDismissedForVisit;
    if (banner) banner.hidden = shouldHide;
    if (toggleBtn) toggleBtn.setAttribute("aria-pressed", String(!shouldHide));
  }
  let mediaItems = [];
  let storageStats = { itemCount: 0, formattedTotal: "0 B" };
  let globalSettings = {
    extensionEnabled: true,
    ecoMode: true,
    autoConvertWebP: false,
    preserveOriginalOnConvert: true,
    maxConcurrentVideos: 2,
    maxImageDimension: 2560,
    maxMediaSizeBytes: 50 * 1024 * 1024,
    pauseAllBackgroundVideos: false
  };

  let allMediaItems = [];
  let pickerSelectedMediaIds = new Set();
  let pickerAssignmentMode = "playlist";
  let latestMediaUsageReferences = {};
  let latestDiagnostics = { activeLayers: [], restorationConflicts: [] };
  let pendingImportPayload = null;

  const studioObjectUrls = new Set();
  let activeMediaRenderUrls = new Set();
  let playlistThumbUrls = new Set();
  let outlineThumbUrls = new Set();
  let heroThumbUrls = new Set();
  let mediaRenderRevision = 0;
  let settingsSectionObserver = null;
  let framingPreviewUrl = null;
  const framingPreviewUrls = new Set();
  let framingPreviewRevision = 0;
  let previewSelectedMediaId = null;
  let previewRotationTimer = null;
  let previewCaptureRevision = 0;
  let studioSnapshotState = {
    tabId: null,
    siteKey: "",
    dataUrl: null,
    overlayDataUrl: null,
    viewportWidth: 0,
    viewportHeight: 0,
    lum: 0.7,
    source: "none"
  };
  function resetStudioSnapshotState() {
    studioSnapshotState = {
      tabId: null,
      siteKey: "",
      dataUrl: null,
      overlayDataUrl: null,
      viewportWidth: 0,
      viewportHeight: 0,
      lum: 0.7,
      source: "none"
    };
  }
  function hasMatchingWebsiteSnapshot() {
    const curOrigin = normalizeOrigin(targetSiteKey);
    return Boolean(
      studioSnapshotState.dataUrl &&
      studioSnapshotState.tabId === targetTabId &&
      studioSnapshotState.siteKey === curOrigin
    );
  }
  async function refreshWebsiteSnapshotSilently(expectedEpoch = siteEpoch) {
    if (!targetTabId) return;
    const captureTabId = targetTabId;
    const captureOrigin = normalizeOrigin(targetSiteKey);
    try {
      const domPaint = await sendTabMessage(captureTabId, { type: "CHAMELEON_CAPTURE_DOM_PAINT_SNAPSHOT" });
      if (expectedEpoch !== siteEpoch || targetTabId !== captureTabId) return;
      if (domPaint && domPaint.ok && typeof domPaint.dataUrl === "string" && domPaint.dataUrl.startsWith("data:image/")) {
        const vw = Number(domPaint.viewport?.width) || studioSnapshotState.viewportWidth || 0;
        const vh = Number(domPaint.viewport?.height) || studioSnapshotState.viewportHeight || 0;
        const lum = await probeSnapshotBrightness(domPaint.dataUrl);
        if (expectedEpoch !== siteEpoch || targetTabId !== captureTabId) return;
        studioSnapshotState = {
          tabId: captureTabId,
          siteKey: captureOrigin,
          dataUrl: domPaint.dataUrl,
          overlayDataUrl: (typeof domPaint.overlayDataUrl === "string" && domPaint.overlayDataUrl.startsWith("data:image/png"))
            ? domPaint.overlayDataUrl
            : null,
          viewportWidth: vw,
          viewportHeight: vh,
          lum,
          source: "domPaint"
        };
        latestSnapshotLum = lum;
        if (currentView === "editor" && centerMapViewMode === "outline") {
          renderCenterLayoutMap();
        }
      }
    } catch (_) {}
  }
  let studioReady = false;
  let pickerContextRole = null;
  let prePickerWorkingSnapshot = null;
  let lastInspectorSelectionKey = "";

  function releaseFramingPreviewUrl() {
    if (framingPreviewUrl) URL.revokeObjectURL(framingPreviewUrl);
    framingPreviewUrl = null;
    for (const url of framingPreviewUrls) {
      try { URL.revokeObjectURL(url); } catch (_) {}
    }
    framingPreviewUrls.clear();
  }

  function releaseStudioUrlSet(urlSet) {
    for (const url of urlSet) {
      try { URL.revokeObjectURL(url); } catch (_) {}
      studioObjectUrls.delete(url);
    }
    urlSet.clear();
  }

  function revokeAllStudioUrls() {
    releaseFramingPreviewUrl();
    releaseStudioUrlSet(playlistThumbUrls);
    releaseStudioUrlSet(outlineThumbUrls);
    releaseStudioUrlSet(heroThumbUrls);
    for (const url of studioObjectUrls) {
      try { URL.revokeObjectURL(url); } catch (_) {}
    }
    studioObjectUrls.clear();
  }

  window.addEventListener("pagehide", revokeAllStudioUrls);
  window.addEventListener("unload", revokeAllStudioUrls);

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function hasUnsavedPreviewChanges() {
    return JSON.stringify(workingSiteConfig.components) !== JSON.stringify(savedSiteConfig.components) ||
           workingSiteConfig.enabled !== savedSiteConfig.enabled ||
           workingSiteConfig.matchScope !== savedSiteConfig.matchScope;
  }

  function pushUndoState(snapshot = workingSiteConfig) {
    undoStack.push(deepClone(snapshot));
    if (undoStack.length > MAX_HISTORY_STEPS) undoStack.shift();
    redoStack.length = 0;
    updateTopbarDraftControls();
  }

  function cancelPendingAutoSave() {
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
  }

  async function flushPendingAutoSaveForCurrentSite() {
    cancelPendingAutoSave();
    if (activeSavePromise) {
      try { await activeSavePromise; } catch (_) {}
    }
    if (studioAutoSaveEnabled && hasUnsavedPreviewChanges()) {
      await saveWorkingConfig(true, { silentAutoSave: true });
    }
  }

  function scheduleAutoSave() {
    if (!studioAutoSaveEnabled) return;
    cancelPendingAutoSave();
    const scheduledEpoch = siteEpoch;
    autoSaveTimer = setTimeout(async () => {
      autoSaveTimer = null;
      if (scheduledEpoch !== siteEpoch) return;
      if (!studioAutoSaveEnabled || !hasUnsavedPreviewChanges()) return;
      await saveWorkingConfig(true, { silentAutoSave: true });
    }, 320);
  }

  function sendRuntimeMessage(payload) {
    return new Promise((resolve) => {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
        return resolve({ ok: false, error: "Runtime messaging unavailable." });
      }
      chrome.runtime.sendMessage(payload, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(res || { ok: false });
        }
      });
    });
  }

  function sendTabMessage(tabId, payload) {
    return new Promise((resolve) => {
      if (!tabId || typeof chrome === "undefined" || !chrome.tabs || !chrome.tabs.sendMessage) {
        return resolve({ ok: false, error: "Target tab unavailable." });
      }
      chrome.tabs.sendMessage(tabId, payload, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(res || { ok: false });
        }
      });
    });
  }

  function showAlert(message, isWarning = false, showConflictActions = false) {
    const banner = document.getElementById("globalAlertBanner");
    const text = document.getElementById("globalAlertText");
    const btnOverwrite = document.getElementById("btnForceOverwriteConflict");
    const btnReload = document.getElementById("btnReloadConflictState");
    if (!banner || !text) return;
    text.textContent = message;
    banner.classList.toggle("is-warning", Boolean(isWarning) && !showConflictActions);
    banner.classList.toggle("is-conflict", Boolean(showConflictActions));
    banner.style.removeProperty("border-color");
    if (btnOverwrite) btnOverwrite.hidden = !showConflictActions;
    if (btnReload) btnReload.hidden = !showConflictActions;
    banner.hidden = false;
  }

  function getDefaultSchematicComponents() {
    return [
      {
        id: "root_page",
        label: "Entire Website",
        category: "Whole Page",
        dimensionsText: "1440 × 900 px",
        suitability: { suitable: true, recommendedMode: "mode-a", badgeText: "Suitable • Whole-Page Backdrop", reason: "Full-viewport backdrop layer." },
        locator: { id: "root_page", isWholePage: true, label: "Entire Website", fallbackSelector: "body" },
        rect: { x: 2, y: 2, w: 96, h: 96 },
        matchStatus: "matched"
      },
      {
        id: "comp_top_header_4_4",
        label: "Top Navigation",
        category: "Landmark",
        dimensionsText: "1380 × 72 px",
        suitability: { suitable: true, recommendedMode: "mode-b", badgeText: "Suitable • Independent Layer (Mode B)", reason: "Supports an isolated background layer behind its content." },
        locator: { id: "comp_top_header_4_4", isWholePage: false, label: "Top Navigation", tagName: "header", fallbackSelector: "header" },
        rect: { x: 5, y: 5, w: 90, h: 12 },
        matchStatus: "matched"
      },
      {
        id: "comp_sidebar_5_20",
        label: "Left Sidebar",
        category: "Landmark",
        dimensionsText: "280 × 640 px",
        suitability: { suitable: true, recommendedMode: "mode-b", badgeText: "Suitable • Independent Layer (Mode B)", reason: "Supports an isolated background layer behind its content." },
        locator: { id: "comp_sidebar_5_20", isWholePage: false, label: "Left Sidebar", tagName: "aside", fallbackSelector: "aside" },
        rect: { x: 5, y: 20, w: 24, h: 58 },
        matchStatus: "matched"
      },
      {
        id: "comp_main_content_31_20",
        label: "Main Content",
        category: "Landmark",
        dimensionsText: "1060 × 640 px",
        suitability: { suitable: true, recommendedMode: "mode-b", badgeText: "Suitable • Independent Layer (Mode B)", reason: "Supports an isolated background layer behind its content." },
        locator: { id: "comp_main_content_31_20", isWholePage: false, label: "Main Content", tagName: "main", fallbackSelector: "main" },
        rect: { x: 31, y: 20, w: 64, h: 58 },
        matchStatus: "matched"
      },
      {
        id: "comp_footer_5_81",
        label: "Footer",
        category: "Landmark",
        dimensionsText: "1380 × 84 px",
        suitability: { suitable: true, recommendedMode: "mode-b", badgeText: "Suitable • Independent Layer (Mode B)", reason: "Supports an isolated background layer behind its content." },
        locator: { id: "comp_footer_5_81", isWholePage: false, label: "Footer", tagName: "footer", fallbackSelector: "footer" },
        rect: { x: 5, y: 81, w: 90, h: 13 },
        matchStatus: "matched"
      }
    ];
  }

  // =========================================================================
  // 1. INITIALIZATION & TARGET TAB SYNCHRONIZATION
  // =========================================================================
  async function initializeStudio() {
    try {
      if (chrome.tabs && chrome.tabs.getCurrent) {
        const currentTab = await new Promise((resolve) => chrome.tabs.getCurrent((tab) => resolve(tab || null)));
        studioTabId = currentTab && Number.isInteger(currentTab.id) ? currentTab.id : null;
      }
    } catch (_) { studioTabId = null; }
    switchStudioView(currentView);

    const overview = await sendRuntimeMessage({
      type: "CHAMELEON_GET_OVERVIEW",
      siteKey: targetSiteKey,
      hostname: targetHostname
    });

    if (overview && overview.ok) {
      globalSettings = { ...globalSettings, ...(overview.globalSettings || {}) };
      if (overview.siteKey) targetSiteKey = overview.siteKey;
      if (overview.hostnameConfig) {
        savedSiteConfig = deepClone(overview.hostnameConfig);
        workingSiteConfig = deepClone(overview.hostnameConfig);
      }
      if (overview.storageStats) storageStats = overview.storageStats;
      if (overview.mediaItems) {
        mediaItems = overview.mediaItems;
        allMediaItems = [...overview.mediaItems];
      }
    } else if (typeof ChameleonStorageService !== "undefined") {
      mediaItems = await ChameleonStorageService.listMediaMetadata({ includePresets: true });
      allMediaItems = [...mediaItems];
      storageStats = await ChameleonStorageService.getStorageUsageStats();
    }
    if (allMediaItems.length === 0 && typeof ChameleonStorageService !== "undefined") {
      try { allMediaItems = await ChameleonStorageService.listMediaMetadata({ includePresets: true }); } catch (_) {}
    }

    await syncWithTargetTab();
    syncSettingsControls();
    renderAllPanels();
    studioReady = true;
    if (currentView === "preview") capturePreviewSnapshot();
    if (currentView === "dom3d") window.ChameleonDom3dView?.onViewActivated();
    if (startPickerOnLaunch) {
      // Let the initial view render before switching to the target tab for selection.
      window.setTimeout(() => {
        startLivePickerFromStudio({ focusTarget: false }).catch((err) => showAlert(`Could not start the live selector: ${err?.message || err}`, true));
      }, 100);
    }
    refreshSiteSwitcher().catch(() => {});
  }

  async function syncWithTargetTab() {
    const syncEpoch = siteEpoch;
    const subtitle = document.getElementById("targetSiteSubtitle");
    const mapNotice = document.getElementById("mapStateNotice");

    if (!targetTabId) {
      detectedComponents = getDefaultSchematicComponents();
      subtitle.textContent = `${targetHostname} · Demo`;
      subtitle.title = `Target website: ${targetSiteKey} (Schematic Preview Mode)`;
      mapNotice.hidden = true;
      return;
    }

    const cap = await sendRuntimeMessage({
      type: "CHAMELEON_CHECK_TAB_CAPABILITY",
      tabId: targetTabId
    });
    if (syncEpoch !== siteEpoch) return;

    if (!cap.ok || !cap.supported) {
      detectedComponents = getDefaultSchematicComponents();
      subtitle.textContent = "Unsupported page";
      subtitle.title = cap.url || "Protected browser tab";
      mapNotice.textContent = cap.reason || "This browser page cannot be modified by extensions.";
      mapNotice.hidden = false;
      return;
    }

    targetSiteKey = cap.siteKey || targetSiteKey;
    targetHostname = cap.hostname || targetHostname;
    subtitle.textContent = targetHostname;
    subtitle.title = `Target website: ${targetSiteKey}`;

    const tabStatus = await sendTabMessage(targetTabId, {
      type: "CHAMELEON_GET_SITE_STATUS"
    });
    if (syncEpoch !== siteEpoch) return;

    if (tabStatus && tabStatus.ok) {
      if (tabStatus.diagnostics) {
        latestDiagnostics = tabStatus.diagnostics;
      }
      savedSiteConfig = deepClone(tabStatus.savedSiteConfig || savedSiteConfig);
      workingSiteConfig = deepClone(tabStatus.workingSiteConfig || savedSiteConfig);
      detectedComponents = tabStatus.components && tabStatus.components.length > 0
        ? tabStatus.components
        : getDefaultSchematicComponents();
      frameNotices = tabStatus.frameNotices || [];

      const notices = [];
      const unresolved = detectedComponents.filter((c) => c.matchStatus === "ambiguous" || c.matchStatus === "missing" || c.matchStatus === "unsupported-frame");
      if (unresolved.length > 0) {
        notices.push(...unresolved.map((u) => `${u.label}: ${u.matchReason || u.matchStatus}`));
      }
      if (frameNotices.length > 0) {
        notices.push(`${frameNotices.length} embedded frame(s) cannot be customized due to cross-origin or sandbox restrictions.`);
      }
      if (tabStatus.diagnostics?.restorationConflicts?.length > 0) {
        notices.push(`${tabStatus.diagnostics.restorationConflicts.length} host-page style mutation(s) preserved during reset.`);
      }

      if (notices.length > 0) {
        mapNotice.textContent = notices.join(" • ");
        mapNotice.hidden = false;
      } else {
        mapNotice.hidden = true;
      }
    } else {
      detectedComponents = getDefaultSchematicComponents();
      mapNotice.textContent = "Reload the target webpage tab to connect live component inspection.";
      mapNotice.hidden = false;
    }
  }

  // =========================================================================
  // 2. SAFE DOM RENDERING OF LEFT, CENTER, AND RIGHT PANELS (ZERO innerHTML)
  // =========================================================================
  function renderAllPanels() {
    updateTopbarDraftControls();
    renderLeftAreasPanel();
    renderCenterLayoutMap();
    renderRightInspectorPanel();
    renderMediaLibraryGrids();
    if (currentView === "preview") renderMediaFramingPreview();
  }

  function getGroupRole(group) {
    if (typeof ChameleonStorageService?.classifyLayerRole === "function") {
      return ChameleonStorageService.classifyLayerRole(group);
    }
    if (!group || typeof group !== "object") return "background";
    if (group.layerRole === "sticker") return "sticker";
    const zoom = Number(group.mediaZoom ?? 100);
    return (Number.isFinite(zoom) && zoom < 100) ? "sticker" : "background";
  }

  function applyMediaLayerStylesToNode(media, cfg) {
    if (!media || !cfg) return;
    const framing = ChameleonStorageService.normalizeMediaFraming(cfg);
    const rot = Math.max(-180, Math.min(180, Number(cfg.rotationDeg || 0)));
    const scaleFactor = framing.zoom <= 0 ? 0.002 : (framing.zoom / 100);
    const fitMode = cfg.fitMode || "cover";
    const effectiveFit = (framing.zoom < 100 && fitMode === "cover") ? "contain" : fitMode;
    media.style.transformOrigin = `${framing.x}% ${framing.y}%`;
    media.style.transform = rot !== 0 ? `scale(${scaleFactor}) rotate(${rot}deg)` : `scale(${scaleFactor})`;
    media.style.opacity = String(Math.max(0, Math.min(100, Number(cfg.opacity ?? 85))) / 100);
    if (media.tagName === "VIDEO" || media.tagName === "IMG") {
      media.style.objectFit = effectiveFit === "repeat" ? "cover" : effectiveFit;
      media.style.objectPosition = `${framing.x}% ${framing.y}%`;
    } else {
      media.style.backgroundSize = effectiveFit === "contain" ? "contain" : (effectiveFit === "fill" ? "100% 100%" : "cover");
      media.style.backgroundPosition = `${framing.x}% ${framing.y}%`;
    }
  }

  function syncPreviewLayerSelector(groups) {
    const layerSel = document.getElementById("previewLayerSelect");
    if (!layerSel) return;
    layerSel.replaceChildren();
    if (!groups.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No layers";
      layerSel.appendChild(opt);
      layerSel.disabled = true;
      return;
    }
    const stickerItems = [];
    let bgItem = null;
    let stickerCount = 0;
    groups.forEach((grp) => {
      const role = getGroupRole(grp);
      if (role === "background" && !bgItem) {
        bgItem = { grp, role };
      } else {
        stickerCount++;
        stickerItems.push({ grp, role: "sticker", num: stickerCount });
      }
    });
    const orderedDisplay = [...stickerItems.reverse(), ...(bgItem ? [bgItem] : [])];
    orderedDisplay.forEach(({ grp, role, num }) => {
      const opt = document.createElement("option");
      opt.value = grp.id;
      const zoomPct = Math.round(Number(grp.mediaZoom ?? 100));
      opt.textContent = role === "background"
        ? `Background (${zoomPct}%)`
        : `${grp.name || `Sticker ${num}`} (${zoomPct}%)`;
      layerSel.appendChild(opt);
    });
    if (!groups.some((g) => g.id === selectedGroupId)) {
      selectedGroupId = orderedDisplay[0]?.grp?.id || groups[0].id;
    }
    layerSel.value = selectedGroupId || groups[0].id;
    layerSel.disabled = groups.length < 2;
  }

  function updateMediaFramingVisual() {
    const compCfg = workingSiteConfig.components?.[selectedCompId] || {};
    const groups = ChameleonStorageService.getComponentGroups(compCfg);
    const cfg = getActiveGroupFromConfig(compCfg, false) || compCfg;
    const framing = ChameleonStorageService.normalizeMediaFraming(cfg);
    const rot = Math.max(-180, Math.min(180, Number(cfg.rotationDeg || 0)));
    const sticky = cfg.stickyPosition !== false;
    for (const [id, value] of [["Zoom", framing.zoom], ["PositionX", framing.x], ["PositionY", framing.y]]) {
      const sl = document.getElementById(`sliderMedia${id}`);
      const val = document.getElementById(`valMedia${id}`);
      if (sl) sl.value = String(value);
      if (val) val.textContent = `${value}%`;
      const inspSl = document.getElementById(`sliderInspector${id === "Zoom" ? "Zoom" : (id === "PositionX" ? "PosX" : "PosY")}`);
      const inspVal = document.getElementById(`valInspector${id === "Zoom" ? "Zoom" : (id === "PositionX" ? "PosX" : "PosY")}`);
      if (inspSl) inspSl.value = String(value);
      if (inspVal) inspVal.textContent = `${value}%`;
    }
    const prevRot = document.getElementById("sliderMediaRotation");
    const prevRotVal = document.getElementById("valMediaRotation");
    if (prevRot) prevRot.value = String(rot);
    if (prevRotVal) prevRotVal.textContent = `${rot}°`;
    const prevOpacityVal = Math.max(5, Math.min(100, Number(cfg.opacity ?? 85)));
    const prevOpacity = document.getElementById("sliderPreviewOpacity");
    const prevOpacityReadout = document.getElementById("valPreviewOpacity");
    if (prevOpacity) prevOpacity.value = String(prevOpacityVal);
    if (prevOpacityReadout) prevOpacityReadout.textContent = `${prevOpacityVal}%`;
    const prevSticky = document.getElementById("chkPreviewStickyPosition");
    if (prevSticky) prevSticky.checked = sticky;
    const prevNote = document.getElementById("previewLayerNote");
    if (prevNote) {
      const role = getGroupRole(cfg);
      prevNote.textContent = (selectedCompId === "root_page" && role === "sticker")
        ? "Tip: On complex sites like ChatGPT, inner sections can overlap Entire Website stickers. Target Main Content if clipped."
        : "Use ← Back and Forward → in the top bar anytime to undo or redo framing.";
    }

    const activeRole = getGroupRole(cfg);
    const frameHeading = document.querySelector(".media-framing-controls h3");
    if (frameHeading) {
      frameHeading.textContent = activeRole === "sticker" ? "Frame this sticker" : "Frame this background";
    }
    const activeGroupRowTitle = document.querySelector(`.media-group-row.active .media-group-title`);
    if (activeGroupRowTitle && cfg.id) {
      const customName = cfg.name && !/^Layer \d+$/i.test(cfg.name)
        ? cfg.name
        : (activeRole === "background" ? "Background" : "Sticker");
      activeGroupRowTitle.textContent = activeRole === "background"
        ? customName
        : `${customName} (${Math.round(framing.zoom)}%)`;
    }
    const activeLayerItem = cfg.id
      ? document.querySelector(`.preview-area-layer[data-comp-id="${selectedCompId}"] .preview-layer-item[data-group-id="${cfg.id}"] > *`)
      : null;
    if (activeLayerItem) {
      applyMediaLayerStylesToNode(activeLayerItem, cfg);
    }
    document.querySelectorAll(".preview-area-layer").forEach((areaNode) => {
      areaNode.classList.toggle("is-active-area", areaNode.dataset.compId === selectedCompId);
    });
    document.querySelectorAll(".preview-layer-item").forEach((node) => {
      const match = node.dataset.compId === selectedCompId && node.dataset.groupId === cfg.id;
      node.classList.toggle("is-selected", match);
    });
    document.querySelectorAll("#mediaFramingVisual .preview-area-layer").forEach((areaNode) => {
      const areaId = areaNode.dataset.compId;
      const areaCfg = workingSiteConfig.components?.[areaId] || {};
      const areaGroups = ChameleonStorageService.getComponentGroups(areaCfg);
      const veil = areaNode.querySelector(".preview-dimmer-veil");
      if (!veil) return;
      const hasBg = ChameleonStorageService.hasFullAreaBackground(areaGroups);
      if (hasBg) {
        const tintAlpha = Math.max(0, Math.min(0.85, Number(areaCfg.tintOpacity ?? 20) / 100));
        const hex = String(areaCfg.tintColor || "#0f172a").replace("#", "");
        const r = parseInt(hex.slice(0, 2), 16) || 15;
        const g = parseInt(hex.slice(2, 4), 16) || 23;
        const b = parseInt(hex.slice(4, 6), 16) || 42;
        veil.style.backgroundColor = `rgba(${r}, ${g}, ${b}, ${tintAlpha})`;
        veil.hidden = false;
      } else {
        veil.style.backgroundColor = "transparent";
        veil.hidden = true;
      }
    });
    const hasAnyLayerOnCanvas = Boolean(document.querySelector("#mediaFramingVisual .preview-layer-item"));
    const targetRegion = document.getElementById("previewTargetRegion");
    if (targetRegion) targetRegion.classList.toggle("is-draggable", hasAnyLayerOnCanvas);
    if (!activeLayerItem && frameHeading) {
      const areaComp = detectedComponents.find((item) => item.id === selectedCompId);
      frameHeading.textContent = `Select a layer on ${areaComp?.label || "page"}`;
      if (prevNote) {
        prevNote.textContent = "This area has no layers yet. Click any customized area or guide pill to edit it, or add media in Visual Editor.";
      }
    }
  }

  function setMediaFramingControlsEnabled(enabled) {
    for (const id of ["sliderMediaZoom", "sliderMediaPositionX", "sliderMediaPositionY", "sliderMediaRotation", "sliderPreviewOpacity", "chkPreviewStickyPosition", "btnResetPreviewFraming"]) {
      const el = document.getElementById(id);
      if (el) el.disabled = !enabled;
    }
  }

  function stopPreviewRotation() {
    if (previewRotationTimer) clearTimeout(previewRotationTimer);
    previewRotationTimer = null;
  }

  let latestSnapshotLum = null;

  function selectAreaInPreview(compId) {
    if (!compId) return;
    selectedCompId = compId;
    selectedGroupId = null;
    previewSelectedMediaId = null;
    renderAllPanels();
  }

  function renderPreviewRegionGuides() {
    const guidesEl = document.getElementById("previewRegionGuides");
    const chk = document.getElementById("chkPreviewShowGuides");
    if (!guidesEl) return;
    guidesEl.replaceChildren();
    const showGuides = !chk || chk.checked;
    guidesEl.hidden = !showGuides;
    if (!showGuides) return;

    const regions = detectedComponents
      .filter((comp) => comp.id !== "root_page" && (comp.viewportRect || comp.locator?.geometry || comp.rect))
      .map((comp) => {
        const r = getComponentMapRect(comp);
        const x0 = Math.max(0, Math.min(1, r.x));
        const x1 = Math.max(0, Math.min(1, r.x + r.w));
        const y0 = Math.max(0, Math.min(1, r.y));
        const y1 = Math.max(0, Math.min(1, r.y + r.h));
        return { comp, left: x0 * 100, top: y0 * 100, width: (x1 - x0) * 100, height: (y1 - y0) * 100 };
      })
      .filter((item) => item.width >= 1 && item.height >= 1)
      .slice(0, 14);

    const placedGuideTags = [];
    for (const { comp, left, top, width, height } of regions) {
      const box = document.createElement("div");
      const isSelectedArea = comp.id === selectedCompId;
      box.className = `preview-guide-box${isSelectedArea ? " is-target-area" : ""}`;
      box.style.left = `${left}%`;
      box.style.top = `${top}%`;
      box.style.width = `${width}%`;
      box.style.height = `${height}%`;
      if (width >= 12 && height >= 4) {
        const rightEdge = left + width;
        let offsetTopPct = 0;
        for (let tries = 0; tries < 4; tries++) {
          const cy = top + offsetTopPct;
          const hits = placedGuideTags.some((p) =>
            Math.abs(rightEdge - p.right) < 18 &&
            Math.abs(cy - p.top) < 3.6
          );
          if (!hits || offsetTopPct + 4 >= height) break;
          offsetTopPct += 3.8;
        }
        placedGuideTags.push({ right: rightEdge, top: top + offsetTopPct });

        const tag = document.createElement("button");
        tag.type = "button";
        tag.className = "preview-guide-label";
        tag.textContent = getComponentDisplayLabel(comp);
        if (offsetTopPct > 0) {
          tag.style.marginTop = `${Math.round(offsetTopPct * 6.5)}px`;
        }
        tag.title = `Switch Preview focus to ${getComponentDisplayLabel(comp)}`;
        tag.addEventListener("pointerdown", (e) => e.stopPropagation());
        tag.addEventListener("click", (e) => {
          e.stopPropagation();
          selectAreaInPreview(comp.id);
        });
        box.appendChild(tag);
      }
      guidesEl.appendChild(box);
    }
  }

  function probeSnapshotBrightness(dataUrl) {
    return new Promise((resolve) => {
      try {
        const probe = new Image();
        probe.onload = () => {
          try {
            const c = document.createElement("canvas");
            c.width = 16; c.height = 16;
            const ctx = c.getContext("2d", { willReadFrequently: true });
            ctx.drawImage(probe, 0, 0, 16, 16);
            const px = ctx.getImageData(0, 0, 16, 16).data;
            let lumSum = 0;
            const count = px.length / 4;
            for (let i = 0; i < px.length; i += 4) {
              lumSum += (0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255;
            }
            resolve(count > 0 ? lumSum / count : 0.7);
          } catch (_) {
            resolve(0.7);
          }
        };
        probe.onerror = () => resolve(0.7);
        probe.src = dataUrl;
      } catch (_) {
        resolve(0.7);
      }
    });
  }

  function applyPreviewOverlayAppearance() {
    const baseImg = document.getElementById("previewSnapshotImage");
    const overlayImg = document.getElementById("previewOverlayImage");
    const modeSel = document.getElementById("previewOverlayModeSelect");
    const hasSrc = Boolean(baseImg && baseImg.getAttribute("src"));
    const mode = modeSel?.value || "auto";
    if (!hasSrc || mode === "off") {
      if (baseImg) baseImg.hidden = true;
      if (overlayImg) overlayImg.hidden = true;
      return;
    }
    if (mode === "behind") {
      baseImg.hidden = false;
      baseImg.style.opacity = "1";
      if (overlayImg) overlayImg.hidden = true;
      return;
    }
    const overlaySrc = overlayImg?.getAttribute("src") || "";
    const isTransparentOverlayPng = overlayImg?.dataset.transparentOverlay === "true" && overlaySrc.startsWith("data:image/png");
    baseImg.hidden = false;
    baseImg.style.opacity = "0.22";
    if (!overlayImg) return;
    overlayImg.hidden = false;
    if (mode === "ghost") {
      overlayImg.style.mixBlendMode = "normal";
      overlayImg.style.opacity = isTransparentOverlayPng ? "0.75" : "0.45";
    } else if (isTransparentOverlayPng) {
      overlayImg.style.mixBlendMode = "normal";
      overlayImg.style.opacity = "0.94";
    } else {
      const isLightPage = (latestSnapshotLum ?? 0.7) >= 0.5;
      overlayImg.style.mixBlendMode = isLightPage ? "multiply" : "screen";
      overlayImg.style.opacity = "0.94";
    }
  }

  function clearPreviewSnapshot() {
    ++previewCaptureRevision;
    latestSnapshotLum = null;
    const image = document.getElementById("previewSnapshotImage");
    image.removeAttribute("src");
    image.hidden = true;
    const overlay = document.getElementById("previewOverlayImage");
    if (overlay) {
      overlay.removeAttribute("src");
      overlay.hidden = true;
    }
    const stage = document.getElementById("mediaFramingStage");
    stage.style.aspectRatio = "";
    const region = document.getElementById("previewTargetRegion");
    for (const side of ["left", "top", "width", "height"]) region.style[side] = "";
    region.hidden = false;
    renderPreviewRegionGuides();
    document.getElementById("previewSnapshotStatus").textContent = "The local website snapshot is a framing guide. Framing changes also update the real tab.";
  }

  function updatePreviewMediaChoices() {
    const compCfg = workingSiteConfig.components?.[selectedCompId] || {};
    const activeGrp = getActiveGroupFromConfig(compCfg, false);
    const ids = activeGrp
      ? ChameleonStorageService.getPreviewMediaIds(activeGrp)
      : ChameleonStorageService.getPreviewMediaIds(compCfg);
    const select = document.getElementById("previewMediaSelect");
    if (!ids.includes(previewSelectedMediaId)) {
      previewSelectedMediaId = (activeGrp?.activeMediaId && ids.includes(activeGrp.activeMediaId))
        ? activeGrp.activeMediaId
        : (ids[0] || null);
    }
    select.replaceChildren();
    if (!ids.length) {
      const option = document.createElement("option");
      option.textContent = "No media assigned";
      option.value = "";
      select.appendChild(option);
    } else {
      for (const id of ids) {
        const option = document.createElement("option");
        const meta = allMediaItems.find((item) => item.id === id);
        option.value = id;
        option.textContent = meta?.name || id;
        select.appendChild(option);
      }
    }
    select.value = previewSelectedMediaId || "";
    const multiMedia = ids.length >= 2;
    select.disabled = !multiMedia;
    const modeSelect = document.getElementById("previewModeSelect");
    const modeLabel = document.getElementById("previewModeSelectLabel");
    if (modeSelect) {
      modeSelect.disabled = !multiMedia;
      modeSelect.hidden = !multiMedia;
    }
    if (modeLabel) modeLabel.hidden = !multiMedia;
    const prevBtn = document.getElementById("btnPreviewMediaPrev");
    const nextBtn = document.getElementById("btnPreviewMediaNext");
    if (prevBtn) prevBtn.hidden = !multiMedia;
    if (nextBtn) nextBtn.hidden = !multiMedia;
    return ids;
  }

  function schedulePreviewRotation(ids) {
    stopPreviewRotation();
    if (currentView !== "preview" || ids.length < 2 || document.getElementById("previewModeSelect").value !== "playlist") return;
    const compCfg = workingSiteConfig.components?.[selectedCompId] || {};
    const cfg = getActiveGroupFromConfig(compCfg, false) || compCfg;
    const seconds = Math.max(3, Math.min(3600, Number(cfg.rotationIntervalSec) || 15));
    previewRotationTimer = setTimeout(() => {
      previewSelectedMediaId = ids[(ids.indexOf(previewSelectedMediaId) + 1) % ids.length];
      renderMediaFramingPreview();
    }, seconds * 1000);
  }

  function computeCompPreviewViewportBox(compId) {
    if (!compId || compId === "root_page") {
      return { left: 0, top: 0, width: 100, height: 100, area: 10000 };
    }
    const comp = detectedComponents.find((item) => item.id === compId);
    if (!comp) return null;
    const rect = getComponentMapRect(comp);
    const x0 = Math.max(0, Math.min(1, rect.x));
    const x1 = Math.max(0, Math.min(1, rect.x + rect.w));
    const y0 = Math.max(0, Math.min(1, rect.y));
    const y1 = Math.max(0, Math.min(1, rect.y + rect.h));
    const width = (x1 - x0) * 100;
    const height = (y1 - y0) * 100;
    return { left: x0 * 100, top: y0 * 100, width, height, area: width * height };
  }

  async function renderMediaFramingPreview() {
    const revision = ++framingPreviewRevision;
    const visual = document.getElementById("mediaFramingVisual");
    const notice = document.getElementById("mediaFramingNotice");
    const chooseButton = document.getElementById("btnChoosePreviewBackground");
    const targetRegion = document.getElementById("previewTargetRegion");
    if (targetRegion) {
      targetRegion.style.left = "0%";
      targetRegion.style.top = "0%";
      targetRegion.style.width = "100%";
      targetRegion.style.height = "100%";
      targetRegion.hidden = false;
    }
    const comp = detectedComponents.find((item) => item.id === selectedCompId) || detectedComponents[0];
    document.getElementById("mediaFramingAreaName").textContent = comp?.label || "Selected area";
    const selectedCompCfg = workingSiteConfig.components?.[selectedCompId] || {};
    const selectedGroups = ChameleonStorageService.getComponentGroups(selectedCompCfg)
      .filter((g) => g && g.enabled !== false && (g.activeMediaId || (Array.isArray(g.playlist) && g.playlist.length > 0)));
    syncPreviewLayerSelector(selectedGroups);
    const ids = updatePreviewMediaChoices();
    schedulePreviewRotation(ids);
    visual.replaceChildren();
    visual.hidden = true;
    setMediaFramingControlsEnabled(false);
    releaseFramingPreviewUrl();
    renderPreviewRegionGuides();
    updateMediaFramingVisual();

    const areaEntries = [];
    for (const [compId, cfgEntry] of Object.entries(workingSiteConfig.components || {})) {
      if (!cfgEntry) continue;
      const activeGrps = ChameleonStorageService.getComponentGroups(cfgEntry)
        .filter((g) => g && g.enabled !== false && (g.activeMediaId || (Array.isArray(g.playlist) && g.playlist.length > 0)));
      if (!activeGrps.length) continue;
      const box = computeCompPreviewViewportBox(compId);
      if (!box || box.width < 1 || box.height < 1) continue;
      areaEntries.push({ compId, compCfg: cfgEntry, groups: activeGrps, box });
    }
    areaEntries.sort((a, b) => {
      if (a.compId === "root_page" && b.compId !== "root_page") return -1;
      if (b.compId === "root_page" && a.compId !== "root_page") return 1;
      return b.box.area - a.box.area;
    });

    const hasSnap = hasMatchingWebsiteSnapshot() || Boolean(document.getElementById("previewSnapshotImage")?.getAttribute("src"));
    if (!areaEntries.length) {
      if (hasSnap) {
        notice.hidden = true;
        chooseButton.hidden = true;
      } else {
        notice.textContent = "Choose a background or sticker for this area to see it here.";
        notice.hidden = false;
        chooseButton.hidden = false;
      }
      return;
    }

    if (!hasSnap) {
      notice.textContent = "Loading preview…";
      notice.hidden = false;
    } else {
      notice.hidden = true;
    }
    chooseButton.hidden = true;

    try {
      const renderedAreas = [];
      for (let idx = 0; idx < areaEntries.length; idx++) {
        const entry = areaEntries[idx];
        const isSelectedArea = entry.compId === selectedCompId;
        const hasBg = ChameleonStorageService.hasFullAreaBackground(entry.groups);
        let bgOrder = 0;
        let stickerOrder = 0;
        const loadedNodes = [];
        for (const grp of entry.groups) {
          const isSelectedGrp = isSelectedArea && grp.id === selectedGroupId;
          const mediaId = isSelectedGrp
            ? (previewSelectedMediaId || grp.activeMediaId || grp.playlist?.[0])
            : (grp.activeMediaId || grp.playlist?.[0]);
          if (!mediaId) continue;
          const record = await ChameleonStorageService.getMediaRecordWithBlob(mediaId);
          if (revision !== framingPreviewRevision || currentView !== "preview") return;
          if (!record || (record.mediaType !== "preset" && !record.blob)) continue;

          const wrap = document.createElement("div");
          wrap.className = `preview-layer-item${isSelectedGrp ? " is-selected" : ""}`;
          wrap.dataset.compId = entry.compId;
          wrap.dataset.groupId = grp.id;
          const role = getGroupRole(grp);
          wrap.style.zIndex = String(role === "background" ? (bgOrder++) : (200 + (stickerOrder++)));

          let media;
          if (record.mediaType === "preset") {
            media = document.createElement("div");
            media.className = "media-framing-preset";
            media.style.background = record.gradient;
          } else {
            media = document.createElement(record.mediaType === "video" ? "video" : "img");
            const objUrl = URL.createObjectURL(record.blob);
            framingPreviewUrls.add(objUrl);
            media.src = objUrl;
            if (record.mediaType === "video") {
              media.controls = isSelectedGrp && entry.groups.length === 1;
              media.muted = true;
              media.loop = true;
              media.preload = "metadata";
            } else {
              media.alt = record.name || "Selected layer";
            }
          }
          media.draggable = false;
          applyMediaLayerStylesToNode(media, grp);
          wrap.appendChild(media);
          loadedNodes.push(wrap);
        }

        if (!loadedNodes.length) continue;
        const areaWrap = document.createElement("div");
        areaWrap.className = `preview-area-layer${isSelectedArea ? " is-active-area" : ""}`;
        areaWrap.dataset.compId = entry.compId;
        areaWrap.style.left = `${entry.box.left}%`;
        areaWrap.style.top = `${entry.box.top}%`;
        areaWrap.style.width = `${entry.box.width}%`;
        areaWrap.style.height = `${entry.box.height}%`;
        areaWrap.style.zIndex = String(entry.compId === "root_page" ? 1 : (10 + idx * 10));
        for (const node of loadedNodes) areaWrap.appendChild(node);

        const veil = document.createElement("div");
        veil.className = "preview-dimmer-veil";
        veil.hidden = !hasBg;
        areaWrap.appendChild(veil);
        renderedAreas.push(areaWrap);
      }

      if (!renderedAreas.length) {
        if (hasSnap) {
          notice.hidden = true;
          chooseButton.hidden = true;
        } else {
          notice.textContent = "Assigned media is missing from your library. Choose another item.";
          notice.hidden = false;
          chooseButton.hidden = false;
        }
        return;
      }

      for (const areaEl of renderedAreas) visual.appendChild(areaEl);
      visual.hidden = false;
      notice.hidden = true;
      chooseButton.hidden = true;
      setMediaFramingControlsEnabled(selectedGroups.length > 0 && Boolean(previewSelectedMediaId));
      updateMediaFramingVisual();
    } catch (_) {
      if (revision === framingPreviewRevision) {
        if (!hasSnap) {
          notice.textContent = "Preview could not load. Choose another background or try again.";
          notice.hidden = false;
          chooseButton.hidden = false;
        } else {
          notice.hidden = true;
        }
      }
    }
  }

  function callTabApi(method, ...args) {
    return new Promise((resolve, reject) => {
      try {
        chrome.tabs[method](...args, (value) => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message));
          else resolve(value);
        });
      } catch (error) { reject(error); }
    });
  }

  async function capturePreviewSnapshot({ forceRefresh = false } = {}) {
    const revision = ++previewCaptureRevision;
    const status = document.getElementById("previewSnapshotStatus");
    if (!targetTabId || !chrome.tabs?.captureVisibleTab) {
      status.textContent = "Snapshot unavailable · drag/frame below";
      status.title = "Website capture is unavailable. You can still preview and frame the assigned background.";
      return;
    }
    status.textContent = "Capturing snapshot…";
    status.title = "Capturing a live snapshot of the website tab…";
    let originalTabId = null;
    let windowId = null;
    try {
      const tab = await callTabApi("get", targetTabId);
      if (!tab || !/^https?:\/\//i.test(tab.url || "") || normalizeOrigin(tab.url) !== normalizeOrigin(targetSiteKey)) {
        throw new Error("The website tab changed. Return to the editor and select the site again.");
      }
      windowId = tab.windowId;
      let width = studioSnapshotState.viewportWidth;
      let height = studioSnapshotState.viewportHeight;
      if (!width || !height || forceRefresh) {
        const bounds = await sendTabMessage(targetTabId, { type: "CHAMELEON_GET_PREVIEW_BOUNDS", compId: "root_page" });
        if (!bounds.ok || !bounds.viewport) throw new Error("The selected website is not ready for preview.");
        width = Number(bounds.viewport.width);
        height = Number(bounds.viewport.height);
      }
      document.getElementById("mediaFramingStage").style.aspectRatio = `${width} / ${height}`;
      const region = document.getElementById("previewTargetRegion");
      region.style.left = "0%";
      region.style.top = "0%";
      region.style.width = "100%";
      region.style.height = "100%";
      region.hidden = false;

      let dataUrl = null;
      let overlayDataUrl = null;
      let usedCached = false;
      const maskTargetTabForCapture = async (masked) => {
        try {
          await sendTabMessage(targetTabId, { type: "CHAMELEON_SET_CAPTURE_MASK", masked });
          if (masked) await new Promise((r) => setTimeout(r, 90));
        } catch (_) {}
      };
      let captureSource = "none";
      // 0. Reuse in-memory real screenshot when available & not forcing refresh.
      if (!forceRefresh && hasMatchingWebsiteSnapshot() && studioSnapshotState.source !== "domPaint") {
        dataUrl = studioSnapshotState.dataUrl;
        overlayDataUrl = studioSnapshotState.overlayDataUrl;
        captureSource = studioSnapshotState.source || "cached";
        usedCached = true;
      }
      // 1. Prefer the real screenshot silently captured when opening Studio or picking an area (zero tab flash!).
      if (!dataUrl && !forceRefresh) {
        const cached = await sendRuntimeMessage({
          type: "CHAMELEON_GET_CACHED_PREVIEW_SNAPSHOT",
          tabId: targetTabId,
          siteKey: normalizeOrigin(targetSiteKey)
        });
        if (cached && cached.found && typeof cached.dataUrl === "string" && cached.dataUrl.startsWith("data:image/")) {
          dataUrl = cached.dataUrl;
          usedCached = true;
          captureSource = "cached";
        }
      }
      // 2. Try Firefox native background captureTab cleanly (masks ChameleonBG briefly so UI shows clearly).
      if (!dataUrl) {
        const firefoxTabsApi = typeof browser !== "undefined" ? browser.tabs : null;
        if (firefoxTabsApi && typeof firefoxTabsApi.captureTab === "function") {
          try {
            await maskTargetTabForCapture(true);
            dataUrl = await firefoxTabsApi.captureTab(targetTabId, { format: "jpeg", quality: 86 });
            if (dataUrl) captureSource = "captureTab";
          } catch (_) {
            dataUrl = null;
          } finally {
            await maskTargetTabForCapture(false);
          }
        }
      }
      // 3. Try captureVisibleTab when user clicked Website snapshot capture (captures 100% real page pixels).
      if (!dataUrl && forceRefresh) {
        try {
          const active = await callTabApi("query", { active: true, windowId });
          originalTabId = active?.[0]?.id ?? null;
          if (originalTabId !== targetTabId) {
            await callTabApi("update", targetTabId, { active: true });
            await new Promise((r) => setTimeout(r, 120));
          }
          const check = await callTabApi("query", { active: true, windowId });
          if (check?.[0]?.id === targetTabId) {
            try {
              await maskTargetTabForCapture(true);
              dataUrl = await callTabApi("captureVisibleTab", windowId, { format: "jpeg", quality: 86 });
              if (dataUrl) captureSource = "captureVisibleTab";
            } finally {
              await maskTargetTabForCapture(false);
            }
          }
        } catch (_) {
          dataUrl = null;
        }
      }
      // 4. Fallback ONLY when no real browser screenshot is permitted (never overwrite a real screenshot with partial DOM paint!).
      if (!dataUrl) {
        try {
          const domPaint = await sendTabMessage(targetTabId, { type: "CHAMELEON_CAPTURE_DOM_PAINT_SNAPSHOT" });
          if (domPaint && domPaint.ok) {
            if (typeof domPaint.overlayDataUrl === "string" && domPaint.overlayDataUrl.startsWith("data:image/png")) {
              overlayDataUrl = domPaint.overlayDataUrl;
            }
            if (typeof domPaint.dataUrl === "string" && domPaint.dataUrl.startsWith("data:image/")) {
              dataUrl = domPaint.dataUrl;
              captureSource = "domPaint";
            }
          }
        } catch (_) {}
      }
      if (revision !== previewCaptureRevision || currentView !== "preview") return;
      if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
        throw new Error(forceRefresh ? "The website image was unavailable." : "activeTab permission needed for initial snapshot");
      }
      if (!usedCached) {
        sendRuntimeMessage({
          type: "CHAMELEON_SET_CACHED_PREVIEW_SNAPSHOT",
          tabId: targetTabId,
          siteKey: normalizeOrigin(targetSiteKey),
          dataUrl
        }).catch(() => {});
      }
      const image = document.getElementById("previewSnapshotImage");
      const overlay = document.getElementById("previewOverlayImage");
      image.dataset.captureSource = captureSource;
      image.src = dataUrl;
      if (overlay) {
        overlay.dataset.transparentOverlay = overlayDataUrl ? "true" : "false";
        overlay.src = overlayDataUrl || dataUrl;
        overlay.draggable = false;
      }
      latestSnapshotLum = await probeSnapshotBrightness(dataUrl);
      studioSnapshotState = {
        tabId: targetTabId,
        siteKey: normalizeOrigin(targetSiteKey),
        dataUrl,
        overlayDataUrl,
        viewportWidth: width,
        viewportHeight: height,
        lum: latestSnapshotLum,
        source: captureSource
      };
      applyPreviewOverlayAppearance();
      renderPreviewRegionGuides();
      renderMediaFramingPreview();
      if (captureSource === "domPaint") {
        status.textContent = "Layout preview · open popup on tab for photo";
        status.title = "Browser screenshot permission (activeTab) expired. Click the ChameleonBG icon on the website tab for a full photo screenshot.";
      } else {
        status.textContent = "Snapshot ready · live synced";
        status.title = "Website screenshot ready. Framing changes update the live tab automatically.";
      }
    } catch (error) {
      if (revision === previewCaptureRevision && currentView === "preview") {
        const rawMsg = String(error?.message || error || "");
        const fullMsg = /activeTab|permission/i.test(rawMsg)
          ? `Website snapshot not captured yet — click Website snapshot capture or open ChameleonBG on ${targetHostname}.`
          : `Website capture unavailable: ${rawMsg}.`;
        status.textContent = /activeTab|permission/i.test(rawMsg)
          ? "No snapshot yet · click capture"
          : "Snapshot unavailable · framing ready";
        status.title = fullMsg;
      }
    } finally {
      if (originalTabId != null && originalTabId !== targetTabId && windowId != null) {
        try {
          const active = await callTabApi("query", { active: true, windowId });
          if (active?.[0]?.id === targetTabId) await callTabApi("update", originalTabId, { active: true });
        } catch (_) {}
      }
    }
  }

  function updateTopbarDraftControls() {
    const unsaved = hasUnsavedPreviewChanges();
    const pill = document.getElementById("draftStatusPill");
    const label = document.getElementById("draftStatusLabel");
    const btnUndo = document.getElementById("btnStudioUndo");
    const btnRedo = document.getElementById("btnStudioRedo");
    const btnDiscard = document.getElementById("btnStudioDiscard");
    const btnSave = document.getElementById("btnStudioSave");
    const chkAutoSave = document.getElementById("chkStudioAutoSave");

    if (chkAutoSave) chkAutoSave.checked = studioAutoSaveEnabled;
    pill.classList.toggle("saved", !unsaved);
    if (unsaved) {
      label.textContent = studioAutoSaveEnabled ? "Auto-saving…" : "Unsaved Preview";
    } else {
      label.textContent = studioAutoSaveEnabled ? "Auto-saved" : "All Changes Saved";
    }
    if (btnUndo) {
      btnUndo.disabled = undoStack.length === 0;
      btnUndo.textContent = undoStack.length > 0 ? `← Back (${undoStack.length})` : "← Back";
    }
    if (btnRedo) {
      btnRedo.disabled = redoStack.length === 0;
      btnRedo.textContent = redoStack.length > 0 ? `Forward (${redoStack.length}) →` : "Forward →";
    }
    if (btnDiscard) {
      btnDiscard.disabled = !unsaved;
      btnDiscard.hidden = studioAutoSaveEnabled;
    }
    if (btnSave) {
      btnSave.disabled = !unsaved;
      btnSave.hidden = studioAutoSaveEnabled;
    }
    const btnPauseVideos = document.getElementById("btnPauseBackgroundVideos");
    if (btnPauseVideos && currentView === "editor") {
      const anyVideoAssigned = Object.values(workingSiteConfig.components || {}).some((c) => {
        const ids = Array.isArray(c?.playlist) ? c.playlist : (c?.activeMediaId ? [c.activeMediaId] : []);
        return ids.some((id) => allMediaItems.find((m) => m.id === id)?.mediaType === "video");
      });
      btnPauseVideos.hidden = !anyVideoAssigned && !globalSettings.pauseAllBackgroundVideos;
    }
  }

  function getComponentDisplayLabel(comp) {
    const label = comp?.label || "Page area";
    const matches = detectedComponents.filter((item) => item.label === comp?.label);
    if (matches.length < 2) return label;
    return `${label} (${matches.findIndex((item) => item.id === comp.id) + 1} of ${matches.length})`;
  }

  function renderLeftAreasPanel() {
    const listEl = document.getElementById("pageAreasList");
    const previousScrollTop = listEl.scrollTop;
    const query = (document.getElementById("areaSearchInput").value || "").trim().toLowerCase();
    listEl.replaceChildren();

    const filtered = detectedComponents.filter((comp) => {
      if (!query) return true;
      return (
        (comp.label || "").toLowerCase().includes(query) ||
        (comp.category || "").toLowerCase().includes(query)
      );
    });

    const groups = new Map();
    for (const comp of filtered) {
      const cat = comp.category || "Content Region";
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(comp);
    }

    for (const [category, items] of groups.entries()) {
      const group = document.createElement("details");
      group.className = "area-group";
      const autoExpandAll = filtered.length <= 20;
      group.open = query ? true : (areaGroupOpenStates.get(category) ?? (autoExpandAll || category === "Whole Page" || items.some((comp) => comp.id === selectedCompId)));
      const header = document.createElement("summary");
      header.className = "area-group-title";
      const groupName = document.createElement("span");
      groupName.textContent = category;
      const groupCount = document.createElement("span");
      groupCount.className = "area-group-count";
      groupCount.textContent = String(items.length);
      header.append(groupName, groupCount);
      const groupItems = document.createElement("div");
      groupItems.className = "area-group-items";
      group.append(header, groupItems);
      group.addEventListener("toggle", () => {
        if (!query) areaGroupOpenStates.set(category, group.open);
      });
      listEl.appendChild(group);

      for (const comp of items) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "area-row" + (comp.id === selectedCompId ? " selected" : "");
        row.dataset.compId = comp.id;
        row.setAttribute("aria-current", comp.id === selectedCompId ? "true" : "false");

        const cfg = workingSiteConfig.components?.[comp.id];
        const compGroups = cfg ? ChameleonStorageService.getComponentGroups(cfg).filter((g) => (g.playlist?.length || g.activeMediaId)) : [];
        const bgCnt = compGroups.filter((g) => getGroupRole(g) === "background").length;
        const stCnt = compGroups.filter((g) => getGroupRole(g) === "sticker").length;
        const pillParts = [];
        if (bgCnt > 0) pillParts.push("BG");
        if (stCnt > 0) pillParts.push(`${stCnt} sticker${stCnt === 1 ? "" : "s"}`);

        let badgeClass = "status-pill";
        let badgeText = pillParts.length > 0 ? pillParts.join(" + ") : "Default";
        if (comp.matchStatus === "ambiguous" || comp.matchStatus === "missing" || comp.matchStatus === "unsupported-frame") {
          badgeClass += " warn";
          badgeText = comp.matchStatus;
        } else if (pillParts.length > 0) {
          badgeClass += " active";
        }

        const infoDiv = document.createElement("div");
        infoDiv.className = "area-info";
        const nameSpan = document.createElement("span");
        nameSpan.className = "area-name";
        nameSpan.textContent = getComponentDisplayLabel(comp);
        const metaSpan = document.createElement("span");
        metaSpan.className = "area-meta";
        metaSpan.textContent = comp.dimensionsText || "";
        infoDiv.append(nameSpan, metaSpan);

        const badgeSpan = document.createElement("span");
        badgeSpan.className = badgeClass;
        badgeSpan.textContent = badgeText;

        row.append(infoDiv, badgeSpan);
        row.addEventListener("click", () => selectComponentArea(comp.id, "areas"));
        bindDropZoneEvents(row, comp);
        groupItems.appendChild(row);
      }
    }
    listEl.scrollTop = previousScrollTop;
  }

  function getComponentMapContext(comp) {
    const ctx = comp?.locator?.context || {};
    return `${ctx.frameSelector || "top"}|${ctx.shadowHostPath || ""}`;
  }

  function getComponentMapRect(comp) {
    const vp = comp?.viewportRect;
    if (vp && [vp.x, vp.y, vp.w, vp.h].every(Number.isFinite)) {
      return { x: vp.x, y: vp.y, w: vp.w, h: vp.h };
    }
    const geom = comp?.locator?.geometry;
    if (geom && [geom.nx, geom.ny, geom.nw, geom.nh].every(Number.isFinite)) {
      return { x: geom.nx, y: geom.ny, w: geom.nw, h: geom.nh };
    }
    const r = comp?.rect;
    if (r && [r.x, r.y, r.w, r.h].every(Number.isFinite)) {
      return { x: r.x / 100, y: r.y / 100, w: r.w / 100, h: r.h / 100 };
    }
    return { x: 0, y: 0, w: 1, h: 1 };
  }

  function getCompOutlineSummary(compId) {
    const cfg = workingSiteConfig.components?.[compId];
    const compGroups = cfg
      ? normalizeGroupStackOrder(ChameleonStorageService.getComponentGroups(cfg).filter((g) => g && g.enabled !== false && (g.playlist?.length || g.activeMediaId)))
      : [];
    const bgGroups = compGroups.filter((g) => getGroupRole(g) === "background");
    const stickerGroups = compGroups.filter((g) => getGroupRole(g) === "sticker");
    const badgeParts = [];
    if (bgGroups.length > 0) badgeParts.push("BG");
    if (stickerGroups.length > 0) badgeParts.push(`${stickerGroups.length} sticker${stickerGroups.length === 1 ? "" : "s"}`);
    const previewGroup = bgGroups[0] || stickerGroups[stickerGroups.length - 1] || null;
    const previewMediaId = previewGroup ? (previewGroup.activeMediaId || previewGroup.playlist?.[0] || null) : null;
    return {
      hasAny: compGroups.length > 0,
      hasBg: bgGroups.length > 0,
      hasSticker: stickerGroups.length > 0,
      badgeText: badgeParts.join(" + "),
      previewMediaId
    };
  }

  function populateMiniMediaPreview(hostEl, mediaId, urlSet) {
    if (!hostEl || !mediaId) return;
    const meta = allMediaItems.find((item) => item.id === mediaId) || mediaItems.find((item) => item.id === mediaId);
    if (meta?.mediaType === "preset" && meta.gradient) {
      hostEl.style.background = meta.gradient;
      return;
    }
    if (typeof ChameleonStorageService === "undefined") return;
    ChameleonStorageService.getMediaRecordWithBlob(mediaId).then((rec) => {
      if (!rec?.blob || !hostEl.isConnected) return;
      const u = URL.createObjectURL(rec.blob);
      studioObjectUrls.add(u);
      urlSet.add(u);
      if (rec.mediaType === "video") {
        const vid = document.createElement("video");
        vid.className = "mini-preview-video";
        vid.src = u;
        vid.muted = true;
        vid.playsInline = true;
        vid.preload = "metadata";
        hostEl.replaceChildren(vid);
      } else {
        hostEl.style.backgroundImage = `url("${u}")`;
      }
    }).catch(() => {});
  }

  function inferLayoutMapTree(components) {
    const usable = Array.isArray(components) ? components : [];
    const rootComp = usable.find((comp) => comp.id === "root_page") || usable[0];
    if (!rootComp) return null;

    const nodes = new Map(usable.map((comp) => [comp.id, { comp, children: [], parentId: null }]));
    const rootNode = nodes.get(rootComp.id);
    const candidates = usable.filter((comp) => comp.id !== rootComp.id);

    for (const child of candidates) {
      const childNode = nodes.get(child.id);
      const locator = child.locator || {};
      const signature = Array.isArray(locator.parentSignature) ? locator.parentSignature : [];
      let best = null;

      for (const parent of candidates) {
        if (parent.id === child.id || getComponentMapContext(parent) !== getComponentMapContext(child)) continue;
        const parentLocator = parent.locator || {};
        const parentTag = String(parentLocator.tagName || "").toLowerCase();
        if (!parentTag) continue;

        for (let index = 0; index < signature.length; index++) {
          const sig = signature[index] || {};
          if (String(sig.tag || "").toLowerCase() !== parentTag) continue;
          // A conflicting stable ID is strong evidence that this is a sibling, not the ancestor.
          if (sig.stableId && parentLocator.stableId && sig.stableId !== parentLocator.stableId) continue;

          let score = 13 - index * 2;
          if (sig.stableId && parentLocator.stableId === sig.stableId) score += 24;
          if (sig.role && parentLocator.role === sig.role) score += 7;
          const sigClasses = Array.isArray(sig.stableClasses) ? sig.stableClasses : [];
          const parentClasses = Array.isArray(parentLocator.stableClasses) ? parentLocator.stableClasses : [];
          if (sigClasses.some((cls) => parentClasses.includes(cls))) score += 3;
          if (Number.isInteger(sig.sameTagIndex) && Number.isInteger(parentLocator.sameTagIndex) && sig.sameTagIndex === parentLocator.sameTagIndex) score += 2;

          const pr = getComponentMapRect(parent);
          const cr = getComponentMapRect(child);
          const parentArea = Math.max(0, pr.w * pr.h);
          const childArea = Math.max(0, cr.w * cr.h);
          const childCenterX = cr.x + cr.w / 2;
          const childCenterY = cr.y + cr.h / 2;
          const containsCenter = childCenterX >= pr.x - 0.025 && childCenterX <= pr.x + pr.w + 0.025 &&
            childCenterY >= pr.y - 0.025 && childCenterY <= pr.y + pr.h + 0.025;
          if (parentArea > childArea * 1.08 && containsCenter) score += 5;
          else if (parentArea <= childArea * 1.02) score -= 5;

          if (!best || score > best.score) best = { parent, score, signatureIndex: index };
          // The locator stores nearest ancestors first; do not score more distant matches once
          // this candidate has a sufficiently strong match to its nearest signature.
          break;
        }
      }

      if (best && best.score >= 9 && best.parent.id !== child.id) {
        childNode.parentId = best.parent.id;
      }
    }

    // Break any accidental cycle before attaching nodes.
    for (const node of nodes.values()) {
      const seen = new Set([node.comp.id]);
      let parentId = node.parentId;
      while (parentId) {
        if (seen.has(parentId)) {
          node.parentId = null;
          break;
        }
        seen.add(parentId);
        parentId = nodes.get(parentId)?.parentId || null;
      }
    }

    for (const node of nodes.values()) {
      if (node.comp.id === rootComp.id) continue;
      const parent = node.parentId ? nodes.get(node.parentId) : rootNode;
      (parent || rootNode).children.push(node);
    }

    const compareMapOrder = (a, b) => {
      const ar = getComponentMapRect(a.comp);
      const br = getComponentMapRect(b.comp);
      return (ar.y - br.y) || (ar.x - br.x) || String(a.comp.label).localeCompare(String(b.comp.label));
    };
    for (const node of nodes.values()) node.children.sort(compareMapOrder);
    return rootNode;
  }

  function projectOutlineRegions(rawRegions) {
    if (!Array.isArray(rawRegions) || rawRegions.length === 0) {
      return { regions: [], hasOffscreenOnly: false };
    }
    const inViewport = rawRegions
      .map(({ comp, rect }) => {
        const x0 = Math.max(0, Math.min(1, rect.x));
        const x1 = Math.max(0, Math.min(1, rect.x + rect.w));
        const y0 = Math.max(0, Math.min(1, rect.y));
        const y1 = Math.max(0, Math.min(1, rect.y + rect.h));
        const left = x0 * 100;
        const top = y0 * 100;
        const width = (x1 - x0) * 100;
        const height = (y1 - y0) * 100;
        return { comp, left, top, width, height, area: width * height };
      })
      .filter((item) => item.width >= 1 && item.height >= 1)
      .sort((a, b) => b.area - a.area);

    if (inViewport.length > 0) {
      const visible = inViewport.slice(0, 20);
      const selected = inViewport.find((item) => item.comp.id === selectedCompId);
      if (selected && !visible.includes(selected)) visible.push(selected);
      return { regions: visible, hasOffscreenOnly: false };
    }

    const valid = rawRegions.filter(({ rect }) => rect.w > 0 && rect.h > 0);
    if (valid.length === 0) return { regions: [], hasOffscreenOnly: false };
    const minY = Math.max(0, Math.min(...valid.map(({ rect }) => rect.y)) - 0.04);
    const maxY = Math.min(minY + 3.0, Math.max(...valid.map(({ rect }) => rect.y + Math.min(rect.h, 1.0))));
    const spanY = Math.max(1, maxY - minY);
    const fallback = valid
      .map(({ comp, rect }) => {
        const x0 = Math.max(0, Math.min(1, rect.x));
        const x1 = Math.max(0, Math.min(1, rect.x + rect.w));
        const y0 = Math.max(0, Math.min(1, (rect.y - minY) / spanY));
        const y1 = Math.max(0, Math.min(1, (rect.y + rect.h - minY) / spanY));
        const left = x0 * 100;
        const top = y0 * 100;
        const width = (x1 - x0) * 100;
        const height = (y1 - y0) * 100;
        return { comp, left, top, width, height, area: width * height };
      })
      .filter((item) => item.width >= 1 && item.height >= 1)
      .sort((a, b) => b.area - a.area);
    return { regions: fallback.slice(0, 20), hasOffscreenOnly: fallback.length > 0 };
  }

  function renderCenterLayoutMap() {
    const stage = document.getElementById("layoutMapCanvas");
    if (!stage) return;
    const previousScrollTop = stage.scrollTop;
    releaseStudioUrlSet(outlineThumbUrls);
    stage.replaceChildren();

    const tree = inferLayoutMapTree(detectedComponents);
    const selectedComp = detectedComponents.find((comp) => comp.id === selectedCompId) || detectedComponents[0] || null;
    const chooseButton = document.getElementById("btnOpenEditorMediaPicker");
    if (chooseButton) {
      const sCfg = selectedComp ? workingSiteConfig.components?.[selectedComp.id] : null;
      const sGroups = sCfg ? ChameleonStorageService.getComponentGroups(sCfg).filter((g) => (g.playlist?.length || g.activeMediaId)) : [];
      const bgCount = sGroups.filter((g) => getGroupRole(g) === "background").length;
      const stickerCount = sGroups.filter((g) => getGroupRole(g) === "sticker").length;
      chooseButton.textContent = bgCount > 0 ? "Edit BG" : "Set BG";
      chooseButton.classList.toggle("btn-primary", bgCount === 0 && stickerCount === 0);
    }

    if (!tree) {
      const empty = document.createElement("p");
      empty.className = "map-empty-note";
      empty.textContent = "No page areas detected yet. Rescan the page or select an area directly on the website.";
      stage.appendChild(empty);
      return;
    }

    const treeRoot = document.createElement("div");
    treeRoot.className = "map-tree";
    treeRoot.setAttribute("role", "tree");
    treeRoot.setAttribute("aria-label", "Structured page component map");

    const createNode = (node, depth) => {
      try {
        const comp = node.comp;
        const wrapper = document.createElement("div");
        wrapper.className = "map-tree-node";

        const row = document.createElement("div");
        const isSelected = comp.id === selectedCompId;
        row.className = `map-tree-row${isSelected ? " selected" : ""}${comp.id === "root_page" ? " map-tree-row-root" : ""}`;
        row.tabIndex = 0;
        row.setAttribute("role", "treeitem");
        row.setAttribute("aria-level", String(depth + 1));
        row.setAttribute("aria-selected", String(isSelected));
        row.setAttribute("aria-label", `${getComponentDisplayLabel(comp)}, ${comp.dimensionsText || "dimensions unknown"}`);
        row.title = `${getComponentDisplayLabel(comp)}${comp.dimensionsText ? ` · ${comp.dimensionsText}` : ""}`;

        const main = document.createElement("div");
        main.className = "map-tree-row-main";
        const typeBadge = document.createElement("span");
        typeBadge.className = "map-node-type";
        const category = String(comp.category || "Region");
        typeBadge.textContent = comp.id === "root_page" ? "PAGE" : category === "Landmark" ? "LANDMARK" : category.toUpperCase().includes("FRAME") ? "FRAME" : category.toUpperCase().includes("SHADOW") ? "SHADOW" : "REGION";

        const copy = document.createElement("span");
        copy.className = "map-tree-copy";
        const title = document.createElement("span");
        title.className = "map-tree-title";
        title.textContent = getComponentDisplayLabel(comp);
        const meta = document.createElement("span");
        meta.className = "map-tree-meta";
        meta.textContent = [category, comp.dimensionsText].filter(Boolean).join(" · ");
        copy.append(title, meta);
        main.append(typeBadge, copy);

        const side = document.createElement("span");
        side.className = "map-tree-row-side";
        const cfg = workingSiteConfig.components?.[comp.id];
        const compGroups = cfg ? ChameleonStorageService.getComponentGroups(cfg).filter((g) => (g.playlist?.length || g.activeMediaId)) : [];
        const bgCount = compGroups.filter((g) => getGroupRole(g) === "background").length;
        const stickerCount = compGroups.filter((g) => getGroupRole(g) === "sticker").length;
        if (compGroups.length > 0) {
          const mediaPill = document.createElement("span");
          mediaPill.className = "map-media-count";
          const pillParts = [];
          if (bgCount > 0) pillParts.push("BG");
          if (stickerCount > 0) pillParts.push(`${stickerCount} sticker${stickerCount === 1 ? "" : "s"}`);
          mediaPill.textContent = pillParts.join(" + ");
          side.appendChild(mediaPill);
        }
        const activeMediaId = cfg?.activeMediaId || cfg?.playlist?.[0] || null;
        const activeMediaMeta = activeMediaId
          ? (allMediaItems.find((item) => item.id === activeMediaId) || mediaItems.find((item) => item.id === activeMediaId))
          : null;
        const isVideo = activeMediaMeta?.mediaType === "video" || (typeof activeMediaMeta?.mimeType === "string" && activeMediaMeta.mimeType.startsWith("video/"));
        if (isVideo) {
          const pauseAction = document.createElement("button");
          pauseAction.type = "button"; pauseAction.className = "btn-map-video-action";
          const componentPaused = cfg?.videoPaused === true;
          const globalPaused = globalSettings.pauseAllBackgroundVideos === true;
          pauseAction.textContent = componentPaused ? "Resume" : (globalPaused ? "Paused globally" : "Pause");
          pauseAction.disabled = globalPaused;
          pauseAction.title = globalPaused
            ? "Global video pause is active. Use Resume videos in the top bar to resume all background videos."
            : (componentPaused ? "Resume this component's background video" : "Pause this component's background video");
          pauseAction.setAttribute("aria-label", `${pauseAction.title}: ${comp.label}`);
          pauseAction.setAttribute("aria-pressed", String(componentPaused));
          pauseAction.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); toggleComponentVideoAction(comp, "pause").catch((err) => showAlert(`Could not change video playback: ${err?.message || err}`, true)); });
          const muteAction = document.createElement("button");
          muteAction.type = "button"; muteAction.className = "btn-map-video-action";
          const isMuted = cfg?.videoMuted !== false;
          muteAction.textContent = isMuted ? "Unmute" : "Mute";
          muteAction.title = isMuted ? "Turn sound on for this background video" : "Mute this background video";
          muteAction.setAttribute("aria-label", `${muteAction.title}: ${comp.label}`);
          muteAction.setAttribute("aria-pressed", String(!isMuted));
          muteAction.addEventListener("click", (event) => {
            event.preventDefault(); event.stopPropagation();
            toggleComponentVideoAction(comp, "mute").catch((err) => showAlert(`Could not change video audio: ${err?.message || err}`, true));
          });

          const statusBadge = document.createElement("span");
          statusBadge.className = "map-node-video-status";
          const activeLayerDiag = (typeof latestDiagnostics !== "undefined" && Array.isArray(latestDiagnostics?.activeLayers))
            ? latestDiagnostics.activeLayers.find((l) => l.compId === comp.id)
            : null;
          const audibleOwnerCompId = latestDiagnostics?.audibleOwnerCompId || null;

          let vStatus = "playing-muted";
          let vStatusText = "Muted";
          if (globalPaused) {
            vStatus = "paused-globally";
            vStatusText = "Paused globally";
          } else if (componentPaused) {
            vStatus = "paused-by-user";
            vStatusText = isMuted ? "Paused" : "Paused (sound on)";
          } else if (activeLayerDiag?.audioPlaybackBlocked || activeLayerDiag?.statusLabel === "audio-blocked") {
            vStatus = "audio-blocked";
            vStatusText = "Audio blocked";
          } else if (isMuted) {
            vStatus = "playing-muted";
            vStatusText = "Muted";
          } else if (audibleOwnerCompId && audibleOwnerCompId !== comp.id) {
            vStatus = "playing-muted";
            vStatusText = "Muted (other active)";
            statusBadge.title = "Only one background video plays audio at a time so tracks do not overlap.";
          } else {
            vStatus = "playing-audio";
            vStatusText = activeLayerDiag?.isPlaying ? "Sound on" : "Sound on";
          }
          statusBadge.classList.add(vStatus);
          statusBadge.textContent = vStatusText;

          side.append(pauseAction, muteAction, statusBadge);
        }
        if (["ambiguous", "missing", "unsupported-frame"].includes(comp.matchStatus)) {
          const warning = document.createElement("span");
          warning.className = "map-node-status warning";
          warning.textContent = comp.matchStatus;
          side.appendChild(warning);
        }
        row.append(main, side);
        row.addEventListener("click", () => selectComponentArea(comp.id));
        row.addEventListener("keydown", (event) => {
          if (event.target.closest("button")) return;
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectComponentArea(comp.id); }
        });
        bindDropZoneEvents(row, comp);
        wrapper.appendChild(row);

        if (node.children.length) {
          const children = document.createElement("div");
          children.className = "map-tree-children";
          children.setAttribute("role", "group");
          node.children.forEach((child) => children.appendChild(createNode(child, depth + 1)));
          wrapper.appendChild(children);
        }
        return wrapper;
      } catch (nodeErr) {
        console.warn("Failed to render tree node for component:", node?.comp?.id, nodeErr);
        const fallback = document.createElement("div");
        fallback.className = "map-tree-node";
        return fallback;
      }
    };

    treeRoot.appendChild(createNode(tree, 0));

    const outline = document.createElement("section");
    outline.className = "map-schematic";
    outline.setAttribute("aria-label", "Approximate page area outline");
    const rootSummary = getCompOutlineSummary("root_page");
    const outlineHeading = document.createElement("div");
    outlineHeading.className = "map-schematic-heading";
    const outlineTitleGroup = document.createElement("div");
    outlineTitleGroup.className = "map-schematic-heading-left";
    const outlineTitle = document.createElement("strong");
    outlineTitle.textContent = "Page outline";
    outlineTitleGroup.appendChild(outlineTitle);
    if (rootSummary.hasAny) {
      const rootStatusPill = document.createElement("button");
      rootStatusPill.type = "button";
      rootStatusPill.className = "map-outline-root-pill";
      rootStatusPill.textContent = `Entire website: ${rootSummary.badgeText}`;
      rootStatusPill.title = "Click to select Entire website";
      rootStatusPill.addEventListener("click", () => selectComponentArea("root_page"));
      outlineTitleGroup.appendChild(rootStatusPill);
    }
    const outlineNote = document.createElement("span");
    outlineNote.textContent = "Regions on current screen · click any area";
    outlineHeading.append(outlineTitleGroup, outlineNote);
    const frame = document.createElement("div");
    frame.className = "map-schematic-frame";
    const wholePage = document.createElement("button");
    wholePage.type = "button";
    wholePage.className = `map-schematic-root${selectedCompId === "root_page" ? " selected" : ""}${rootSummary.hasAny ? " has-custom" : ""}`;
    if (rootSummary.previewMediaId) {
      const bgPreview = document.createElement("span");
      bgPreview.className = "map-outline-bg-preview";
      bgPreview.setAttribute("aria-hidden", "true");
      populateMiniMediaPreview(bgPreview, rootSummary.previewMediaId, outlineThumbUrls);
      wholePage.appendChild(bgPreview);
    }
    const rootHead = document.createElement("span");
    rootHead.className = "map-outline-region-head map-outline-root-head";
    const rootLabel = document.createElement("span");
    rootLabel.className = "map-outline-region-title";
    rootLabel.textContent = "Entire website";
    rootHead.appendChild(rootLabel);
    wholePage.appendChild(rootHead);
    wholePage.title = rootSummary.badgeText ? `Entire website · ${rootSummary.badgeText}` : "Select the entire website";
    wholePage.addEventListener("click", () => selectComponentArea("root_page"));
    const rootArea = detectedComponents.find((comp) => comp.id === "root_page");
    if (rootArea) bindDropZoneEvents(wholePage, rootArea);
    frame.appendChild(wholePage);
    const rawRegions = detectedComponents
      .filter((comp) => comp.id !== "root_page" && (comp.viewportRect || comp.locator?.geometry || comp.rect))
      .map((comp) => ({ comp, rect: getComponentMapRect(comp) }))
      .filter(({ rect }) => [rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) && rect.w > 0 && rect.h > 0);
    const { regions: visibleRegions, hasOffscreenOnly } = projectOutlineRegions(rawRegions);
    if (visibleRegions.length === 0) {
      outlineNote.textContent = "Only Entire website mapped — use Pick on website or Rescan";
    } else if (hasOffscreenOnly) {
      outlineNote.textContent = "Sections below viewport · Rescan or Pick on website";
    }
    const placedOutlineHeads = [];
    for (const { comp, left, top, width, height } of visibleRegions) {
      const summary = getCompOutlineSummary(comp.id);
      const displayLabel = getComponentDisplayLabel(comp);
      const region = document.createElement("button");
      region.type = "button";
      region.className = `map-schematic-region${comp.id === selectedCompId ? " selected" : ""}${summary.hasAny ? " has-custom" : ""}${summary.hasBg ? " has-bg" : ""}`;
      region.style.left = `${left}%`;
      region.style.top = `${top}%`;
      region.style.width = `${width}%`;
      region.style.height = `${height}%`;
      if (summary.previewMediaId) {
        const bgPreview = document.createElement("span");
        bgPreview.className = "map-outline-bg-preview";
        bgPreview.setAttribute("aria-hidden", "true");
        populateMiniMediaPreview(bgPreview, summary.previewMediaId, outlineThumbUrls);
        region.appendChild(bgPreview);
      }
      const regionHead = document.createElement("span");
      regionHead.className = "map-outline-region-head";
      const approxW = Math.min(width - 2, Math.max(11, displayLabel.length * 0.72 + 4));
      let offsetY = 0;
      for (let tries = 0; tries < 5; tries++) {
        const cy = top + offsetY;
        const hits = placedOutlineHeads.some((p) =>
          left < p.right && (left + approxW) > p.left &&
          Math.abs(cy - p.top) < 5.5
        );
        if (!hits || offsetY + 6 >= height) break;
        offsetY += 6;
      }
      placedOutlineHeads.push({ left, right: left + approxW, top: top + offsetY });
      if (offsetY > 0) {
        regionHead.style.marginTop = `${Math.round(offsetY * 3.8)}px`;
      }
      if (width > 12 && height > 3.5) {
        const labelSpan = document.createElement("span");
        labelSpan.className = "map-outline-region-title";
        labelSpan.textContent = displayLabel;
        regionHead.appendChild(labelSpan);
      }
      if (summary.badgeText) {
        const badge = document.createElement("span");
        const canShowText = width > 15 && height > 4.5;
        badge.className = `map-outline-badge${summary.hasBg ? " is-bg" : " is-sticker"}${canShowText ? "" : " is-compact-dot"}`;
        badge.textContent = canShowText ? summary.badgeText : "";
        regionHead.appendChild(badge);
      }
      region.appendChild(regionHead);
      region.title = summary.badgeText ? `${displayLabel} · ${summary.badgeText}` : displayLabel;
      region.setAttribute("aria-label", summary.badgeText ? `Select ${displayLabel} (${summary.badgeText})` : `Select ${displayLabel}`);
      region.addEventListener("click", () => selectComponentArea(comp.id));
      bindDropZoneEvents(region, comp);
      frame.appendChild(region);
    }
    outline.append(outlineHeading, frame);

    const outlineWrap = document.createElement("div");
    outlineWrap.className = "map-outline-view";
    outlineWrap.appendChild(outline);
    outlineWrap.hidden = centerMapViewMode !== "outline";
    treeRoot.hidden = centerMapViewMode !== "list";
    stage.append(outlineWrap, treeRoot);
    stage.scrollTop = previousScrollTop;
  }

  function setCenterMapViewMode(mode) {
    centerMapViewMode = mode === "list" ? "list" : "outline";
    const btnOutline = document.getElementById("btnMapViewOutline");
    const btnList = document.getElementById("btnMapViewList");
    if (btnOutline) {
      const active = centerMapViewMode === "outline";
      btnOutline.classList.toggle("active", active);
      btnOutline.setAttribute("aria-selected", String(active));
    }
    if (btnList) {
      const active = centerMapViewMode === "list";
      btnList.classList.toggle("active", active);
      btnList.setAttribute("aria-selected", String(active));
    }
    renderCenterLayoutMap();
  }

  function createGroupConfigFromSource(src = {}, index = 0, defaultSticky = true) {
    const playlist = Array.isArray(src.playlist)
      ? [...src.playlist.filter(Boolean)]
      : (src.activeMediaId ? [src.activeMediaId] : []);
    const zoom = Number.isFinite(Number(src.mediaZoom)) ? Number(src.mediaZoom) : 100;
    const role = (src.layerRole === "sticker" || zoom < 100) ? "sticker" : "background";
    const defaultName = role === "sticker" ? `Sticker ${index + 1}` : "Background";
    const defaultOpacity = role === "sticker" ? 100 : 85;
    return {
      id: typeof src.id === "string" && src.id && src.id !== "root_page" ? src.id : `grp_${Date.now().toString(36)}_${index + 1}`,
      name: typeof src.name === "string" && src.name.trim() ? src.name.trim() : defaultName,
      layerRole: role,
      enabled: src.enabled !== false,
      playlist,
      activeMediaId: src.activeMediaId || playlist[0] || null,
      rotationIntervalSec: Number(src.rotationIntervalSec || 0),
      rotationMode: src.rotationMode || "preset",
      shuffle: Boolean(src.shuffle),
      rotationWaitForVideoEnd: src.rotationWaitForVideoEnd !== false,
      fitMode: src.fitMode || "cover",
      mediaZoom: zoom,
      mediaPositionX: Number.isFinite(Number(src.mediaPositionX)) ? Number(src.mediaPositionX) : 50,
      mediaPositionY: Number.isFinite(Number(src.mediaPositionY)) ? Number(src.mediaPositionY) : 50,
      rotationDeg: Number.isFinite(Number(src.rotationDeg)) ? Number(src.rotationDeg) : 0,
      stickyPosition: typeof src.stickyPosition === "boolean" ? src.stickyPosition : defaultSticky,
      opacity: Number.isFinite(Number(src.opacity)) ? Number(src.opacity) : defaultOpacity,
      brightness: Number.isFinite(Number(src.brightness)) ? Number(src.brightness) : 100,
      contrast: Number.isFinite(Number(src.contrast)) ? Number(src.contrast) : 100,
      saturation: Number.isFinite(Number(src.saturation)) ? Number(src.saturation) : 100,
      blur: Number.isFinite(Number(src.blur)) ? Number(src.blur) : 0,
      videoMuted: typeof src.videoMuted === "boolean" ? src.videoMuted : true,
      videoVolume: Number.isFinite(Number(src.videoVolume)) ? Number(src.videoVolume) : 35,
      videoPaused: Boolean(src.videoPaused),
      videoAudioRequestedAt: Number(src.videoAudioRequestedAt || 0),
      videoLoopStartSec: Number(src.videoLoopStartSec || 0),
      videoLoopEndSec: Number(src.videoLoopEndSec || 0)
    };
  }

  function normalizeGroupStackOrder(groups) {
    if (!Array.isArray(groups) || groups.length <= 1) return groups || [];
    const bg = [];
    const stickers = [];
    for (const grp of groups) {
      if (!grp || typeof grp !== "object") continue;
      if (getGroupRole(grp) === "background" && bg.length === 0) bg.push(grp);
      else stickers.push(grp);
    }
    groups.splice(0, groups.length, ...bg, ...stickers);
    return groups;
  }

  async function cycleActiveLayerPlaylist(delta = 1) {
    const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
    if (!comp) return;
    const cfg = ensureComponentInWorkingConfig(comp);
    const activeGrp = getActiveGroupFromConfig(cfg, false);
    if (!activeGrp) return;
    const playlist = Array.isArray(activeGrp.playlist) ? activeGrp.playlist : (activeGrp.activeMediaId ? [activeGrp.activeMediaId] : []);
    if (playlist.length < 2) return;
    pushUndoState();
    const currentIdx = Math.max(0, playlist.indexOf(activeGrp.activeMediaId || playlist[0]));
    const nextIdx = (currentIdx + delta + playlist.length) % playlist.length;
    activeGrp.activeMediaId = playlist[nextIdx];
    previewSelectedMediaId = activeGrp.activeMediaId;
    syncPrimaryGroupToComponentTopLevel(cfg);
    await pushLivePreviewToTab(false);
    renderAllPanels();
  }

  function ensureGroupsOnConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return [];
    if (!Array.isArray(cfg.groups)) {
      const hasLegacyMedia = Boolean(cfg.activeMediaId) || (Array.isArray(cfg.playlist) && cfg.playlist.length > 0);
      if (hasLegacyMedia) {
        const zoom = Number(cfg.mediaZoom ?? 100);
        const role = (cfg.layerRole === "sticker" || zoom < 100) ? "sticker" : "background";
        const legacySticky = typeof cfg.stickyPosition === "boolean"
          ? cfg.stickyPosition
          : true;
        cfg.groups = [createGroupConfigFromSource({
          ...cfg,
          id: "grp_primary",
          name: role === "sticker" ? "Sticker 1" : "Background",
          layerRole: role
        }, 0, legacySticky)];
      } else {
        cfg.groups = [];
      }
    }
    return cfg.groups;
  }

  function getActiveGroupFromConfig(cfg, createIfMissing = false) {
    if (!cfg || typeof cfg !== "object") return null;
    const groups = ensureGroupsOnConfig(cfg);
    let grp = selectedGroupId ? groups.find((g) => g && g.id === selectedGroupId) : null;
    if (!grp && groups.length > 0) {
      grp = groups[0];
      selectedGroupId = grp.id;
    }
    if (!grp && createIfMissing) {
      grp = createGroupConfigFromSource({ id: "grp_primary", name: "Background", layerRole: "background" }, 0, true);
      groups.push(grp);
      selectedGroupId = grp.id;
    }
    return grp;
  }

  function syncPrimaryGroupToComponentTopLevel(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    const groups = ensureGroupsOnConfig(cfg);
    const primary = groups.find((g) => getGroupRole(g) === "background") || groups[0];
    if (!primary) {
      cfg.playlist = [];
      cfg.activeMediaId = null;
      return;
    }
    const mirrorFields = [
      "layerRole", "playlist", "activeMediaId", "rotationIntervalSec", "rotationMode", "shuffle",
      "rotationWaitForVideoEnd", "fitMode", "mediaZoom", "mediaPositionX", "mediaPositionY",
      "rotationDeg", "stickyPosition", "opacity", "brightness", "contrast", "saturation", "blur",
      "videoMuted", "videoVolume", "videoPaused", "videoAudioRequestedAt", "videoLoopStartSec", "videoLoopEndSec"
    ];
    for (const key of mirrorFields) {
      if (Array.isArray(primary[key])) {
        cfg[key] = [...primary[key]];
      } else if (primary[key] !== undefined) {
        cfg[key] = primary[key];
      }
    }
  }

  function hasAnyUnmutedVideoOnSite(siteConfig, excludeCompId = null, excludeGroupId = null) {
    if (!siteConfig || !siteConfig.components) return false;
    const isVideoId = (mid) => allMediaItems.find((item) => item.id === mid)?.mediaType === "video";
    for (const [cid, c] of Object.entries(siteConfig.components)) {
      if (!c || typeof c !== "object" || c.enabled === false) continue;
      if (Array.isArray(c.groups) && c.groups.length > 0) {
        for (const g of c.groups) {
          if (!g || g.enabled === false) continue;
          if (cid === excludeCompId && g.id === excludeGroupId) continue;
          const ids = Array.isArray(g.playlist) && g.playlist.length > 0 ? g.playlist : (g.activeMediaId ? [g.activeMediaId] : []);
          if (g.videoMuted === false && ids.some(isVideoId)) return true;
        }
      } else {
        if (cid === excludeCompId && !excludeGroupId) continue;
        const ids = Array.isArray(c.playlist) && c.playlist.length > 0 ? c.playlist : (c.activeMediaId ? [c.activeMediaId] : []);
        if (c.videoMuted === false && ids.some(isVideoId)) return true;
      }
    }
    return false;
  }

  async function toggleComponentVideoAction(comp, action) {
    if (!comp) return;
    const cfg = ensureComponentInWorkingConfig(comp);
    const activeGrp = getActiveGroupFromConfig(cfg, false) || cfg;
    const playlist = Array.isArray(activeGrp.playlist) ? activeGrp.playlist : (activeGrp.activeMediaId ? [activeGrp.activeMediaId] : []);
    const activeId = activeGrp.activeMediaId || playlist[0];
    const activeMeta = allMediaItems.find((item) => item.id === activeId);
    if (activeMeta?.mediaType !== "video") return;
    pushUndoState();
    let unmuting = false;
    if (action === "pause") activeGrp.videoPaused = activeGrp.videoPaused !== true;
    else if (action === "mute") {
      const currentlyMuted = activeGrp.videoMuted !== false;
      activeGrp.videoMuted = !currentlyMuted;
      unmuting = currentlyMuted && activeGrp.videoMuted === false;
      if (unmuting) {
        activeGrp.videoAudioRequestedAt = Date.now();
      }
    }
    syncPrimaryGroupToComponentTopLevel(cfg);
    const response = await pushLivePreviewToTab(false);
    if (response?.diagnostics) {
      latestDiagnostics = response.diagnostics;
    }
    renderAllPanels(); updateTopbarDraftControls();
    if (unmuting) {
      const blocked = Array.isArray(response?.diagnostics?.activeLayers) && response.diagnostics.activeLayers.some((layer) => layer.compId === comp.id && layer.audioPlaybackBlocked);
      if (blocked) {
        showAlert("Browser autoplay policy prevented audio playback. Click inside the webpage or review Firefox autoplay permissions for this site to allow sound.", true);
      }
    }
  }

  function syncInspectorRoleVisibility(isSticker, hasAnyLayers, selectionChanged = false, hasExistingBackground = false) {
    const quickLooks = document.getElementById("backgroundQuickLooksBlock");
    const dimmerField = document.getElementById("dimmerField");
    const fitField = document.getElementById("fitModeField");
    const readability = document.getElementById("readabilityDetails");
    const textReadability = document.getElementById("textReadabilityDetails");
    const tintField = document.getElementById("tintColorField");
    const convertBtn = document.getElementById("btnConvertLayerRole");
    const opacityLabel = document.getElementById("labelSliderOpacity");
    const visualHeading = document.getElementById("visualControlsHeading");
    const placementDetails = document.getElementById("placementDetails");
    const placementSummary = document.getElementById("placementDetailsSummary");

    if (quickLooks) quickLooks.hidden = isSticker;
    if (dimmerField) dimmerField.hidden = isSticker;
    if (fitField) fitField.hidden = isSticker;
    if (readability) readability.hidden = isSticker;
    if (textReadability) textReadability.hidden = isSticker;
    if (tintField) tintField.hidden = isSticker;
    if (convertBtn) {
      convertBtn.hidden = !hasAnyLayers;
      convertBtn.disabled = false;
      convertBtn.textContent = isSticker ? "Make background" : "Make sticker";
      convertBtn.title = isSticker
        ? (hasExistingBackground
          ? "This area already has a background. Remove or demote the existing background first."
          : "Expand to 100% and set as the full-area background")
        : "Shrink to a floating sticker above any background";
    }
    if (opacityLabel) opacityLabel.textContent = isSticker ? "Sticker Opacity" : "Wallpaper Visibility";
    if (visualHeading) visualHeading.textContent = isSticker ? "Sticker Look & Placement" : "Background Look";
    if (placementSummary) placementSummary.textContent = isSticker ? "Size & placement" : "Size & position";
    if (placementDetails && selectionChanged) {
      placementDetails.open = isSticker;
    }
  }

  function renderRightInspectorPanel() {
    const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
    if (!comp) return;

    const suit = comp.suitability || { suitable: true, badgeText: "Suitable", reason: "" };
    const hasMatchIssue = comp.suitability?.suitable === false || ["ambiguous", "missing", "unsupported-frame"].includes(comp.matchStatus);
    const areaTitleEl = document.getElementById("inspectorAreaName");
    if (areaTitleEl) {
      const displayLabel = getComponentDisplayLabel(comp);
      areaTitleEl.textContent = comp.id === "root_page" ? `${displayLabel} · Whole-page backdrop` : displayLabel;
    }
    const compatLabelEl = document.getElementById("areasCompatibilityLabel");
    if (compatLabelEl) compatLabelEl.textContent = getComponentDisplayLabel(comp);
    const suitBox = document.getElementById("inspectorSuitabilityBox");
    const suitBadgeText = suit.badgeText || "Suitable";
    const suitReasonText = comp.matchReason || suit.reason || "";
    document.getElementById("inspectorSuitabilityBadge").textContent = suitBadgeText;
    document.getElementById("inspectorSuitabilityReason").textContent = suitReasonText;
    if (suitBox) suitBox.hidden = !hasMatchIssue;

    const compCfg = workingSiteConfig.components?.[comp.id] || getDefaultComponentConfig(comp);
    const groupsList = Array.isArray(compCfg.groups) && compCfg.groups.length > 0
      ? normalizeGroupStackOrder(compCfg.groups)
      : ((compCfg.activeMediaId || (Array.isArray(compCfg.playlist) && compCfg.playlist.length > 0))
        ? [createGroupConfigFromSource({ ...compCfg, id: "grp_primary" }, 0, Number(compCfg.mediaZoom ?? 100) >= 100)]
        : []);
    let cfg = (selectedGroupId ? groupsList.find((g) => g && g.id === selectedGroupId) : null) || groupsList[groupsList.length - 1] || groupsList[0] || compCfg;
    if (groupsList.length > 0 && cfg.id && selectedGroupId !== cfg.id) {
      selectedGroupId = cfg.id;
    }

    const activeRole = groupsList.length > 0 ? getGroupRole(cfg) : "background";
    const isSticker = groupsList.length > 0 && activeRole === "sticker";
    const hasBgLayer = groupsList.some((g) => getGroupRole(g) === "background");
    const bgSetBtn = document.getElementById("btnOpenEditorMediaPicker");
    if (bgSetBtn) bgSetBtn.textContent = hasBgLayer ? "Edit BG" : "Set BG";

    releaseStudioUrlSet(heroThumbUrls);
    const heroThumbEl = document.getElementById("customizeHeroThumb");
    if (heroThumbEl) {
      heroThumbEl.replaceChildren();
      heroThumbEl.style.background = "";
      heroThumbEl.style.backgroundImage = "";
      const heroMediaId = cfg?.activeMediaId || (Array.isArray(cfg?.playlist) ? cfg.playlist[0] : null);
      if (heroMediaId) {
        heroThumbEl.hidden = false;
        populateMiniMediaPreview(heroThumbEl, heroMediaId, heroThumbUrls);
      } else {
        heroThumbEl.hidden = true;
      }
    }

    const groupsCountTag = document.getElementById("mediaGroupsCountTag");
    if (groupsCountTag) {
      const bgCnt = groupsList.filter((g) => getGroupRole(g) === "background").length;
      const stCnt = groupsList.filter((g) => getGroupRole(g) === "sticker").length;
      const parts = [];
      if (bgCnt > 0) parts.push(`${bgCnt} BG`);
      if (stCnt > 0) parts.push(`${stCnt} sticker${stCnt === 1 ? "" : "s"}`);
      groupsCountTag.textContent = parts.length ? parts.join(" · ") : "0 layers";
    }
    const groupsContainer = document.getElementById("mediaGroupsList");
    if (groupsContainer) {
      groupsContainer.replaceChildren();
      const stickerEntries = [];
      let bgEntry = null;
      let stickerNum = 0;
      groupsList.forEach((grp, gIdx) => {
        const grpRole = getGroupRole(grp);
        if (grpRole === "background" && !bgEntry) {
          bgEntry = { grp, gIdx, role: "background" };
        } else {
          stickerNum++;
          stickerEntries.push({ grp, gIdx, role: "sticker", num: stickerNum });
        }
      });

      let draggedStickerId = null;
      const buildLayerRow = (entry, stickerPosInStickers, totalStickers) => {
        const { grp, gIdx, role, num } = entry;
        const gRow = document.createElement("div");
        gRow.className = `media-group-row${grp.id === cfg.id ? " active" : ""}`;
        gRow.dataset.groupId = grp.id;
        gRow.addEventListener("click", (ev) => {
          if (ev.target.closest("button")) return;
          selectedGroupId = grp.id;
          previewSelectedMediaId = null;
          renderRightInspectorPanel();
          updateMediaFramingVisual();
        });

        if (role === "sticker" && totalStickers > 1) {
          gRow.draggable = true;
          const grip = document.createElement("span");
          grip.className = "drag-grip";
          grip.textContent = "⋮⋮";
          grip.title = "Drag to reorder sticker layer";
          grip.setAttribute("aria-hidden", "true");
          gRow.appendChild(grip);

          gRow.addEventListener("dragstart", (ev) => {
            if (ev.target.closest("button")) { ev.preventDefault(); return; }
            draggedStickerId = grp.id;
            gRow.classList.add("is-dragging");
            if (ev.dataTransfer) {
              ev.dataTransfer.effectAllowed = "move";
              ev.dataTransfer.setData("text/chameleon-layer-id", grp.id);
            }
          });
          gRow.addEventListener("dragover", (ev) => {
            if (!draggedStickerId || draggedStickerId === grp.id) return;
            ev.preventDefault();
            const r = gRow.getBoundingClientRect();
            const above = ev.clientY < r.top + r.height / 2;
            gRow.classList.toggle("drag-over-above", above);
            gRow.classList.toggle("drag-over-below", !above);
          });
          gRow.addEventListener("dragleave", () => {
            gRow.classList.remove("drag-over-above", "drag-over-below");
          });
          gRow.addEventListener("drop", async (ev) => {
            ev.preventDefault();
            const isAbove = gRow.classList.contains("drag-over-above");
            gRow.classList.remove("drag-over-above", "drag-over-below");
            if (!draggedStickerId || draggedStickerId === grp.id) return;
            const liveCfg = ensureComponentInWorkingConfig(comp);
            const liveGroups = normalizeGroupStackOrder(ensureGroupsOnConfig(liveCfg));
            const minStickerIdx = liveGroups.some((item) => getGroupRole(item) === "background") ? 1 : 0;
            const fromIdx = liveGroups.findIndex((item) => item.id === draggedStickerId);
            if (fromIdx < minStickerIdx) return;
            pushUndoState();
            const [moved] = liveGroups.splice(fromIdx, 1);
            const targetNow = liveGroups.findIndex((item) => item.id === grp.id);
            if (targetNow < minStickerIdx) {
              liveGroups.splice(fromIdx, 0, moved);
              return;
            }
            const insertAt = Math.max(minStickerIdx, Math.min(liveGroups.length, isAbove ? targetNow + 1 : targetNow));
            liveGroups.splice(insertAt, 0, moved);
            syncPrimaryGroupToComponentTopLevel(liveCfg);
            await pushLivePreviewToTab(false);
            renderAllPanels();
          });
          gRow.addEventListener("dragend", () => {
            draggedStickerId = null;
            groupsContainer.querySelectorAll(".media-group-row").forEach((el) => el.classList.remove("is-dragging", "drag-over-above", "drag-over-below"));
          });
        }

        const rolePill = document.createElement("span");
        rolePill.className = `layer-role-pill ${role === "background" ? "is-background" : "is-sticker"}`;
        rolePill.textContent = role === "background" ? "BG" : "Sticker";

        const gTitle = document.createElement("span");
        gTitle.className = "media-group-title";
        const gItems = Array.isArray(grp.playlist) ? grp.playlist : (grp.activeMediaId ? [grp.activeMediaId] : []);
        const zoomPct = Math.round(Number(grp.mediaZoom ?? 100));
        const fallbackTitle = role === "background" ? "Background" : `Sticker ${num}`;
        const customName = grp.name && !/^Layer \d+$/i.test(grp.name) ? grp.name : fallbackTitle;
        gTitle.textContent = role === "background" ? customName : `${customName} (${zoomPct}%)`;

        const gMeta = document.createElement("span");
        gMeta.className = "media-group-meta";
        gMeta.textContent = gItems.length > 1 ? `${gItems.length} items` : (role === "background" ? `${zoomPct}%` : "");

        const gActions = document.createElement("div");
        gActions.className = "media-group-actions";

        const gHasVideo = gItems.some((mid) => allMediaItems.find((m) => m.id === mid)?.mediaType === "video");
        if (gHasVideo) {
          const muteBtn = document.createElement("button");
          muteBtn.type = "button";
          muteBtn.className = "btn btn-sm";
          const isMuted = grp.videoMuted !== false;
          muteBtn.textContent = isMuted ? "Muted" : "Sound";
          muteBtn.title = isMuted ? "Unmute this video layer" : "Mute this video layer";
          muteBtn.addEventListener("click", async () => {
            pushUndoState();
            const liveCfg = ensureComponentInWorkingConfig(comp);
            const liveGroups = ensureGroupsOnConfig(liveCfg);
            const targetGrp = liveGroups.find((item) => item.id === grp.id);
            if (!targetGrp) return;
            targetGrp.videoMuted = !isMuted;
            if (!targetGrp.videoMuted) targetGrp.videoAudioRequestedAt = Date.now();
            syncPrimaryGroupToComponentTopLevel(liveCfg);
            await pushLivePreviewToTab(false);
            renderAllPanels();
          });
          gActions.appendChild(muteBtn);
        }

        if (role === "sticker") {
          // Display is top-to-bottom (frontmost first): ↑ brings forward (+1 in array), ↓ sends backward (-1 in array).
          if (stickerPosInStickers < totalStickers - 1) {
            const upBtn = document.createElement("button");
            upBtn.type = "button";
            upBtn.className = "btn btn-sm";
            upBtn.textContent = "↑";
            upBtn.title = "Bring forward (on top)";
            upBtn.addEventListener("click", async () => {
              pushUndoState();
              const liveCfg = ensureComponentInWorkingConfig(comp);
              const liveGroups = normalizeGroupStackOrder(ensureGroupsOnConfig(liveCfg));
              const curIdx = liveGroups.findIndex((item) => item.id === grp.id);
              if (curIdx >= 0 && curIdx < liveGroups.length - 1) {
                const [moved] = liveGroups.splice(curIdx, 1);
                liveGroups.splice(curIdx + 1, 0, moved);
                syncPrimaryGroupToComponentTopLevel(liveCfg);
                await pushLivePreviewToTab(false);
                renderAllPanels();
              }
            });
            gActions.appendChild(upBtn);
          }
          if (stickerPosInStickers > 0) {
            const downBtn = document.createElement("button");
            downBtn.type = "button";
            downBtn.className = "btn btn-sm";
            downBtn.textContent = "↓";
            downBtn.title = "Send backward (behind)";
            downBtn.addEventListener("click", async () => {
              pushUndoState();
              const liveCfg = ensureComponentInWorkingConfig(comp);
              const liveGroups = normalizeGroupStackOrder(ensureGroupsOnConfig(liveCfg));
              const curIdx = liveGroups.findIndex((item) => item.id === grp.id);
              const minStickerIdx = liveGroups.some((item) => getGroupRole(item) === "background") ? 1 : 0;
              if (curIdx > minStickerIdx) {
                const [moved] = liveGroups.splice(curIdx, 1);
                liveGroups.splice(curIdx - 1, 0, moved);
                syncPrimaryGroupToComponentTopLevel(liveCfg);
                await pushLivePreviewToTab(false);
                renderAllPanels();
              }
            });
            gActions.appendChild(downBtn);
          }
        } else {
          const bottomTag = document.createElement("span");
          bottomTag.className = "layer-bottom-tag";
          bottomTag.textContent = "Bottom";
          bottomTag.title = "Background always sits behind the reading dimmer and stickers";
          gActions.appendChild(bottomTag);
        }

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-sm";
        delBtn.textContent = "×";
        delBtn.title = "Remove this layer";
        delBtn.addEventListener("click", async () => {
          pushUndoState();
          const liveCfg = ensureComponentInWorkingConfig(comp);
          const liveGroups = ensureGroupsOnConfig(liveCfg);
          const rmIdx = liveGroups.findIndex((item) => item.id === grp.id);
          if (rmIdx >= 0) liveGroups.splice(rmIdx, 1);
          if (liveGroups.length === 0) {
            delete workingSiteConfig.components[comp.id];
            selectedGroupId = null;
          } else {
            selectedGroupId = liveGroups[Math.max(0, rmIdx - 1)]?.id || liveGroups[0].id;
            syncPrimaryGroupToComponentTopLevel(liveCfg);
          }
          await pushLivePreviewToTab(false);
          renderAllPanels();
        });
        gActions.appendChild(delBtn);

        gRow.append(rolePill, gTitle, gMeta, gActions);
        groupsContainer.appendChild(gRow);
      };

      // Render frontmost Stickers at the TOP, and pinned Background at the BOTTOM.
      for (let s = stickerEntries.length - 1; s >= 0; s--) {
        buildLayerRow(stickerEntries[s], s, stickerEntries.length);
      }
      if (bgEntry) {
        if (stickerEntries.length > 0) {
          const divEl = document.createElement("div");
          divEl.className = "layer-stack-divider";
          divEl.textContent = "Bottom background";
          groupsContainer.appendChild(divEl);
        }
        buildLayerRow(bgEntry, 0, 0);
      }
    }

    const selectionKey = `${comp.id}::${cfg.id || "none"}`;
    const selectionChanged = selectionKey !== lastInspectorSelectionKey;
    lastInspectorSelectionKey = selectionKey;
    syncInspectorRoleVisibility(isSticker, groupsList.length > 0, selectionChanged, hasBgLayer);

    const playlistGroupHeading = document.getElementById("playlistGroupHeading");
    if (playlistGroupHeading) {
      playlistGroupHeading.textContent = groupsList.length === 0
        ? "Media"
        : (isSticker ? "Sticker Media" : "Background Media");
    }

    const playlist = Array.isArray(cfg.playlist) ? cfg.playlist : (cfg.activeMediaId ? [cfg.activeMediaId] : []);
    const activeMediaId = cfg.activeMediaId || playlist[0] || null;

    document.getElementById("playlistCountTag").textContent = `${playlist.length} item${playlist.length === 1 ? "" : "s"}`;
    const btnEditLayerMedia = document.getElementById("btnEditActiveLayerMedia");
    const btnPrevItem = document.getElementById("btnPlaylistPrev");
    const btnNextItem = document.getElementById("btnPlaylistNext");
    if (btnEditLayerMedia) btnEditLayerMedia.hidden = groupsList.length === 0;
    if (btnPrevItem) btnPrevItem.hidden = playlist.length < 2;
    if (btnNextItem) btnNextItem.hidden = playlist.length < 2;

    releaseStudioUrlSet(playlistThumbUrls);
    const playlistContainer = document.getElementById("assignedPlaylistContainer");
    playlistContainer.replaceChildren();

    if (playlist.length === 0) {
      const emptyWrap = document.createElement("div");
      emptyWrap.className = "playlist-empty-cta";
      const emptyP = document.createElement("p");
      emptyP.className = "playlist-empty-note";
      emptyP.textContent = `No background or stickers on ${comp.label} yet.`;
      const chooseBtn = document.createElement("button");
      chooseBtn.type = "button";
      chooseBtn.className = "btn btn-primary btn-sm btn-block";
      chooseBtn.textContent = isSticker ? "+ Choose Sticker Media" : "+ Choose Background";
      chooseBtn.addEventListener("click", () => openLayerPickerForRole(isSticker ? "sticker" : "background"));
      emptyWrap.append(emptyP, chooseBtn);
      playlistContainer.appendChild(emptyWrap);
    } else {
      let draggedPlaylistIdx = null;
      playlist.forEach((mediaId, idx) => {
        const meta = allMediaItems.find((m) => m.id === mediaId);
        const isCurrentActive = mediaId === activeMediaId;
        const row = document.createElement("div");
        row.className = `playlist-row${isCurrentActive ? " is-active" : ""}`;
        row.title = isCurrentActive ? "Currently showing on website" : "Click to show this item now (drag handle to reorder)";
        if (playlist.length > 1) {
          row.draggable = true;
          row.dataset.playlistIdx = String(idx);
          const grip = document.createElement("span");
          grip.className = "drag-grip";
          grip.textContent = "⋮⋮";
          grip.title = "Drag to reorder item";
          grip.setAttribute("aria-hidden", "true");
          row.appendChild(grip);

          row.addEventListener("dragstart", (ev) => {
            if (ev.target.closest("button")) { ev.preventDefault(); return; }
            draggedPlaylistIdx = idx;
            row.classList.add("is-dragging");
            if (ev.dataTransfer) {
              ev.dataTransfer.effectAllowed = "move";
              ev.dataTransfer.setData("text/chameleon-playlist-idx", String(idx));
            }
          });
          row.addEventListener("dragover", (ev) => {
            if (draggedPlaylistIdx === null || draggedPlaylistIdx === idx) return;
            ev.preventDefault();
            const r = row.getBoundingClientRect();
            const above = ev.clientY < r.top + r.height / 2;
            row.classList.toggle("drag-over-above", above);
            row.classList.toggle("drag-over-below", !above);
          });
          row.addEventListener("dragleave", () => {
            row.classList.remove("drag-over-above", "drag-over-below");
          });
          row.addEventListener("drop", async (ev) => {
            ev.preventDefault();
            const isAbove = row.classList.contains("drag-over-above");
            row.classList.remove("drag-over-above", "drag-over-below");
            if (draggedPlaylistIdx === null || draggedPlaylistIdx === idx) return;
            const targetCompCfg = ensureComponentInWorkingConfig(comp);
            const targetGrp = getActiveGroupFromConfig(targetCompCfg, true);
            if (!Array.isArray(targetGrp.playlist) || draggedPlaylistIdx >= targetGrp.playlist.length) return;
            pushUndoState();
            const from = draggedPlaylistIdx;
            const [moved] = targetGrp.playlist.splice(from, 1);
            const targetAfterSplice = from < idx ? idx - 1 : idx;
            const insertAt = Math.max(0, Math.min(targetGrp.playlist.length, isAbove ? targetAfterSplice : targetAfterSplice + 1));
            targetGrp.playlist.splice(insertAt, 0, moved);
            syncPrimaryGroupToComponentTopLevel(targetCompCfg);
            await pushLivePreviewToTab(false);
            renderAllPanels();
          });
          row.addEventListener("dragend", () => {
            draggedPlaylistIdx = null;
            playlistContainer.querySelectorAll(".playlist-row").forEach((el) => el.classList.remove("is-dragging", "drag-over-above", "drag-over-below"));
          });
        }
        row.addEventListener("click", async (ev) => {
          if (ev.target.closest("button")) return;
          if (isCurrentActive) return;
          pushUndoState();
          const targetCompCfg = ensureComponentInWorkingConfig(comp);
          const targetGrp = getActiveGroupFromConfig(targetCompCfg, true);
          targetGrp.activeMediaId = mediaId;
          previewSelectedMediaId = mediaId;
          syncPrimaryGroupToComponentTopLevel(targetCompCfg);
          await pushLivePreviewToTab(false);
          renderAllPanels();
        });

        let thumbEl;
        if (meta?.mediaType === "preset" && meta.gradient) {
          thumbEl = document.createElement("div");
          thumbEl.className = "playlist-thumb";
          thumbEl.style.background = meta.gradient;
        } else {
          thumbEl = document.createElement("img");
          thumbEl.className = "playlist-thumb";
          thumbEl.alt = "";
          if (typeof ChameleonStorageService !== "undefined") {
            ChameleonStorageService.getMediaRecordWithBlob(mediaId).then((rec) => {
              if (!rec?.blob || !thumbEl.isConnected) return;
              if (rec.mediaType === "video") {
                const vThumb = document.createElement("video");
                vThumb.className = "playlist-thumb";
                const u = URL.createObjectURL(rec.blob);
                studioObjectUrls.add(u);
                playlistThumbUrls.add(u);
                vThumb.src = u;
                vThumb.muted = true;
                vThumb.preload = "metadata";
                thumbEl.replaceWith(vThumb);
              } else {
                const u = URL.createObjectURL(rec.blob);
                studioObjectUrls.add(u);
                playlistThumbUrls.add(u);
                thumbEl.src = u;
              }
            }).catch(() => {});
          }
        }

        const mainSpan = document.createElement("div");
        mainSpan.className = "playlist-row-main";
        const labelSpan = document.createElement("span");
        labelSpan.className = "playlist-row-label";
        labelSpan.textContent = `${idx + 1}. ${meta ? meta.name : `Missing (${mediaId.slice(0, 10)})`}`;
        mainSpan.appendChild(labelSpan);

        if (playlist.length > 1 && isCurrentActive) {
          const activePill = document.createElement("span");
          activePill.className = "playlist-active-pill";
          activePill.textContent = "Showing";
          mainSpan.appendChild(activePill);
        }

        const actionsDiv = document.createElement("div");
        actionsDiv.className = "playlist-row-actions";

        if (playlist.length > 1 && idx > 0) {
          const moveUpBtn = document.createElement("button");
          moveUpBtn.type = "button";
          moveUpBtn.className = "btn btn-sm";
          moveUpBtn.textContent = "↑";
          moveUpBtn.title = "Move earlier in playlist";
          moveUpBtn.addEventListener("click", async () => {
            pushUndoState();
            const targetCompCfg = ensureComponentInWorkingConfig(comp);
            const targetGrp = getActiveGroupFromConfig(targetCompCfg, true);
            if (idx > 0 && idx < targetGrp.playlist.length) {
              const [moved] = targetGrp.playlist.splice(idx, 1);
              targetGrp.playlist.splice(idx - 1, 0, moved);
              syncPrimaryGroupToComponentTopLevel(targetCompCfg);
              await pushLivePreviewToTab(false);
              renderAllPanels();
            }
          });
          actionsDiv.appendChild(moveUpBtn);
        }

        if (playlist.length > 1 && idx < playlist.length - 1) {
          const moveDownBtn = document.createElement("button");
          moveDownBtn.type = "button";
          moveDownBtn.className = "btn btn-sm";
          moveDownBtn.textContent = "↓";
          moveDownBtn.title = "Move later in playlist";
          moveDownBtn.addEventListener("click", async () => {
            pushUndoState();
            const targetCompCfg = ensureComponentInWorkingConfig(comp);
            const targetGrp = getActiveGroupFromConfig(targetCompCfg, true);
            if (idx >= 0 && idx < targetGrp.playlist.length - 1) {
              const [moved] = targetGrp.playlist.splice(idx, 1);
              targetGrp.playlist.splice(idx + 1, 0, moved);
              syncPrimaryGroupToComponentTopLevel(targetCompCfg);
              await pushLivePreviewToTab(false);
              renderAllPanels();
            }
          });
          actionsDiv.appendChild(moveDownBtn);
        }

        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn btn-sm";
        removeBtn.setAttribute("aria-label", "Remove from playlist");
        removeBtn.title = "Remove from this layer";
        removeBtn.textContent = playlist.length > 1 ? "×" : "Remove";
        removeBtn.addEventListener("click", () => {
          pushUndoState();
          const targetCompCfg = ensureComponentInWorkingConfig(comp);
          const targetGrp = getActiveGroupFromConfig(targetCompCfg, true);
          targetGrp.playlist.splice(idx, 1);
          if (!targetGrp.playlist.includes(targetGrp.activeMediaId)) {
            targetGrp.activeMediaId = targetGrp.playlist[0] || null;
          }
          if (targetGrp.playlist.length === 0) {
            const groups = ensureGroupsOnConfig(targetCompCfg);
            const gIdx = groups.findIndex((g) => g.id === targetGrp.id);
            if (gIdx >= 0) groups.splice(gIdx, 1);
            if (groups.length === 0) {
              delete workingSiteConfig.components[comp.id];
              selectedGroupId = null;
            } else {
              selectedGroupId = groups[0].id;
              syncPrimaryGroupToComponentTopLevel(targetCompCfg);
            }
          } else {
            syncPrimaryGroupToComponentTopLevel(targetCompCfg);
          }
          pushLivePreviewToTab(false);
          renderAllPanels();
        });
        actionsDiv.appendChild(removeBtn);

        row.append(thumbEl, mainSpan, actionsDiv);
        playlistContainer.appendChild(row);
      });
    }

    const playlistRotationControls = document.getElementById("playlistRotationControls");
    if (playlistRotationControls) {
      playlistRotationControls.hidden = playlist.length < 2;
    }
    const rotationSelect = document.getElementById("selectRotationInterval");
    const rotationSeconds = Number(cfg.rotationIntervalSec ?? 0);
    const builtInIntervals = new Set([0, 15, 60, 300, 1800, -1]);
    const isCustomInterval = cfg.rotationMode === "custom" || !builtInIntervals.has(rotationSeconds);
    if (rotationSelect) rotationSelect.value = isCustomInterval ? "custom" : String(rotationSeconds);
    const manualHint = document.getElementById("playlistManualHint");
    if (manualHint) manualHint.hidden = !(playlist.length >= 2 && rotationSeconds === 0);
    const customControls = document.getElementById("customRotationControls");
    if (customControls) customControls.hidden = !isCustomInterval;
    const nonNegativeSeconds = Math.max(0, rotationSeconds);
    const hoursInput = document.getElementById("rotationHours");
    const minutesInput = document.getElementById("rotationMinutes");
    const secondsInput = document.getElementById("rotationSeconds");
    if (hoursInput) hoursInput.value = String(Math.floor(nonNegativeSeconds / 3600));
    if (minutesInput) minutesInput.value = String(Math.floor((nonNegativeSeconds % 3600) / 60));
    if (secondsInput) secondsInput.value = String(nonNegativeSeconds % 60);
    document.getElementById("chkShufflePlaylist").checked = Boolean(cfg.shuffle);

    const hasAssignedVideo = playlist.some((mediaId) => allMediaItems.find((item) => item.id === mediaId)?.mediaType === "video");
    const waitField = document.getElementById("waitForVideoEndField");
    const waitHelp = document.getElementById("waitForVideoEndHelp");
    if (waitField) waitField.hidden = !hasAssignedVideo;
    if (waitHelp) waitHelp.hidden = !hasAssignedVideo;
    const activeMetaForVideo = allMediaItems.find((item) => item.id === (cfg.activeMediaId || playlist[0]));
    const isActiveVideo = activeMetaForVideo?.mediaType === "video";
    const videoControls = document.getElementById("videoPlaybackGroup");
    if (videoControls) videoControls.hidden = !hasAssignedVideo;
    const videoVolume = Math.max(0, Math.min(100, Number(cfg.videoVolume ?? 35)));
    const volumeSlider = document.getElementById("sliderVideoVolume");
    if (volumeSlider) volumeSlider.value = String(videoVolume);
    const videoVolumeText = document.getElementById("valVideoVolume");
    if (videoVolumeText) videoVolumeText.textContent = `${videoVolume}%`;
    const loopStartInput = document.getElementById("inputVideoLoopStartSec");
    const loopEndInput = document.getElementById("inputVideoLoopEndSec");
    const loopTrimHelp = document.getElementById("videoLoopTrimHelp");
    const configuredStart = Math.max(0, Number(cfg.videoLoopStartSec || 0));
    const configuredEnd = Math.max(0, Number(cfg.videoLoopEndSec || 0));
    if (loopStartInput) loopStartInput.value = String(configuredStart);
    if (loopEndInput) loopEndInput.value = configuredEnd > 0 ? String(configuredEnd) : "0";
    if (loopTrimHelp) {
      const detectedVisualDur = Number(activeMetaForVideo?.videoTrackDuration || 0);
      const detectedAudioDur = Number(activeMetaForVideo?.audioTrackDuration || activeMetaForVideo?.duration || 0);
      if (configuredEnd > 0) {
        loopTrimHelp.textContent = `Custom loop active: loops from ${configuredStart}s to ${configuredEnd}s.`;
      } else if (detectedVisualDur > 0 && detectedAudioDur > detectedVisualDur + 0.15) {
        loopTrimHelp.textContent = `Auto-detected ${Math.round(detectedVisualDur * 10) / 10}s visual clip (${Math.round(detectedAudioDur * 10) / 10}s audio) — loops automatically at ${Math.round(detectedVisualDur * 10) / 10}s.`;
      } else {
        loopTrimHelp.textContent = "Auto-detect cuts trailing audio overhangs and frozen end frames automatically. Set Loop End Cutoff (e.g. 12s) to force an exact loop point.";
      }
    }
    const waitToggle = document.getElementById("chkWaitForVideoEnd");
    if (waitToggle) { waitToggle.checked = cfg.rotationWaitForVideoEnd === true; waitToggle.disabled = !hasAssignedVideo || playlist.length < 2 || rotationSeconds <= 0; }
    if (waitHelp) waitHelp.textContent = isActiveVideo
      ? "The interval is the minimum time before a switch. If this clip is still playing when the interval expires, the next item waits until it ends."
      : "Applies when the active playlist item is a video. Images continue to rotate on the selected interval.";
    const audioHelp = document.getElementById("videoAudioHelp");
    if (audioHelp) {
      const helpMsg = "Use Pause or Unmute beside the video on the left.";
      audioHelp.textContent = helpMsg;
      audioHelp.hidden = !hasAssignedVideo || !helpMsg;
    }

    document.getElementById("sliderOpacity").value = cfg.opacity ?? 85;
    document.getElementById("valOpacity").textContent = `${cfg.opacity ?? 85}%`;
    document.getElementById("sliderBrightness").value = cfg.brightness ?? 100;
    document.getElementById("valBrightness").textContent = `${cfg.brightness ?? 100}%`;
    document.getElementById("sliderContrast").value = cfg.contrast ?? 100;
    document.getElementById("valContrast").textContent = `${cfg.contrast ?? 100}%`;
    document.getElementById("sliderSaturation").value = cfg.saturation ?? 100;
    document.getElementById("valSaturation").textContent = `${cfg.saturation ?? 100}%`;
    document.getElementById("sliderBlur").value = cfg.blur ?? 0;
    document.getElementById("valBlur").textContent = `${cfg.blur ?? 0} px`;
    document.getElementById("sliderDimmer").value = compCfg.tintOpacity ?? 20;
    document.getElementById("valDimmer").textContent = `${compCfg.tintOpacity ?? 20}%`;
    const backdropSlider = document.getElementById("sliderBackdropBlur");
    const backdropVal = document.getElementById("valBackdropBlur");
    if (backdropSlider) backdropSlider.value = String(compCfg.backdropBlurPx ?? 0);
    if (backdropVal) backdropVal.textContent = `${compCfg.backdropBlurPx ?? 0} px`;
    const textContrastSelect = document.getElementById("selectTextContrastMode");
    if (textContrastSelect) textContrastSelect.value = compCfg.textContrastMode || "none";

    document.getElementById("selectSiteMatchScope").value = workingSiteConfig.matchScope || "origin";
    document.getElementById("inputTintColor").value = compCfg.tintColor || "#0f172a";
    document.getElementById("selectRenderMode").value = compCfg.renderModeOverride || "";
    document.getElementById("chkSoftenWrappers").checked = compCfg.softenOpaqueWrappers !== false;

    const zoomVal = Math.max(0, Math.min(300, Number(cfg.mediaZoom ?? 100)));
    const posXVal = Math.max(0, Math.min(100, Number(cfg.mediaPositionX ?? 50)));
    const posYVal = Math.max(0, Math.min(100, Number(cfg.mediaPositionY ?? 50)));
    const rotVal = Math.max(-180, Math.min(180, Number(cfg.rotationDeg ?? 0)));
    const inspZoom = document.getElementById("sliderInspectorZoom");
    if (inspZoom) inspZoom.value = String(zoomVal);
    const inspZoomVal = document.getElementById("valInspectorZoom");
    if (inspZoomVal) inspZoomVal.textContent = `${zoomVal}%`;
    const inspX = document.getElementById("sliderInspectorPosX");
    if (inspX) inspX.value = String(posXVal);
    const inspXVal = document.getElementById("valInspectorPosX");
    if (inspXVal) inspXVal.textContent = `${posXVal}%`;
    const inspY = document.getElementById("sliderInspectorPosY");
    if (inspY) inspY.value = String(posYVal);
    const inspYVal = document.getElementById("valInspectorPosY");
    if (inspYVal) inspYVal.textContent = `${posYVal}%`;
    const inspRot = document.getElementById("sliderInspectorRotation");
    if (inspRot) inspRot.value = String(rotVal);
    const inspRotVal = document.getElementById("valInspectorRotation");
    if (inspRotVal) inspRotVal.textContent = `${rotVal}°`;
    const chkSticky = document.getElementById("chkMediaStickyPosition");
    if (chkSticky) chkSticky.checked = cfg.stickyPosition !== false;

    const currentFit = cfg.fitMode || "cover";
    document.querySelectorAll(".seg-btn").forEach((btn) => {
      const active = btn.dataset.fit === currentFit;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
    });
  }

  async function renderMediaLibraryGrids() {
    const renderRevision = ++mediaRenderRevision;
    const drawerGrid = document.getElementById("studioMediaGrid");
    const fullGrid = document.getElementById("libraryFullGrid");
    const libraryViewActive = currentView === "library";
    const pickerDialog = document.getElementById("editorMediaPickerDialog");
    const editorPickerOpen = currentView === "editor" && Boolean(pickerDialog && pickerDialog.open);
    const editorViewActive = currentView === "editor";

    if (!libraryViewActive && !editorPickerOpen) {
      releaseStudioUrlSet(activeMediaRenderUrls);
      if (drawerGrid) drawerGrid.replaceChildren();
      if (fullGrid) fullGrid.replaceChildren();
      if (typeof ChameleonStorageService !== "undefined") {
        try { storageStats = await ChameleonStorageService.getStorageUsageStats(); } catch (_) {}
      }
      const uploadCount = mediaItems.filter((item) => item.mediaType !== "preset").length;
      const presetCount = mediaItems.filter((item) => item.mediaType === "preset").length;
      const summary = `Showing ${uploadCount} upload${uploadCount === 1 ? "" : "s"} · ${presetCount} built-in preset${presetCount === 1 ? "" : "s"} · ${storageStats.formattedTotal || "0 B"} stored`;
      const drawerStat = document.getElementById("drawerStorageText");
      const libraryStat = document.getElementById("libraryStorageText");
      if (drawerStat) drawerStat.textContent = summary;
      if (libraryStat) libraryStat.textContent = summary;
      const settingsCount = document.getElementById("settingsStorageCount");
      const settingsBytes = document.getElementById("settingsStorageBytes");
      if (settingsCount) settingsCount.textContent = `${storageStats.itemCount || 0} item${storageStats.itemCount === 1 ? "" : "s"}`;
      if (settingsBytes) settingsBytes.textContent = storageStats.formattedTotal || "0 B";
      return;
    }

    const queryEl = document.getElementById(libraryViewActive ? "librarySearchInput" : "mediaSearchInput");
    const typeEl = document.getElementById(libraryViewActive ? "libraryMediaTypeFilter" : "mediaTypeFilter");
    const sortEl = document.getElementById(libraryViewActive ? "libraryMediaSortSelect" : "mediaSortSelect");
    const query = (queryEl?.value || "").trim();
    const mediaType = typeEl?.value || "all";
    const sortBy = sortEl?.value || "newest";

    if (typeof ChameleonStorageService !== "undefined") {
      try {
        mediaItems = await ChameleonStorageService.listMediaMetadata({ includePresets: true, query, mediaType, sortBy });
        storageStats = await ChameleonStorageService.getStorageUsageStats();
        if (libraryViewActive && typeof ChameleonStorageService.getMediaUsageReferences === "function") {
          latestMediaUsageReferences = await ChameleonStorageService.getMediaUsageReferences();
        }
      } catch (err) {
        if (renderRevision === mediaRenderRevision) showAlert(`Could not load media library: ${err?.message || err}`, true);
        return;
      }
    }
    if (renderRevision !== mediaRenderRevision) return;

    const uploadCount = mediaItems.filter((item) => item.mediaType !== "preset").length;
    const presetCount = mediaItems.filter((item) => item.mediaType === "preset").length;
    const summary = `Showing ${uploadCount} upload${uploadCount === 1 ? "" : "s"} · ${presetCount} built-in preset${presetCount === 1 ? "" : "s"} · ${storageStats.formattedTotal || "0 B"} stored`;
    const drawerStat = document.getElementById("drawerStorageText");
    const libraryStat = document.getElementById("libraryStorageText");
    if (drawerStat) drawerStat.textContent = summary;
    if (libraryStat) libraryStat.textContent = summary;
    const settingsCount = document.getElementById("settingsStorageCount");
    const settingsBytes = document.getElementById("settingsStorageBytes");
    if (settingsCount) settingsCount.textContent = `${storageStats.itemCount || 0} item${storageStats.itemCount === 1 ? "" : "s"}`;
    if (settingsBytes) settingsBytes.textContent = storageStats.formattedTotal || "0 B";

    const currentCompCfg = workingSiteConfig.components?.[selectedCompId];
    const assignedOnCurrentArea = new Set(
      currentCompCfg && typeof ChameleonStorageService?.getPreviewMediaIds === "function"
        ? ChameleonStorageService.getPreviewMediaIds(currentCompCfg)
        : (currentCompCfg?.playlist || (currentCompCfg?.activeMediaId ? [currentCompCfg.activeMediaId] : []))
    );
    const nextUrls = new Set();
    const fragment = document.createDocumentFragment();

    try {
      for (const item of mediaItems) {
        const pickerSelected = editorPickerOpen ? pickerSelectedMediaIds.has(item.id) : assignedOnCurrentArea.has(item.id);
        const card = await createMediaCardElement(item, pickerSelected, nextUrls, editorPickerOpen);
        if (renderRevision !== mediaRenderRevision) {
          releaseStudioUrlSet(nextUrls);
          return;
        }
        fragment.appendChild(card);
      }
    } catch (err) {
      releaseStudioUrlSet(nextUrls);
      if (renderRevision === mediaRenderRevision) showAlert(`Could not render media previews: ${err?.message || err}`, true);
      return;
    }

    if (renderRevision !== mediaRenderRevision) {
      releaseStudioUrlSet(nextUrls);
      return;
    }
    // Commit atomically: only after the newest render is ready do we revoke old
    // thumbnail URLs and replace the active grid. Stale async renders own and clean
    // up only their own URLs, never URLs created by the winning render.
    releaseStudioUrlSet(activeMediaRenderUrls);
    activeMediaRenderUrls = nextUrls;
    if (drawerGrid) drawerGrid.replaceChildren();
    if (fullGrid) fullGrid.replaceChildren();
    const visibleGrid = libraryViewActive ? fullGrid : (editorPickerOpen ? drawerGrid : null);
    if (visibleGrid) visibleGrid.appendChild(fragment);
    if (editorPickerOpen) syncPickerSelectionUI();
  }

  async function createMediaCardElement(item, isAssigned, renderUrlOwner = studioObjectUrls, pickerMode = false) {
    const card = document.createElement("div");
    card.className = "media-item-card" + (isAssigned ? (pickerMode ? " picker-selected" : " assigned") : "") + (pickerMode ? " picker-selectable" : "");
    card.dataset.mediaId = item.id;
    card.draggable = !pickerMode;
    card.setAttribute("role", pickerMode ? "option" : "listitem");
    if (pickerMode) {
      card.setAttribute("aria-selected", String(Boolean(isAssigned)));
      card.tabIndex = 0;
    }

    const thumbWrap = document.createElement("div");
    thumbWrap.className = "media-thumb-wrap";

    if (item.mediaType === "preset" && item.gradient) {
      const thumbDiv = document.createElement("div");
      thumbDiv.className = "media-thumb-el";
      thumbDiv.style.background = item.gradient;
      thumbWrap.appendChild(thumbDiv);
    } else if (typeof ChameleonStorageService !== "undefined") {
      const fullRec = await ChameleonStorageService.getMediaRecordWithBlob(item.id);
      if (fullRec && fullRec.blob) {
        const u = URL.createObjectURL(fullRec.blob);
        studioObjectUrls.add(u);
        renderUrlOwner.add(u);
        if (item.mediaType === "video") {
          const vidEl = document.createElement("video");
          vidEl.className = "media-thumb-el";
          vidEl.src = u;
          vidEl.muted = true;
          vidEl.preload = "metadata";
          thumbWrap.appendChild(vidEl);
        } else {
          const imgEl = document.createElement("img");
          imgEl.className = "media-thumb-el";
          imgEl.src = u;
          imgEl.alt = item.name;
          thumbWrap.appendChild(imgEl);
        }
      }
    }

    const typeLabel = item.mediaType === "preset"
      ? "PRESET"
      : (item.mimeType || "").split("/")[1]?.toUpperCase() || "MEDIA";

    const typeBadge = document.createElement("span");
    typeBadge.className = "media-type-badge";
    typeBadge.textContent = typeLabel;
    thumbWrap.appendChild(typeBadge);

    const bodyDiv = document.createElement("div");
    bodyDiv.className = "media-card-body";

    const titleDiv = document.createElement("div");
    titleDiv.className = "media-card-title";
    titleDiv.title = item.name;
    titleDiv.textContent = item.name;

    const dimsPart = item.width && item.height ? `${item.width}×${item.height}` : "";
    const durPart = item.duration ? ` • ${item.duration}s` : "";
    const sizePart = item.size ? ` • ${ChameleonStorageService.formatBytes(item.size)}` : "";

    const subDiv = document.createElement("div");
    subDiv.className = "media-card-sub";
    subDiv.textContent = (dimsPart + durPart + sizePart).replace(/^ • /, "") || "Built-in";

    const usageEntry = !pickerMode ? latestMediaUsageReferences?.[item.id] : null;
    const usageCount = Number(usageEntry?.count || 0);
    let usageTag = null;
    if (!pickerMode && (isAssigned || usageCount > 0)) {
      usageTag = document.createElement("span");
      usageTag.className = "media-usage-tag";
      if (isAssigned && usageCount > 1) usageTag.textContent = `On this area · ${usageCount} sites`;
      else if (isAssigned) usageTag.textContent = "On this area";
      else usageTag.textContent = `Used on ${usageCount} site${usageCount === 1 ? "" : "s"}`;
    }

    const actionsDiv = document.createElement("div");
    actionsDiv.className = "media-card-actions";

    const assignBtn = document.createElement("button");
    assignBtn.type = "button";
    if (pickerMode) {
      assignBtn.className = "btn btn-sm btn-picker-select";
      assignBtn.textContent = isAssigned ? "Selected ✓" : "Select";
      assignBtn.setAttribute("aria-pressed", String(Boolean(isAssigned)));
      assignBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        togglePickerMediaSelection(item.id);
      });
      card.addEventListener("click", (event) => {
        if (event.target.closest("button[data-media-delete]")) return;
        togglePickerMediaSelection(item.id);
      });
    } else {
      assignBtn.className = "btn btn-sm btn-assign";
      assignBtn.textContent = currentView === "library" ? "Use in editor" : (isAssigned ? "Added" : "Apply");
      assignBtn.addEventListener("click", () => {
        const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
        if (currentView === "library") switchStudioView("editor");
        assignMediaToComponentInStudio(comp, item.id);
        const pickerDialog = document.getElementById("editorMediaPickerDialog");
        if (pickerDialog && pickerDialog.open) closeEditorMediaPicker();
      });
    }
    actionsDiv.appendChild(assignBtn);

    if (item.mediaType !== "preset") {
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-danger-outline btn-sm btn-delete";
      delBtn.setAttribute("aria-label", `Delete ${item.name}`);
      delBtn.dataset.mediaDelete = "true";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await sendRuntimeMessage({ type: "CHAMELEON_MEDIA_DELETE", mediaId: item.id });
        if (typeof ChameleonStorageService !== "undefined") {
          await ChameleonStorageService.deleteMediaRecord(item.id);
          try { allMediaItems = await ChameleonStorageService.listMediaMetadata({ includePresets: true }); } catch (_) {}
        }
        const pruneFromConfig = (cfgObj) => {
          if (!cfgObj || !cfgObj.components) return;
          for (const comp of Object.values(cfgObj.components)) {
            if (!comp || typeof comp !== "object") continue;
            if (Array.isArray(comp.playlist)) {
              comp.playlist = comp.playlist.filter((id) => id !== item.id);
            }
            if (comp.activeMediaId === item.id) {
              comp.activeMediaId = (Array.isArray(comp.playlist) && comp.playlist.length > 0) ? comp.playlist[0] : null;
            }
          }
        };
        pruneFromConfig(workingSiteConfig);
        pruneFromConfig(savedSiteConfig);
        pickerSelectedMediaIds.delete(item.id);
        await renderMediaLibraryGrids();
        renderRightInspectorPanel();
        renderCenterLayoutMap();
      });
      actionsDiv.appendChild(delBtn);
    }

    if (usageTag) bodyDiv.append(titleDiv, subDiv, usageTag, actionsDiv);
    else bodyDiv.append(titleDiv, subDiv, actionsDiv);
    card.append(thumbWrap, bodyDiv);

    card.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/chameleon-media-id", item.id);
      e.dataTransfer.effectAllowed = "copy";
    });

    return card;
  }

  // =========================================================================
  // 3. INTERACTION HANDLERS
  // =========================================================================
  function getDefaultComponentConfig(comp) {
    return {
      id: comp.id,
      friendlyName: comp.label || "Page Area",
      enabled: true,
      locator: comp.locator || { id: comp.id, isWholePage: comp.id === "root_page", label: comp.label, fallbackSelector: "body" },
      renderModeOverride: null,
      playlist: [],
      activeMediaId: null,
      rotationIntervalSec: 0,
      videoPaused: false,
      videoMuted: true,
      videoVolume: 35,
      videoLoopStartSec: 0,
      videoLoopEndSec: 0,
      videoAudioRequestedAt: 0,
      shuffle: false,
      fitMode: "cover",
      mediaZoom: 100,
      mediaPositionX: 50,
      mediaPositionY: 50,
      opacity: 85,
      brightness: 100,
      contrast: 100,
      saturation: 100,
      blur: 0,
      backdropBlurPx: 0,
      textContrastMode: "none",
      tintColor: "#0f172a",
      tintOpacity: 20,
      softenOpaqueWrappers: true
    };
  }

  function ensureComponentInWorkingConfig(comp) {
    if (!workingSiteConfig.components) workingSiteConfig.components = {};
    if (!workingSiteConfig.components[comp.id]) {
      workingSiteConfig.components[comp.id] = getDefaultComponentConfig(comp);
    }
    return workingSiteConfig.components[comp.id];
  }

  function selectComponentArea(compId, source = "map") {
    if (selectedCompId !== compId) {
      selectedGroupId = null;
    }
    selectedCompId = compId;
    const selectedCategory = detectedComponents.find((comp) => comp.id === compId)?.category || "Content Region";
    areaGroupOpenStates.set(selectedCategory, true);
    if (source === "areas") setEditorSidebarView("appearance");
    if (targetTabId) {
      sendTabMessage(targetTabId, { type: "CHAMELEON_HIGHLIGHT_COMPONENT", compId });
    }
    renderAllPanels();
    revealSelectedAreaRow();
  }

  function revealSelectedAreaRow() {
    const list = document.getElementById("pageAreasList");
    if (!list || document.getElementById("editorPanelAreas").hidden) return;
    const row = Array.from(list.querySelectorAll(".area-row")).find((item) => item.dataset.compId === selectedCompId);
    if (!row) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (rowRect.top < listRect.top) list.scrollTop -= listRect.top - rowRect.top + 8;
    else if (rowRect.bottom > listRect.bottom) list.scrollTop += rowRect.bottom - listRect.bottom + 8;
  }

  function setEditorSidebarView(view, focus = false) {
    editorSideView = view === "appearance" ? "appearance" : "areas";
    const appearanceActive = editorSideView === "appearance";
    document.getElementById("editorPanelAreas").hidden = appearanceActive;
    document.getElementById("editorPanelAppearance").hidden = !appearanceActive;
    for (const [id, active] of [["editorTabAreas", !appearanceActive], ["editorTabAppearance", appearanceActive]]) {
      const tab = document.getElementById(id);
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      if (focus && active) tab.focus();
    }
    if (!appearanceActive) requestAnimationFrame(revealSelectedAreaRow);
  }

  function assignMediaToComponentInStudio(comp, mediaId) {
    if (!comp) return;
    if (comp.suitability && comp.suitability.suitable === false) {
      showAlert(`Cannot apply background to "${comp.label}": ${comp.suitability.reason}`, true);
      return;
    }
    pushUndoState();
    selectedCompId = comp.id;
    const cfg = ensureComponentInWorkingConfig(comp);
    const groups = ensureGroupsOnConfig(cfg);
    let targetGrp = (selectedGroupId ? groups.find((g) => g && g.id === selectedGroupId) : null) ||
      groups.find((g) => getGroupRole(g) === "background") ||
      groups[0];
    if (!targetGrp) {
      targetGrp = createGroupConfigFromSource({
        name: "Background",
        layerRole: "background",
        mediaZoom: 100,
        opacity: 85,
        stickyPosition: true
      }, 0, true);
      groups.unshift(targetGrp);
    }
    selectedGroupId = targetGrp.id;
    if (!Array.isArray(targetGrp.playlist)) targetGrp.playlist = [];
    if (!targetGrp.playlist.includes(mediaId)) {
      targetGrp.playlist.push(mediaId);
    }
    targetGrp.activeMediaId = mediaId;
    targetGrp.enabled = true;
    cfg.enabled = true;
    syncPrimaryGroupToComponentTopLevel(cfg);
    pushLivePreviewToTab(false);
    renderAllPanels();
  }

  function bindDropZoneEvents(el, comp) {
    el.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.add("drag-over");
    });
    el.addEventListener("dragleave", () => {
      el.classList.remove("drag-over");
    });
    el.addEventListener("drop", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove("drag-over");

      const mediaId = e.dataTransfer.getData("text/chameleon-media-id");
      if (mediaId) {
        assignMediaToComponentInStudio(comp, mediaId);
        return;
      }

      const files = Array.from(e.dataTransfer.files || []);
      if (files.length > 0) {
        await handleFilesImport(files, comp);
      }
    });
  }

  async function handleFilesImport(files, targetComp = null) {
    const convertToWebP = document.getElementById("chkConvertToWebP").checked;
    const preserveOriginal = document.getElementById("chkPreserveOriginal").checked;
    const reportBar = document.getElementById("conversionReportBar");

    for (const file of files) {
      try {
        const res = await ChameleonStorageService.importMediaItem(file, {
          convertToWebP,
          preserveOriginal,
          maxDimension: Number(globalSettings.maxImageDimension) || 2560,
          maxMediaSizeBytes: Number(globalSettings.maxMediaSizeBytes) || 50 * 1024 * 1024,
          quality: 0.86
        });

        if (res.conversionReport && res.conversionReport.reason) {
          reportBar.textContent = res.conversionReport.reason;
          reportBar.hidden = false;
        }

        const pickerIsOpen = Boolean(document.getElementById("editorMediaPickerDialog")?.open);
        const importingIntoPicker = !targetComp && currentView === "editor" && pickerIsOpen;
        const isEditorImport = Boolean(targetComp) || (currentView === "editor" && !importingIntoPicker);
        const compToUse = targetComp || detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
        if (importingIntoPicker && res.primaryRecord) {
          if (pickerAssignmentMode === "single") pickerSelectedMediaIds.clear();
          pickerSelectedMediaIds.add(res.primaryRecord.id);
          syncPickerSelectionUI();
        } else if (isEditorImport && compToUse && res.primaryRecord) {
          assignMediaToComponentInStudio(compToUse, res.primaryRecord.id);
        }
      } catch (err) {
        showAlert(`Import failed for "${file.name}": ${err.message}`, true);
      }
    }

    try { allMediaItems = await ChameleonStorageService.listMediaMetadata({ includePresets: true }); } catch (_) {}
    renderAllPanels();
    if (document.getElementById("editorMediaPickerDialog")?.open) await renderMediaLibraryGrids();
  }

  async function pushLivePreviewToTab(recordUndo = false) {
    updateTopbarDraftControls();
    scheduleAutoSave();
    if (!targetTabId) return;
    const res = await sendTabMessage(targetTabId, {
      type: "CHAMELEON_PREVIEW_DRAFT_CONFIG",
      siteConfig: workingSiteConfig,
      recordUndo
    });
    if (res?.diagnostics) {
      latestDiagnostics = res.diagnostics;
    }
    return res;
  }

  async function saveWorkingConfig(forceOverwrite = false, options = {}) {
    const saveEpoch = siteEpoch;
    const saveKey = targetSiteKey;
    const saveHostname = targetHostname;
    const saveTabId = targetTabId;

    const runSave = async () => {
      if (saveEpoch !== siteEpoch || saveKey !== targetSiteKey) {
        return { ok: false, stale: true };
      }
      const payloadConfig = deepClone(workingSiteConfig);
      const expectedRevision = savedSiteConfig.revision;
      const baseComponents = deepClone(savedSiteConfig.components);

      const saveRes = await sendRuntimeMessage({
        type: "CHAMELEON_SAVE_SITE_CONFIG",
        siteKey: saveKey,
        hostname: saveHostname,
        siteConfig: payloadConfig,
        expectedRevision,
        baseComponents,
        forceOverwrite,
        targetTabId: saveTabId
      });

      if (saveEpoch !== siteEpoch || saveKey !== targetSiteKey) {
        return { ok: false, stale: true };
      }

      if (saveRes && saveRes.conflict) {
        pendingConflictRemoteConfig = saveRes.currentConfig || null;
        showAlert(saveRes.error || "Another tab saved newer customizations for this site.", true, true);
        return saveRes;
      }

      if (!saveRes || !saveRes.ok) {
        showAlert(saveRes?.error || "Failed to save customizations.", true);
        return saveRes || { ok: false };
      }

      if (saveRes.siteConfig) {
        savedSiteConfig = deepClone(saveRes.siteConfig);
        if (!options.silentAutoSave) {
          workingSiteConfig = deepClone(saveRes.siteConfig);
        } else {
          workingSiteConfig.revision = saveRes.siteConfig.revision;
        }
      } else {
        savedSiteConfig = deepClone(payloadConfig);
      }

      pendingConflictRemoteConfig = null;
      document.getElementById("globalAlertBanner").hidden = true;

      if (options.silentAutoSave) {
        updateTopbarDraftControls();
      } else {
        renderAllPanels();
      }
      return saveRes;
    };

    const prev = activeSavePromise || Promise.resolve();
    const current = prev.catch(() => {}).then(runSave);
    activeSavePromise = current;
    try {
      return await current;
    } finally {
      if (activeSavePromise === current) activeSavePromise = null;
    }
  }

  function setActiveSettingsNav(sectionId) {
    document.querySelectorAll("[data-settings-target]").forEach((link) => {
      const active = link.dataset.settingsTarget === sectionId;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    });
  }

  function setupSettingsNavigation() {
    const scrollRoot = document.getElementById("viewSettings");
    const links = Array.from(document.querySelectorAll("[data-settings-target]"));
    const sections = links.map((link) => document.getElementById(link.dataset.settingsTarget)).filter(Boolean);
    if (!scrollRoot || !links.length || !sections.length) return;

    links.forEach((link) => {
      link.addEventListener("click", (event) => {
        event.preventDefault();
        const section = document.getElementById(link.dataset.settingsTarget);
        if (!section) return;
        section.scrollIntoView({
          behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          block: "start"
        });
        setActiveSettingsNav(section.id);
      });
    });

    if (typeof IntersectionObserver === "function") {
      settingsSectionObserver?.disconnect();
      settingsSectionObserver = new IntersectionObserver((entries) => {
        const visible = entries.filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActiveSettingsNav(visible[0].target.id);
      }, { root: scrollRoot, rootMargin: "-8% 0px -72% 0px", threshold: [0, 0.1, 0.25] });
      sections.forEach((section) => settingsSectionObserver.observe(section));
    } else {
      let scheduled = false;
      scrollRoot.addEventListener("scroll", () => {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
          scheduled = false;
          const rootTop = scrollRoot.getBoundingClientRect().top;
          let current = sections[0];
          for (const section of sections) {
            if (section.getBoundingClientRect().top - rootTop <= 120) current = section;
          }
          setActiveSettingsNav(current.id);
        });
      }, { passive: true });
    }

    const helpButton = document.getElementById("btnOpenSiteAccessHelp");
    const helpText = document.getElementById("siteAccessHelpText");
    if (helpButton && helpText) {
      helpButton.addEventListener("click", () => {
        helpText.hidden = !helpText.hidden;
        helpButton.textContent = helpText.hidden ? "How site access works" : "Hide site access explanation";
      });
    }
  }

  function pruneEmptyGroupsOnSelectedArea() {
    const compCfg = workingSiteConfig.components?.[selectedCompId];
    if (!compCfg || !Array.isArray(compCfg.groups)) return;
    compCfg.groups = compCfg.groups.filter((g) => g && ((Array.isArray(g.playlist) && g.playlist.length > 0) || Boolean(g.activeMediaId)));
    if (compCfg.groups.length === 0) {
      delete workingSiteConfig.components[selectedCompId];
      selectedGroupId = null;
    } else {
      if (!compCfg.groups.some((g) => g.id === selectedGroupId)) {
        selectedGroupId = compCfg.groups[0].id;
      }
      syncPrimaryGroupToComponentTopLevel(compCfg);
    }
  }

  function openLayerPickerForRole(role = null) {
    const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
    if (!comp) return;
    prePickerWorkingSnapshot = deepClone(workingSiteConfig);
    const targetRole = role === "sticker" ? "sticker" : "background";
    if (targetRole === "sticker") {
      const cfg = ensureComponentInWorkingConfig(comp);
      const groups = ensureGroupsOnConfig(cfg);
      const stickerCount = groups.filter((g) => getGroupRole(g) === "sticker").length;
      const newGrp = createGroupConfigFromSource({
        name: `Sticker ${stickerCount + 1}`,
        layerRole: "sticker",
        mediaZoom: 35,
        mediaPositionX: 50,
        mediaPositionY: 50,
        rotationDeg: 0,
        opacity: 100,
        stickyPosition: true,
        videoMuted: true
      }, groups.length, true);
      groups.push(newGrp);
      selectedGroupId = newGrp.id;
      syncPrimaryGroupToComponentTopLevel(cfg);
      renderRightInspectorPanel();
    } else {
      const cfg = ensureComponentInWorkingConfig(comp);
      const groups = ensureGroupsOnConfig(cfg);
      let bgGrp = groups.find((g) => getGroupRole(g) === "background");
      if (!bgGrp) {
        bgGrp = createGroupConfigFromSource({
          name: "Background",
          layerRole: "background",
          mediaZoom: 100,
          mediaPositionX: 50,
          mediaPositionY: 50,
          rotationDeg: 0,
          opacity: 85,
          stickyPosition: true,
          videoMuted: true
        }, 0, true);
        groups.unshift(bgGrp);
        syncPrimaryGroupToComponentTopLevel(cfg);
      }
      selectedGroupId = bgGrp.id;
      renderRightInspectorPanel();
    }
    openEditorMediaPicker(targetRole);
  }

  function openEditorMediaPicker(explicitRole = null) {
    const dialog = document.getElementById("editorMediaPickerDialog");
    if (!dialog) return;
    const compCfg = workingSiteConfig.components?.[selectedCompId] || {};
    const activeGrp = getActiveGroupFromConfig(compCfg, false) || compCfg;
    pickerContextRole = explicitRole === "sticker" || explicitRole === "background"
      ? explicitRole
      : getGroupRole(activeGrp);
    const existingPlaylist = Array.isArray(activeGrp?.playlist) && activeGrp.playlist.length
      ? activeGrp.playlist
      : (activeGrp?.activeMediaId ? [activeGrp.activeMediaId] : []);
    pickerSelectedMediaIds = new Set(existingPlaylist);
    // Default to multi-select so users can build a playlist with one click per item.
    pickerAssignmentMode = "playlist";
    const modeSelect = document.getElementById("pickerAssignmentMode");
    if (modeSelect) modeSelect.value = pickerAssignmentMode;
    const pickerHeading = document.getElementById("editorMediaPickerHeading");
    if (pickerHeading) {
      pickerHeading.textContent = pickerContextRole === "sticker" ? "Choose a sticker" : "Choose a background";
    }
    const pickerSearch = document.getElementById("mediaSearchInput");
    if (pickerSearch) {
      pickerSearch.placeholder = pickerContextRole === "sticker" ? "Search stickers…" : "Search backgrounds…";
    }
    syncPickerSelectionUI();
    try {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    } catch (_) {
      dialog.setAttribute("open", "");
    }
    const grid = document.getElementById("studioMediaGrid");
    if (grid) grid.dataset.assignmentMode = pickerAssignmentMode;
    renderMediaLibraryGrids();
    window.setTimeout(() => document.getElementById("mediaSearchInput")?.focus(), 0);
  }

  function syncPickerSelectionUI() {
    const grid = document.getElementById("studioMediaGrid");
    const orderedIds = Array.from(pickerSelectedMediaIds);
    const count = orderedIds.length;
    if (grid) {
      grid.dataset.assignmentMode = pickerAssignmentMode;
      grid.querySelectorAll(".media-item-card[data-media-id]").forEach((card) => {
        const idx = orderedIds.indexOf(card.dataset.mediaId);
        const selected = idx >= 0;
        card.classList.toggle("picker-selected", selected);
        card.setAttribute("aria-selected", String(selected));
        const thumbWrap = card.querySelector(".media-thumb-wrap");
        const existingBadge = thumbWrap?.querySelector(".picker-order-badge");
        if (selected && pickerAssignmentMode === "playlist" && count > 1) {
          const badge = existingBadge || document.createElement("span");
          badge.className = "picker-order-badge";
          badge.textContent = String(idx + 1);
          if (!existingBadge && thumbWrap) thumbWrap.appendChild(badge);
        } else if (existingBadge) {
          existingBadge.remove();
        }
        const button = card.querySelector(".btn-picker-select");
        if (button) {
          button.textContent = selected ? "Selected ✓" : "Select";
          button.setAttribute("aria-pressed", String(selected));
        }
      });
    }
    const countEl = document.getElementById("pickerSelectionCount");
    const clearBtn = document.getElementById("btnClearPickerSelection");
    const helpEl = document.getElementById("pickerSelectionHelp");
    const confirmBtn = document.getElementById("btnConfirmEditorMediaPicker");
    const roleLabel = pickerContextRole === "sticker" ? "sticker" : "background";
    if (countEl) countEl.textContent = `${count} selected`;
    if (clearBtn) clearBtn.hidden = count === 0;
    if (helpEl) helpEl.textContent = pickerAssignmentMode === "playlist"
      ? (count > 1 ? `These ${count} items will cycle on this ${roleLabel}.` : `Select 1 item, or multiple to cycle on this ${roleLabel}.`)
      : `Choose one ${roleLabel}. Selecting another replaces the current selection.`;
    if (confirmBtn) {
      confirmBtn.textContent = count > 1
        ? `Apply (${count})`
        : (pickerContextRole === "sticker" ? "Apply sticker" : "Apply background");
      confirmBtn.disabled = count === 0 || (pickerAssignmentMode === "single" && count !== 1);
    }
  }

  function togglePickerMediaSelection(mediaId) {
    if (!mediaId) return;
    if (pickerSelectedMediaIds.has(mediaId)) {
      pickerSelectedMediaIds.delete(mediaId);
    } else {
      if (pickerAssignmentMode === "single") pickerSelectedMediaIds.clear();
      pickerSelectedMediaIds.add(mediaId);
    }
    syncPickerSelectionUI();
  }

  function changePickerAssignmentMode(mode) {
    pickerAssignmentMode = mode === "playlist" ? "playlist" : "single";
    if (pickerAssignmentMode === "single" && pickerSelectedMediaIds.size > 1) {
      const keepLastSelected = Array.from(pickerSelectedMediaIds).at(-1);
      pickerSelectedMediaIds = new Set(keepLastSelected ? [keepLastSelected] : []);
    }
    syncPickerSelectionUI();
  }

  async function commitEditorMediaPickerSelection() {
    const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
    if (!comp) {
      showAlert("Select a page area before assigning background media.", true);
      return;
    }
    if (comp.suitability?.suitable === false) {
      showAlert(`Cannot apply a background to "${comp.label}": ${comp.suitability.reason}`, true);
      return;
    }
    const availableIds = new Set(allMediaItems.map((item) => item.id));
    const chosenIds = Array.from(pickerSelectedMediaIds).filter((id) => availableIds.has(id));
    if (!chosenIds.length || (pickerAssignmentMode === "single" && chosenIds.length !== 1)) return;

    pushUndoState(prePickerWorkingSnapshot || workingSiteConfig);
    prePickerWorkingSnapshot = null;
    selectedCompId = comp.id;
    const cfg = ensureComponentInWorkingConfig(comp);
    const activeGrp = getActiveGroupFromConfig(cfg, true);
    const chosenUnique = [...new Set(chosenIds)];
    const hadVideoPreviously = (Array.isArray(activeGrp.playlist) ? activeGrp.playlist : [])
      .some((id) => allMediaItems.find((item) => item.id === id)?.mediaType === "video");
    const hasVideoNow = chosenUnique.some((id) => allMediaItems.find((item) => item.id === id)?.mediaType === "video");
    activeGrp.playlist = chosenUnique;
    activeGrp.activeMediaId = chosenUnique.includes(activeGrp.activeMediaId) ? activeGrp.activeMediaId : chosenUnique[0];
    activeGrp.enabled = true;
    cfg.enabled = true;
    if (pickerAssignmentMode === "single") {
      activeGrp.rotationIntervalSec = 0;
      activeGrp.shuffle = false;
    } else if (chosenUnique.length > 1 && Number(activeGrp.rotationIntervalSec || 0) === 0) {
      activeGrp.rotationIntervalSec = 15;
    }
    if (hasVideoNow && !hadVideoPreviously) {
      const otherUnmuted = hasAnyUnmutedVideoOnSite(workingSiteConfig, comp.id, activeGrp.id);
      if (!otherUnmuted) {
        activeGrp.videoMuted = false;
        activeGrp.videoAudioRequestedAt = Date.now();
      } else {
        activeGrp.videoMuted = true;
      }
    }
    syncPrimaryGroupToComponentTopLevel(cfg);
    await pushLivePreviewToTab(false);
    renderAllPanels();
    closeEditorMediaPicker();
  }

  function closeEditorMediaPicker() {
    const dialog = document.getElementById("editorMediaPickerDialog");
    pickerSelectedMediaIds.clear();
    pickerContextRole = null;
    prePickerWorkingSnapshot = null;
    pruneEmptyGroupsOnSelectedArea();
    renderAllPanels();
    if (!dialog) return;
    try {
      if (typeof dialog.close === "function" && dialog.open) {
        dialog.close(); // The close event performs preview-URL cleanup exactly once.
        return;
      }
      dialog.removeAttribute("open");
    } catch (_) { dialog.removeAttribute("open"); }
    renderMediaLibraryGrids();
  }

  function switchStudioView(viewName) {
    const supportedViews = new Set(["editor", "preview", "dom3d", "library", "websites", "settings"]);
    const nextView = supportedViews.has(viewName) ? viewName : "editor";
    const previousView = currentView;
    if (previousView === "preview" && nextView !== "preview") {
      stopPreviewRotation();
      ++framingPreviewRevision;
      releaseFramingPreviewUrl();
      document.getElementById("mediaFramingVisual").replaceChildren();
      clearPreviewSnapshot();
    }
    if (previousView === "dom3d" && nextView !== "dom3d") {
      window.ChameleonDom3dView?.onViewDeactivated();
    }
    currentView = nextView;
    if (currentView === "settings" && previousView !== "settings") {
      const settingsView = document.getElementById("viewSettings");
      if (settingsView) settingsView.scrollTop = 0;
      setActiveSettingsNav("settings-general");
    }
    document.querySelectorAll(".nav-tab").forEach((btn) => {
      const active = btn.dataset.view === currentView;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    document.getElementById("viewEditor").hidden = currentView !== "editor";
    document.getElementById("viewPreview").hidden = currentView !== "preview";
    const dom3dView = document.getElementById("viewDom3d");
    if (dom3dView) dom3dView.hidden = currentView !== "dom3d";
    document.getElementById("viewLibrary").hidden = currentView !== "library";
    const websitesView = document.getElementById("viewWebsites");
    if (websitesView) websitesView.hidden = currentView !== "websites";
    document.getElementById("viewSettings").hidden = currentView !== "settings";
    const supportShortcut = document.getElementById("btnHeaderSupport");
    if (supportShortcut) supportShortcut.hidden = currentView === "editor";
    // Draft actions only belong to the editor. Keeping them visible on Settings or
    // Media Library made those screens look like a continuation of the editor.
    const isEditorOrPreview = currentView === "editor" || currentView === "preview";
    document.querySelectorAll("[data-editor-only=\"true\"]").forEach((el) => {
      const isDraftAction = el.id === "btnStudioDiscard" || el.id === "btnStudioSave";
      const isHistoryOrSave = ["btnStudioUndo", "btnStudioRedo", "chkStudioAutoSave", "draftStatusPill"].includes(el.id) ||
        Boolean(el.closest?.(".history-nav-group")) || el.classList.contains("history-nav-group") || el.classList.contains("autosave-pill");
      const showHere = isHistoryOrSave || isDraftAction ? isEditorOrPreview : currentView === "editor";
      el.hidden = !showHere || (isDraftAction && studioAutoSaveEnabled);
    });
    if (isEditorOrPreview) updateTopbarDraftControls();
    document.title = currentView === "library"
      ? "ChameleonBG — Media Library"
      : currentView === "preview"
        ? "ChameleonBG — Preview"
        : currentView === "dom3d"
          ? "ChameleonBG — 3D DOM View"
      : currentView === "websites"
        ? "ChameleonBG — Websites"
        : currentView === "settings"
          ? "ChameleonBG — Settings"
          : "ChameleonBG — Visual Editor";
    if (currentView === "settings") requestAnimationFrame(() => setActiveSettingsNav("settings-general"));
    if (currentView === "settings") renderSettingsSiteAccessSummary();
    if (currentView === "websites" && previousView !== "websites") {
      renderWebsitesView().catch((err) => showAlert(`Could not load websites: ${err?.message || err}`, true));
    }
    if (currentView === "preview" && previousView !== "preview" && studioReady) {
      previewSelectedMediaId = null;
      renderMediaFramingPreview();
      capturePreviewSnapshot({ forceRefresh: false });
    }
    if (studioReady && (currentView === "library" || (previousView === "library" && nextView !== "library"))) {
      if (currentView === "library" && previousView !== "library") {
        libraryPrefsBannerDismissedForVisit = false;
        syncLibraryPrefsBannerVisibility();
      }
      renderMediaLibraryGrids();
    }
    if (currentView === "dom3d" && studioReady) {
      window.ChameleonDom3dView?.onViewActivated();
    }
  }

  async function renderSettingsSiteAccessSummary() {
    const root = document.getElementById("settingsSiteAccessSummary");
    if (!root) return;
    root.textContent = "Checking saved website access…";
    const response = await sendRuntimeMessage({ type: "CHAMELEON_LIST_SITES" });
    if (currentView !== "settings") return;
    if (!response?.ok || !Array.isArray(response.sites)) {
      root.textContent = "Could not check website access. Reopen Settings to try again.";
      return;
    }
    if (response.sites.length === 0) {
      root.textContent = "No websites have saved backgrounds yet. Open the toolbar popup on a site to grant access.";
      return;
    }
    const list = document.createElement("ul");
    list.className = "settings-site-list";
    for (const site of response.sites) {
      const row = document.createElement("li");
      const name = document.createElement("strong");
      name.textContent = site.origin;
      const status = document.createElement("span");
      status.textContent = !site.browserPermissionPresent
        ? "Browser permission needed — open this site and use the toolbar popup"
        : !site.persistentGrantRecorded || !site.consentAccepted
          ? "Consent needs review — use the toolbar popup"
          : !globalSettings.extensionEnabled ? "Paused globally"
            : site.enabled ? "Enabled" : "Paused";
      row.append(name, status);
      list.appendChild(row);
    }
    root.replaceChildren(list);
  }

  // =========================================================================
  // WEBSITES VIEW + MULTI-SITE RETARGETING (v2.1.0)
  // =========================================================================
  function formatSiteUpdated(ts) {
    if (!ts) return "Never saved";
    try { return `Saved ${new Date(ts).toLocaleString()}`; } catch (_) { return "Saved"; }
  }

  async function renderWebsitesView() {
    const list = document.getElementById("websitesList");
    const empty = document.getElementById("websitesEmptyNotice");
    const count = document.getElementById("websitesCountText");
    const themesList = document.getElementById("domainThemesList");
    const themesEmpty = document.getElementById("domainThemesEmptyNotice");
    if (!list) return;

    let sites = [];
    let themes = [];
    try {
      const [sitesRes, themesRes] = await Promise.all([
        sendRuntimeMessage({ type: "CHAMELEON_LIST_SITES" }),
        sendRuntimeMessage({ type: "CHAMELEON_THEME_LIST" })
      ]);
      if (sitesRes && sitesRes.ok && Array.isArray(sitesRes.sites)) sites = sitesRes.sites;
      if (themesRes && themesRes.ok && Array.isArray(themesRes.themes)) themes = themesRes.themes;
    } catch (_) {}

    if (themesList && themesEmpty) {
      themesList.replaceChildren();
      themesEmpty.hidden = themes.length > 0;
      document.getElementById("btnNewDomainTheme").hidden = themes.length === 0;
      for (const theme of themes) {
        themesList.appendChild(buildDomainThemeCard(theme));
      }
    }

    list.replaceChildren();
    count.textContent = `${sites.length} website${sites.length === 1 ? "" : "s"}`;
    empty.hidden = sites.length > 0;
    for (const site of sites) list.appendChild(buildWebsiteRow(site, themes));
  }

  function buildDomainThemeCard(theme) {
    const card = document.createElement("div");
    card.className = "theme-card";
    card.dataset.themeId = theme.id;

    const header = document.createElement("div");
    header.className = "theme-card-header";
    const title = document.createElement("h4");
    title.className = "theme-card-title";
    title.textContent = theme.displayName || theme.domain || "Custom Theme";
    const domainPill = document.createElement("span");
    domainPill.className = "theme-card-domain";
    domainPill.textContent = theme.domain || "Domain";
    header.append(title, domainPill);

    const body = document.createElement("div");
    body.className = "theme-card-body";

    const styleInfo = document.createElement("div");
    styleInfo.textContent = `Opacity: ${theme.defaultStyles?.opacity ?? 85}% • Blur: ${theme.defaultStyles?.blur ?? 0}px`;

    const audioInfo = document.createElement("div");
    audioInfo.textContent = `Audio: ${theme.audioDefaults?.videoMuted !== false ? "Muted default" : "Sound requested"} • Vol: ${theme.audioDefaults?.videoVolume ?? 35}%`;

    const inheritInfo = document.createElement("div");
    const siteCount = Array.isArray(theme.assignedSites) ? theme.assignedSites.length : 0;
    inheritInfo.textContent = `${siteCount} site${siteCount === 1 ? "" : "s"} assigned • ${theme.autoInheritSubdomains ? "Auto-inherits subdomains" : "Exact sites only"}`;

    body.append(styleInfo, audioInfo, inheritInfo);

    const actions = document.createElement("div");
    actions.className = "theme-card-actions";

    const applyToCurrentBtn = document.createElement("button");
    applyToCurrentBtn.type = "button";
    applyToCurrentBtn.className = "btn btn-sm btn-primary";
    applyToCurrentBtn.textContent = "Apply to Current Site";
    applyToCurrentBtn.title = `Apply this theme's background media and styles to ${targetSiteKey}`;
    applyToCurrentBtn.addEventListener("click", async () => {
      applyToCurrentBtn.disabled = true;
      try {
        await applyThemeToCurrentSite(theme);
      } finally {
        applyToCurrentBtn.disabled = false;
      }
    });

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn btn-sm";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => openThemeModal(theme));

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "btn btn-sm btn-delete-site";
    deleteBtn.textContent = "Delete";
    deleteBtn.addEventListener("click", async () => {
      if (window.confirm(`Delete domain theme "${theme.displayName || theme.domain}"? Assigned websites will keep their saved settings.`)) {
        deleteBtn.disabled = true;
        const res = await sendRuntimeMessage({ type: "CHAMELEON_THEME_DELETE", themeId: theme.id, unassignSites: true });
        if (!res?.ok) showAlert(res?.error || "Could not delete theme.", true);
        await renderWebsitesView();
      }
    });

    actions.append(applyToCurrentBtn, editBtn, deleteBtn);
    card.append(header, body, actions);
    return card;
  }

  async function applyThemeToCurrentSite(theme) {
    if (!theme) return;
    pushUndoState();
    await sendRuntimeMessage({
      type: "CHAMELEON_THEME_ASSIGN_SITE",
      siteKey: targetSiteKey,
      themeId: theme.id
    });
    workingSiteConfig.themeId = theme.id;
    const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0] || { id: "root_page", label: "Entire Website" };
    const cfg = ensureComponentInWorkingConfig(comp);
    if (theme.defaultMedia) {
      if (Array.isArray(theme.defaultMedia.playlist) && theme.defaultMedia.playlist.length > 0) {
        cfg.playlist = [...theme.defaultMedia.playlist];
      } else if (theme.defaultMedia.mediaId) {
        cfg.playlist = [theme.defaultMedia.mediaId];
      }
      if (theme.defaultMedia.mediaId) {
        cfg.activeMediaId = theme.defaultMedia.mediaId;
      } else if (cfg.playlist.length > 0) {
        cfg.activeMediaId = cfg.playlist[0];
      }
      if (typeof theme.defaultMedia.rotationIntervalSec === "number") {
        cfg.rotationIntervalSec = theme.defaultMedia.rotationIntervalSec;
      }
    }
    if (theme.defaultStyles) {
      if (theme.defaultStyles.opacity !== undefined) cfg.opacity = theme.defaultStyles.opacity;
      if (theme.defaultStyles.blur !== undefined) cfg.blur = theme.defaultStyles.blur;
      if (theme.defaultStyles.brightness !== undefined) cfg.brightness = theme.defaultStyles.brightness;
      if (theme.defaultStyles.contrast !== undefined) cfg.contrast = theme.defaultStyles.contrast;
      if (theme.defaultStyles.saturation !== undefined) cfg.saturation = theme.defaultStyles.saturation;
      if (theme.defaultStyles.tintOpacity !== undefined) cfg.tintOpacity = theme.defaultStyles.tintOpacity;
      if (theme.defaultStyles.tintColor !== undefined) cfg.tintColor = theme.defaultStyles.tintColor;
      if (theme.defaultStyles.backdropBlurPx !== undefined) cfg.backdropBlurPx = theme.defaultStyles.backdropBlurPx;
      if (theme.defaultStyles.textContrastMode !== undefined) cfg.textContrastMode = theme.defaultStyles.textContrastMode;
    }
    if (theme.audioDefaults) {
      if (theme.audioDefaults.videoMuted !== undefined) cfg.videoMuted = theme.audioDefaults.videoMuted;
      if (theme.audioDefaults.videoVolume !== undefined) cfg.videoVolume = theme.audioDefaults.videoVolume;
    }
    cfg.enabled = true;
    await pushLivePreviewToTab(false);
    await saveWorkingConfig(true);
    switchStudioView("editor");
    renderAllPanels();
    showAlert(`Applied theme "${theme.displayName || theme.domain}" to ${targetSiteKey}.`);
  }

  function openSaveCurrentSiteAsThemeModal() {
    const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
    const cfg = (comp && workingSiteConfig.components?.[comp.id]) ||
                workingSiteConfig.components?.root_page ||
                Object.values(workingSiteConfig.components || {})[0] ||
                (comp ? getDefaultComponentConfig(comp) : {});
    const regDomain = typeof ChameleonStorageService?.deriveRegistrableDomain === "function"
      ? ChameleonStorageService.deriveRegistrableDomain(targetSiteKey)
      : targetHostname;
    const playlist = Array.isArray(cfg.playlist) && cfg.playlist.length > 0
      ? [...cfg.playlist]
      : (cfg.activeMediaId ? [cfg.activeMediaId] : []);
    pendingThemeDefaultMedia = {
      mediaId: cfg.activeMediaId || playlist[0] || null,
      playlist,
      rotationIntervalSec: Number(cfg.rotationIntervalSec || 0)
    };
    pendingThemeDefaultStyles = {
      opacity: Number(cfg.opacity ?? 85),
      blur: Number(cfg.blur ?? 0),
      brightness: Number(cfg.brightness ?? 100),
      contrast: Number(cfg.contrast ?? 100),
      saturation: Number(cfg.saturation ?? 100),
      tintOpacity: Number(cfg.tintOpacity ?? 20),
      tintColor: cfg.tintColor || "#0f172a",
      backdropBlurPx: Number(cfg.backdropBlurPx ?? 0),
      textContrastMode: cfg.textContrastMode || "none"
    };
    openThemeModal({
      id: "",
      displayName: `${regDomain} Custom Theme`,
      domain: regDomain,
      autoInheritSubdomains: true,
      defaultStyles: pendingThemeDefaultStyles,
      defaultMedia: pendingThemeDefaultMedia,
      audioDefaults: {
        videoMuted: cfg.videoMuted !== false,
        videoVolume: Number(cfg.videoVolume ?? 35)
      }
    });
    const heading = document.getElementById("themeModalHeading");
    if (heading) heading.textContent = "Save Current Website Setup as Reusable Theme";
  }

  let themeModalReturnFocusEl = null;

  function openThemeModal(theme = null) {
    const overlay = document.getElementById("themeModalOverlay");
    const heading = document.getElementById("themeModalHeading");
    const idInput = document.getElementById("themeInputId");
    const nameInput = document.getElementById("themeInputName");
    const domainInput = document.getElementById("themeInputDomain");
    const autoInherit = document.getElementById("themeCheckAutoInherit");
    const sliderOpacity = document.getElementById("themeSliderOpacity");
    const sliderBlur = document.getElementById("themeSliderBlur");
    const checkMuted = document.getElementById("themeCheckMuted");
    const sliderVolume = document.getElementById("themeSliderVolume");
    const opacityVal = document.getElementById("themeOpacityValue");
    const blurVal = document.getElementById("themeBlurValue");
    const volumeVal = document.getElementById("themeVolumeValue");

    if (!overlay) return;
    themeModalReturnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (theme) {
      if (heading) heading.textContent = theme.id ? "Edit Domain Theme" : "Save Current Website Setup as Reusable Theme";
      if (idInput) idInput.value = theme.id || "";
      if (nameInput) nameInput.value = theme.displayName || "";
      if (domainInput) domainInput.value = theme.domain || "";
      if (autoInherit) autoInherit.checked = theme.autoInheritSubdomains !== false;
      if (sliderOpacity) sliderOpacity.value = theme.defaultStyles?.opacity ?? 85;
      if (sliderBlur) sliderBlur.value = theme.defaultStyles?.blur ?? 0;
      if (checkMuted) checkMuted.checked = theme.audioDefaults?.videoMuted !== false;
      if (sliderVolume) sliderVolume.value = theme.audioDefaults?.videoVolume ?? 35;
      pendingThemeDefaultMedia = theme.defaultMedia ? deepClone(theme.defaultMedia) : null;
      pendingThemeDefaultStyles = theme.defaultStyles ? deepClone(theme.defaultStyles) : null;
    } else {
      if (heading) heading.textContent = "Create Domain Theme";
      if (idInput) idInput.value = "";
      if (nameInput) nameInput.value = "";
      if (domainInput) domainInput.value = "";
      if (autoInherit) autoInherit.checked = true;
      if (sliderOpacity) sliderOpacity.value = 85;
      if (sliderBlur) sliderBlur.value = 0;
      if (checkMuted) checkMuted.checked = true;
      if (sliderVolume) sliderVolume.value = 35;
      pendingThemeDefaultMedia = null;
      pendingThemeDefaultStyles = null;
    }

    if (opacityVal && sliderOpacity) opacityVal.textContent = `${sliderOpacity.value}%`;
    if (blurVal && sliderBlur) blurVal.textContent = `${sliderBlur.value}px`;
    if (volumeVal && sliderVolume) volumeVal.textContent = `${sliderVolume.value}%`;

    overlay.hidden = false;
    requestAnimationFrame(() => nameInput?.focus());
  }

  function closeThemeModal() {
    const overlay = document.getElementById("themeModalOverlay");
    if (overlay) overlay.hidden = true;
    const returnEl = themeModalReturnFocusEl;
    themeModalReturnFocusEl = null;
    if (returnEl && document.contains(returnEl)) {
      try { returnEl.focus(); } catch (_) {}
    }
  }

  async function handleThemeModalSubmit(e) {
    e.preventDefault();
    const id = document.getElementById("themeInputId")?.value || undefined;
    const displayName = document.getElementById("themeInputName")?.value.trim() || "";
    const domain = document.getElementById("themeInputDomain")?.value.trim() || "";
    const autoInheritSubdomains = document.getElementById("themeCheckAutoInherit")?.checked !== false;
    const opacity = Number(document.getElementById("themeSliderOpacity")?.value ?? 85);
    const blur = Number(document.getElementById("themeSliderBlur")?.value ?? 0);
    const videoMuted = document.getElementById("themeCheckMuted")?.checked !== false;
    const videoVolume = Number(document.getElementById("themeSliderVolume")?.value ?? 35);

    const themePayload = {
      id,
      displayName,
      domain,
      autoInheritSubdomains,
      defaultStyles: {
        ...(pendingThemeDefaultStyles || {}),
        opacity,
        blur
      },
      defaultMedia: pendingThemeDefaultMedia || undefined,
      audioDefaults: { videoMuted, videoVolume }
    };

    const res = await sendRuntimeMessage({ type: "CHAMELEON_THEME_SAVE", theme: themePayload });
    if (!res?.ok) {
      showAlert(res?.error || "Could not save domain theme.", true);
      return;
    }
    closeThemeModal();
    showAlert(`Saved reusable theme "${displayName || domain}". You can apply it to any website from the Websites tab.`);
    await renderWebsitesView();
  }

  function buildWebsiteRow(site, allThemes = []) {
    const li = document.createElement("li");
    li.className = "website-row";
    li.dataset.origin = site.origin;

    const icon = document.createElement("span");
    icon.className = "website-row-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = (site.hostname || "W").charAt(0).toUpperCase();
    const main = document.createElement("div");
    main.className = "website-row-main";
    const host = document.createElement("div");
    host.className = "website-row-host";
    host.textContent = site.hostname;
    host.title = site.origin;
    const meta = document.createElement("div");
    meta.className = "website-row-meta";
    for (const value of [
      site.origin,
      `${site.customizedCount} of ${site.componentCount} area${site.componentCount === 1 ? "" : "s"} with backgrounds`,
      formatSiteUpdated(site.updatedAt)
    ]) {
      const detail = document.createElement("span");
      detail.textContent = value;
      meta.appendChild(detail);
    }
    main.append(host, meta);

    const badges = document.createElement("div");
    badges.className = "website-row-actions";
    const stateBadge = document.createElement("span");
    stateBadge.className = `website-badge ${site.enabled ? "on" : "off"}`;
    stateBadge.textContent = site.enabled ? "Enabled" : "Off";
    badges.appendChild(stateBadge);
    if (site.openTabIds.length) {
      const openBadge = document.createElement("span");
      openBadge.className = "website-badge open";
      openBadge.textContent = "Open in browser";
      badges.appendChild(openBadge);
    }

    if (site.themeId) {
      const assignedTheme = allThemes.find((t) => t.id === site.themeId);
      const themeBadge = document.createElement("span");
      themeBadge.className = "website-theme-badge";
      themeBadge.textContent = `Theme: ${assignedTheme ? assignedTheme.displayName : site.themeId}`;
      badges.appendChild(themeBadge);
    }

    if (allThemes.length > 0) {
      const themeSelect = document.createElement("select");
      themeSelect.className = "site-switcher";
      themeSelect.setAttribute("aria-label", "Assign theme");
      const noOpt = document.createElement("option");
      noOpt.value = "";
      noOpt.textContent = "No Theme";
      themeSelect.appendChild(noOpt);
      for (const t of allThemes) {
        const opt = document.createElement("option");
        opt.value = t.id;
        opt.textContent = `${t.displayName} (${t.domain})`;
        if (site.themeId === t.id) opt.selected = true;
        themeSelect.appendChild(opt);
      }
      themeSelect.addEventListener("change", async () => {
        themeSelect.disabled = true;
        await sendRuntimeMessage({
          type: "CHAMELEON_THEME_ASSIGN_SITE",
          siteKey: site.origin,
          themeId: themeSelect.value || null
        });
        await renderWebsitesView();
      });
      badges.appendChild(themeSelect);
    }

    const actions = document.createElement("div");
    actions.className = "website-row-actions";
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn btn-sm";
    openBtn.textContent = "Open";
    openBtn.addEventListener("click", () => openWebsiteFromList(site, openBtn));

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "btn btn-sm btn-delete-site";
    deleteBtn.textContent = "Delete";
    deleteBtn.title = "Delete this website's saved settings. Media is kept.";
    deleteBtn.addEventListener("click", () => {
      // Inline confirmation instead of a blocking dialog.
      const confirmText = document.createElement("span");
      confirmText.className = "website-confirm-text";
      confirmText.textContent = "Delete settings?";
      const yes = document.createElement("button");
      yes.type = "button";
      yes.className = "btn btn-sm btn-delete-site";
      yes.textContent = "Yes, delete";
      const no = document.createElement("button");
      no.type = "button";
      no.className = "btn btn-sm";
      no.textContent = "Cancel";
      no.addEventListener("click", () => actions.replaceChildren(openBtn, deleteBtn));
      yes.addEventListener("click", async () => {
        yes.disabled = true;
        const result = await sendRuntimeMessage({ type: "CHAMELEON_DELETE_SITE_CONFIG", origin: site.origin });
        if (!result?.ok) {
          yes.disabled = false;
          showAlert(result?.error || "Could not delete this website's settings.", true);
          return;
        }
        if (normalizeOrigin(targetSiteKey) === site.origin) {
          cancelPendingAutoSave();
          siteEpoch++;
          savedSiteConfig = { siteKey: site.origin, hostname: site.hostname, matchScope: "origin", enabled: true, revision: 0, components: {} };
          workingSiteConfig = deepClone(savedSiteConfig);
          undoStack.length = 0;
          redoStack.length = 0;
          selectedCompId = "root_page";
          renderAllPanels();
        }
        await renderWebsitesView();
      });
      actions.replaceChildren(confirmText, yes, no);
    });
    actions.append(openBtn, deleteBtn);

    li.append(icon, main, badges, actions);
    return li;
  }

  function normalizeOrigin(value) {
    try { return new URL(String(value)).origin.toLowerCase(); } catch (_) { return String(value || "").toLowerCase(); }
  }

  async function confirmLeaveCurrentSite() {
    if (!hasUnsavedPreviewChanges()) return true;
    if (document.hidden) return true;
    return window.confirm("You have unsaved changes for this website. Switch anyway and discard them?");
  }

  async function openWebsiteFromList(site, button) {
    if (button) button.disabled = true;
    try {
      let tabId = site.openTabIds[0];
      if (!tabId) {
        let parsedSiteUrl = null;
        try {
          parsedSiteUrl = new URL(String(site.origin || ""));
        } catch (_) {}
        if (!parsedSiteUrl || (parsedSiteUrl.protocol !== "http:" && parsedSiteUrl.protocol !== "https:")) {
          showAlert("Refusing to open unsafe or unsupported website URL.", true);
          return;
        }
        const created = await new Promise((resolve) => chrome.tabs.create({ url: parsedSiteUrl.origin, active: false }, (tab) => resolve(tab || null)));
        if (!created || !Number.isInteger(created.id)) { showAlert("Could not open that website.", true); return; }
        tabId = created.id;
        await waitForTabComplete(tabId);
      }
      await retargetStudio({ tabId, siteKey: site.origin, view: "editor", startPicker: false });
    } finally {
      if (button) button.disabled = false;
    }
  }

  function waitForTabComplete(tabId, timeoutMs = 20000) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { chrome.tabs.onUpdated.removeListener(listener); } catch (_) {}
        resolve();
      };
      const listener = (id, info) => { if (id === tabId && info.status === "complete") finish(); };
      const timer = setTimeout(finish, timeoutMs);
      chrome.tabs.onUpdated.addListener(listener);
      chrome.tabs.get(tabId, (tab) => { if (tab && tab.status === "complete") finish(); });
    });
  }

  // Re-point this single Studio at another website tab without opening a new Studio.
  async function retargetStudio({ tabId, siteKey, view, startPicker }) {
    const seq = ++retargetSeq;
    const nextKey = siteKey ? normalizeOrigin(siteKey) : targetSiteKey;
    const changingSite = nextKey !== normalizeOrigin(targetSiteKey) || (Number.isInteger(tabId) && tabId !== targetTabId);
    if (changingSite) {
      cancelPendingAutoSave();
      if (studioAutoSaveEnabled && (hasUnsavedPreviewChanges() || activeSavePromise)) {
        await flushPendingAutoSaveForCurrentSite();
        if (seq !== retargetSeq) return false;
      }
      if (!(await confirmLeaveCurrentSite())) return false;
      if (seq !== retargetSeq) return false;

      siteEpoch++;
      resetStudioSnapshotState();
      if (currentView === "preview") {
        stopPreviewRotation();
        ++framingPreviewRevision;
        releaseFramingPreviewUrl();
        clearPreviewSnapshot();
        previewSelectedMediaId = null;
      }
      targetTabId = Number.isInteger(tabId) ? tabId : targetTabId;
      targetSiteKey = nextKey;
      targetHostname = ChameleonStorageService.deriveSiteIdentity(targetSiteKey).hostname;
      undoStack.length = 0;
      redoStack.length = 0;
      selectedCompId = "root_page";
      const overview = await sendRuntimeMessage({ type: "CHAMELEON_GET_OVERVIEW", siteKey: targetSiteKey, hostname: targetHostname });
      if (seq !== retargetSeq) return false;
      if (overview && overview.ok) {
        const foundConfig = overview.exactSiteConfig || overview.hostnameConfig;
        if (foundConfig) {
          savedSiteConfig = deepClone(foundConfig);
          workingSiteConfig = deepClone(foundConfig);
        } else {
          savedSiteConfig = { siteKey: targetSiteKey, hostname: targetHostname, matchScope: "origin", enabled: true, revision: 0, components: {} };
          workingSiteConfig = deepClone(savedSiteConfig);
        }
      }
      await syncWithTargetTab();
      if (seq !== retargetSeq) return false;
      pendingConflictRemoteConfig = null;
      try {
        const u = new URL(window.location.href);
        if (targetTabId) u.searchParams.set("tabId", String(targetTabId));
        else u.searchParams.delete("tabId");
        if (targetSiteKey) u.searchParams.set("siteKey", targetSiteKey);
        u.searchParams.set("view", view || "editor");
        u.searchParams.delete("startPicker");
        window.history.replaceState(null, "", u.href);
      } catch (_) {}
    }
    const wasPreview = currentView === "preview";
    switchStudioView(view || "editor");
    renderAllPanels();
    if (changingSite) window.ChameleonDom3dView?.onSiteRetargeted();
    if (changingSite && currentView === "preview" && wasPreview) capturePreviewSnapshot();
    refreshSiteSwitcher().catch(() => {});
    if (startPicker) {
      // The Studio is usually in the background here; keep the website in front.
      await startLivePickerFromStudio({ focusTarget: false });
    }
    return true;
  }

  async function refreshSiteSwitcher() {
    const select = document.getElementById("siteSwitcher");
    if (!select) return;
    const res = await sendRuntimeMessage({ type: "CHAMELEON_LIST_OPEN_SITES" });
    const sites = res && res.ok && Array.isArray(res.sites) ? res.sites.filter((s) => s.allowed) : [];
    select.replaceChildren();
    if (sites.length < 2) { select.hidden = true; return; }
    for (const site of sites) {
      const opt = document.createElement("option");
      opt.value = String(site.tabId);
      opt.dataset.origin = site.origin;
      opt.textContent = `${site.hostname}${site.title ? ` — ${site.title.slice(0, 40)}` : ""}`;
      if (site.tabId === targetTabId) opt.selected = true;
      select.appendChild(opt);
    }
    select.hidden = false;
  }

  function syncSettingsControls() {
    applyStudioTheme(studioThemeMode);
    const globalEnabled = document.getElementById("setGlobalEnabled");
    if (globalEnabled) globalEnabled.checked = globalSettings.extensionEnabled !== false;
    document.getElementById("chkConvertToWebP").checked = Boolean(globalSettings.autoConvertWebP);
    document.getElementById("chkPreserveOriginal").checked = globalSettings.preserveOriginalOnConvert !== false;
    document.getElementById("setEcoMode").checked = globalSettings.ecoMode !== false;
    document.getElementById("setMaxVideos").value = String(globalSettings.maxConcurrentVideos || 2);
    document.getElementById("setMaxDimension").value = String(globalSettings.maxImageDimension || 2560);
    const maxMB = Math.round((Number(globalSettings.maxMediaSizeBytes) || 50 * 1024 * 1024) / (1024 * 1024));
    const maxMbSelect = document.getElementById("setMaxMediaSizeMB");
    if (maxMbSelect) maxMbSelect.value = String([15, 50, 100, 200].includes(maxMB) ? maxMB : 50);
    syncGlobalVideoPauseButton();
  }

  function syncGlobalVideoPauseButton() {
    const button = document.getElementById("btnPauseBackgroundVideos");
    if (!button) return;
    const paused = globalSettings.pauseAllBackgroundVideos === true;
    button.textContent = paused ? "Resume videos" : "Pause videos";
    button.setAttribute("aria-pressed", String(paused));
    button.title = paused ? "Resume ChameleonBG background videos in authorized tabs" : "Pause all ChameleonBG background videos in open authorized tabs";
  }

  async function startLivePickerFromStudio(options = {}) {
    const focusTarget = options.focusTarget !== false;
    const button = document.getElementById("btnTriggerLivePicker");
    const originalLabel = button ? button.textContent : "Select on site";
    if (!targetTabId) {
      showAlert("No website tab is connected. Open ChameleonBG from the website's toolbar popup and launch the editor again.", true);
      return false;
    }
    if (button) {
      button.disabled = true;
      button.textContent = "Starting selector…";
    }
    try {
      const capability = await sendRuntimeMessage({
        type: "CHAMELEON_CHECK_TAB_CAPABILITY",
        tabId: targetTabId
      });
      if (!capability?.ok || !capability.supported) {
        showAlert(capability?.reason || capability?.error || "This page cannot be selected by ChameleonBG.", true);
        return false;
      }
      if (!capability.runtimeEnabled || !capability.pageAgentReady) {
        showAlert(capability.injectionError || "ChameleonBG is not active on this site. Re-enable site access in the toolbar popup, then try again.", true);
        return false;
      }
      const pickerResult = await sendTabMessage(targetTabId, { type: "CHAMELEON_START_LIVE_PICKER" });
      if (!pickerResult?.ok || pickerResult.pickerActive !== true) {
        showAlert(pickerResult?.error || "The page did not confirm that the selector started. Reload the website and try again.", true);
        return false;
      }
      if (focusTarget && chrome.tabs && chrome.tabs.update) {
        await chrome.tabs.update(targetTabId, { active: true });
      }
      return true;
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = originalLabel;
      }
    }
  }

  function bindDataLifecycleEvents() {
    document.getElementById("btnExportSettingsOnly")?.addEventListener("click", async () => {
      try {
        const res = await sendRuntimeMessage({ type: "CHAMELEON_EXPORT_BACKUP", includeBlobs: false });
        if (!res?.ok || !res.backup) throw new Error(res?.error || "Export failed.");
        const jsonText = JSON.stringify(res.backup, null, 2);
        const blob = new Blob([jsonText], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `chameleonbg-settings-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 5000);
        showAlert("Settings backup exported successfully.");
      } catch (err) {
        showAlert(`Could not export settings: ${err?.message || err}`, true);
      }
    });

    document.getElementById("btnExportFullBackup")?.addEventListener("click", async () => {
      try {
        showAlert("Preparing full backup with media... this may take a moment.");
        const res = await sendRuntimeMessage({ type: "CHAMELEON_EXPORT_BACKUP", includeBlobs: true });
        if (!res?.ok || !res.backup) throw new Error(res?.error || "Export failed.");
        const jsonText = JSON.stringify(res.backup, null, 2);
        const blob = new Blob([jsonText], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `chameleonbg-full-backup-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 5000);
        showAlert("Full backup with media exported successfully.");
      } catch (err) {
        showAlert(`Could not export full backup: ${err?.message || err}`, true);
      }
    });

    const fileInput = document.getElementById("fileInputBackup");
    const preflightBox = document.getElementById("importPreflightBox");
    const summaryText = document.getElementById("importPreflightSummary");

    fileInput?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const validation = ChameleonStorageService.validateBackupPayload(parsed);
        if (!validation.valid) {
          showAlert(validation.error, true);
          fileInput.value = "";
          return;
        }
        pendingImportPayload = parsed;
        summaryText.textContent = `Backup (${validation.type}, schema v${validation.version}): contains ${validation.siteConfigCount} website configs, ${validation.domainThemeCount} domain themes, and ${validation.mediaBlobCount} media items.`;
        preflightBox.hidden = false;
      } catch (err) {
        showAlert(`Invalid backup file: ${err?.message || err}`, true);
        fileInput.value = "";
      }
    });

    document.getElementById("btnCancelImport")?.addEventListener("click", () => {
      pendingImportPayload = null;
      if (fileInput) fileInput.value = "";
      if (preflightBox) preflightBox.hidden = true;
    });

    document.getElementById("btnConfirmImport")?.addEventListener("click", async () => {
      if (!pendingImportPayload) return;
      const mode = document.getElementById("importModeReplace")?.checked ? "replace" : "merge";
      try {
        const res = await sendRuntimeMessage({
          type: "CHAMELEON_IMPORT_BACKUP",
          backup: pendingImportPayload,
          mode
        });
        if (!res?.ok) throw new Error(res?.error || "Import failed.");
        cancelPendingAutoSave();
        siteEpoch++;
        pendingImportPayload = null;
        pendingConflictRemoteConfig = null;
        if (fileInput) fileInput.value = "";
        if (preflightBox) preflightBox.hidden = true;
        undoStack.length = 0;
        redoStack.length = 0;

        const overview = await sendRuntimeMessage({
          type: "CHAMELEON_GET_OVERVIEW",
          siteKey: targetSiteKey,
          hostname: targetHostname
        });
        if (overview && overview.ok) {
          globalSettings = { ...globalSettings, ...(overview.globalSettings || {}) };
          const foundConfig = overview.exactSiteConfig || overview.hostnameConfig;
          if (foundConfig) {
            savedSiteConfig = deepClone(foundConfig);
            workingSiteConfig = deepClone(foundConfig);
          } else {
            savedSiteConfig = { siteKey: targetSiteKey, hostname: targetHostname, matchScope: "origin", enabled: true, revision: 0, components: {} };
            workingSiteConfig = deepClone(savedSiteConfig);
          }
          if (overview.storageStats) storageStats = overview.storageStats;
          if (overview.mediaItems) {
            mediaItems = overview.mediaItems;
            allMediaItems = [...overview.mediaItems];
          }
        }
        if (typeof ChameleonStorageService !== "undefined") {
          try {
            allMediaItems = await ChameleonStorageService.listMediaMetadata({ includePresets: true });
            mediaItems = [...allMediaItems];
            storageStats = await ChameleonStorageService.getStorageUsageStats();
          } catch (_) {}
        }

        await syncWithTargetTab();
        syncSettingsControls();
        renderAllPanels();
        await renderWebsitesView();
        await renderMediaLibraryGrids();
        showAlert(`Backup successfully imported (${res.sitesImported} sites, ${res.themesImported} themes, ${res.blobsImported} media items).`);
      } catch (err) {
        showAlert(`Import failed: ${err?.message || err}`, true);
      }
    });

    document.getElementById("btnClearAllData")?.addEventListener("click", async () => {
      const confirm1 = window.confirm("Are you sure you want to permanently clear ALL ChameleonBG data, including website customizations, domain themes, and media?");
      if (!confirm1) return;
      const confirm2 = window.confirm("This CANNOT be undone. All your saved ChameleonBG settings and media will be erased. Proceed?");
      if (!confirm2) return;

      try {
        const res = await sendRuntimeMessage({ type: "CHAMELEON_CLEAR_ALL_DATA", confirmed: true });
        if (!res?.ok) throw new Error(res?.error || "Clear failed.");
        cancelPendingAutoSave();
        siteEpoch++;
        applyStudioTheme("dark");
        try { localStorage.removeItem(STUDIO_THEME_KEY); } catch (_) {}
        showAlert("All ChameleonBG data has been cleared.");
        savedSiteConfig = { siteKey: targetSiteKey, hostname: targetHostname, matchScope: "origin", enabled: true, revision: 0, components: {} };
        workingSiteConfig = deepClone(savedSiteConfig);
        undoStack.length = 0;
        redoStack.length = 0;
        pendingConflictRemoteConfig = null;
        if (typeof ChameleonStorageService !== "undefined") {
          try {
            allMediaItems = await ChameleonStorageService.listMediaMetadata({ includePresets: true });
            mediaItems = [...allMediaItems];
            storageStats = await ChameleonStorageService.getStorageUsageStats();
          } catch (_) {}
        }
        await renderWebsitesView();
        await renderMediaLibraryGrids();
        renderAllPanels();
      } catch (err) {
        showAlert(`Could not clear data: ${err?.message || err}`, true);
      }
    });

    document.getElementById("btnNewDomainTheme")?.addEventListener("click", () => openThemeModal());
    document.getElementById("btnCloseThemeModal")?.addEventListener("click", closeThemeModal);
    document.getElementById("btnCancelThemeModal")?.addEventListener("click", closeThemeModal);
    document.getElementById("themeModalForm")?.addEventListener("submit", handleThemeModalSubmit);
    const themeOverlay = document.getElementById("themeModalOverlay");
    if (themeOverlay) {
      themeOverlay.addEventListener("click", (e) => {
        if (e.target === themeOverlay) closeThemeModal();
      });
      themeOverlay.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          closeThemeModal();
          return;
        }
        if (e.key === "Tab") {
          const focusables = Array.from(themeOverlay.querySelectorAll('button:not([disabled]), input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
            .filter((el) => el.offsetParent !== null);
          if (focusables.length === 0) return;
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      });
    }

    document.getElementById("themeSliderOpacity")?.addEventListener("input", (e) => {
      const el = document.getElementById("themeOpacityValue");
      if (el) el.textContent = `${e.target.value}%`;
    });
    document.getElementById("themeSliderBlur")?.addEventListener("input", (e) => {
      const el = document.getElementById("themeBlurValue");
      if (el) el.textContent = `${e.target.value}px`;
    });
    document.getElementById("themeSliderVolume")?.addEventListener("input", (e) => {
      const el = document.getElementById("themeVolumeValue");
      if (el) el.textContent = `${e.target.value}%`;
    });
  }

  function bindAllEvents() {
    applyStudioTheme(studioThemeMode);
    document.getElementById("btnStudioThemeToggle")?.addEventListener("click", () => applyStudioTheme(studioThemeMode === "dark" ? "light" : "dark"));
    document.getElementById("btnHeaderSupport")?.addEventListener("click", () => {
      switchStudioView("settings");
      requestAnimationFrame(() => {
        setActiveSettingsNav("settings-support");
        document.getElementById("settingsSupportCard")?.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    });

    const SUPPORT_PLATFORM_LINKS = Object.freeze({
      patreon: Object.freeze({
        name: "Patreon",
        possessive: "Patreon's",
        url: "https://www.patreon.com/cw/Stella_Labs"
      }),
      kofi: Object.freeze({
        name: "Ko-fi",
        possessive: "Ko-fi's",
        url: "https://ko-fi.com/stellalabs"
      })
    });
    let pendingSupportPlatformKey = null;
    const supportConsentDialog = document.getElementById("supportConsentDialog");
    const openSupportConsentDialog = (platformKey) => {
      const target = SUPPORT_PLATFORM_LINKS[platformKey];
      if (!target || !supportConsentDialog || typeof supportConsentDialog.showModal !== "function") return;
      pendingSupportPlatformKey = platformKey;
      const headingEl = document.getElementById("supportConsentHeading");
      const nameEl = document.getElementById("supportConsentPlatformName");
      const inlineEl = document.getElementById("supportConsentPlatformInline");
      const tosEl = document.getElementById("supportConsentPlatformTos");
      const urlEl = document.getElementById("supportConsentDestinationUrl");
      if (headingEl) headingEl.textContent = `Leaving ChameleonBG for ${target.name}`;
      if (nameEl) nameEl.textContent = target.name;
      if (inlineEl) inlineEl.textContent = target.name;
      if (tosEl) tosEl.textContent = target.possessive;
      if (urlEl) urlEl.textContent = target.url;
      supportConsentDialog.returnValue = "";
      if (!supportConsentDialog.open) {
        supportConsentDialog.showModal();
      }
    };
    document.getElementById("btnSupportPatreon")?.addEventListener("click", () => openSupportConsentDialog("patreon"));
    document.getElementById("btnSupportMe")?.addEventListener("click", () => openSupportConsentDialog("kofi"));
    supportConsentDialog?.addEventListener("close", () => {
      const choice = supportConsentDialog.returnValue;
      supportConsentDialog.returnValue = "";
      const target = pendingSupportPlatformKey ? SUPPORT_PLATFORM_LINKS[pendingSupportPlatformKey] : null;
      pendingSupportPlatformKey = null;
      if (choice === "accept" && target) {
        window.open(target.url, "_blank", "noopener,noreferrer");
      }
    });
    document.getElementById("setStudioThemeMode")?.addEventListener("change", (event) => applyStudioTheme(event.target.value));
    for (const [id, view] of [["editorTabAreas", "areas"], ["editorTabAppearance", "appearance"]]) {
      const tab = document.getElementById(id);
      tab?.addEventListener("click", () => setEditorSidebarView(view));
      tab?.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        setEditorSidebarView(view === "areas" ? "appearance" : "areas", true);
      });
    }
    setEditorSidebarView(editorSideView);
    document.getElementById("btnCloseMediaPreview")?.addEventListener("click", () => switchStudioView("editor"));
    document.getElementById("btnChoosePreviewBackground")?.addEventListener("click", () => {
      switchStudioView("editor");
      openEditorMediaPicker();
    });
    document.getElementById("btnRefreshPreviewSnapshot")?.addEventListener("click", () => capturePreviewSnapshot({ forceRefresh: true }));
    document.getElementById("previewLayerSelect")?.addEventListener("change", (event) => {
      selectedGroupId = event.target.value || null;
      previewSelectedMediaId = null;
      renderMediaFramingPreview();
      renderRightInspectorPanel();
    });
    document.getElementById("previewMediaSelect")?.addEventListener("change", (event) => {
      previewSelectedMediaId = event.target.value || null;
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (comp && previewSelectedMediaId) {
        const cfg = ensureComponentInWorkingConfig(comp);
        const activeGrp = getActiveGroupFromConfig(cfg, false);
        if (activeGrp && activeGrp.activeMediaId !== previewSelectedMediaId) {
          pushUndoState();
          activeGrp.activeMediaId = previewSelectedMediaId;
          syncPrimaryGroupToComponentTopLevel(cfg);
          pushLivePreviewToTab(false);
          renderRightInspectorPanel();
          renderCenterLayoutMap();
        }
      }
      renderMediaFramingPreview();
    });
    document.getElementById("previewModeSelect")?.addEventListener("change", renderMediaFramingPreview);
    document.getElementById("previewOverlayModeSelect")?.addEventListener("change", applyPreviewOverlayAppearance);
    document.getElementById("chkPreviewShowGuides")?.addEventListener("change", renderPreviewRegionGuides);
    for (const [id, property] of [
      ["sliderMediaZoom", "mediaZoom"],
      ["sliderMediaPositionX", "mediaPositionX"],
      ["sliderMediaPositionY", "mediaPositionY"],
      ["sliderMediaRotation", "rotationDeg"],
      ["sliderPreviewOpacity", "opacity"]
    ]) {
      const slider = document.getElementById(id);
      if (!slider) continue;
      slider.addEventListener("pointerdown", () => pushUndoState());
      slider.addEventListener("keydown", (event) => {
        if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) pushUndoState();
      });
      slider.addEventListener("input", () => {
        const comp = detectedComponents.find((item) => item.id === selectedCompId) || detectedComponents[0];
        if (!comp) return;
        const cfg = ensureComponentInWorkingConfig(comp);
        const activeGrp = getActiveGroupFromConfig(cfg, true);
        const nextVal = Number(slider.value);
        activeGrp[property] = nextVal;
        syncPrimaryGroupToComponentTopLevel(cfg);
        updateMediaFramingVisual();
        pushLivePreviewToTab(false);
      });
    }
    document.getElementById("btnPreviewMediaPrev")?.addEventListener("click", () => cycleActiveLayerPlaylist(-1));
    document.getElementById("btnPreviewMediaNext")?.addEventListener("click", () => cycleActiveLayerPlaylist(1));

    document.getElementById("btnResetPreviewFraming")?.addEventListener("click", () => {
      const comp = detectedComponents.find((item) => item.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      const cfg = workingSiteConfig.components?.[comp.id];
      const activeGrp = cfg ? getActiveGroupFromConfig(cfg, false) : null;
      if (!activeGrp) return;
      pushUndoState();
      const isSticker = getGroupRole(activeGrp) === "sticker";
      activeGrp.mediaZoom = isSticker ? 35 : 100;
      activeGrp.mediaPositionX = 50;
      activeGrp.mediaPositionY = 50;
      activeGrp.rotationDeg = 0;
      activeGrp.stickyPosition = true;
      syncPrimaryGroupToComponentTopLevel(cfg);
      updateMediaFramingVisual();
      renderMediaFramingPreview();
      renderRightInspectorPanel();
      pushLivePreviewToTab(false);
      showAlert("Framing reset to default (use ← Back anytime to undo).", false);
    });

    document.getElementById("chkPreviewStickyPosition")?.addEventListener("change", (event) => {
      const comp = detectedComponents.find((item) => item.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const cfg = ensureComponentInWorkingConfig(comp);
      const activeGrp = getActiveGroupFromConfig(cfg, true);
      activeGrp.stickyPosition = Boolean(event.target.checked);
      syncPrimaryGroupToComponentTopLevel(cfg);
      updateMediaFramingVisual();
      pushLivePreviewToTab(false);
    });

    const previewSnapshotImg = document.getElementById("previewSnapshotImage");
    if (previewSnapshotImg) previewSnapshotImg.draggable = false;
    const framingStage = document.getElementById("mediaFramingStage");
    if (framingStage) framingStage.addEventListener("dragstart", (event) => event.preventDefault());

    const previewTargetRegion = document.getElementById("previewTargetRegion");
    if (previewTargetRegion) {
      let dragState = null;
      previewTargetRegion.addEventListener("dragstart", (event) => event.preventDefault());
      previewTargetRegion.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || !previewTargetRegion.classList.contains("is-draggable")) return;
        event.preventDefault();
        const hitLayer = event.target?.closest?.(".preview-layer-item[data-comp-id][data-group-id]");
        if (!hitLayer) return;
        const hitCompId = hitLayer.dataset.compId;
        const hitGroupId = hitLayer.dataset.groupId;
        let switched = false;
        if (hitCompId && hitCompId !== selectedCompId) {
          selectedCompId = hitCompId;
          selectedGroupId = hitGroupId || null;
          previewSelectedMediaId = null;
          switched = true;
        } else if (hitGroupId && hitGroupId !== selectedGroupId) {
          selectedGroupId = hitGroupId;
          previewSelectedMediaId = null;
          switched = true;
        }
        if (switched) {
          const areaComp = detectedComponents.find((item) => item.id === selectedCompId) || detectedComponents[0];
          const areaNameEl = document.getElementById("mediaFramingAreaName");
          if (areaNameEl) areaNameEl.textContent = areaComp?.label || "Selected area";
          syncPreviewLayerSelector(
            ChameleonStorageService.getComponentGroups(workingSiteConfig.components?.[selectedCompId] || {})
              .filter((g) => g && g.enabled !== false && (g.activeMediaId || (Array.isArray(g.playlist) && g.playlist.length > 0)))
          );
          updatePreviewMediaChoices();
          setMediaFramingControlsEnabled(true);
          updateMediaFramingVisual();
          renderPreviewRegionGuides();
          renderLeftAreasPanel();
          renderCenterLayoutMap();
          renderRightInspectorPanel();
        }
        const areaBoxEl = hitLayer.closest(".preview-area-layer") || previewTargetRegion;
        const rect = areaBoxEl.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) return;
        const comp = detectedComponents.find((item) => item.id === selectedCompId) || detectedComponents[0];
        if (!comp) return;
        pushUndoState();
        const cfg = ensureComponentInWorkingConfig(comp);
        const activeGrp = getActiveGroupFromConfig(cfg, true);
        dragState = {
          pointerId: event.pointerId,
          startClientX: event.clientX,
          startClientY: event.clientY,
          startX: Number(activeGrp.mediaPositionX ?? 50),
          startY: Number(activeGrp.mediaPositionY ?? 50),
          width: rect.width,
          height: rect.height
        };
        try { previewTargetRegion.setPointerCapture(event.pointerId); } catch (_) {}
      });
      previewTargetRegion.addEventListener("pointermove", (event) => {
        if (!dragState || event.pointerId !== dragState.pointerId) return;
        const comp = detectedComponents.find((item) => item.id === selectedCompId) || detectedComponents[0];
        if (!comp) return;
        const dxPct = ((event.clientX - dragState.startClientX) / dragState.width) * 100;
        const dyPct = ((event.clientY - dragState.startClientY) / dragState.height) * 100;
        const cfg = ensureComponentInWorkingConfig(comp);
        const activeGrp = getActiveGroupFromConfig(cfg, true);
        activeGrp.mediaPositionX = Math.round(Math.max(0, Math.min(100, dragState.startX + dxPct)));
        activeGrp.mediaPositionY = Math.round(Math.max(0, Math.min(100, dragState.startY + dyPct)));
        syncPrimaryGroupToComponentTopLevel(cfg);
        updateMediaFramingVisual();
        pushLivePreviewToTab(false);
      });
      const stopDrag = (event) => {
        if (!dragState || event.pointerId !== dragState.pointerId) return;
        dragState = null;
        try { previewTargetRegion.releasePointerCapture(event.pointerId); } catch (_) {}
        renderRightInspectorPanel();
      };
      previewTargetRegion.addEventListener("pointerup", stopDrag);
      previewTargetRegion.addEventListener("pointercancel", stopDrag);
    }
    bindDataLifecycleEvents();
    document.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchStudioView(btn.dataset.view);
      });
    });

    setupSettingsNavigation();
    document.getElementById("btnAddMediaGroup")?.addEventListener("click", () => openLayerPickerForRole("sticker"));
    document.getElementById("btnEditActiveLayerMedia")?.addEventListener("click", () => openEditorMediaPicker());
    document.getElementById("btnPlaylistPrev")?.addEventListener("click", () => cycleActiveLayerPlaylist(-1));
    document.getElementById("btnPlaylistNext")?.addEventListener("click", () => cycleActiveLayerPlaylist(1));
    document.getElementById("btnClearPickerSelection")?.addEventListener("click", () => {
      pickerSelectedMediaIds.clear();
      syncPickerSelectionUI();
    });
    document.getElementById("btnMapViewOutline")?.addEventListener("click", () => setCenterMapViewMode("outline"));
    document.getElementById("btnMapViewList")?.addEventListener("click", () => setCenterMapViewMode("list"));

    syncLibraryPrefsBannerVisibility();
    document.getElementById("btnDismissLibraryPrefsNote")?.addEventListener("click", () => {
      libraryPrefsBannerDismissedForVisit = true;
      syncLibraryPrefsBannerVisibility();
    });
    document.getElementById("btnDontShowLibraryPrefsNote")?.addEventListener("click", () => {
      libraryPrefsBannerDismissedForVisit = true;
      try { localStorage.setItem(LIBRARY_PREFS_NOTE_HIDDEN_KEY, "1"); } catch (_) {}
      syncLibraryPrefsBannerVisibility();
    });
    document.getElementById("btnToggleLibraryPrefsNote")?.addEventListener("click", () => {
      const banner = document.getElementById("libraryPreferencesBanner");
      const isHiddenNow = Boolean(banner?.hidden);
      if (isHiddenNow) {
        libraryPrefsBannerDismissedForVisit = false;
        try { localStorage.removeItem(LIBRARY_PREFS_NOTE_HIDDEN_KEY); } catch (_) {}
      } else {
        libraryPrefsBannerDismissedForVisit = true;
      }
      syncLibraryPrefsBannerVisibility();
    });

    document.getElementById("btnOpenMediaSettingsFromNote")?.addEventListener("click", () => {
      switchStudioView("settings");
      requestAnimationFrame(() => {
        setActiveSettingsNav("settings-media-storage");
        document.getElementById("settings-media-storage")?.scrollIntoView({ block: "start", behavior: "smooth" });
      });
    });
    document.getElementById("btnConvertLayerRole")?.addEventListener("click", async () => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      const cfg = ensureComponentInWorkingConfig(comp);
      const groups = ensureGroupsOnConfig(cfg);
      const activeGrp = getActiveGroupFromConfig(cfg, false);
      if (!activeGrp) return;
      const currentlySticker = getGroupRole(activeGrp) === "sticker";
      if (currentlySticker && groups.some((g) => g.id !== activeGrp.id && getGroupRole(g) === "background")) {
        showAlert("This area already has a background. Edit or remove the existing background first.", true);
        return;
      }
      pushUndoState();
      if (currentlySticker) {
        activeGrp.layerRole = "background";
        activeGrp.mediaZoom = Math.max(100, Number(activeGrp.mediaZoom || 100));
        activeGrp.stickyPosition = true;
        if (!activeGrp.name || /^Sticker \d+$/i.test(activeGrp.name)) activeGrp.name = "Background";
        if (activeGrp.opacity === 100) activeGrp.opacity = 85;
      } else {
        activeGrp.layerRole = "sticker";
        activeGrp.mediaZoom = Math.min(45, Number(activeGrp.mediaZoom || 100));
        activeGrp.stickyPosition = false;
        const stNum = groups.filter((g) => g.id !== activeGrp.id && getGroupRole(g) === "sticker").length + 1;
        if (!activeGrp.name || activeGrp.name === "Background") activeGrp.name = `Sticker ${stNum}`;
        if (activeGrp.opacity === 85) activeGrp.opacity = 100;
      }
      normalizeGroupStackOrder(groups);
      syncPrimaryGroupToComponentTopLevel(cfg);
      await pushLivePreviewToTab(false);
      renderAllPanels();
    });

    document.getElementById("btnOpenEditorMediaPicker")?.addEventListener("click", () => openLayerPickerForRole("background"));
    document.getElementById("btnOpenSelectedAreaPreview")?.addEventListener("click", () => switchStudioView("preview"));
    document.getElementById("btnOpenFullMediaLibrary")?.addEventListener("click", () => switchStudioView("library"));
    document.getElementById("btnCreateThemeFromEmpty")?.addEventListener("click", () => openThemeModal());
    document.getElementById("btnLearnSiteAccessFromEmpty")?.addEventListener("click", () => {
      switchStudioView("settings");
      document.querySelector('[data-settings-target="settings-site-access"]')?.click();
    });
    document.getElementById("btnCloseEditorMediaPicker")?.addEventListener("click", closeEditorMediaPicker);
    document.getElementById("btnCancelEditorMediaPicker")?.addEventListener("click", closeEditorMediaPicker);
    document.getElementById("btnConfirmEditorMediaPicker")?.addEventListener("click", () => commitEditorMediaPickerSelection().catch((err) => showAlert(`Could not assign the selected media: ${err?.message || err}`, true)));
    document.getElementById("pickerAssignmentMode")?.addEventListener("change", (event) => changePickerAssignmentMode(event.target.value));
    const pickerDialog = document.getElementById("editorMediaPickerDialog");
    if (pickerDialog) {
      pickerDialog.addEventListener("close", () => {
        pickerSelectedMediaIds.clear();
        pickerContextRole = null;
        prePickerWorkingSnapshot = null;
        pruneEmptyGroupsOnSelectedArea();
        renderAllPanels();
      });
      pickerDialog.addEventListener("click", (event) => {
        if (event.target === pickerDialog) closeEditorMediaPicker();
      });
      pickerDialog.addEventListener("keydown", (event) => {
        if (event.target.closest("button")) return;
        if ((event.key === "Enter" || event.key === " ") && event.target.closest(".media-item-card")) {
          event.preventDefault();
          const card = event.target.closest(".media-item-card");
          if (card?.dataset.mediaId) togglePickerMediaSelection(card.dataset.mediaId);
        }
      });
      pickerDialog.addEventListener("cancel", () => {
        pickerSelectedMediaIds.clear();
      });
    }

    document.getElementById("btnDismissAlert").addEventListener("click", () => {
      document.getElementById("globalAlertBanner").hidden = true;
    });

    document.getElementById("btnForceOverwriteConflict").addEventListener("click", async () => {
      await saveWorkingConfig(true);
    });

    document.getElementById("btnReloadConflictState").addEventListener("click", () => {
      cancelPendingAutoSave();
      siteEpoch++;
      if (pendingConflictRemoteConfig) {
        savedSiteConfig = deepClone(pendingConflictRemoteConfig);
        workingSiteConfig = deepClone(pendingConflictRemoteConfig);
        pendingConflictRemoteConfig = null;
      }
      undoStack.length = 0;
      redoStack.length = 0;
      document.getElementById("globalAlertBanner").hidden = true;
      renderAllPanels();
    });

    const debounce = (fn, delayMs = 200) => {
      let timer = null;
      return (...args) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          fn(...args);
        }, delayMs);
      };
    };

    const debouncedAreaSearch = debounce(renderLeftAreasPanel, 180);
    const debouncedMediaSearch = debounce(renderMediaLibraryGrids, 200);

    document.getElementById("areaSearchInput").addEventListener("input", debouncedAreaSearch);
    ["mediaSearchInput", "mediaTypeFilter", "mediaSortSelect", "librarySearchInput", "libraryMediaTypeFilter", "libraryMediaSortSelect"]
      .forEach((id) => {
        const el = document.getElementById(id);
        if (!el) return;
        if (el.tagName === "INPUT") {
          el.addEventListener("input", debouncedMediaSearch);
        } else {
          el.addEventListener("change", renderMediaLibraryGrids);
        }
      });

    document.getElementById("btnRefreshDomScan").addEventListener("click", async () => {
      const button = document.getElementById("btnRefreshDomScan");
      const feedback = document.getElementById("scanFeedback");
      const previousIds = new Set(detectedComponents.map((comp) => comp.id));
      button.disabled = true;
      button.textContent = "Scanning…";
      feedback.hidden = false;
      feedback.textContent = "Checking page areas…";
      try {
        await syncWithTargetTab();
        if (!detectedComponents.some((comp) => comp.id === selectedCompId)) {
          selectedCompId = detectedComponents.find((comp) => comp.id === "root_page")?.id || detectedComponents[0]?.id || "root_page";
        }
        renderAllPanels();
        const currentIds = new Set(detectedComponents.map((comp) => comp.id));
        const added = [...currentIds].filter((id) => !previousIds.has(id)).length;
        const removed = [...previousIds].filter((id) => !currentIds.has(id)).length;
        feedback.textContent = !targetTabId
          ? `${detectedComponents.length} sample areas shown · connect a website for a live scan`
          : document.getElementById("mapStateNotice").hidden
            ? `${added || removed ? `Scan complete · ${added} new, ${removed} removed` : "No area changes"} · ${detectedComponents.length} total`
            : "Scan needs attention · see the notice below";
      } catch (err) {
        feedback.textContent = `Scan failed · ${err?.message || "try again"}`;
      } finally {
        button.disabled = false;
        button.textContent = "Rescan";
        clearTimeout(button._feedbackTimer);
        button._feedbackTimer = setTimeout(() => { feedback.hidden = true; }, 4500);
      }
    });

    document.getElementById("btnTriggerLivePicker").addEventListener("click", async () => {
      try {
        await startLivePickerFromStudio();
      } catch (err) {
        if (studioTabId && chrome.tabs?.update) {
          try { await chrome.tabs.update(studioTabId, { active: true }); } catch (_) {}
        }
        showAlert(`Could not start the live selector: ${err?.message || err}`, true);
      }
    });

    const handleMediaInputChange = async (e) => {
      const files = Array.from(e.target.files || []);
      if (files.length) await handleFilesImport(files);
      e.target.value = "";
    };
    ["studioFileInput", "libraryFileInput"].forEach((id) => {
      const fileInput = document.getElementById(id);
      if (fileInput) fileInput.addEventListener("change", handleMediaInputChange);
    });

    document.getElementById("btnStudioUndo").addEventListener("click", async () => {
      if (undoStack.length === 0) return;
      redoStack.push(deepClone(workingSiteConfig));
      if (redoStack.length > MAX_HISTORY_STEPS) redoStack.shift();
      workingSiteConfig = undoStack.pop();
      await pushLivePreviewToTab(false);
      renderAllPanels();
    });

    document.getElementById("btnStudioRedo")?.addEventListener("click", async () => {
      if (redoStack.length === 0) return;
      undoStack.push(deepClone(workingSiteConfig));
      if (undoStack.length > MAX_HISTORY_STEPS) undoStack.shift();
      workingSiteConfig = redoStack.pop();
      await pushLivePreviewToTab(false);
      renderAllPanels();
    });

    document.getElementById("chkStudioAutoSave")?.addEventListener("change", async (event) => {
      studioAutoSaveEnabled = Boolean(event.target.checked);
      updateTopbarDraftControls();
      if (studioAutoSaveEnabled && hasUnsavedPreviewChanges()) {
        await saveWorkingConfig(true, { silentAutoSave: true });
      }
    });

    document.getElementById("btnSaveSiteAsTheme")?.addEventListener("click", () => {
      openSaveCurrentSiteAsThemeModal();
    });

    document.getElementById("btnStudioDiscard").addEventListener("click", async () => {
      cancelPendingAutoSave();
      siteEpoch++;
      workingSiteConfig = deepClone(savedSiteConfig);
      undoStack.length = 0;
      redoStack.length = 0;
      if (targetTabId) {
        const res = await sendTabMessage(targetTabId, { type: "CHAMELEON_DISCARD_DRAFT_CONFIG" });
        if (res?.diagnostics) {
          latestDiagnostics = res.diagnostics;
        }
      }
      renderAllPanels();
    });

    document.getElementById("btnStudioSave").addEventListener("click", async () => {
      await saveWorkingConfig(false);
    });

    document.getElementById("siteSwitcher")?.addEventListener("change", async (event) => {
      const select = event.target;
      const option = select.selectedOptions && select.selectedOptions[0];
      if (!option) return;
      const ok = await retargetStudio({ tabId: Number(select.value), siteKey: option.dataset.origin, view: "editor", startPicker: false });
      if (ok === false) refreshSiteSwitcher().catch(() => {}); // user cancelled: restore selection
    });

    document.getElementById("btnPauseBackgroundVideos")?.addEventListener("click", async () => {
      const nextPaused = globalSettings.pauseAllBackgroundVideos !== true;
      globalSettings.pauseAllBackgroundVideos = nextPaused;
      syncGlobalVideoPauseButton();
      const result = await sendRuntimeMessage({ type: "CHAMELEON_SAVE_GLOBAL_SETTINGS", globalSettings });
      if (!result?.ok && !result?.globalSettings) {
        globalSettings.pauseAllBackgroundVideos = !nextPaused;
        syncGlobalVideoPauseButton();
        showAlert(result?.error || "Could not update video playback. Try again.", true);
        return;
      }
      globalSettings = { ...globalSettings, ...(result.globalSettings || {}) };
      syncGlobalVideoPauseButton();
      renderCenterLayoutMap(); // Keep per-component actions consistent with global pause state.
    });

    let studioSliderRaf = null;
    const scheduleSliderPreviewSync = () => {
      if (studioSliderRaf) return;
      studioSliderRaf = requestAnimationFrame(() => {
        studioSliderRaf = null;
        pushLivePreviewToTab(false);
        renderCenterLayoutMap();
        updateTopbarDraftControls();
      });
    };

    const videoVolumeSlider = document.getElementById("sliderVideoVolume");
    videoVolumeSlider?.addEventListener("pointerdown", () => pushUndoState());
    videoVolumeSlider?.addEventListener("keydown", (event) => {
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) pushUndoState();
    });
    videoVolumeSlider?.addEventListener("input", (event) => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      const value = Math.max(0, Math.min(100, Number(event.target.value) || 0));
      document.getElementById("valVideoVolume").textContent = `${value}%`;
      const cfg = ensureComponentInWorkingConfig(comp);
      const activeGrp = getActiveGroupFromConfig(cfg, true);
      activeGrp.videoVolume = value;
      syncPrimaryGroupToComponentTopLevel(cfg);
      scheduleSliderPreviewSync();
    });

    document.getElementById("btnResetSelectedArea").addEventListener("click", async () => {
      pushUndoState();
      if (workingSiteConfig.components && workingSiteConfig.components[selectedCompId]) {
        delete workingSiteConfig.components[selectedCompId];
      }
      selectedGroupId = null;
      previewSelectedMediaId = null;
      await pushLivePreviewToTab(false);
      renderAllPanels();
    });

    document.getElementById("btnResetEntireSite").addEventListener("click", async () => {
      const dialog = document.getElementById("resetWebsiteConfirmDialog");
      const hostEl = document.getElementById("resetWebsiteHostLabel");
      if (hostEl) hostEl.textContent = targetHostname || targetSiteKey || "this website";
      let confirmed = false;
      if (dialog && typeof dialog.showModal === "function") {
        dialog.returnValue = "cancel";
        confirmed = await new Promise((resolve) => {
          const onClose = () => {
            dialog.removeEventListener("close", onClose);
            resolve(dialog.returnValue === "confirm");
          };
          dialog.addEventListener("close", onClose);
          dialog.showModal();
        });
      }
      if (!confirmed) return;
      pushUndoState();
      workingSiteConfig = {
        ...workingSiteConfig,
        enabled: true,
        components: {}
      };
      selectedGroupId = null;
      previewSelectedMediaId = null;
      await pushLivePreviewToTab(false);
      renderAllPanels();
    });

    const sliderDefs = [
      ["sliderOpacity", "valOpacity", "opacity", "%", true],
      ["sliderBrightness", "valBrightness", "brightness", "%", true],
      ["sliderContrast", "valContrast", "contrast", "%", true],
      ["sliderSaturation", "valSaturation", "saturation", "%", true],
      ["sliderBlur", "valBlur", "blur", " px", true],
      ["sliderInspectorZoom", "valInspectorZoom", "mediaZoom", "%", true],
      ["sliderInspectorPosX", "valInspectorPosX", "mediaPositionX", "%", true],
      ["sliderInspectorPosY", "valInspectorPosY", "mediaPositionY", "%", true],
      ["sliderInspectorRotation", "valInspectorRotation", "rotationDeg", "°", true],
      ["sliderDimmer", "valDimmer", "tintOpacity", "%", false],
      ["sliderBackdropBlur", "valBackdropBlur", "backdropBlurPx", " px", false]
    ];

    for (const [id, valId, prop, unit, isGroupScoped] of sliderDefs) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.addEventListener("mousedown", () => pushUndoState());
      el.addEventListener("keydown", (e) => {
        if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
          pushUndoState();
        }
      });
      el.addEventListener("input", (e) => {
        const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
        if (!comp) return;
        const val = Number(e.target.value);
        const valNode = document.getElementById(valId);
        if (valNode) valNode.textContent = `${val}${unit}`;
        const cfg = ensureComponentInWorkingConfig(comp);
        if (isGroupScoped) {
          const activeGrp = getActiveGroupFromConfig(cfg, true);
          activeGrp[prop] = val;
          if (prop === "mediaZoom") {
            syncInspectorRoleVisibility(getGroupRole(activeGrp) === "sticker", true, false, ensureGroupsOnConfig(cfg).some((g) => getGroupRole(g) === "background"));
          }
          syncPrimaryGroupToComponentTopLevel(cfg);
        } else {
          cfg[prop] = val;
        }
        scheduleSliderPreviewSync();
      });
    }

    document.getElementById("chkMediaStickyPosition")?.addEventListener("change", (event) => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const cfg = ensureComponentInWorkingConfig(comp);
      const activeGrp = getActiveGroupFromConfig(cfg, true);
      activeGrp.stickyPosition = Boolean(event.target.checked);
      syncPrimaryGroupToComponentTopLevel(cfg);
      pushLivePreviewToTab(false);
      updateTopbarDraftControls();
    });

    const updateVideoLoopTrim = async () => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const startVal = Math.max(0, Number(document.getElementById("inputVideoLoopStartSec")?.value) || 0);
      const endVal = Math.max(0, Number(document.getElementById("inputVideoLoopEndSec")?.value) || 0);
      const cfg = ensureComponentInWorkingConfig(comp);
      const activeGrp = getActiveGroupFromConfig(cfg, true);
      activeGrp.videoLoopStartSec = Math.round(startVal * 10) / 10;
      activeGrp.videoLoopEndSec = endVal > startVal + 0.2 ? Math.round(endVal * 10) / 10 : 0;
      syncPrimaryGroupToComponentTopLevel(cfg);
      await pushLivePreviewToTab(false);
      renderRightInspectorPanel();
      updateTopbarDraftControls();
    };
    ["inputVideoLoopStartSec", "inputVideoLoopEndSec"].forEach((id) => {
      document.getElementById(id)?.addEventListener("change", updateVideoLoopTrim);
    });

    document.getElementById("selectTextContrastMode")?.addEventListener("change", (e) => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const cfg = ensureComponentInWorkingConfig(comp);
      cfg.textContrastMode = e.target.value || "none";
      pushLivePreviewToTab(false);
      updateTopbarDraftControls();
    });

    document.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
        if (!comp) return;
        pushUndoState();
        const cfg = ensureComponentInWorkingConfig(comp);
        const activeGrp = getActiveGroupFromConfig(cfg, true);
        activeGrp.fitMode = btn.dataset.fit;
        syncPrimaryGroupToComponentTopLevel(cfg);
        pushLivePreviewToTab(false);
        renderRightInspectorPanel();
      });
    });

    document.getElementById("selectRotationInterval").addEventListener("change", (e) => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const cfg = ensureComponentInWorkingConfig(comp);
      const activeGrp = getActiveGroupFromConfig(cfg, true);
      if (e.target.value === "custom") {
        const current = Number(activeGrp.rotationIntervalSec || 0);
        const initial = current > 0 ? current : 300;
        document.getElementById("rotationHours").value = String(Math.floor(initial / 3600));
        document.getElementById("rotationMinutes").value = String(Math.floor((initial % 3600) / 60));
        document.getElementById("rotationSeconds").value = String(initial % 60);
        document.getElementById("customRotationControls").hidden = false;
        activeGrp.rotationIntervalSec = initial;
        activeGrp.rotationMode = "custom";
      } else {
        activeGrp.rotationIntervalSec = Number(e.target.value);
        activeGrp.rotationMode = "preset";
        document.getElementById("customRotationControls").hidden = true;
      }
      syncPrimaryGroupToComponentTopLevel(cfg);
      pushLivePreviewToTab(false); renderCenterLayoutMap(); renderRightInspectorPanel(); updateTopbarDraftControls();
    });

    const updateCustomRotationInterval = async () => {
      if (document.getElementById("selectRotationInterval").value !== "custom") return;
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const hours = Math.max(0, Math.min(999, Number(document.getElementById("rotationHours").value) || 0));
      const minutes = Math.max(0, Math.min(59, Number(document.getElementById("rotationMinutes").value) || 0));
      const seconds = Math.max(0, Math.min(59, Number(document.getElementById("rotationSeconds").value) || 0));
      document.getElementById("rotationHours").value = String(hours);
      document.getElementById("rotationMinutes").value = String(minutes);
      document.getElementById("rotationSeconds").value = String(seconds);
      const cfg = ensureComponentInWorkingConfig(comp);
      const activeGrp = getActiveGroupFromConfig(cfg, true);
      activeGrp.rotationIntervalSec = hours * 3600 + minutes * 60 + seconds;
      activeGrp.rotationMode = "custom";
      syncPrimaryGroupToComponentTopLevel(cfg);
      await pushLivePreviewToTab(false); renderCenterLayoutMap(); updateTopbarDraftControls();
    };
    ["rotationHours", "rotationMinutes", "rotationSeconds"].forEach((id) => document.getElementById(id)?.addEventListener("change", updateCustomRotationInterval));

    document.getElementById("chkWaitForVideoEnd")?.addEventListener("change", async (event) => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const cfg = ensureComponentInWorkingConfig(comp);
      const activeGrp = getActiveGroupFromConfig(cfg, true);
      activeGrp.rotationWaitForVideoEnd = event.target.checked;
      syncPrimaryGroupToComponentTopLevel(cfg);
      await pushLivePreviewToTab(false); renderCenterLayoutMap(); renderRightInspectorPanel(); updateTopbarDraftControls();
    });

    document.getElementById("chkShufflePlaylist").addEventListener("change", (e) => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const cfg = ensureComponentInWorkingConfig(comp);
      const activeGrp = getActiveGroupFromConfig(cfg, true);
      activeGrp.shuffle = e.target.checked;
      syncPrimaryGroupToComponentTopLevel(cfg);
      pushLivePreviewToTab(false);
      updateTopbarDraftControls();
    });

    document.getElementById("selectSiteMatchScope").addEventListener("change", (e) => {
      pushUndoState();
      workingSiteConfig.matchScope = e.target.value || "origin";
      updateTopbarDraftControls();
      scheduleAutoSave();
    });

    document.getElementById("inputTintColor").addEventListener("input", (e) => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const cfg = ensureComponentInWorkingConfig(comp);
      cfg.tintColor = e.target.value;
      pushLivePreviewToTab(false);
    });

    const MEDIA_VIEW_STORAGE_KEY = "chameleon_media_view_mode";
    function applyMediaViewMode(mode) {
      const normalized = mode === "list" ? "list" : "grid";
      const isList = normalized === "list";
      const pickerGrid = document.getElementById("studioMediaGrid");
      const libraryGrid = document.getElementById("libraryFullGrid");
      if (pickerGrid) pickerGrid.classList.toggle("media-view-list", isList);
      if (libraryGrid) libraryGrid.classList.toggle("media-view-list", isList);
      document.querySelectorAll(".view-toggle-btn[data-media-view]").forEach((btn) => {
        const active = btn.dataset.mediaView === normalized;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", String(active));
      });
      try { localStorage.setItem(MEDIA_VIEW_STORAGE_KEY, normalized); } catch (_) {}
    }
    let savedMediaView = "grid";
    try { savedMediaView = localStorage.getItem(MEDIA_VIEW_STORAGE_KEY) || "grid"; } catch (_) {}
    applyMediaViewMode(savedMediaView);
    document.querySelectorAll(".view-toggle-btn[data-media-view]").forEach((btn) => {
      btn.addEventListener("click", () => applyMediaViewMode(btn.dataset.mediaView));
    });

    const QUICK_LOOKS = {
      "clear": { opacity: 85, tintOpacity: 10, backdropBlurPx: 0, blur: 0, textContrastMode: "none", softenOpaqueWrappers: true },
      "easy-read": { opacity: 88, tintOpacity: 32, backdropBlurPx: 8, blur: 2, textContrastMode: "light-halo", softenOpaqueWrappers: true },
      "frosted": { opacity: 92, tintOpacity: 22, backdropBlurPx: 14, blur: 4, textContrastMode: "auto-shadow", softenOpaqueWrappers: true },
      "dark-cozy": { opacity: 82, tintOpacity: 55, backdropBlurPx: 6, blur: 2, textContrastMode: "force-light", tintColor: "#0f172a", softenOpaqueWrappers: true }
    };
    const quickLooksRow = document.getElementById("quickLooksRow");
    if (quickLooksRow) {
      quickLooksRow.addEventListener("click", (e) => {
        const btn = e.target.closest(".quick-look-btn[data-look]");
        if (!btn) return;
        const preset = QUICK_LOOKS[btn.dataset.look];
        if (!preset) return;
        const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
        if (!comp) return;
        pushUndoState();
        const cfg = ensureComponentInWorkingConfig(comp);
        Object.assign(cfg, preset);
        const groups = ensureGroupsOnConfig(cfg);
        const targetBg = groups.find((g) => getGroupRole(g) === "background") || getActiveGroupFromConfig(cfg, false);
        if (targetBg) {
          if (preset.opacity !== undefined) targetBg.opacity = preset.opacity;
          if (preset.blur !== undefined) targetBg.blur = preset.blur;
          syncPrimaryGroupToComponentTopLevel(cfg);
        }
        quickLooksRow.querySelectorAll(".quick-look-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderRightInspectorPanel();
        pushLivePreviewToTab(false);
      });
    }

    document.getElementById("selectRenderMode").addEventListener("change", (e) => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const cfg = ensureComponentInWorkingConfig(comp);
      cfg.renderModeOverride = e.target.value || null;
      pushLivePreviewToTab(false);
    });

    document.getElementById("chkSoftenWrappers").addEventListener("change", (e) => {
      const comp = detectedComponents.find((c) => c.id === selectedCompId) || detectedComponents[0];
      if (!comp) return;
      pushUndoState();
      const cfg = ensureComponentInWorkingConfig(comp);
      cfg.softenOpaqueWrappers = e.target.checked;
      pushLivePreviewToTab(false);
    });

    const saveSettingsChange = async () => {
      const globalEnabled = document.getElementById("setGlobalEnabled");
      if (globalEnabled) globalSettings.extensionEnabled = globalEnabled.checked;
      globalSettings.autoConvertWebP = document.getElementById("chkConvertToWebP").checked;
      globalSettings.preserveOriginalOnConvert = document.getElementById("chkPreserveOriginal").checked;
      globalSettings.ecoMode = document.getElementById("setEcoMode").checked;
      globalSettings.maxConcurrentVideos = Number(document.getElementById("setMaxVideos").value) || 2;
      globalSettings.maxImageDimension = Number(document.getElementById("setMaxDimension").value) || 2560;
      const maxMB = Number(document.getElementById("setMaxMediaSizeMB")?.value) || 50;
      globalSettings.maxMediaSizeBytes = maxMB * 1024 * 1024;
      await sendRuntimeMessage({
        type: "CHAMELEON_SAVE_GLOBAL_SETTINGS",
        globalSettings
      });
      if (currentView === "settings") renderSettingsSiteAccessSummary();
    };

    ["setGlobalEnabled", "chkConvertToWebP", "chkPreserveOriginal", "setEcoMode", "setMaxVideos", "setMaxDimension", "setMaxMediaSizeMB"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("change", saveSettingsChange);
    });

    window.addEventListener("keydown", (e) => {
      if (e.target && e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (currentView !== "editor" && currentView !== "preview") return;
      const themeModal = document.getElementById("themeModalOverlay");
      const pickerDialog = document.getElementById("editorMediaPickerDialog");
      if ((themeModal && !themeModal.hidden) || (pickerDialog && pickerDialog.open)) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        if (undoStack.length > 0) {
          e.preventDefault();
          document.getElementById("btnStudioUndo").click();
        }
      } else if (
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z")
      ) {
        if (redoStack.length > 0) {
          e.preventDefault();
          document.getElementById("btnStudioRedo")?.click();
        }
      }
    });

    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        // Only accept the relay from an extension-owned context. A direct page
        // content-script message is not authoritative for changing studio state.
        if (sender?.tab || sender?.id !== chrome.runtime.id) return;
        if (msg && msg.type === "CHAMELEON_STUDIO_RETARGET") {
          retargetStudio({
            tabId: Number.isInteger(msg.tabId) ? msg.tabId : null,
            siteKey: msg.siteKey || "",
            view: msg.view || "editor",
            startPicker: msg.startPicker === true
          }).then((ok) => sendResponse({ ok: ok !== false }))
            .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
          return true;
        }
        if (!msg || msg.type !== "CHAMELEON_COMPONENT_PICKED_BROADCAST") return;
        if (Number.isInteger(msg.targetTabId) && targetTabId && msg.targetTabId !== targetTabId) return;
        if (msg.siteKey && targetSiteKey && msg.siteKey !== targetSiteKey) return;
        const pickedCompId = typeof msg.compId === "string" ? msg.compId : "";
        switchStudioView("editor");
        (async () => {
          await syncWithTargetTab();
          const resolved = detectedComponents.find((component) => component.id === pickedCompId);
          if (!resolved) {
            showAlert("The area was selected, but it could not be matched to the refreshed page map. Rescan the page and select it again.", true);
            renderAllPanels();
            return;
          }
          selectedCompId = resolved.id;
          areaGroupOpenStates.set(resolved.category || "Content Region", true);
          setEditorSidebarView("areas");
          renderAllPanels();
          revealSelectedAreaRow();
          // Make the selected component and its controls immediately visible after
          // confirmation. If this browser does not expose tabs.getCurrent, the page
          // selection still succeeds and the user can return to the existing studio tab.
          if (!studioTabId && chrome.tabs?.getCurrent) {
            try {
              const cur = await new Promise((res) => chrome.tabs.getCurrent(res));
              if (cur && Number.isInteger(cur.id)) studioTabId = cur.id;
            } catch (_) {}
          }
          if (studioTabId && chrome.tabs?.update) {
            try { await chrome.tabs.update(studioTabId, { active: true }); } catch (_) {}
          }
        })().catch((err) => showAlert(`Area selected, but the editor could not refresh: ${err?.message || err}`, true));
      });
    }

    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local") return;
        if (changes.globalSettings && changes.globalSettings.newValue) {
          globalSettings = { ...globalSettings, ...changes.globalSettings.newValue };
          syncGlobalVideoPauseButton();
          renderCenterLayoutMap();
        }
        const siteCfgChanged = Object.keys(changes).some((k) => k.startsWith("siteCfg::") || k.startsWith("siteAccess::") || k.startsWith("theme::"));
        if (siteCfgChanged && currentView === "websites") {
          renderWebsitesView().catch(() => {});
        }
      });
    }
  }

  function initDom3dViewBridge() {
    if (!window.ChameleonDom3dView || typeof window.ChameleonDom3dView.init !== "function") return;
    window.ChameleonDom3dView.init({
      getContext: () => ({
        targetTabId,
        targetSiteKey,
        targetHostname,
        selectedCompId,
        detectedComponents,
        workingSiteConfig
      }),
      captureSnapshot: async ({ maxNodes = 340 } = {}) => {
        if (!targetTabId) {
          return {
            ok: false,
            reason: "No live website tab is currently attached. Open Studio from an enabled website or pick an open tab from the top bar switcher."
          };
        }
        const cap = await sendRuntimeMessage({
          type: "CHAMELEON_CHECK_TAB_CAPABILITY",
          tabId: targetTabId
        });
        if (!cap?.ok || !cap.supported) {
          return {
            ok: false,
            reason: cap?.reason || "This browser page cannot be inspected by extensions."
          };
        }
        if (!cap.runtimeEnabled) {
          return {
            ok: false,
            reason: cap.accessReason || "Enable ChameleonBG on this website first, then refresh the snapshot."
          };
        }
        const res = await sendTabMessage(targetTabId, {
          type: "CHAMELEON_CAPTURE_DOM_TREE",
          maxNodes
        });
        if (!res || res.ok === false) {
          return {
            ok: false,
            reason: res?.error || "Could not capture the live DOM tree. Reload the website tab and try again."
          };
        }
        return res;
      },
      highlightNode: (node, scrollIntoView = false) => {
        if (!targetTabId || !node) return;
        if (node.locator) {
          sendTabMessage(targetTabId, {
            type: "CHAMELEON_HIGHLIGHT_LOCATOR",
            locator: node.locator,
            scrollIntoView: Boolean(scrollIntoView)
          });
        } else if (node.compId) {
          sendTabMessage(targetTabId, { type: "CHAMELEON_HIGHLIGHT_COMPONENT", compId: node.compId });
        }
      },
      targetElement: (node) => {
        if (!node) return;
        if (node.suitability && node.suitability.suitable === false) {
          showAlert(`Cannot target "${node.label || node.selector}": ${node.suitability.reason}`, true);
          return;
        }
        const compId = node.compId || node.locator?.id || "root_page";
        let comp = detectedComponents.find((c) => c.id === compId);
        if (!comp) {
          comp = {
            id: compId,
            label: node.label || node.selector || "Selected Element",
            category: node.category || "Content Region",
            dimensionsText: node.rect ? `${node.rect.width} × ${node.rect.height} px` : "",
            suitability: node.suitability || { suitable: true, recommendedMode: "mode-b", badgeText: "Ready • Layered Section", reason: "Targeted from 3D DOM View." },
            locator: node.locator || { id: compId, isWholePage: compId === "root_page", fallbackSelector: node.selector || "body" },
            rect: node.mapRect || { x: 10, y: 12, w: 80, h: 30 }
          };
          detectedComponents.push(comp);
        } else if (node.locator && !comp.locator) {
          comp.locator = node.locator;
        }
        selectedCompId = comp.id;
        areaGroupOpenStates.set(comp.category || "Content Region", true);
        switchStudioView("editor");
        setEditorSidebarView("appearance");
        selectComponentArea(comp.id, "areas");
        showAlert(`Targeted "${comp.label}" from 3D DOM View — customize its wallpaper, color, or text readability on the right.`);
      }
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindAllEvents();
    initDom3dViewBridge();
    initializeStudio();
  });
})();
