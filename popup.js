/**
 * ChameleonBG v2.0.5 — Compact Popup Controller (`popup.js`)
 *
 * Hardening improvements in v2.0.1:
 * - Zero `innerHTML` usage (`replaceChildren()` + `createElement`).
 * - Origin-scoped site identity (`siteKey: https://example.com:8443`) passed to `background.js`
 *   and `studio.html` so different protocols and ports do not collide.
 */

/* global ChameleonStorageService, chrome */
(() => {
  "use strict";

  const previewObjectUrls = new Set();
  let stripRenderSeq = 0;

  function cleanupPreviewUrls() {
    for (const u of previewObjectUrls) {
      try { URL.revokeObjectURL(u); } catch (_) {}
    }
    previewObjectUrls.clear();
  }

  window.addEventListener("pagehide", cleanupPreviewUrls);

  function sendMessage(payload) {
    return new Promise((resolve) => {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
        return resolve({ ok: false });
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

  document.addEventListener("DOMContentLoaded", async () => {
    const siteHostLabel = document.getElementById("siteHostLabel");
    const siteEnableCheckbox = document.getElementById("siteEnableCheckbox");
    const unsupportedNotice = document.getElementById("unsupportedNotice");
    const unsupportedReasonText = document.getElementById("unsupportedReasonText");
    const customizationStatusText = document.getElementById("customizationStatusText");
    const btnOpenVisualEditor = document.getElementById("btnOpenVisualEditor");
    const btnSelectOnPage = document.getElementById("btnSelectOnPage");
    const btnOpenMediaLibrary = document.getElementById("btnOpenMediaLibrary");
    const btnOpenSettings = document.getElementById("btnOpenSettings");
    const btnOpenWebsites = document.getElementById("btnOpenWebsites");
    const btnResetSite = document.getElementById("btnResetSite");
    const btnRevokeSiteAccess = document.getElementById("btnRevokeSiteAccess");
    const savedMediaStrip = document.getElementById("savedMediaStrip");
    const storageUsageText = document.getElementById("storageUsageText");
    const consentPanel = document.getElementById("siteConsentPanel");
    const consentHostname = document.getElementById("siteConsentHostname");
    const consentOrigin = document.getElementById("siteConsentOrigin");
    const btnConfirmSiteEnable = document.getElementById("btnConfirmSiteEnable");
    const btnKeepSiteDisabled = document.getElementById("btnKeepSiteDisabled");
    const consentFeedback = document.getElementById("siteConsentFeedback");
    const siteAccessStateText = document.getElementById("siteAccessStateText");

    let activeTab = null;
    try {
      if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.query) {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        activeTab = tabs[0] || null;
      }
    } catch (_) {}

    let capability = await sendMessage({
      type: "CHAMELEON_CHECK_TAB_CAPABILITY",
      tabId: activeTab?.id
    });

    const currentSiteKey = capability.siteKey || capability.origin || "https://local-page";
    const currentHostname = capability.hostname || "local-page";
    const siteOrigin = capability.origin || currentSiteKey;
    const permissionPattern = capability.originPattern || null;
    const popupActiveControls = document.getElementById("popupActiveControls");
    siteHostLabel.textContent = capability.supported ? currentHostname : "Browser Page";
    consentHostname.textContent = currentHostname;
    consentOrigin.textContent = siteOrigin;

    if (!capability.supported) {
      unsupportedNotice.hidden = false;
      unsupportedReasonText.textContent = "Browser pages like Settings or New Tab can't be customized. Visit any website to add a wallpaper!";
      siteEnableCheckbox.disabled = true;
      btnOpenVisualEditor.disabled = true;
      btnSelectOnPage.disabled = true;
      btnRevokeSiteAccess.hidden = true;
      siteAccessStateText.hidden = true;
      if (popupActiveControls) popupActiveControls.hidden = true;
    }

    const overview = await sendMessage({
      type: "CHAMELEON_GET_OVERVIEW",
      siteKey: currentSiteKey,
      hostname: currentHostname
    });

    // Do not accidentally show a theme inherited from another origin as if it were
    // this site's own profile. Cross-subdomain inheritance is a later feature.
    let siteCfg = overview.exactSiteConfig || {
      siteKey: currentSiteKey,
      hostname: currentHostname,
      matchScope: "origin",
      enabled: false,
      revision: 0,
      components: {}
    };
    let permissionGranted = capability.permissionGranted === true;
    let consentAccepted = capability.consentAccepted === true;
    let siteEnabled = capability.siteEnabled === true;
    let runtimeEnabled = capability.runtimeEnabled === true;
    let extensionGloballyEnabled = capability.extensionGloballyEnabled !== false;
    let siteAccess = capability.siteAccess || overview.siteAccess || null;

    function setFeedback(message, isError = false) {
      consentFeedback.textContent = message;
      consentFeedback.hidden = !message;
      consentFeedback.dataset.state = isError ? "error" : "success";
    }

    function renderAccessState() {
      siteEnableCheckbox.checked = siteEnabled;
      siteEnableCheckbox.disabled = !capability.supported || (!extensionGloballyEnabled && !siteEnabled);
      btnOpenVisualEditor.disabled = !runtimeEnabled;
      btnSelectOnPage.disabled = !runtimeEnabled;
      btnRevokeSiteAccess.hidden = !(permissionGranted || capability.persistentHostPermissionPresent) || !capability.supported;

      const needsFirstTimeEnable = capability.supported && extensionGloballyEnabled && (!permissionGranted || !consentAccepted);
      if (popupActiveControls) {
        popupActiveControls.hidden = !runtimeEnabled;
      }

      if (!capability.supported) {
        siteAccessStateText.hidden = true;
      } else if (!extensionGloballyEnabled) {
        siteAccessStateText.hidden = false;
        siteAccessStateText.textContent = "ChameleonBG is paused everywhere. Turn it back on in Settings.";
        siteAccessStateText.dataset.state = "off";
      } else if (runtimeEnabled) {
        siteAccessStateText.hidden = false;
        siteAccessStateText.textContent = "On for this site";
        siteAccessStateText.dataset.state = "enabled";
      } else if (siteEnabled && capability.injectionError) {
        siteAccessStateText.hidden = false;
        siteAccessStateText.textContent = "Reload this tab to start customizing.";
        siteAccessStateText.dataset.state = "error";
      } else if (needsFirstTimeEnable) {
        siteAccessStateText.hidden = true;
        consentPanel.hidden = false;
      } else {
        siteAccessStateText.hidden = false;
        siteAccessStateText.textContent = "Paused on this site — flip the switch above to turn it back on.";
        siteAccessStateText.dataset.state = "off";
      }
    }

    function showConsentPanel() {
      consentPanel.hidden = false;
      setFeedback("");
      btnConfirmSiteEnable.focus();
    }

    function hideConsentPanel() {
      consentPanel.hidden = true;
      setFeedback("");
    }

    if (overview.storageStats) {
      const st = overview.storageStats;
      storageUsageText.textContent = `${st.itemCount} saved • ${st.formattedTotal} used`;
    }

    const stripContext = {
      siteKey: currentSiteKey,
      hostname: currentHostname,
      onSiteConfigUpdated: (updatedCfg) => {
        siteCfg = updatedCfg || siteCfg;
        updateCustomizationStatus();
      },
      onError: (msg) => {
        siteAccessStateText.hidden = false;
        siteAccessStateText.textContent = msg;
        siteAccessStateText.dataset.state = "error";
      }
    };

    updateCustomizationStatus();
    renderAccessState();
    await renderSavedMediaStrip(savedMediaStrip, overview.mediaItems || [], activeTab, runtimeEnabled, stripContext);

    function updateCustomizationStatus() {
      const configuredEntries = Object.values(siteCfg?.components || {}).filter(
        (c) => c && c.enabled !== false && ((c.playlist && c.playlist.length > 0) || c.activeMediaId)
      );
      if (configuredEntries.length > 0) {
        customizationStatusText.textContent = configuredEntries.length === 1
          ? `1 area (${configuredEntries[0].friendlyName || "Customized"})`
          : `${configuredEntries.length} areas customized`;
        btnResetSite.hidden = false;
      } else {
        customizationStatusText.textContent = "None configured";
        btnResetSite.hidden = true;
      }
    }

    async function enableSite(acceptedPolicyWarning) {
      if (!activeTab?.id || !capability.supported) return;
      const response = await sendMessage({
        type: "CHAMELEON_ENABLE_SITE",
        tabId: activeTab.id,
        siteKey: currentSiteKey,
        acceptedPolicyWarning: acceptedPolicyWarning === true,
        permissionRequestConfirmed: acceptedPolicyWarning === true
      });
      if (!response.ok || response.error) {
        siteEnabled = false;
        runtimeEnabled = false;
        siteEnableCheckbox.checked = false;
        setFeedback(response.error || "Could not enable ChameleonBG on this site.", true);
        renderAccessState();
        return false;
      }

      siteEnabled = response.enabled === true;
      permissionGranted = true;
      consentAccepted = true;
      siteAccess = { ...(siteAccess || {}), enabled: true, consentVersion: 1, consentAcceptedAt: siteAccess?.consentAcceptedAt || Date.now() };
      if (response.siteConfig) siteCfg = response.siteConfig;

      // Persisted consent and a granted permission do not prove injection succeeded.
      // Keep page-editing actions disabled until the page agent is actually available.
      const injectionReady = Boolean(response.injection && (response.injection.injected || (response.injection.alreadyLoaded && response.injection.acknowledged !== false)));
      runtimeEnabled = siteEnabled && extensionGloballyEnabled && injectionReady;
      capability.injectionError = injectionReady ? null : (response.warning || "The page agent could not be started. Reload the tab and try again.");
      hideConsentPanel();
      renderAccessState();
      await renderSavedMediaStrip(savedMediaStrip, overview.mediaItems || [], activeTab, runtimeEnabled, stripContext);
      if (response.warning || !injectionReady) {
        siteAccessStateText.hidden = false;
        siteAccessStateText.textContent = response.warning || "Site access is saved, but ChameleonBG could not start on this tab. Reload the page and try again.";
        siteAccessStateText.dataset.state = "error";
      }
      return true;
    }

    async function disableSite() {
      if (!activeTab?.id || !capability.supported) return;
      const response = await sendMessage({
        type: "CHAMELEON_DISABLE_SITE",
        tabId: activeTab.id,
        siteKey: currentSiteKey
      });
      if (!response.ok) {
        siteEnableCheckbox.checked = siteEnabled;
        siteAccessStateText.hidden = false;
        siteAccessStateText.textContent = response.error || "Could not turn off this site.";
        siteAccessStateText.dataset.state = "error";
        return;
      }
      siteEnabled = false;
      runtimeEnabled = false;
      if (response.siteConfig) siteCfg = response.siteConfig;
      siteAccess = { ...(siteAccess || {}), enabled: false };
      hideConsentPanel();
      renderAccessState();
      await renderSavedMediaStrip(savedMediaStrip, overview.mediaItems || [], activeTab, false, stripContext);
    }

    siteEnableCheckbox.addEventListener("change", async () => {
      if (siteEnableCheckbox.checked) {
        // First enable and any re-enable after permission revocation require the
        // explicit in-product policy warning plus a runtime host permission grant.
        if (!permissionGranted || !consentAccepted) {
          siteEnableCheckbox.checked = false;
          showConsentPanel();
        } else {
          await enableSite(false);
        }
      } else if (siteEnabled) {
        await disableSite();
      }
    });

    // Single consent click: ask the browser for host permission synchronously (it needs
    // the user gesture), record the intent first so the background can finish enabling even
    // if Firefox closes this popup while its permission prompt is shown.
    function requestHostPermissionFromGesture(pattern) {
      const browserApi = typeof browser !== "undefined" ? browser : null;
      if (browserApi && browserApi.permissions && browserApi.permissions.request) {
        return Promise.resolve(browserApi.permissions.request({ origins: [pattern] }));
      }
      return new Promise((resolve, reject) => {
        chrome.permissions.request({ origins: [pattern] }, (granted) => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve(granted === true);
        });
      });
    }

    btnConfirmSiteEnable.addEventListener("click", () => {
      if (!activeTab?.id || !permissionPattern || !capability.supported) {
        setFeedback("This page does not support site-specific permission requests.", true);
        return;
      }
      btnConfirmSiteEnable.disabled = true;
      btnKeepSiteDisabled.disabled = true;
      setFeedback("Approve the browser permission prompt to finish…");
      // Synchronous call preserves transient user activation for permissions.request.
      let permissionPromise;
      try { permissionPromise = requestHostPermissionFromGesture(permissionPattern); }
      catch (err) { permissionPromise = Promise.reject(err); }
      const intentWritten = sendMessage({ type: "CHAMELEON_BEGIN_ENABLE", tabId: activeTab.id, siteKey: currentSiteKey });

      (async () => {
        try {
          const granted = await permissionPromise;
          await intentWritten;
          if (!granted) {
            await sendMessage({ type: "CHAMELEON_CANCEL_ENABLE", tabId: activeTab.id, siteKey: currentSiteKey });
            setFeedback("Browser access was not granted. ChameleonBG stays off for this site.", true);
            return;
          }
          let ok = await enableSite(true);
          if (!ok) {
            // The background may already have finished enabling from the recorded intent.
            const recheck = await sendMessage({ type: "CHAMELEON_CHECK_TAB_CAPABILITY", tabId: activeTab.id });
            if (recheck && recheck.runtimeEnabled === true) {
              capability = recheck;
              permissionGranted = true; consentAccepted = true; siteEnabled = true; runtimeEnabled = true;
              hideConsentPanel();
              renderAccessState();
              await renderSavedMediaStrip(savedMediaStrip, overview.mediaItems || [], activeTab, true, stripContext);
              ok = true;
            }
          }
          await sendMessage({ type: "CHAMELEON_CANCEL_ENABLE", tabId: activeTab.id, siteKey: currentSiteKey });
        } catch (err) {
          await sendMessage({ type: "CHAMELEON_CANCEL_ENABLE", tabId: activeTab.id, siteKey: currentSiteKey }).catch(() => {});
          setFeedback(err && err.message ? err.message : "Could not request browser access.", true);
        } finally {
          btnConfirmSiteEnable.disabled = false;
          btnKeepSiteDisabled.disabled = false;
        }
      })();
    });

    btnKeepSiteDisabled.addEventListener("click", () => {
      siteEnableCheckbox.checked = false;
      hideConsentPanel();
      window.close();
    });

    btnRevokeSiteAccess.addEventListener("click", async () => {
      if (!(permissionGranted || capability.persistentHostPermissionPresent) || !permissionPattern) return;
      const agreed = window.confirm(
        `Remove ChameleonBG's permission for ${currentHostname}? Your saved wallpapers and settings will be kept.`
      );
      if (!agreed) return;
      btnRevokeSiteAccess.disabled = true;
      try {
        const removed = await chrome.permissions.remove({ origins: [permissionPattern] });
        if (!removed) throw new Error("The browser did not revoke this permission.");
        const response = await sendMessage({
          type: "CHAMELEON_REVOKE_SITE_ACCESS",
          tabId: activeTab?.id,
          siteKey: currentSiteKey
        });
        if (!response.ok) throw new Error(response.error || "Permission was removed, but site cleanup needs a retry.");
        permissionGranted = false;
        consentAccepted = false;
        siteEnabled = false;
        runtimeEnabled = false;
        capability.persistentHostPermissionPresent = false;
        siteAccess = { ...(siteAccess || {}), enabled: false, consentVersion: 0, consentAcceptedAt: null };
        hideConsentPanel();
        renderAccessState();
        await renderSavedMediaStrip(savedMediaStrip, overview.mediaItems || [], activeTab, false, stripContext);
      } catch (err) {
        siteAccessStateText.hidden = false;
        siteAccessStateText.textContent = err && err.message ? err.message : "Could not revoke browser permission.";
        siteAccessStateText.dataset.state = "error";
      } finally {
        btnRevokeSiteAccess.disabled = false;
      }
    });

    btnOpenVisualEditor.addEventListener("click", async () => {
      if (!runtimeEnabled) return;
      const response = await sendMessage({
        type: "CHAMELEON_OPEN_FULL_STUDIO",
        tabId: activeTab?.id || "",
        siteKey: currentSiteKey,
        hostname: currentHostname,
        section: "editor"
      });
      if (!response.ok) {
        siteAccessStateText.textContent = response.error || "Could not open the editor.";
        siteAccessStateText.dataset.state = "error";
        return;
      }
      window.close();
    });

    btnOpenMediaLibrary.addEventListener("click", async () => {
      await sendMessage({ type: "CHAMELEON_OPEN_FULL_STUDIO", tabId: activeTab?.id || "", siteKey: currentSiteKey, hostname: currentHostname, section: "library" });
      window.close();
    });

    btnOpenSettings.addEventListener("click", async () => {
      await sendMessage({ type: "CHAMELEON_OPEN_FULL_STUDIO", tabId: activeTab?.id || "", siteKey: currentSiteKey, hostname: currentHostname, section: "settings" });
      window.close();
    });

    btnOpenWebsites.addEventListener("click", async () => {
      await sendMessage({ type: "CHAMELEON_OPEN_FULL_STUDIO", tabId: activeTab?.id || "", siteKey: currentSiteKey, hostname: currentHostname, section: "websites" });
      window.close();
    });

    btnSelectOnPage.addEventListener("click", async () => {
      if (!activeTab?.id || !runtimeEnabled) return;
      btnSelectOnPage.disabled = true;
      const originalText = btnSelectOnPage.textContent;
      btnSelectOnPage.textContent = "Opening selector…";
      try {
        // Open the full editor first, then have it start the picker on the page.
        // Starting the picker directly from the toolbar popup left no durable editor
        // open to receive the selected component or let the user assign a background.
        const response = await sendMessage({
          type: "CHAMELEON_OPEN_FULL_STUDIO",
          tabId: activeTab.id,
          siteKey: currentSiteKey,
          hostname: currentHostname,
          section: "editor",
          startPicker: true
        });
        if (!response?.ok) {
          siteAccessStateText.textContent = response?.error || "Could not open the visual editor. Please try again.";
          siteAccessStateText.dataset.state = "error";
          return;
        }
        window.close();
      } catch (err) {
        siteAccessStateText.textContent = `Could not open the page selector: ${err?.message || err}`;
        siteAccessStateText.dataset.state = "error";
      } finally {
        btnSelectOnPage.disabled = false;
        btnSelectOnPage.textContent = originalText;
      }
    });

    btnResetSite.addEventListener("click", async () => {
      if (!activeTab?.id || !runtimeEnabled) return;
      const response = await sendMessage({
        type: "CHAMELEON_SAVE_SITE_CONFIG",
        siteKey: currentSiteKey,
        hostname: currentHostname,
        siteConfig: null,
        targetTabId: activeTab.id
      });
      if (!response.ok) {
        siteAccessStateText.hidden = false;
        siteAccessStateText.textContent = response.error || "Could not reset this site's customizations.";
        siteAccessStateText.dataset.state = "error";
        return;
      }
      siteCfg = response.siteConfig || { ...siteCfg, components: {} };
      updateCustomizationStatus();
    });
  });

  async function renderSavedMediaStrip(container, mediaItems, activeTab, isTabSupported, context = {}) {
    const renderToken = ++stripRenderSeq;
    cleanupPreviewUrls();
    container.replaceChildren();
    // Show user's own uploaded wallpapers first, then built-in presets
    const sortedItems = [...(mediaItems || [])].sort((a, b) => {
      const aPreset = a?.mediaType === "preset" ? 1 : 0;
      const bPreset = b?.mediaType === "preset" ? 1 : 0;
      if (aPreset !== bPreset) return aPreset - bPreset;
      return (b?.createdAt || 0) - (a?.createdAt || 0);
    });
    const topItems = sortedItems.slice(0, 4);

    for (const item of topItems) {
      if (renderToken !== stripRenderSeq) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "strip-thumb";
      btn.setAttribute("role", "listitem");
      btn.title = isTabSupported
        ? `Apply "${item.name}" to Entire Website`
        : item.name;

      if (item.mediaType === "preset" && item.gradient) {
        btn.style.backgroundImage = item.gradient;
      } else if (typeof ChameleonStorageService !== "undefined" && isTabSupported) {
        // Decode full blobs for thumbnails only when the strip is actionable (lighter popup open).
        const fullRec = await ChameleonStorageService.getMediaRecordWithBlob(item.id);
        if (renderToken !== stripRenderSeq) return;
        if (fullRec && fullRec.blob) {
          const u = URL.createObjectURL(fullRec.blob);
          previewObjectUrls.add(u);
          if (fullRec.mediaType === "image") {
            btn.style.backgroundImage = `url("${u}")`;
          } else if (fullRec.mediaType === "video") {
            const vidThumb = document.createElement("video");
            vidThumb.src = u;
            vidThumb.muted = true;
            vidThumb.preload = "metadata";
            vidThumb.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none;border-radius:inherit;";
            btn.appendChild(vidThumb);
          }
        }
      }

      const label = document.createElement("span");
      label.textContent = item.name;
      btn.appendChild(label);

      btn.addEventListener("click", async () => {
        if (!activeTab?.id || !isTabSupported || !context?.siteKey) return;
        btn.disabled = true;
        try {
          const latestOverview = await sendMessage({
            type: "CHAMELEON_GET_OVERVIEW",
            siteKey: context.siteKey,
            hostname: context.hostname
          });
          if (!latestOverview?.ok) {
            if (typeof context.onError === "function") {
              context.onError(latestOverview?.error || "Could not load current site settings.");
            }
            return;
          }
          const baseCfg = latestOverview.exactSiteConfig || {
            siteKey: context.siteKey,
            hostname: context.hostname,
            matchScope: "origin",
            enabled: true,
            revision: 0,
            components: {}
          };
          const nextCfg = JSON.parse(JSON.stringify(baseCfg));
          nextCfg.siteKey = context.siteKey;
          nextCfg.hostname = context.hostname;
          nextCfg.enabled = true;
          if (!nextCfg.components || typeof nextCfg.components !== "object") {
            nextCfg.components = {};
          }
          const existingRoot = nextCfg.components.root_page;
          if (existingRoot && typeof existingRoot === "object") {
            const nextPlaylist = Array.isArray(existingRoot.playlist) ? [...existingRoot.playlist] : [];
            if (!nextPlaylist.includes(item.id)) nextPlaylist.push(item.id);
            nextCfg.components.root_page = {
              ...existingRoot,
              id: "root_page",
              friendlyName: existingRoot.friendlyName || "Entire Website",
              enabled: true,
              locator: existingRoot.locator || { id: "root_page", isWholePage: true, label: "Entire Website", fallbackSelector: "body" },
              playlist: nextPlaylist,
              activeMediaId: item.id
            };
          } else {
            nextCfg.components.root_page = {
              id: "root_page",
              friendlyName: "Entire Website",
              enabled: true,
              locator: { id: "root_page", isWholePage: true, label: "Entire Website", fallbackSelector: "body" },
              renderModeOverride: null,
              playlist: [item.id],
              activeMediaId: item.id,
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
          const saveRes = await sendMessage({
            type: "CHAMELEON_SAVE_SITE_CONFIG",
            siteKey: context.siteKey,
            hostname: context.hostname,
            siteConfig: nextCfg,
            expectedRevision: baseCfg.revision,
            baseComponents: baseCfg.components,
            targetTabId: activeTab.id
          });
          if (!saveRes?.ok) {
            if (typeof context.onError === "function") {
              context.onError(saveRes?.error || "Could not apply quick wallpaper.");
            }
            return;
          }
          if (typeof context.onSiteConfigUpdated === "function") {
            context.onSiteConfigUpdated(saveRes.siteConfig || nextCfg);
          } else {
            document.getElementById("customizationStatusText").textContent = "1 area (Entire Website)";
            document.getElementById("btnResetSite").hidden = false;
          }
        } finally {
          btn.disabled = false;
        }
      });

      if (renderToken !== stripRenderSeq) return;
      container.appendChild(btn);
    }
  }
})();
