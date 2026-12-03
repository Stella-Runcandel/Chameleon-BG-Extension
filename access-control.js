/**
 * ChameleonBG v2.0.3 — Pure site-access policy helpers.
 * These helpers deliberately contain no Chrome API calls so permission policy can be tested.
 */
(function (root) {
  "use strict";

  const SITE_CONSENT_VERSION = 1;
  const SITE_ACCESS_KEY_PREFIX = "siteAccess::";

  function parseSupportedPageUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return null;
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      return url;
    } catch (_) {
      return null;
    }
  }

  function isIpOrLocalhost(hostname) {
    if (typeof hostname !== "string" || !hostname) return false;
    const h = hostname.trim().toLowerCase().replace(/\.+$/, "");
    return h === "localhost" || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(h) || h.includes(":") || (h.startsWith("[") && h.endsWith("]"));
  }

  function normalizeHostForPattern(rawHost) {
    if (typeof rawHost !== "string") return "";
    let h = rawHost.trim().toLowerCase();
    if (!h) return "";
    // Preserve bracketed IPv6 literals while stripping any trailing :port
    const ipv6Match = h.match(/^(\[[^\]]+\])(?::\d+)?$/);
    if (ipv6Match) return ipv6Match[1];
    // Strip :port only when not an unbracketed IPv6 literal (which contains 2+ colons)
    if (h.indexOf(":") === h.lastIndexOf(":")) {
      h = h.replace(/:\d+$/, "");
    }
    return h.replace(/\.+$/, "");
  }

  function isSubdomainOrSameHost(hostname, parentDomain) {
    const host = normalizeHostForPattern(hostname);
    const parent = normalizeHostForPattern(parentDomain);
    if (!host || !parent) return false;
    if (host === parent) return true;
    if (isIpOrLocalhost(host) || isIpOrLocalhost(parent)) return false;
    return host.endsWith("." + parent);
  }

  // Host permissions in Chrome match schemes/hosts/paths but not ports. This grant
  // therefore covers a host across its ports; exact-origin profile checks below limit
  // ChameleonBG's actual activation to the saved origin.
  function originPermissionPatternForUrl(rawUrl) {
    const url = parseSupportedPageUrl(rawUrl);
    if (!url) return null;
    const host = normalizeHostForPattern(url.hostname) || url.hostname.toLowerCase();
    return `${url.protocol}//${host}/*`;
  }

  function subdomainPermissionPatternForUrl(rawUrl, parentDomain) {
    const url = parseSupportedPageUrl(rawUrl);
    if (!url) return null;
    const host = normalizeHostForPattern(url.hostname) || url.hostname.toLowerCase();
    if (isIpOrLocalhost(host)) {
      return `${url.protocol}//${host}/*`;
    }
    const base = parentDomain ? normalizeHostForPattern(parentDomain).replace(/^\*\./, "") : host;
    if (!base || isIpOrLocalhost(base) || !isSubdomainOrSameHost(host, base)) {
      return `${url.protocol}//*.${host}/*`;
    }
    return `${url.protocol}//*.${base}/*`;
  }

  function hostPermissionPatternCovers(grantedPattern, wantedPattern) {
    if (typeof grantedPattern !== "string" || typeof wantedPattern !== "string") return false;
    if (grantedPattern === "<all_urls>") return true;
    // `permissions.getAll()` may return a match pattern (`/*`) or an origin-style
    // trailing slash. Paths do not narrow a Chrome host permission's page access.
    const granted = grantedPattern.match(/^(\*|https?|ftp):\/\/([^/]+)(?:\/.*)?$/i);
    const wanted = wantedPattern.match(/^(https?):\/\/([^/]+)(?:\/.*)?$/i);
    if (!granted || !wanted) return grantedPattern === wantedPattern;
    const schemeOk = granted[1] === "*" || granted[1].toLowerCase() === wanted[1].toLowerCase();
    if (!schemeOk) return false;
    const host = normalizeHostForPattern(granted[2]);
    const targetHost = normalizeHostForPattern(wanted[2]);
    if (!host || !targetHost) return false;
    if (host === "*" || host === targetHost) return true;
    if (host.startsWith("*.")) {
      const base = host.slice(2);
      if (!base || isIpOrLocalhost(base)) return false;
      const targetBase = targetHost.startsWith("*.") ? targetHost.slice(2) : targetHost;
      if (!targetBase || isIpOrLocalhost(targetBase)) return false;
      return targetBase === base || targetBase.endsWith("." + base);
    }
    return false;
  }

  function siteAccessStorageKey(origin) {
    let parsed;
    try { parsed = new URL(String(origin || "")); }
    catch (_) { return null; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.origin === "null") return null;
    return `${SITE_ACCESS_KEY_PREFIX}${encodeURIComponent(parsed.origin.toLowerCase())}`;
  }


  function hasPersistentHostGrant(browserPermissionPresent, siteAccess, permissionPattern) {
    return Boolean(
      browserPermissionPresent === true &&
      siteAccess && typeof siteAccess === "object" &&
      Number(siteAccess.hostPermissionGrantedAt) > 0 &&
      typeof permissionPattern === "string" &&
      (siteAccess.permissionPattern === permissionPattern ||
       hostPermissionPatternCovers(siteAccess.permissionPattern, permissionPattern))
    );
  }

  function evaluateSiteAccess(input = {}) {
    const url = parseSupportedPageUrl(input.pageUrl || "");
    if (!url) {
      return {
        supported: false,
        permissionGranted: false,
        consentAccepted: false,
        siteEnabled: false,
        runtimeEnabled: false,
        allowed: false,
        reason: "This browser page cannot be customized by extensions."
      };
    }

    const access = input.siteAccess && typeof input.siteAccess === "object" ? input.siteAccess : null;
    const config = input.siteConfig && typeof input.siteConfig === "object" ? input.siteConfig : null;
    const settings = input.globalSettings && typeof input.globalSettings === "object" ? input.globalSettings : {};
    const permissionGranted = input.permissionGranted === true;
    const consentAccepted = Boolean(
      access && access.consentVersion === SITE_CONSENT_VERSION && Number(access.consentAcceptedAt) > 0
    );
    const siteEnabled = Boolean(
      permissionGranted && consentAccepted && access.enabled === true && (!config || config.enabled !== false)
    );
    const extensionGloballyEnabled = settings.extensionEnabled !== false;
    const runtimeEnabled = siteEnabled && extensionGloballyEnabled;

    let reason = "";
    if (!permissionGranted) reason = "ChameleonBG does not have browser permission for this site yet.";
    else if (!consentAccepted) reason = "Review the site-use warning before enabling ChameleonBG here.";
    else if (!access.enabled || (config && config.enabled === false)) reason = "ChameleonBG is turned off for this site.";
    else if (!extensionGloballyEnabled) reason = "ChameleonBG is globally paused in Settings.";

    return {
      supported: true,
      allowed: runtimeEnabled,
      siteEnabled,
      runtimeEnabled,
      permissionGranted,
      consentAccepted,
      extensionGloballyEnabled,
      origin: url.origin.toLowerCase(),
      hostname: url.hostname.toLowerCase(),
      permissionPattern: originPermissionPatternForUrl(url.href),
      reason
    };
  }

  function isMediaAssignedToSite(siteConfig, mediaId) {
    if (!siteConfig || !mediaId || typeof mediaId !== "string") return false;
    return Object.values(siteConfig.components || {}).some((component) =>
      component && component.enabled !== false &&
      (component.activeMediaId === mediaId ||
        (Array.isArray(component.playlist) && component.playlist.includes(mediaId)))
    );
  }

  const api = Object.freeze({
    SITE_CONSENT_VERSION,
    SITE_ACCESS_KEY_PREFIX,
    parseSupportedPageUrl,
    isIpOrLocalhost,
    normalizeHostForPattern,
    isSubdomainOrSameHost,
    originPermissionPatternForUrl,
    subdomainPermissionPatternForUrl,
    hostPermissionPatternCovers,
    siteAccessStorageKey,
    hasPersistentHostGrant,
    evaluateSiteAccess,
    isMediaAssignedToSite
  });

  root.ChameleonAccessControl = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
