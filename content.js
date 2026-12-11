/**
 * ChameleonBG v2.0.9 — Content Script Coordinator (`content.js`)
 *
 * Hardening improvements in v2.0.1:
 * 1. Safe DOM Construction: Eliminates all `innerHTML` usage across the in-page studio dock,
 *    rendering page-derived labels and dimensions strictly via `createElement` and `textContent`.
 * 2. Bounded Chunked Port Media Client: Streams media from `background.js` over `chrome.runtime.connect`
 *    (`"chameleon-media-port"`) in 256 KB slices with sequential `TRANSFER_ACK`, FNV-1a checksum
 *    verification, AbortSignal cancellation, timeout handling, and request coalescing.
 * 3. Origin-Scoped, Conflict-Safe Configuration Sync: Uses canonical origin (`protocol://hostname:port`)
 *    and passes `expectedRevision` + `baseComponents` when saving to detect concurrent tab edits.
 */

/* global ChameleonStorageService, ChameleonSelectionEngine, ChameleonRendererEngine, chrome */
(() => {
  "use strict";

  if (window.__CHAMELEON_BG_V2_LOADED__ === true) return;
  window.__CHAMELEON_BG_V2_LOADED__ = true;

  const PAGE_IDENTITY = ChameleonStorageService.deriveSiteIdentity(window.location);
  const SITE_KEY = PAGE_IDENTITY.originKey;
  const HOSTNAME = PAGE_IDENTITY.hostname;
  const LEGACY_PAGE_DB_NAME = "ChameleonBG_MediaDB";
  const MAX_MIGRATION_RECORDS = 50;
  const MAX_MIGRATION_BYTES = 200 * 1024 * 1024;
  const activeUploadCancelers = new Set();
  let runtimeAuthorized = false;
  let spaListenersBound = false;
  let pageObserverConnected = false;
  let authorizationGeneration = 0;
  let initializationPromise = null;
  let initializationGeneration = -1;

  let savedSiteConfig = {
    siteKey: SITE_KEY,
    hostname: HOSTNAME,
    matchScope: "origin",
    enabled: true,
    revision: 0,
    components: {}
  };
  let draftSiteConfig = null;
  const MAX_DOCK_HISTORY_STEPS = 20;
  const undoStack = [];
  const redoStack = [];
  let dockAutoSaveTimer = null;
  let lastConflictWarning = null;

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

  // Bounded session cache of reconstructed Blobs (avoids redundant port transfers on same page)
  const sessionBlobCache = new Map(); // mediaId -> { record, blob }
  const MAX_SESSION_BLOB_CACHE = 10;
  const inFlightMediaFetches = new Map(); // mediaId -> Promise

  // Shared media port & active transfer table
  let mediaPort = null;
  const pendingPortTransfers = new Map(); // transferId -> { rx, resolve, reject, timeoutId, cleanupSignal }

  // In-page Studio UI state
  let studioHost = null;
  let studioShadow = null;
  let isStudioOpen = false;
  let studioSelectedCompId = "root_page";
  let highlightTimeoutId = null;
  let highlightOverlayEl = null;
  let audioGesturePromptHost = null;

  // =========================================================================
  // 1. MESSAGING & BOUNDED PORT MEDIA TRANSFER CLIENT
  // =========================================================================
  function sendExtensionMessage(payload) {
    return new Promise((resolve) => {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
        return resolve({ ok: false, error: "Extension messaging unavailable." });
      }
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response || { ok: false, error: "Empty response from background service." });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: err.message });
      }
    });
  }

  function normalizeOriginForCompare(originStr) {
    if (!originStr || typeof originStr !== "string") return "";
    try {
      const u = new URL(originStr);
      const host = u.hostname.toLowerCase().replace(/\.+$/, "");
      return `${u.protocol}//${host}${u.port ? ":" + u.port : ""}`.toLowerCase();
    } catch (_) {
      return originStr.trim().toLowerCase().replace(/\.+(?=:\d+$|$)/, "").replace(/\/+$/, "");
    }
  }

  function ensureMediaPort() {
    if (!runtimeAuthorized) return null;
    if (mediaPort) return mediaPort;
    if (typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.connect !== "function") {
      return null;
    }

    try {
      mediaPort = chrome.runtime.connect({ name: "chameleon-media-port" });
    } catch (_) {
      mediaPort = null;
      return null;
    }

    mediaPort.onMessage.addListener((msg) => {
      if (!msg || !msg.transferId) return;
      const entry = pendingPortTransfers.get(msg.transferId);
      if (!entry) return;

      armTransferTimeout(msg.transferId, entry);

      try {
        if (msg.type === "TRANSFER_PRESET") {
          cleanupPendingTransfer(msg.transferId);
          entry.resolve({ found: true, record: msg.record, blob: null });
        } else if (msg.type === "TRANSFER_INIT") {
          entry.rx = ChameleonStorageService.createBoundedBlobReceiverSession(msg, {
            maxMediaSizeBytes: globalSettings.maxMediaSizeBytes
          });
        } else if (msg.type === "TRANSFER_CHUNK") {
          if (!entry.rx) {
            throw new Error("Received TRANSFER_CHUNK before TRANSFER_INIT.");
          }
          const ack = entry.rx.acceptChunkPacket(msg);
          mediaPort.postMessage({
            type: "TRANSFER_ACK",
            transferId: msg.transferId,
            chunkIndex: ack.acknowledgedChunkIndex
          });
        } else if (msg.type === "TRANSFER_COMPLETE") {
          if (!entry.rx) {
            throw new Error("Received TRANSFER_COMPLETE without receiver session.");
          }
          const result = entry.rx.finalize(msg.checksum);
          cleanupPendingTransfer(msg.transferId);
          entry.resolve({
            found: true,
            record: result.record,
            blob: result.blob,
            totalBytes: result.totalBytes,
            checksum: result.checksum
          });
        } else if (msg.type === "TRANSFER_CANCELLED") {
          cleanupPendingTransfer(msg.transferId);
          entry.reject(new Error("Media transfer cancelled."));
        } else if (msg.type === "TRANSFER_ERROR") {
          cleanupPendingTransfer(msg.transferId);
          if (msg.code === "NOT_FOUND") {
            entry.resolve({ found: false, error: msg.error });
          } else {
            entry.reject(new Error(msg.error || "Media transfer error."));
          }
        }
      } catch (err) {
        try {
          mediaPort.postMessage({ type: "TRANSFER_CANCEL", transferId: msg.transferId });
        } catch (_) {}
        cleanupPendingTransfer(msg.transferId);
        entry.reject(err);
      }
    });

    mediaPort.onDisconnect.addListener(() => {
      mediaPort = null;
      for (const [txId, entry] of Array.from(pendingPortTransfers.entries())) {
        cleanupPendingTransfer(txId);
        entry.reject(new Error("Extension media port disconnected."));
      }
    });

    return mediaPort;
  }

  function armTransferTimeout(transferId, entry) {
    if (entry.timeoutId) clearTimeout(entry.timeoutId);
    entry.timeoutId = setTimeout(() => {
      try {
        if (mediaPort) mediaPort.postMessage({ type: "TRANSFER_CANCEL", transferId });
      } catch (_) {}
      cleanupPendingTransfer(transferId);
      entry.reject(new Error(`Media transfer ${transferId} timed out.`));
    }, ChameleonStorageService.DEFAULT_TRANSFER_TIMEOUT_MS);
  }

  function cleanupPendingTransfer(transferId) {
    const entry = pendingPortTransfers.get(transferId);
    if (!entry) return;
    if (entry.timeoutId) clearTimeout(entry.timeoutId);
    if (entry.rx && !entry.rx.isDisposed()) {
      entry.rx.dispose();
    }
    if (entry.cleanupSignal) {
      entry.cleanupSignal();
    }
    pendingPortTransfers.delete(transferId);
  }

  async function fetchMediaFromExtension(mediaId, abortSignal = null) {
    if (!mediaId) return { found: false };
    if (abortSignal && abortSignal.aborted) {
      throw new Error("Media request aborted before start.");
    }

    if (sessionBlobCache.has(mediaId)) {
      return { found: true, ...sessionBlobCache.get(mediaId) };
    }

    // Coalesce concurrent requests for the same mediaId unless individual cancellation is required
    if (!abortSignal && inFlightMediaFetches.has(mediaId)) {
      return inFlightMediaFetches.get(mediaId);
    }

    const port = ensureMediaPort();
    if (!port) {
      return { found: false, error: "Media transfer port unavailable." };
    }

    const transferId = `tx_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    const transferPromise = new Promise((resolve, reject) => {
      const entry = {
        rx: null,
        resolve,
        reject,
        timeoutId: null,
        cleanupSignal: null
      };

      if (abortSignal) {
        const onAbort = () => {
          try {
            if (mediaPort) mediaPort.postMessage({ type: "TRANSFER_CANCEL", transferId });
          } catch (_) {}
          cleanupPendingTransfer(transferId);
          reject(new Error("Media transfer cancelled by caller."));
        };
        abortSignal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupSignal = () => abortSignal.removeEventListener("abort", onAbort);
      }

      pendingPortTransfers.set(transferId, entry);
      armTransferTimeout(transferId, entry);

      try {
        port.postMessage({
          type: "TRANSFER_REQUEST",
          transferId,
          mediaId,
          chunkSizeBytes: ChameleonStorageService.DEFAULT_CHUNK_SIZE_BYTES
        });
      } catch (err) {
        cleanupPendingTransfer(transferId);
        reject(err);
      }
    }).then((result) => {
      if (result && result.found && (result.record || result.blob)) {
        if (sessionBlobCache.size >= MAX_SESSION_BLOB_CACHE) {
          const oldestKey = sessionBlobCache.keys().next().value;
          sessionBlobCache.delete(oldestKey);
        }
        sessionBlobCache.set(mediaId, { record: result.record, blob: result.blob });
      }
      return result;
    }).finally(() => {
      if (!abortSignal && inFlightMediaFetches.get(mediaId) === transferPromise) {
        inFlightMediaFetches.delete(mediaId);
      }
    });

    if (!abortSignal) {
      inFlightMediaFetches.set(mediaId, transferPromise);
    }
    return transferPromise;
  }

  /**
   * Idempotent, per-origin migration of v1.x page-origin IndexedDB media.
   * The completion marker lives in extension storage, not in the host page. A failed
   * transfer remains retryable; already-imported media IDs are acknowledged by the
   * service worker, so rerunning a partial migration does not replace existing media.
   */
  async function markLegacyPageMigration(status, details = {}) {
    return sendExtensionMessage({
      type: "CHAMELEON_LEGACY_MEDIA_MIGRATION_MARK",
      status,
      completed: details.completed === true,
      migratedCount: details.migratedCount || 0,
      failedCount: details.failedCount || 0,
      failedIds: details.failedIds || [],
      lastError: details.lastError || null
    });
  }

  async function migrateLegacyPageIndexedDBIfPresent(generation = authorizationGeneration) {
    if (typeof indexedDB === "undefined") return;
    if (!runtimeAuthorized || generation !== authorizationGeneration) return;

    try {
      const statusResponse = await sendExtensionMessage({ type: "CHAMELEON_LEGACY_MEDIA_MIGRATION_STATUS" });
      if (!runtimeAuthorized || generation !== authorizationGeneration) return;
      if (statusResponse && statusResponse.ok && statusResponse.completed) return;

      if (typeof indexedDB.databases === "function") {
        let dbs;
        try {
          dbs = await indexedDB.databases();
        } catch (err) {
          if (!runtimeAuthorized || generation !== authorizationGeneration) return;
          await markLegacyPageMigration("retryable-failure", { lastError: `Could not enumerate legacy databases: ${err.message}` });
          return;
        }
        if (!runtimeAuthorized || generation !== authorizationGeneration) return;

        const hasLegacy = dbs.some((d) => d && d.name === LEGACY_PAGE_DB_NAME);
        if (!hasLegacy) {
          await markLegacyPageMigration("no-legacy-db", { completed: true });
          return;
        }
      }

      const db = await new Promise((resolve, reject) => {
        // Do not specify a version: opening at version 1 can cause a VersionError if a
        // legacy database was created with a higher schema version.
        const req = indexedDB.open(LEGACY_PAGE_DB_NAME);
        let newlyCreated = false;
        req.onupgradeneeded = () => { newlyCreated = true; };
        req.onsuccess = () => {
          const openedDb = req.result;
          if (newlyCreated) {
            openedDb.close();
            try { indexedDB.deleteDatabase(LEGACY_PAGE_DB_NAME); } catch (_) {}
            resolve(null);
          } else {
            resolve(openedDb);
          }
        };
        req.onerror = () => reject(req.error || new Error("Could not open the legacy media database."));
        req.onblocked = () => reject(new Error("Legacy media database is blocked by another open connection."));
      });

      if (!runtimeAuthorized || generation !== authorizationGeneration) {
        if (db) {
          try { db.close(); } catch (_) {}
        }
        return;
      }

      if (!db) {
        await markLegacyPageMigration("no-legacy-db", { completed: true });
        return;
      }

      if (!db.objectStoreNames.contains("mediaBlobs")) {
        db.close();
        await markLegacyPageMigration("no-legacy-store", { completed: true });
        return;
      }

      let hasAnyRecord = false;
      let migratedCount = 0;
      const failedIds = [];
      let abortedByRevocation = false;

      const readNextCursorRecord = (afterKey) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction("mediaBlobs", "readonly");
          const store = tx.objectStore("mediaBlobs");
          const range = afterKey !== null && typeof IDBKeyRange !== "undefined"
            ? IDBKeyRange.lowerBound(afterKey, true)
            : null;
          const req = store.openCursor(range);
          let settled = false;
          req.onsuccess = () => {
            if (settled) return;
            settled = true;
            const cursor = req.result;
            resolve(cursor ? { key: cursor.key, value: cursor.value } : null);
          };
          req.onerror = () => {
            if (settled) return;
            settled = true;
            reject(req.error || new Error("Could not read legacy media records."));
          };
          tx.onabort = () => {
            if (settled) return;
            settled = true;
            reject(tx.error || new Error("Legacy media read transaction aborted."));
          };
        });

      try {
        let lastKey = null;
        let processedCount = 0;
        let processedBytes = 0;

        while (processedCount < MAX_MIGRATION_RECORDS && processedBytes < MAX_MIGRATION_BYTES) {
          if (!runtimeAuthorized || generation !== authorizationGeneration) {
            abortedByRevocation = true;
            break;
          }
          const item = await readNextCursorRecord(lastKey);
          if (!item) break;
          hasAnyRecord = true;
          lastKey = item.key;

          const rec = item.value;
          const blobSize = rec && rec.blob && typeof rec.blob.size === "number" ? rec.blob.size : 0;
          // Skip structurally invalid or 0-byte records instead of marking retryable-failure forever
          if (!rec || !rec.id || !rec.blob || blobSize <= 0) {
            continue;
          }
          if (processedBytes + blobSize > MAX_MIGRATION_BYTES) {
            break;
          }

          processedCount++;
          processedBytes += blobSize;

          if (!runtimeAuthorized || generation !== authorizationGeneration) {
            abortedByRevocation = true;
            break;
          }
          const uploaded = await uploadBlobViaChunkedPort(rec, generation);
          if (!runtimeAuthorized || generation !== authorizationGeneration) {
            abortedByRevocation = true;
            break;
          }
          if (uploaded) migratedCount++;
          else failedIds.push(String(rec.id));
        }
      } finally {
        try { db.close(); } catch (_) {}
      }

      if (abortedByRevocation || !runtimeAuthorized || generation !== authorizationGeneration) {
        return;
      }

      if (!hasAnyRecord) {
        await markLegacyPageMigration("no-legacy-records", { completed: true });
        return;
      }

      const completed = failedIds.length === 0;
      if (completed) {
        try {
          indexedDB.deleteDatabase(LEGACY_PAGE_DB_NAME);
        } catch (_) {}
      }
      await markLegacyPageMigration(completed ? "complete" : "retryable-failure", {
        completed,
        migratedCount,
        failedCount: failedIds.length,
        failedIds: failedIds.slice(0, 100),
        lastError: completed ? null : "Some legacy records could not be migrated; the migration will be retried on a later visit."
      });
    } catch (err) {
      if (!runtimeAuthorized || generation !== authorizationGeneration) return;
      try {
        await markLegacyPageMigration("retryable-failure", { lastError: err && err.message ? err.message : String(err) });
      } catch (_) {}
    }
  }

  function uploadBlobViaChunkedPort(rec, expectedGeneration = authorizationGeneration) {
    if (!runtimeAuthorized || expectedGeneration !== authorizationGeneration) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const port = ensureMediaPort();
      if (!port) return resolve(false);

      let senderSession;
      try {
        senderSession = ChameleonStorageService.createBoundedBlobSenderSession(rec, {
          chunkSizeBytes: ChameleonStorageService.DEFAULT_CHUNK_SIZE_BYTES
        });
      } catch (_) {
        return resolve(false);
      }

      const transferId = senderSession.transferId;
      let lastChecksum = 0x811c9dc5;
      let timeoutId = null;
      let settled = false;
      const cancelUpload = () => finish(false);

      const cleanup = (cancelTransfer = false) => {
        activeUploadCancelers.delete(cancelUpload);
        if (timeoutId) clearTimeout(timeoutId);
        port.onMessage.removeListener(onMsg);
        if (port.onDisconnect && port.onDisconnect.removeListener) {
          port.onDisconnect.removeListener(onDisconnect);
        }
        if (cancelTransfer) {
          try { port.postMessage({ type: "UPLOAD_CANCEL", transferId }); } catch (_) {}
        }
      };
      const finish = (success) => {
        if (settled) return;
        settled = true;
        if (!success && senderSession && typeof senderSession.cancel === "function") {
          try { senderSession.cancel(); } catch (_) {}
        }
        cleanup(!success);
        resolve(Boolean(success));
      };
      const armTimeout = () => {
        if (timeoutId) clearTimeout(timeoutId);
        timeoutId = setTimeout(() => finish(false), ChameleonStorageService.DEFAULT_TRANSFER_TIMEOUT_MS);
      };
      const onDisconnect = () => finish(false);
      const onMsg = async (msg) => {
        if (!msg || msg.transferId !== transferId || settled) return;
        if (!runtimeAuthorized || expectedGeneration !== authorizationGeneration) {
          finish(false);
          return;
        }
        armTimeout();
        try {
          if (msg.type === "UPLOAD_READY" || (msg.type === "UPLOAD_ACK" && !msg.isComplete)) {
            const pkt = await senderSession.readNextChunkPacket();
            if (!runtimeAuthorized || expectedGeneration !== authorizationGeneration) {
              finish(false);
              return;
            }
            if (pkt) {
              lastChecksum = pkt.checksumSoFar;
              port.postMessage({ type: "UPLOAD_CHUNK", ...pkt });
            } else {
              finish(false);
            }
          } else if (msg.type === "UPLOAD_ACK" && msg.isComplete) {
            port.postMessage({ type: "UPLOAD_FINALIZE", transferId, checksum: lastChecksum });
          } else if (msg.type === "UPLOAD_COMPLETE") {
            finish(true);
          } else if (msg.type === "UPLOAD_ERROR") {
            finish(false);
          }
        } catch (_) {
          finish(false);
        }
      };

      activeUploadCancelers.add(cancelUpload);
      port.onMessage.addListener(onMsg);
      if (port.onDisconnect && port.onDisconnect.addListener) {
        port.onDisconnect.addListener(onDisconnect);
      }
      armTimeout();
      try {
        port.postMessage({
          type: "UPLOAD_INIT",
          transferId,
          metadata: { id: rec.id, name: rec.name || "Migrated Media" },
          mimeType: senderSession.mimeType,
          totalBytes: senderSession.totalBytes,
          totalChunks: senderSession.totalChunks
        });
      } catch (_) {
        finish(false);
      }
    });
  }

  // =========================================================================
  // 2. RENDERER & SELECTION ENGINE INSTANCES
  // =========================================================================
  const renderer = ChameleonRendererEngine.createBackgroundRenderer({
    document,
    window,
    fetchMediaRecord: fetchMediaFromExtension,
    onStatusChange: (diagnostics) => {
      sendExtensionMessage({
        type: "CHAMELEON_UPDATE_BADGE",
        count: diagnostics.activeLayerCount
      });
    }
  });

  const selectionController = ChameleonSelectionEngine.createVisualSelectionController({
    onSelectConfirmed: ({ locator, suitability }) => {
      const activeCfg = getActiveWorkingSiteConfig();
      if (!activeCfg.components) activeCfg.components = {};

      pushUndoSnapshot();
      const compId = locator.id;
      if (!activeCfg.components[compId]) {
        activeCfg.components[compId] = createDefaultComponentCustomization(locator, suitability);
      } else {
        activeCfg.components[compId].locator = locator;
        activeCfg.components[compId].friendlyName = locator.label;
      }

      studioSelectedCompId = compId;
      draftSiteConfig = deepClone(activeCfg);

      sendExtensionMessage({
        type: "CHAMELEON_COMPONENT_PICKED_EVENT",
        siteKey: SITE_KEY,
        hostname: HOSTNAME,
        compId,
        locator,
        suitability
      });
      if (isStudioOpen) {
        refreshInPageStudioDock();
      }
    },
    onCancel: () => {
      if (isStudioOpen) {
        refreshInPageStudioDock();
      }
    }
  });

  function createDefaultComponentCustomization(locator, suitability) {
    return {
      id: locator.id,
      friendlyName: locator.label || "Page Area",
      enabled: true,
      locator,
      renderModeOverride: suitability?.recommendedMode === "mode-c" ? "mode-c" : null,
      playlist: [],
      activeMediaId: null,
      rotationIntervalSec: 0,
      shuffle: false,
      fitMode: "cover",
      opacity: 85,
      brightness: 100,
      contrast: 100,
      saturation: 100,
      blur: 0,
      tintColor: "#0f172a",
      tintOpacity: 20,
      softenOpaqueWrappers: true
    };
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function getActiveWorkingSiteConfig() {
    return draftSiteConfig ? draftSiteConfig : savedSiteConfig;
  }

  function hasUnsavedChanges() {
    if (!draftSiteConfig) return false;
    return JSON.stringify(draftSiteConfig.components) !== JSON.stringify(savedSiteConfig.components) ||
           draftSiteConfig.enabled !== savedSiteConfig.enabled ||
           draftSiteConfig.matchScope !== savedSiteConfig.matchScope;
  }

  function pushUndoSnapshot() {
    const snapshot = deepClone(getActiveWorkingSiteConfig());
    undoStack.push(snapshot);
    if (undoStack.length > MAX_DOCK_HISTORY_STEPS) undoStack.shift();
    redoStack.length = 0;
  }

  function clearDockAutoSaveTimer() {
    if (dockAutoSaveTimer) {
      clearTimeout(dockAutoSaveTimer);
      dockAutoSaveTimer = null;
    }
  }

  function scheduleDockAutoSave() {
    clearDockAutoSaveTimer();
    dockAutoSaveTimer = setTimeout(async () => {
      dockAutoSaveTimer = null;
      if (!runtimeAuthorized || !hasUnsavedChanges()) return;
      const toSave = draftSiteConfig ? deepClone(draftSiteConfig) : deepClone(savedSiteConfig);
      const res = await sendExtensionMessage({
        type: "CHAMELEON_SAVE_SITE_CONFIG",
        siteKey: SITE_KEY,
        hostname: HOSTNAME,
        siteConfig: toSave,
        expectedRevision: savedSiteConfig.revision,
        baseComponents: savedSiteConfig.components
      });
      if (res && res.conflict) {
        lastConflictWarning = res.error || "Conflict detected with another tab.";
        updateDockDraftStateBanner();
        return;
      }
      if (!res || res.ok === false) {
        lastConflictWarning = res?.error || "Auto-save failed.";
        updateDockDraftStateBanner();
        return;
      }
      if (res.siteConfig) {
        savedSiteConfig = deepClone(res.siteConfig);
      } else {
        savedSiteConfig = toSave;
      }
      draftSiteConfig = null;
      lastConflictWarning = null;
      updateDockDraftStateBanner();
    }, 350);
  }

  async function applyWorkingConfigToPage() {
    const activeCfg = getActiveWorkingSiteConfig();
    return renderer.applySiteCustomizations(activeCfg, globalSettings, ChameleonSelectionEngine);
  }

  // =========================================================================
  // 3. NON-DESTRUCTIVE TEMPORARY COMPONENT HIGHLIGHT
  // =========================================================================
  function flashComponentOutline(compId) {
    const activeCfg = getActiveWorkingSiteConfig();
    let targetEl = null;

    if (compId === "root_page" || compId === "body") {
      targetEl = document.body;
    } else {
      const savedComp = activeCfg.components?.[compId];
      if (savedComp?.locator) {
        const res = ChameleonSelectionEngine.resolveComponentLocator(savedComp.locator, document, window);
        targetEl = res.element;
      }
      if (!targetEl) {
        const disc = ChameleonSelectionEngine.discoverPageComponents(document, window, activeCfg.components);
        const found = disc.components.find((c) => c.id === compId);
        targetEl = found?.element || null;
      }
    }

    if (!targetEl) return;
    flashElementOutline(targetEl, false);
  }

  function flashElementOutline(targetEl, scrollIntoView = false) {
    if (!targetEl || targetEl.nodeType !== 1) return false;
    if (scrollIntoView && targetEl !== document.body && targetEl !== document.documentElement) {
      try {
        targetEl.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
      } catch (_) {}
    }

    if (!highlightOverlayEl) {
      highlightOverlayEl = document.createElement("div");
      highlightOverlayEl.setAttribute("data-chameleon-owned", "true");
      highlightOverlayEl.style.cssText =
        "position:fixed;pointer-events:none;z-index:2147483644;border:2px dashed #38bdf8;background:rgba(14,165,233,0.12);border-radius:6px;transition:all 0.15s ease;";
      document.documentElement.appendChild(highlightOverlayEl);
    }

    const r = targetEl.getBoundingClientRect();
    highlightOverlayEl.style.display = "block";
    highlightOverlayEl.style.left = `${Math.round(r.left)}px`;
    highlightOverlayEl.style.top = `${Math.round(r.top)}px`;
    highlightOverlayEl.style.width = `${Math.round(r.width)}px`;
    highlightOverlayEl.style.height = `${Math.round(r.height)}px`;

    if (highlightTimeoutId) clearTimeout(highlightTimeoutId);
    highlightTimeoutId = setTimeout(() => {
      highlightTimeoutId = null;
      if (highlightOverlayEl) {
        highlightOverlayEl.remove();
        highlightOverlayEl = null;
      }
    }, 1100);
    return true;
  }

  function getPreviewBounds(compId) {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    if (compId === "root_page") {
      return { viewport, rect: { left: 0, top: 0, width: viewport.width, height: viewport.height } };
    }
    const config = getActiveWorkingSiteConfig();
    const savedLocator = config.components?.[compId]?.locator;
    let locator = savedLocator;
    let element = locator
      ? ChameleonSelectionEngine.resolveComponentLocator(locator, document, window).element
      : null;
    if (!element) {
      const found = ChameleonSelectionEngine.discoverPageComponents(document, window, config.components)
        .components.find((item) => item.id === compId);
      element = found?.element || null;
      locator = found?.locator || locator;
    }
    if (!element) return { viewport, rect: null };
    const box = element.getBoundingClientRect();
    let left = box.left;
    let top = box.top;
    if (locator?.context?.frameSelector) {
      try {
        const frame = document.querySelector(locator.context.frameSelector);
        if (!frame) return { viewport, rect: null };
        const frameBox = frame.getBoundingClientRect();
        left += frameBox.left;
        top += frameBox.top;
      } catch (_) { return { viewport, rect: null }; }
    }
    return { viewport, rect: { left, top, width: box.width, height: box.height } };
  }

  function parseAlphaColor(str) {
    if (!str || typeof str !== "string" || str === "transparent") return 0;
    const m = str.match(/rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([0-9.]+))?\)/i);
    if (!m) return 1;
    return m[1] === undefined ? 1 : Math.max(0, Math.min(1, parseFloat(m[1])));
  }

  function parseRgbaTuple(str) {
    if (!str || typeof str !== "string" || str === "transparent") return null;
    const m = str.match(/rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:[\s,/]+([0-9.]+))?\s*\)/i);
    if (!m) return null;
    return {
      r: Number(m[1]) || 0,
      g: Number(m[2]) || 0,
      b: Number(m[3]) || 0,
      a: m[4] === undefined ? 1 : Math.max(0, Math.min(1, parseFloat(m[4])))
    };
  }

  function captureDomPaintSnapshot() {
    const vw = Math.max(320, Math.min(2560, Math.round(window.innerWidth || 1280)));
    const vh = Math.max(240, Math.min(1600, Math.round(window.innerHeight || 720)));
    const scale = Math.min(0.85, 1100 / vw);
    const outW = Math.max(240, Math.round(vw * scale));
    const outH = Math.max(180, Math.round(vh * scale));
    const uiCanvas = document.createElement("canvas");
    uiCanvas.width = outW;
    uiCanvas.height = outH;
    const ctx = uiCanvas.getContext("2d");
    if (!ctx) return { ok: false };

    ctx.scale(scale, scale);

    // Determine clean page polarity without falling for "light dark" string false positives
    const docStyle = window.getComputedStyle(document.documentElement);
    const bodyStyle = document.body ? window.getComputedStyle(document.body) : null;
    const htmlBgParsed = parseRgbaTuple(docStyle?.backgroundColor);
    const bodyBgParsed = parseRgbaTuple(bodyStyle?.backgroundColor);
    const bodyFgParsed = parseRgbaTuple(bodyStyle?.color);
    const fgLum = bodyFgParsed ? (0.2126 * bodyFgParsed.r + 0.7152 * bodyFgParsed.g + 0.0722 * bodyFgParsed.b) / 255 : 0.1;
    const explicitDarkClass = document.documentElement.classList?.contains("dark") || document.documentElement.getAttribute("data-theme") === "dark";
    const explicitLightClass = document.documentElement.classList?.contains("light") || document.documentElement.getAttribute("data-theme") === "light";
    const isDarkPage = !explicitLightClass && (
      (bodyBgParsed && bodyBgParsed.a > 0.2 && ((bodyBgParsed.r + bodyBgParsed.g + bodyBgParsed.b) / 765) < 0.4) ||
      (htmlBgParsed && htmlBgParsed.a > 0.2 && ((htmlBgParsed.r + htmlBgParsed.g + htmlBgParsed.b) / 765) < 0.4) ||
      explicitDarkClass ||
      fgLum > 0.65
    );
    const baseBg = (bodyBgParsed && bodyBgParsed.a > 0.2)
      ? bodyStyle.backgroundColor
      : ((htmlBgParsed && htmlBgParsed.a > 0.2) ? docStyle.backgroundColor : (isDarkPage ? "#141820" : "#ffffff"));

    const drawRoundBox = (x, y, w, h, radius) => {
      const r = Math.max(0, Math.min(radius, Math.min(w, h) / 2));
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(x, y, w, h, r);
      } else {
        ctx.rect(x, y, w, h);
      }
    };

    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD"]);
    const stack = document.body ? [document.body] : [];
    let visited = 0;
    const MAX_NODES = 3500;

    while (stack.length > 0 && visited < MAX_NODES) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      const tagUpper = (el.tagName || "").toUpperCase();
      if (el.hasAttribute("data-chameleon-owned") || SKIP_TAGS.has(tagUpper)) continue;
      visited++;

      let cs;
      try { cs = window.getComputedStyle(el); } catch (_) { continue; }
      if (!cs || cs.display === "none" || parseFloat(cs.opacity) <= 0.04) continue;

      if (tagUpper === "SVG") {
        const r = el.getBoundingClientRect();
        if (r && r.width >= 10 && r.width <= 42 && r.height >= 10 && r.height <= 42 && r.bottom >= 0 && r.top <= vh && cs.visibility !== "hidden") {
          ctx.save();
          ctx.globalAlpha = 0.65;
          ctx.strokeStyle = cs.color || (isDarkPage ? "#e2e8f0" : "#334155");
          ctx.lineWidth = 1.4;
          drawRoundBox(r.left + 1, r.top + 1, r.width - 2, r.height - 2, Math.min(r.width, r.height) * 0.28);
          ctx.stroke();
          ctx.restore();
        }
        continue;
      }

      const r = el.getBoundingClientRect();
      const isSrOnlyClipped = cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clipPath === "inset(50%)" ||
        ((cs.overflow === "hidden" || cs.overflowX === "hidden") && r && (r.width <= 2 || r.height <= 2));
      if (isSrOnlyClipped) continue;
      const canPaintBox = cs.display !== "contents" && cs.visibility !== "hidden" && r && r.width > 0.5 && r.height > 0.5 && r.bottom >= 0 && r.top <= vh && r.right >= 0 && r.left <= vw;

      if (canPaintBox) {
        const isRootContainer = el === document.body || el === document.documentElement;
        const areaRatio = (r.width * r.height) / (vw * vh);
        if (!isRootContainer) {
          const bgAlpha = parseAlphaColor(cs.backgroundColor);
          const bw = parseFloat(cs.borderTopWidth) || parseFloat(cs.borderLeftWidth) || parseFloat(cs.borderBottomWidth) || 0;
          const borderAlpha = bw >= 0.5 ? parseAlphaColor(cs.borderTopColor || cs.borderLeftColor || cs.borderBottomColor) : 0;
          const radius = parseFloat(cs.borderTopLeftRadius) || 0;

          // Draw crisp buttons/pills cleanly while keeping large structural panels translucent so wallpaper shines through
          if (bgAlpha > 0.05 && areaRatio < 0.55) {
            const panelCap = areaRatio > 0.12 ? 0.32 : 0.85;
            ctx.save();
            ctx.globalAlpha = Math.min(panelCap, Math.max(0.14, bgAlpha * (parseFloat(cs.opacity) || 1)));
            ctx.fillStyle = cs.backgroundColor;
            drawRoundBox(r.left, r.top, r.width, r.height, radius);
            ctx.fill();
            ctx.restore();
          }
          if (borderAlpha > 0.06 && bw >= 0.5 && areaRatio < 0.92) {
            ctx.save();
            ctx.strokeStyle = cs.borderTopColor || cs.borderLeftColor || cs.borderBottomColor;
            ctx.lineWidth = Math.min(2, bw);
            drawRoundBox(r.left, r.top, r.width, r.height, radius);
            ctx.stroke();
            ctx.restore();
          }
        }

        // Draw input values or placeholders only on leaf inputs / genuinely empty placeholder elements
        let placeholderText = "";
        const hasVisibleTextContent = Boolean((el.textContent || "").trim());
        if ((tagUpper === "INPUT" || tagUpper === "TEXTAREA") && (el.value || el.placeholder)) {
          placeholderText = String(el.value || el.placeholder).slice(0, 120);
        } else if (!hasVisibleTextContent && el.getAttribute("data-placeholder")) {
          placeholderText = String(el.getAttribute("data-placeholder")).slice(0, 120);
        } else if (!hasVisibleTextContent && el.children.length === 0) {
          try {
            const beforeCss = window.getComputedStyle(el, "::before")?.content;
            if (beforeCss && beforeCss !== "none" && beforeCss !== "normal" && /^["'].+["']$/.test(beforeCss)) {
              const stripped = beforeCss.slice(1, -1).trim();
              if (stripped && stripped.length >= 2 && stripped.length <= 80 && !/^\\/.test(stripped)) {
                placeholderText = stripped;
              }
            }
          } catch (_) {}
        }
        if (placeholderText) {
          const fontSize = Math.max(10, Math.min(24, parseFloat(cs.fontSize) || 13));
          ctx.save();
          ctx.font = `${cs.fontWeight || "400"} ${fontSize}px ${cs.fontFamily || "sans-serif"}`;
          ctx.fillStyle = el.value ? (cs.color || (isDarkPage ? "#f8fafc" : "#0f172a")) : (isDarkPage ? "rgba(226,232,240,0.75)" : "rgba(71,85,105,0.85)");
          ctx.textBaseline = "middle";
          ctx.fillText(placeholderText, r.left + (parseFloat(cs.paddingLeft) || 10), r.top + r.height / 2, Math.max(20, r.width - 16));
          ctx.restore();
        }

        // Draw direct child Text nodes at their live rendered line positions
        for (let i = 0; i < el.childNodes.length; i++) {
          const child = el.childNodes[i];
          if (!child || child.nodeType !== 3) continue;
          const rawText = (child.nodeValue || "").replace(/\s+/g, " ").trim();
          if (!rawText) continue;
          let lineRects;
          try {
            const range = document.createRange();
            range.selectNodeContents(child);
            lineRects = Array.from(range.getClientRects()).filter((lr) => lr.width > 1 && lr.height > 1 && lr.bottom >= 0 && lr.top <= vh);
          } catch (_) { lineRects = []; }
          if (!lineRects.length) continue;

          const fontSize = Math.max(9, Math.min(36, parseFloat(cs.fontSize) || 13));
          const textAlpha = parseAlphaColor(cs.color);
          ctx.save();
          ctx.font = `${cs.fontWeight || "500"} ${fontSize}px ${cs.fontFamily || "sans-serif"}`;
          ctx.fillStyle = textAlpha > 0.05 ? cs.color : (isDarkPage ? "#f8fafc" : "#0f172a");
          ctx.textBaseline = "middle";

          if (lineRects.length === 1) {
            const lr = lineRects[0];
            ctx.fillText(rawText.slice(0, 140), lr.left, lr.top + lr.height / 2, Math.max(12, lr.width + 6));
          } else {
            const words = rawText.split(" ");
            let wordIdx = 0;
            for (let li = 0; li < lineRects.length && wordIdx < words.length; li++) {
              const lr = lineRects[li];
              let line = "";
              while (wordIdx < words.length) {
                const candidate = line ? `${line} ${words[wordIdx]}` : words[wordIdx];
                if (line && ctx.measureText(candidate).width > lr.width + 8) break;
                line = candidate;
                wordIdx++;
              }
              if (line) {
                ctx.fillText(line, lr.left, lr.top + lr.height / 2, Math.max(12, lr.width + 8));
              }
            }
          }
          ctx.restore();
        }
      }

      for (let c = el.children.length - 1; c >= 0; c--) {
        stack.push(el.children[c]);
      }
    }

    try {
      const overlayDataUrl = uiCanvas.toDataURL("image/png");
      const fullCanvas = document.createElement("canvas");
      fullCanvas.width = outW;
      fullCanvas.height = outH;
      const fCtx = fullCanvas.getContext("2d");
      fCtx.fillStyle = baseBg;
      fCtx.fillRect(0, 0, outW, outH);
      fCtx.drawImage(uiCanvas, 0, 0);
      const dataUrl = fullCanvas.toDataURL("image/jpeg", 0.86);
      return { ok: true, dataUrl, overlayDataUrl, isDarkPage, viewport: { width: vw, height: vh } };
    } catch (_) {
      return { ok: false };
    }
  }

  // =========================================================================
  // 4. SAFE IN-PAGE STUDIO DOCK (ZERO innerHTML USAGE)
  // =========================================================================
  const DOCK_STYLESHEET_TEXT = `
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif; }
    .dock {
      width: 380px;
      max-height: calc(100vh - 32px);
      background: #0f172a;
      color: #f8fafc;
      border: 1px solid #334155;
      border-radius: 10px;
      box-shadow: 0 20px 40px rgba(2, 6, 23, 0.72);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .dock-header {
      padding: 12px 14px;
      background: #1e293b;
      border-bottom: 1px solid #334155;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .dock-title { font-size: 13px; font-weight: 600; color: #f8fafc; margin: 0; }
    .dock-sub { font-size: 11px; color: #94a3b8; margin: 2px 0 0 0; }
    .header-actions { display: flex; align-items: center; gap: 6px; }
    .btn {
      background: #1e293b;
      color: #e2e8f0;
      border: 1px solid #475569;
      border-radius: 6px;
      padding: 5px 10px;
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn:hover { background: #334155; }
    .btn:focus-visible { outline: 2px solid #38bdf8; outline-offset: 2px; }
    .btn-primary { background: #0284c7; border-color: #38bdf8; color: #fff; }
    .btn-primary:hover { background: #0369a1; }
    .btn-danger { color: #fca5a5; border-color: rgba(248, 113, 113, 0.4); }
    .dock-body {
      padding: 12px 14px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .status-banner {
      padding: 7px 10px;
      border-radius: 6px;
      font-size: 11.5px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(245, 158, 11, 0.4);
      color: #fde68a;
    }
    .status-banner.saved {
      background: rgba(16, 185, 129, 0.12);
      border-color: rgba(16, 185, 129, 0.35);
      color: #a7f3d0;
    }
    .section {
      border: 1px solid #1e293b;
      background: #131c31;
      border-radius: 8px;
      padding: 10px;
    }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 8px;
    }
    .section-label {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #94a3b8;
    }
    .area-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 135px;
      overflow-y: auto;
    }
    .area-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 8px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: #0f172a;
      color: #e2e8f0;
      font-size: 12px;
      cursor: pointer;
      text-align: left;
    }
    .area-item:hover { border-color: #475569; }
    .area-item.selected { border-color: #38bdf8; background: rgba(14, 165, 233, 0.15); }
    .control-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
      font-size: 11.5px;
    }
    .control-row label { color: #cbd5e1; }
    .control-row input[type="range"] { width: 130px; accent-color: #38bdf8; }
    .val { width: 38px; text-align: right; font-size: 11px; color: #38bdf8; font-variant-numeric: tabular-nums; }
    .dock-footer {
      padding: 10px 14px;
      background: #1e293b;
      border-top: 1px solid #334155;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
  `;

  function closeInPageStudioDock() {
    selectionController.stop();
    if (highlightTimeoutId) {
      clearTimeout(highlightTimeoutId);
      highlightTimeoutId = null;
    }
    if (highlightOverlayEl) {
      highlightOverlayEl.remove();
      highlightOverlayEl = null;
    }
    if (studioHost) {
      studioHost.remove();
      studioHost = null;
      studioShadow = null;
    }
    isStudioOpen = false;
  }

  function createSliderRow(id, valId, labelText, min, max, initialValue, unit) {
    const row = document.createElement("div");
    row.className = "control-row";
    const label = document.createElement("label");
    label.setAttribute("for", id);
    label.textContent = labelText;

    const input = document.createElement("input");
    input.type = "range";
    input.id = id;
    input.min = String(min);
    input.max = String(max);
    input.value = String(initialValue);

    const valSpan = document.createElement("span");
    valSpan.className = "val";
    valSpan.id = valId;
    valSpan.textContent = `${initialValue}${unit}`;

    row.append(label, input, valSpan);
    return row;
  }

  function mountInPageStudioDock() {
    if (studioHost) {
      refreshInPageStudioDock();
      return;
    }

    studioHost = document.createElement("div");
    studioHost.id = "chameleon-bg-studio-host";
    studioHost.setAttribute("data-chameleon-owned", "true");
    studioHost.style.cssText = "all: initial; position: fixed; top: 16px; right: 16px; z-index: 2147483646;";
    studioShadow = studioHost.attachShadow({ mode: "closed" });

    const styleEl = document.createElement("style");
    styleEl.textContent = DOCK_STYLESHEET_TEXT;
    studioShadow.appendChild(styleEl);

    const dock = document.createElement("div");
    dock.className = "dock";
    dock.setAttribute("role", "region");
    dock.setAttribute("aria-label", "ChameleonBG Live Page Inspector");

    // Header
    const header = document.createElement("div");
    header.className = "dock-header";
    const titleWrap = document.createElement("div");
    const titleP = document.createElement("p");
    titleP.className = "dock-title";
    titleP.textContent = "ChameleonBG Inspector";
    const subP = document.createElement("p");
    subP.className = "dock-sub";
    subP.textContent = SITE_KEY;
    titleWrap.append(titleP, subP);

    const headerActions = document.createElement("div");
    headerActions.className = "header-actions";
    const btnOpenFullStudio = document.createElement("button");
    btnOpenFullStudio.type = "button";
    btnOpenFullStudio.className = "btn";
    btnOpenFullStudio.id = "btnOpenFullStudio";
    btnOpenFullStudio.textContent = "Full Studio";
    const btnCloseDock = document.createElement("button");
    btnCloseDock.type = "button";
    btnCloseDock.className = "btn";
    btnCloseDock.id = "btnCloseDock";
    btnCloseDock.textContent = "Close";
    headerActions.append(btnOpenFullStudio, btnCloseDock);
    header.append(titleWrap, headerActions);

    // Body
    const body = document.createElement("div");
    body.className = "dock-body";

    const draftStateBanner = document.createElement("div");
    draftStateBanner.className = "status-banner saved";
    draftStateBanner.id = "draftStateBanner";
    const draftStateText = document.createElement("span");
    draftStateText.id = "draftStateText";
    draftStateText.textContent = "Auto-saved";
    const historyWrap = document.createElement("div");
    historyWrap.style.cssText = "display:inline-flex;gap:4px;";
    const btnUndo = document.createElement("button");
    btnUndo.type = "button";
    btnUndo.className = "btn";
    btnUndo.id = "btnUndo";
    btnUndo.style.cssText = "padding:2px 7px;font-size:10.5px;";
    btnUndo.textContent = "← Back";
    const btnRedo = document.createElement("button");
    btnRedo.type = "button";
    btnRedo.className = "btn";
    btnRedo.id = "btnRedo";
    btnRedo.style.cssText = "padding:2px 7px;font-size:10.5px;";
    btnRedo.textContent = "Forward →";
    historyWrap.append(btnUndo, btnRedo);
    draftStateBanner.append(draftStateText, historyWrap);

    const areaSection = document.createElement("div");
    areaSection.className = "section";
    const areaHead = document.createElement("div");
    areaHead.className = "section-head";
    const areaLabel = document.createElement("span");
    areaLabel.className = "section-label";
    areaLabel.textContent = "Page Areas";
    const btnPickAreaOnPage = document.createElement("button");
    btnPickAreaOnPage.type = "button";
    btnPickAreaOnPage.className = "btn btn-primary";
    btnPickAreaOnPage.id = "btnPickAreaOnPage";
    btnPickAreaOnPage.textContent = "Select Area on Page";
    areaHead.append(areaLabel, btnPickAreaOnPage);
    const dockAreaList = document.createElement("div");
    dockAreaList.className = "area-list";
    dockAreaList.id = "dockAreaList";
    areaSection.append(areaHead, dockAreaList);

    const ctrlSection = document.createElement("div");
    ctrlSection.className = "section";
    const ctrlHead = document.createElement("div");
    ctrlHead.className = "section-head";
    const ctrlLabel = document.createElement("span");
    ctrlLabel.className = "section-label";
    ctrlLabel.textContent = "Appearance Controls";
    const btnResetArea = document.createElement("button");
    btnResetArea.type = "button";
    btnResetArea.className = "btn btn-danger";
    btnResetArea.id = "btnResetArea";
    btnResetArea.style.cssText = "padding:2px 7px;font-size:10.5px;";
    btnResetArea.textContent = "Reset Area";
    ctrlHead.append(ctrlLabel, btnResetArea);

    ctrlSection.append(
      ctrlHead,
      createSliderRow("dockOpacity", "dockOpacityVal", "Opacity", 5, 100, 85, "%"),
      createSliderRow("dockBrightness", "dockBrightnessVal", "Brightness", 25, 180, 100, "%"),
      createSliderRow("dockContrast", "dockContrastVal", "Contrast", 25, 180, 100, "%"),
      createSliderRow("dockBlur", "dockBlurVal", "Blur", 0, 24, 0, "px"),
      createSliderRow("dockDimmer", "dockDimmerVal", "Readability Dimmer", 0, 85, 20, "%")
    );

    body.append(draftStateBanner, areaSection, ctrlSection);

    // Footer
    const footer = document.createElement("div");
    footer.className = "dock-footer";
    const btnDiscardDraft = document.createElement("button");
    btnDiscardDraft.type = "button";
    btnDiscardDraft.className = "btn";
    btnDiscardDraft.id = "btnDiscardDraft";
    btnDiscardDraft.textContent = "Discard Preview";
    const btnSaveDraft = document.createElement("button");
    btnSaveDraft.type = "button";
    btnSaveDraft.className = "btn btn-primary";
    btnSaveDraft.id = "btnSaveDraft";
    btnSaveDraft.textContent = "Save Customization";
    footer.append(btnDiscardDraft, btnSaveDraft);

    dock.append(header, body, footer);
    studioShadow.appendChild(dock);
    document.documentElement.appendChild(studioHost);
    isStudioOpen = true;

    const $ = (id) => studioShadow.getElementById(id);
    btnCloseDock.addEventListener("click", (e) => {
      if (e && e.isTrusted === false) return;
      closeInPageStudioDock();
    });
    btnOpenFullStudio.addEventListener("click", (e) => {
      if (e && e.isTrusted === false) return;
      sendExtensionMessage({
        type: "CHAMELEON_OPEN_FULL_STUDIO",
        siteKey: SITE_KEY,
        hostname: HOSTNAME
      });
    });

    btnPickAreaOnPage.addEventListener("click", (e) => {
      if (e && e.isTrusted === false) return;
      selectionController.start();
    });

    btnUndo.addEventListener("click", async (e) => {
      if (e && e.isTrusted === false) return;
      if (undoStack.length === 0) return;
      redoStack.push(deepClone(getActiveWorkingSiteConfig()));
      if (redoStack.length > MAX_DOCK_HISTORY_STEPS) redoStack.shift();
      draftSiteConfig = undoStack.pop();
      await applyWorkingConfigToPage();
      scheduleDockAutoSave();
      refreshInPageStudioDock();
    });

    btnRedo.addEventListener("click", async (e) => {
      if (e && e.isTrusted === false) return;
      if (redoStack.length === 0) return;
      undoStack.push(deepClone(getActiveWorkingSiteConfig()));
      if (undoStack.length > MAX_DOCK_HISTORY_STEPS) undoStack.shift();
      draftSiteConfig = redoStack.pop();
      await applyWorkingConfigToPage();
      scheduleDockAutoSave();
      refreshInPageStudioDock();
    });

    btnResetArea.addEventListener("click", async (e) => {
      if (e && e.isTrusted === false) return;
      pushUndoSnapshot();
      const cfg = deepClone(getActiveWorkingSiteConfig());
      if (cfg.components && cfg.components[studioSelectedCompId]) {
        delete cfg.components[studioSelectedCompId];
      }
      draftSiteConfig = cfg;
      await applyWorkingConfigToPage();
      scheduleDockAutoSave();
      refreshInPageStudioDock();
    });

    btnDiscardDraft.addEventListener("click", async (e) => {
      if (e && e.isTrusted === false) return;
      clearDockAutoSaveTimer();
      draftSiteConfig = null;
      undoStack.length = 0;
      redoStack.length = 0;
      lastConflictWarning = null;
      await applyWorkingConfigToPage();
      refreshInPageStudioDock();
    });

    btnSaveDraft.addEventListener("click", async (e) => {
      if (e && e.isTrusted === false) return;
      clearDockAutoSaveTimer();
      const toSave = draftSiteConfig ? deepClone(draftSiteConfig) : deepClone(savedSiteConfig);
      const res = await sendExtensionMessage({
        type: "CHAMELEON_SAVE_SITE_CONFIG",
        siteKey: SITE_KEY,
        hostname: HOSTNAME,
        siteConfig: toSave,
        expectedRevision: savedSiteConfig.revision,
        baseComponents: savedSiteConfig.components
      });

      if (res && res.conflict) {
        lastConflictWarning = res.error || "Conflict detected with another tab.";
        refreshInPageStudioDock();
        return;
      }

      if (!res || res.ok === false) {
        lastConflictWarning = res?.error || "Save failed.";
        refreshInPageStudioDock();
        return;
      }

      if (res.siteConfig) {
        savedSiteConfig = deepClone(res.siteConfig);
      } else {
        savedSiteConfig = toSave;
      }
      draftSiteConfig = null;
      lastConflictWarning = null;
      await applyWorkingConfigToPage();
      refreshInPageStudioDock();
    });

    const sliderBindings = [
      ["dockOpacity", "dockOpacityVal", "opacity", "%"],
      ["dockBrightness", "dockBrightnessVal", "brightness", "%"],
      ["dockContrast", "dockContrastVal", "contrast", "%"],
      ["dockBlur", "dockBlurVal", "blur", "px"],
      ["dockDimmer", "dockDimmerVal", "tintOpacity", "%"]
    ];

    let dockSliderRaf = null;
    for (const [sliderId, valId, prop, unit] of sliderBindings) {
      const sliderEl = $(sliderId);
      let sliderUndoCaptured = false;
      const capturePreSliderUndo = () => {
        if (!sliderUndoCaptured) {
          pushUndoSnapshot();
          sliderUndoCaptured = true;
        }
      };
      sliderEl.addEventListener("pointerdown", (e) => {
        if (e && e.isTrusted === false) return;
        capturePreSliderUndo();
      });
      sliderEl.addEventListener("keydown", (e) => {
        if (e && e.isTrusted === false) return;
        if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
          capturePreSliderUndo();
        }
      });
      sliderEl.addEventListener("change", () => {
        sliderUndoCaptured = false;
      });
      sliderEl.addEventListener("input", (e) => {
        if (e && e.isTrusted === false) return;
        capturePreSliderUndo();
        const val = Number(e.target.value);
        $(valId).textContent = `${val}${unit}`;
        const cfg = deepClone(getActiveWorkingSiteConfig());
        if (!cfg.components) cfg.components = {};
        if (!cfg.components[studioSelectedCompId]) {
          const disc = ChameleonSelectionEngine.discoverPageComponents(document, window, cfg.components);
          const found = disc.components.find((c) => c.id === studioSelectedCompId) || disc.components[0];
          cfg.components[studioSelectedCompId] = createDefaultComponentCustomization(
            found.locator,
            found.suitability
          );
        }
        cfg.components[studioSelectedCompId][prop] = val;
        draftSiteConfig = cfg;
        updateDockDraftStateBanner();
        scheduleDockAutoSave();
        if (!dockSliderRaf) {
          dockSliderRaf = requestAnimationFrame(async () => {
            dockSliderRaf = null;
            await applyWorkingConfigToPage();
          });
        }
      });
    }

    refreshInPageStudioDock();
  }

  function updateDockDraftStateBanner() {
    if (!studioShadow) return;
    const banner = studioShadow.getElementById("draftStateBanner");
    const text = studioShadow.getElementById("draftStateText");
    const btnUndo = studioShadow.getElementById("btnUndo");
    const btnRedo = studioShadow.getElementById("btnRedo");
    if (btnUndo) btnUndo.disabled = undoStack.length === 0;
    if (btnRedo) btnRedo.disabled = redoStack.length === 0;
    if (lastConflictWarning) {
      banner.classList.remove("saved");
      text.textContent = lastConflictWarning;
      return;
    }
    const unsaved = hasUnsavedChanges();
    banner.classList.toggle("saved", !unsaved);
    text.textContent = unsaved ? "Auto-saving…" : "Auto-saved";
  }

  function refreshInPageStudioDock() {
    if (!studioShadow || !isStudioOpen) return;
    const $ = (id) => studioShadow.getElementById(id);
    const activeCfg = getActiveWorkingSiteConfig();
    const discovery = ChameleonSelectionEngine.discoverPageComponents(document, window, activeCfg.components);
    const areaList = $("dockAreaList");
    areaList.replaceChildren();

    for (const item of discovery.components) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "area-item" + (item.id === studioSelectedCompId ? " selected" : "");
      const compCfg = activeCfg.components?.[item.id];
      const count = compCfg?.playlist?.length || (compCfg?.activeMediaId ? 1 : 0);

      const labelSpan = document.createElement("span");
      labelSpan.textContent = item.label;

      const metaSpan = document.createElement("span");
      metaSpan.style.cssText = "font-size:10.5px;color:#94a3b8;";
      metaSpan.textContent = count > 0 ? `${count} media` : item.dimensionsText;

      btn.append(labelSpan, metaSpan);
      btn.addEventListener("click", (e) => {
        if (e && e.isTrusted === false) return;
        studioSelectedCompId = item.id;
        flashComponentOutline(item.id);
        refreshInPageStudioDock();
      });
      areaList.appendChild(btn);
    }

    const compCfg = activeCfg.components?.[studioSelectedCompId] || {
      opacity: 85,
      brightness: 100,
      contrast: 100,
      blur: 0,
      tintOpacity: 20
    };

    $("dockOpacity").value = compCfg.opacity ?? 85;
    $("dockOpacityVal").textContent = `${compCfg.opacity ?? 85}%`;
    $("dockBrightness").value = compCfg.brightness ?? 100;
    $("dockBrightnessVal").textContent = `${compCfg.brightness ?? 100}%`;
    $("dockContrast").value = compCfg.contrast ?? 100;
    $("dockContrastVal").textContent = `${compCfg.contrast ?? 100}%`;
    $("dockBlur").value = compCfg.blur ?? 0;
    $("dockBlurVal").textContent = `${compCfg.blur ?? 0}px`;
    $("dockDimmer").value = compCfg.tintOpacity ?? 20;
    $("dockDimmerVal").textContent = `${compCfg.tintOpacity ?? 20}%`;

    updateDockDraftStateBanner();
  }

  // =========================================================================
  // 5. MESSAGE HANDLERS FOR POPUP & FULL 3-PANEL VISUAL STUDIO
  // =========================================================================
  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message.type !== "string") return false;

      handleContentMessage(message)
        .then((res) => sendResponse({ ok: true, ...res }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));

      return true;
    });
  }

  function removeAudioGesturePrompt() {
    if (audioGesturePromptHost) {
      try { audioGesturePromptHost.remove(); } catch (_) {}
    }
    audioGesturePromptHost = null;
  }

  function showAudioGesturePrompt(compId) {
    // Intentionally a clean no-op: ChameleonBG does not inject playback buttons into third-party websites.
    return { shown: false, error: "In-page prompt disabled to preserve third-party website DOM integrity." };
  }

  async function handleContentMessage(message) {
    if (!runtimeAuthorized && !["CHAMELEON_RELOAD_SETTINGS", "CHAMELEON_SITE_ACCESS_DISABLED", "CHAMELEON_SITE_PERMISSION_REVOKED"].includes(message.type)) {
      // A new injection can receive a user action before its first async startup has finished.
      await initializeFromExtensionStorage();
      if (!runtimeAuthorized) return { ok: false, error: "ChameleonBG is not enabled for this site." };
    }

    switch (message.type) {
      case "CHAMELEON_SITE_ACCESS_DISABLED": {
        if (message.origin && normalizeOriginForCompare(message.origin) !== normalizeOriginForCompare(window.location.origin)) {
          return { ignored: true };
        }
        await deactivatePageRuntime();
        return { deactivated: true };
      }

      case "CHAMELEON_SITE_PERMISSION_REVOKED": {
        const removed = Array.isArray(message.removedOrigins) ? message.removedOrigins : [];
        const currentNorm = normalizeOriginForCompare(window.location.origin);
        if (!removed.some((o) => normalizeOriginForCompare(o) === currentNorm)) return { ignored: true };
        await deactivatePageRuntime();
        return { deactivated: true, permissionRevoked: true };
      }

      case "CHAMELEON_TOGGLE_STUDIO": {
        if (isStudioOpen && !message.forceOpen) {
          closeInPageStudioDock();
        } else {
          mountInPageStudioDock();
        }
        return { isOpen: isStudioOpen };
      }

      case "CHAMELEON_START_LIVE_PICKER": {
        const pickerActive = selectionController.start() === true;
        return pickerActive
          ? { pickerActive: true }
          : { pickerActive: false, error: "The page selector could not be started." };
      }

      case "CHAMELEON_CANCEL_LIVE_PICKER": {
        selectionController.stop();
        return { pickerActive: false };
      }

      case "CHAMELEON_GET_SITE_STATUS": {
        const activeCfg = getActiveWorkingSiteConfig();
        const discovery = ChameleonSelectionEngine.discoverPageComponents(document, window, activeCfg.components);
        const diagnostics = renderer.getDiagnostics();
        return {
          siteKey: SITE_KEY,
          hostname: HOSTNAME,
          pageTitle: document.title || HOSTNAME,
          savedSiteConfig,
          workingSiteConfig: activeCfg,
          hasUnsavedChanges: hasUnsavedChanges(),
          undoDepth: undoStack.length,
          globalSettings,
          components: discovery.components.map(({ element, ...rest }) => rest),
          frameNotices: discovery.frameNotices,
          diagnostics
        };
      }

      case "CHAMELEON_GET_PREVIEW_BOUNDS": {
        const compId = typeof message.compId === "string" ? message.compId : "";
        if (!compId || compId.length > 300) return { viewport: null, rect: null };
        return getPreviewBounds(compId);
      }

      case "CHAMELEON_HIGHLIGHT_COMPONENT": {
        flashComponentOutline(message.compId);
        return { highlighted: message.compId };
      }

      case "CHAMELEON_HIGHLIGHT_LOCATOR": {
        const locator = message.locator && typeof message.locator === "object" ? message.locator : null;
        if (!locator) return { highlighted: false };
        let targetEl = null;
        if (locator.isWholePage || locator.id === "root_page") {
          targetEl = document.body;
        } else {
          const resolved = ChameleonSelectionEngine.resolveComponentLocator(locator, document, window);
          targetEl = resolved?.element || null;
        }
        return { highlighted: flashElementOutline(targetEl, message.scrollIntoView === true) };
      }

      case "CHAMELEON_CAPTURE_DOM_TREE": {
        const activeCfg = getActiveWorkingSiteConfig();
        const maxNodes = Math.max(50, Math.min(400, Number(message.maxNodes) || 320));
        const snapshot = ChameleonSelectionEngine.captureDomTreeSnapshot(document, window, {
          maxNodes,
          savedComponentsMap: activeCfg?.components || {}
        });
        return {
          ...snapshot,
          siteKey: SITE_KEY,
          hostname: HOSTNAME
        };
      }

      case "CHAMELEON_YIELD_AUDIO_FOCUS": {
        if (renderer && renderer.videoPlaybackManager) {
          const targetCompId = renderer.videoPlaybackManager.mixedAudioEnabled ? null : message.compId;
          renderer.videoPlaybackManager.yieldAudioFocus(targetCompId);
        }
        return { ok: true, yielded: true };
      }

      case "CHAMELEON_SHOW_AUDIO_GESTURE_PROMPT": {
        return showAudioGesturePrompt(message.compId);
      }

      case "CHAMELEON_SET_CAPTURE_MASK": {
        const masked = message.masked === true;
        if (masked) {
          document.documentElement?.setAttribute("data-chameleon-capturing", "true");
          await new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 40)));
          });
        } else {
          document.documentElement?.removeAttribute("data-chameleon-capturing");
        }
        return { ok: true, masked };
      }

      case "CHAMELEON_CAPTURE_DOM_PAINT_SNAPSHOT": {
        return captureDomPaintSnapshot();
      }

      case "CHAMELEON_PREVIEW_DRAFT_CONFIG": {
        if (message.recordUndo) {
          pushUndoSnapshot();
        }
        draftSiteConfig = deepClone(message.siteConfig);
        const diagnostics = await applyWorkingConfigToPage();
        if (isStudioOpen) refreshInPageStudioDock();
        return {
          hasUnsavedChanges: hasUnsavedChanges(),
          undoDepth: undoStack.length,
          diagnostics
        };
      }

      case "CHAMELEON_UNDO_DRAFT": {
        if (undoStack.length > 0) {
          draftSiteConfig = undoStack.pop();
          await applyWorkingConfigToPage();
          if (isStudioOpen) refreshInPageStudioDock();
        }
        return {
          workingSiteConfig: getActiveWorkingSiteConfig(),
          hasUnsavedChanges: hasUnsavedChanges(),
          undoDepth: undoStack.length
        };
      }

      case "CHAMELEON_COMMIT_SITE_CONFIG": {
        clearDockAutoSaveTimer();
        const toSave = message.siteConfig ? deepClone(message.siteConfig) : (draftSiteConfig ? deepClone(draftSiteConfig) : deepClone(savedSiteConfig));
        const saveRes = await sendExtensionMessage({
          type: "CHAMELEON_SAVE_SITE_CONFIG",
          siteKey: SITE_KEY,
          hostname: HOSTNAME,
          siteConfig: toSave,
          expectedRevision: message.expectedRevision !== undefined ? message.expectedRevision : savedSiteConfig.revision,
          baseComponents: savedSiteConfig.components,
          forceOverwrite: Boolean(message.forceOverwrite)
        });

        if (saveRes && saveRes.conflict) {
          return {
            ok: false,
            conflict: true,
            currentConfig: saveRes.currentConfig,
            error: saveRes.error
          };
        }

        if (!saveRes || saveRes.ok === false) {
          return {
            ok: false,
            error: saveRes?.error || "Failed to save site configuration."
          };
        }

        if (saveRes.siteConfig) {
          savedSiteConfig = deepClone(saveRes.siteConfig);
        } else {
          savedSiteConfig = toSave;
        }
        draftSiteConfig = null;
        const diagnostics = await applyWorkingConfigToPage();
        if (isStudioOpen) refreshInPageStudioDock();
        return {
          conflict: false,
          savedSiteConfig,
          hasUnsavedChanges: false,
          diagnostics
        };
      }

      case "CHAMELEON_DISCARD_DRAFT_CONFIG": {
        clearDockAutoSaveTimer();
        draftSiteConfig = null;
        undoStack.length = 0;
        redoStack.length = 0;
        const diagnostics = await applyWorkingConfigToPage();
        if (isStudioOpen) refreshInPageStudioDock();
        return {
          savedSiteConfig,
          workingSiteConfig: savedSiteConfig,
          hasUnsavedChanges: false,
          diagnostics
        };
      }

      case "CHAMELEON_APPLY_QUICK_PRESET": {
        const compId = message.compId || message.selectorKey || "root_page";
        const presetId = message.presetId;
        pushUndoSnapshot();
        const nextCfg = deepClone(getActiveWorkingSiteConfig());
        if (!nextCfg.components) nextCfg.components = {};
        if (!nextCfg.components[compId]) {
          const locator = ChameleonSelectionEngine.createComponentLocator(document.body, window);
          nextCfg.components[compId] = createDefaultComponentCustomization(
            locator,
            ChameleonSelectionEngine.assessElementSuitability(document.body, window)
          );
        }
        const comp = nextCfg.components[compId];
        if (!Array.isArray(comp.playlist)) comp.playlist = [];
        if (!comp.playlist.includes(presetId)) comp.playlist.push(presetId);
        comp.activeMediaId = presetId;
        comp.enabled = true;

        const saveRes = await sendExtensionMessage({
          type: "CHAMELEON_SAVE_SITE_CONFIG",
          siteKey: SITE_KEY,
          hostname: HOSTNAME,
          siteConfig: nextCfg,
          expectedRevision: savedSiteConfig.revision,
          baseComponents: savedSiteConfig.components
        });

        if (saveRes && saveRes.siteConfig) {
          savedSiteConfig = deepClone(saveRes.siteConfig);
        } else {
          savedSiteConfig = nextCfg;
        }
        draftSiteConfig = null;
        const diagnostics = await applyWorkingConfigToPage();
        return { diagnostics };
      }

      case "CHAMELEON_MEDIA_DELETED": {
        const deletedId = message.mediaId;
        sessionBlobCache.delete(deletedId);
        const pruneInMem = (cfg) => {
          if (!cfg || !cfg.components) return;
          for (const comp of Object.values(cfg.components)) {
            if (!comp || typeof comp !== "object") continue;
            if (Array.isArray(comp.playlist)) {
              comp.playlist = comp.playlist.filter((id) => id !== deletedId);
            }
            if (comp.activeMediaId === deletedId) {
              comp.activeMediaId = (Array.isArray(comp.playlist) && comp.playlist.length > 0) ? comp.playlist[0] : null;
            }
            if (Array.isArray(comp.groups)) {
              for (const grp of comp.groups) {
                if (!grp || typeof grp !== "object") continue;
                if (Array.isArray(grp.playlist)) {
                  grp.playlist = grp.playlist.filter((id) => id !== deletedId);
                }
                if (grp.activeMediaId === deletedId) {
                  grp.activeMediaId = (Array.isArray(grp.playlist) && grp.playlist.length > 0) ? grp.playlist[0] : null;
                }
              }
            }
          }
        };
        pruneInMem(savedSiteConfig);
        pruneInMem(draftSiteConfig);
        await applyWorkingConfigToPage();
        return { cleanedMediaId: deletedId };
      }

      case "CHAMELEON_ALARM_TICK": {
        if (document.hidden) {
          await renderer.tickUnifiedPlaylistScheduler(true);
        }
        return { ticked: true };
      }

      case "CHAMELEON_RELOAD_SETTINGS": {
        clearDockAutoSaveTimer();
        unresolvedLocatorBackoffMs = 0;
        if (message.siteConfig) {
          savedSiteConfig = deepClone(message.siteConfig);
          draftSiteConfig = null;
        }
        await initializeFromExtensionStorage();
        return { reloaded: true };
      }

      default:
        return { ok: false, error: `Unsupported content message type: ${message.type}` };
    }
  }

  // =========================================================================
  // 6. DYNAMIC WEBSITE / SPA OBSERVATION & INITIALIZATION
  // =========================================================================
  let mutationTimer = null;
  let unresolvedLocatorBackoffMs = 0;

  function getEligibleComponentCount(cfg) {
    if (!cfg || cfg.enabled === false || !cfg.components) return 0;
    let count = 0;
    for (const comp of Object.values(cfg.components)) {
      if (!comp || comp.enabled === false) continue;
      const hasPlaylist = Array.isArray(comp.playlist) && comp.playlist.filter(Boolean).length > 0;
      const hasMedia = hasPlaylist || Boolean(comp.activeMediaId);
      const hasColor = Boolean(comp.backgroundColor || comp.color);
      if (hasMedia || hasColor) count++;
    }
    return count;
  }

  function scheduleDetachedTargetCheck() {
    if (!runtimeAuthorized || mutationTimer || !globalSettings.extensionEnabled) return;
    const activeCfg = getActiveWorkingSiteConfig();
    if (!activeCfg || activeCfg.enabled === false || !activeCfg.components || Object.keys(activeCfg.components).length === 0) {
      unresolvedLocatorBackoffMs = 0;
      return;
    }

    const activeLayers = renderer.getActiveLayers();
    let hasDetachedLayer = false;
    for (const [, layer] of activeLayers.entries()) {
      if (!layer.targetEl || !layer.targetEl.isConnected || (layer.wrapEl && !layer.targetEl.contains(layer.wrapEl))) {
        hasDetachedLayer = true;
        break;
      }
    }
    const eligibleCount = getEligibleComponentCount(activeCfg);
    if (!hasDetachedLayer && eligibleCount <= activeLayers.size) {
      unresolvedLocatorBackoffMs = 0;
      return;
    }

    const delayMs = hasDetachedLayer ? 280 : Math.max(280, unresolvedLocatorBackoffMs);
    if (hasDetachedLayer) unresolvedLocatorBackoffMs = 0;

    mutationTimer = setTimeout(() => {
      mutationTimer = null;
      if (!runtimeAuthorized || !globalSettings.extensionEnabled) return;
      const curCfg = getActiveWorkingSiteConfig();
      if (!curCfg || curCfg.enabled === false || !curCfg.components) return;

      const curLayers = renderer.getActiveLayers();
      let detachedNow = false;
      for (const [, layer] of curLayers.entries()) {
        if (!layer.targetEl || !layer.targetEl.isConnected || (layer.wrapEl && !layer.targetEl.contains(layer.wrapEl))) {
          detachedNow = true;
          break;
        }
      }

      const curEligibleCount = getEligibleComponentCount(curCfg);
      if (!detachedNow && curEligibleCount <= curLayers.size) {
        unresolvedLocatorBackoffMs = 0;
        return;
      }

      applyWorkingConfigToPage()
        .then(() => {
          const afterCount = renderer.getActiveLayers().size;
          if (!detachedNow && curEligibleCount > afterCount) {
            unresolvedLocatorBackoffMs = unresolvedLocatorBackoffMs
              ? Math.min(4000, unresolvedLocatorBackoffMs * 2)
              : 500;
          } else {
            unresolvedLocatorBackoffMs = 0;
          }
        })
        .catch(() => {});
    }, delayMs);
  }

  const domObserver = new MutationObserver((mutations) => {
    if (!runtimeAuthorized) return;
    for (const m of mutations) {
      if (!m.target || ChameleonSelectionEngine.isExtensionOwnedElement(m.target)) continue;
      const hasNonOwnedAdded = Array.from(m.addedNodes || []).some((n) => !ChameleonSelectionEngine.isExtensionOwnedElement(n));
      const hasNonOwnedRemoved = Array.from(m.removedNodes || []).some((n) => !ChameleonSelectionEngine.isExtensionOwnedElement(n));
      if (hasNonOwnedAdded || hasNonOwnedRemoved) {
        scheduleDetachedTargetCheck();
        break;
      }
    }
  });

  function setupSpaNavigationListeners() {
    if (runtimeAuthorized && !pageObserverConnected) {
      if (document.body) {
        try {
          domObserver.observe(document.body, { childList: true, subtree: true });
          pageObserverConnected = true;
        } catch (_) {}
      } else {
        document.addEventListener("DOMContentLoaded", () => {
          if (runtimeAuthorized && document.body && !pageObserverConnected) {
            try {
              domObserver.observe(document.body, { childList: true, subtree: true });
              pageObserverConnected = true;
            } catch (_) {}
          }
        }, { once: true });
      }
    }
    if (spaListenersBound) return;
    spaListenersBound = true;
    window.addEventListener("popstate", () => {
      unresolvedLocatorBackoffMs = 0;
      if (runtimeAuthorized) scheduleDetachedTargetCheck();
    });
    window.addEventListener("hashchange", () => {
      unresolvedLocatorBackoffMs = 0;
      if (runtimeAuthorized) scheduleDetachedTargetCheck();
    });
    window.addEventListener("pagehide", () => {
      if (mutationTimer) {
        clearTimeout(mutationTimer);
        mutationTimer = null;
      }
      if (pageObserverConnected) {
        domObserver.disconnect();
        pageObserverConnected = false;
      }
      for (const cancelFn of Array.from(activeUploadCancelers)) {
        try { cancelFn(); } catch (_) {}
      }
      activeUploadCancelers.clear();
      if (mediaPort) {
        try { mediaPort.disconnect(); } catch (_) {}
        mediaPort = null;
      }
      for (const [transferId, entry] of Array.from(pendingPortTransfers.entries())) {
        cleanupPendingTransfer(transferId);
        try { entry.reject(new Error("Page hidden during media transfer.")); } catch (_) {}
      }
    });
    window.addEventListener("pageshow", () => {
      if (!runtimeAuthorized) initializeFromExtensionStorage();
      else setupSpaNavigationListeners();
    });
  }

  async function deactivatePageRuntime() {
    authorizationGeneration += 1;
    runtimeAuthorized = false;
    clearDockAutoSaveTimer();
    unresolvedLocatorBackoffMs = 0;
    draftSiteConfig = null;
    undoStack.length = 0;
    redoStack.length = 0;
    savedSiteConfig = { ...savedSiteConfig, enabled: false };
    if (mutationTimer) {
      clearTimeout(mutationTimer);
      mutationTimer = null;
    }
    if (highlightTimeoutId) {
      clearTimeout(highlightTimeoutId);
      highlightTimeoutId = null;
    }
    if (highlightOverlayEl) {
      highlightOverlayEl.remove();
      highlightOverlayEl = null;
    }
    if (pageObserverConnected) {
      domObserver.disconnect();
      pageObserverConnected = false;
    }
    selectionController.stop();
    removeAudioGesturePrompt();
    if (studioHost) closeInPageStudioDock();
    try { renderer.destroyAll(); } catch (_) {
      try { await renderer.applySiteCustomizations({ ...savedSiteConfig, enabled: false }, globalSettings, ChameleonSelectionEngine); } catch (_) {}
    }
    sessionBlobCache.clear();
    for (const cancelFn of Array.from(activeUploadCancelers)) {
      try { cancelFn(); } catch (_) {}
    }
    activeUploadCancelers.clear();
    if (mediaPort) {
      try { mediaPort.disconnect(); } catch (_) {}
      mediaPort = null;
    }
    for (const [transferId, entry] of Array.from(pendingPortTransfers.entries())) {
      cleanupPendingTransfer(transferId);
      try { entry.reject(new Error("Site access was disabled during media transfer.")); } catch (_) {}
    }
  }

  function initializeFromExtensionStorage() {
    const generation = authorizationGeneration;
    if (initializationPromise && initializationGeneration === generation) return initializationPromise;
    initializationGeneration = generation;
    const task = (async () => {
      const access = await sendExtensionMessage({ type: "CHAMELEON_GET_PAGE_ACCESS_STATE" });
      if (generation !== authorizationGeneration) return { allowed: false, stale: true };
      if (!access || !access.ok || access.allowed !== true) {
        await deactivatePageRuntime();
        return { allowed: false, reason: access?.reason || access?.error || "Site access is not enabled." };
      }

      runtimeAuthorized = true;
      setupSpaNavigationListeners();
      await migrateLegacyPageIndexedDBIfPresent(generation);
      if (generation !== authorizationGeneration || !runtimeAuthorized) return { allowed: false, stale: true };
      const overview = await sendExtensionMessage({
        type: "CHAMELEON_GET_OVERVIEW",
        siteKey: SITE_KEY,
        hostname: HOSTNAME
      });
      if (generation !== authorizationGeneration || !runtimeAuthorized) return { allowed: false, stale: true };
      if (overview && overview.ok) {
        if (overview.globalSettings) globalSettings = overview.globalSettings;
        const exactConfig = overview.hostnameConfig || overview.exactSiteConfig || null;
        if (exactConfig) savedSiteConfig = exactConfig;
        else savedSiteConfig = {
          siteKey: SITE_KEY,
          hostname: HOSTNAME,
          matchScope: "origin",
          enabled: true,
          revision: 0,
          components: {}
        };
      }
      if (generation !== authorizationGeneration || !runtimeAuthorized) return { allowed: false, stale: true };
      await applyWorkingConfigToPage();
      return { allowed: true };
    })();
    initializationPromise = task.finally(() => {
      if (initializationPromise === wrappedTask) {
        initializationPromise = null;
        initializationGeneration = -1;
      }
    });
    const wrappedTask = initializationPromise;
    return wrappedTask;
  }

  initializeFromExtensionStorage();
})();
