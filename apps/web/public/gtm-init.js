// Google Tag Manager (GTM-K7LCWZ6J), production hostnames only: the demo, local dev and tests send nothing.
// A same-origin file rather than an inline snippet, so the strict CSP (no 'unsafe-inline') stays in place.
(() => {
  const host = window.location.hostname;
  if (host !== "rugactuary.com" && host !== "www.rugactuary.com") return;
  window.dataLayer = window.dataLayer || [];
  // The page has a wallet buy flow: whatever the container publishes, custom HTML / JS and non-Google scripts,
  // pixels and iframes never run (the CSP blocks inline script and non-Google hosts as well). No allowlist: GTM's
  // "google" class does not cover the Google tag (GA4), which then sends nothing.
  window.dataLayer.push({
    "gtm.blocklist": ["customScripts", "html", "nonGoogleScripts", "nonGooglePixels", "nonGoogleIframes"],
  });
  window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
  const s = document.createElement("script");
  s.async = true;
  s.src = "https://www.googletagmanager.com/gtm.js?id=GTM-K7LCWZ6J";
  document.head.appendChild(s);
})();
