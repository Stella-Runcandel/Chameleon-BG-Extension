/**
 * ChameleonBG v2.0.3 — Pure site-access policy helpers.
 * These helpers deliberately contain no Chrome API calls so permission policy can be tested.
 */
(function (root) {
  "use strict";

  const SITE_CONSENT_VERSION = 1;
  const SITE_ACCESS_KEY_PREFIX = "siteAccess::";

  const MULTI_PART_PUBLIC_SUFFIXES = new Set([
    "co.uk", "org.uk", "me.uk", "ltd.uk", "plc.uk", "net.uk", "sch.uk", "ac.uk", "gov.uk", "nhs.uk", "police.uk",
    "com.au", "net.au", "org.au", "edu.au", "gov.au", "asn.au", "id.au",
    "co.nz", "org.nz", "net.nz", "govt.nz", "ac.nz", "school.nz", "geek.nz", "kiwi.nz",
    "co.jp", "ne.jp", "or.jp", "go.jp", "ac.jp", "ed.jp", "gr.jp", "lg.jp",
    "com.br", "net.br", "org.br", "gov.br", "edu.br",
    "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn",
    "com.sg", "edu.sg", "gov.sg", "org.sg", "net.sg",
    "co.in", "net.in", "org.in", "gen.in", "firm.in", "ind.in", "ac.in", "edu.in", "gov.in", "nic.in", "res.in",
    "co.za", "org.za", "net.za", "gov.za", "ac.za", "edu.za",
    "com.mx", "org.mx", "gob.mx", "edu.mx", "net.mx",
    "com.tr", "org.tr", "net.tr", "edu.tr", "gov.tr", "gen.tr", "biz.tr",
    "co.kr", "ne.kr", "or.kr", "re.kr", "pe.kr", "go.kr", "ac.kr",
    "com.tw", "org.tw", "net.tw", "edu.tw", "gov.tw",
    "com.hk", "org.hk", "net.hk", "edu.hk", "gov.hk",
    "com.my", "org.my", "net.my", "edu.my", "gov.my",
    "com.ph", "org.ph", "net.ph", "edu.ph", "gov.ph",
    "com.ru", "net.ru", "org.ru",
    "gc.ca", "qc.ca", "ab.ca", "bc.ca", "mb.ca", "nb.ca", "nf.ca", "nl.ca", "ns.ca", "nt.ca", "nu.ca", "on.ca", "pe.ca", "sk.ca", "yk.ca",
    "co.il", "org.il", "net.il", "ac.il", "gov.il",
    "co.id", "or.id", "ac.id", "go.id", "web.id", "sch.id",
    "com.ar", "org.ar", "gov.ar", "gob.ar", "edu.ar",
    "com.co", "org.co", "gov.co", "edu.co",
    "com.pe", "org.pe", "gob.pe", "edu.pe",
    "com.ua", "org.ua", "net.ua", "gov.ua", "edu.ua",
    "com.pl", "net.pl", "org.pl", "gov.pl", "edu.pl",
    "com.vn", "net.vn", "org.vn", "gov.vn", "edu.vn",
    "co.th", "or.th", "ac.th", "go.th", "in.th",
    "com.sa", "net.sa", "org.sa", "gov.sa", "edu.sa",
    "com.eg", "org.eg", "gov.eg", "edu.eg",
    "com.ng", "org.ng", "gov.ng", "edu.ng",
    "co.ke", "or.ke", "ac.ke", "go.ke",
    "com.pk", "org.pk", "gov.pk", "edu.pk",
    "com.bd", "org.bd", "gov.bd", "edu.bd",
    "com.es", "nom.es", "org.es", "gob.es", "edu.es",
    "eu.org", "uk.com", "us.com", "de.com",
    "act.edu.au", "nsw.edu.au", "vic.edu.au", "qld.edu.au", "wa.edu.au", "sa.edu.au", "tas.edu.au", "nt.edu.au",
    "blogspot.co.uk",
    "github.io", "gitlab.io", "bitbucket.io", "sourceforge.io",
    "pages.dev", "workers.dev", "vercel.app", "netlify.app",
    "herokuapp.com", "onrender.com", "fly.dev", "railway.app", "surge.sh", "deno.dev",
    "web.app", "firebaseapp.com", "appspot.com", "cloudfront.net", "azurewebsites.net", "s3.amazonaws.com",
    "blogspot.com", "wordpress.com", "tumblr.com", "substack.com", "notion.site",
    "glitch.me", "repl.co", "replit.app", "readthedocs.io", "neocities.org",
    "itch.io", "carrd.co", "webflow.io", "framer.website", "wixsite.com",
    "myshopify.com", "kinsta.cloud", "pantheonsite.io", "pythonanywhere.com"
  ]);

  function isBarePublicSuffix(hostname) {
    if (typeof hostname !== "string" || !hostname) return false;
    const h = normalizeHostForPattern(hostname);
    if (!h || isIpOrLocalhost(h)) return false;
    if (!h.includes(".")) return true;
    return MULTI_PART_PUBLIC_SUFFIXES.has(h);
  }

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
    if (isIpOrLocalhost(host) || isBarePublicSuffix(host)) {
      return `${url.protocol}//${host}/*`;
    }
    const base = parentDomain ? normalizeHostForPattern(parentDomain).replace(/^\*\./, "") : host;
    if (!base || isIpOrLocalhost(base) || isBarePublicSuffix(base) || !isSubdomainOrSameHost(host, base)) {
      return `${url.protocol}//*.${host}/*`;
    }
    return `${url.protocol}//*.${base}/*`;
  }

  function hostPermissionPatternCovers(grantedPattern, wantedPattern) {
    if (typeof grantedPattern !== "string" || typeof wantedPattern !== "string") return false;
    const trimmedGranted = grantedPattern.trim();
    const trimmedWanted = wantedPattern.trim();
    if (!trimmedGranted || !trimmedWanted) return false;

    const wanted = trimmedWanted.match(/^(https?):\/\/([^/]+)(\/.*)?$/i);
    if (!wanted) return false;
    const targetHost = normalizeHostForPattern(wanted[2]);
    if (!targetHost) return false;

    if (trimmedGranted === "<all_urls>") return true;

    // `permissions.getAll()` may return a match pattern (`/*`) or an origin-style
    // trailing slash. Reject narrower path-scoped grants (e.g. `/app/*` or `/login`).
    const granted = trimmedGranted.match(/^(\*|https?|ftp):\/\/([^/]+)(\/.*)?$/i);
    if (!granted) return false;
    const grantedPath = granted[3] || "";
    if (grantedPath !== "" && grantedPath !== "/" && grantedPath !== "/*") return false;

    const schemeOk = granted[1] === "*" || granted[1].toLowerCase() === wanted[1].toLowerCase();
    if (!schemeOk) return false;
    const host = normalizeHostForPattern(granted[2]);
    if (!host) return false;
    if (host === "*" || host === targetHost) return true;
    if (host.startsWith("*.")) {
      const base = host.slice(2);
      if (!base || isIpOrLocalhost(base) || isBarePublicSuffix(base)) return false;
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
      permissionPattern.trim().length > 0 &&
      typeof siteAccess.permissionPattern === "string" &&
      siteAccess.permissionPattern.trim().length > 0 &&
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
    return Object.values(siteConfig.components || {}).some((component) => {
      if (!component || component.enabled === false) return false;
      if (component.activeMediaId === mediaId ||
        (Array.isArray(component.playlist) && component.playlist.includes(mediaId))) {
        return true;
      }
      if (Array.isArray(component.groups)) {
        return component.groups.some((grp) =>
          grp && grp.enabled !== false &&
          (grp.activeMediaId === mediaId || (Array.isArray(grp.playlist) && grp.playlist.includes(mediaId)))
        );
      }
      return false;
    });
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
