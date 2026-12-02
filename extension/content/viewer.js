// -----
// Content script on Panopto viewer pages (isolated world, page origin). Declared in the manifest
// AND injected on demand by the service worker (chrome.scripting) when a page predates the
// extension load, so it must be idempotent.
//
//  am:ping          -> {ok: true}
//  am:page          -> delivery id + title for the popup
//  am:deliveryInfo  -> POSTs DeliveryInfo.aspx from the page's own origin (so the browser attaches
//                      the session itself) and relays the JSON. Nothing about the session is read,
//                      stored or logged by the extension.
// -----
(() => {
  if (window.__arcticMonkeyContentScript) return;
  window.__arcticMonkeyContentScript = true;

  const params = () => new URLSearchParams(location.search);

  async function deliveryInfo(deliveryId) {
    const body = new URLSearchParams({ deliveryId, isEmbed: "true", responseType: "json" });
    const r = await fetch("/Panopto/Pages/Viewer/DeliveryInfo.aspx", { method: "POST", body, credentials: "include" });
    if (!r.ok) throw new Error(`DeliveryInfo.aspx returned HTTP ${r.status}`);
    return r.json();
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === "am:ping") { sendResponse({ ok: true }); return false; }
    if (msg.type === "am:page") {
      sendResponse({ url: location.href, title: document.title, deliveryId: params().get("id") || params().get("tid") || null });
      return false;
    }
    if (msg.type === "am:deliveryInfo") {
      deliveryInfo(msg.deliveryId).then((info) => sendResponse({ ok: true, info }),
                                        (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
      return true;                              // async response
    }
    return false;
  });
})();
