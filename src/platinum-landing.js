// 官網白金導購頁 /platinum 與退費說明頁 /platinum/refund 的行為（SPEC #27 v1.3 1-3、5-1；C-1-1、C-4-1、C-4-3）。
// 頁面本體（HTML／文案）由 Webflow 放；這支只做：依 sale-status 換按鈕與限額文字、埋點、Meta Pixel ViewContent。
//
// ── Webflow 要放的東西 ───────────────────────────────────────────────
// 1. 設定（兩頁都要；同結帳頁，放在載入本檔之前）：
//      <script>window.OD_PLATINUM = { env: "production", apiBase: "https://api3.orangedate.com",
//        checkoutPath: "/platinum-checkout", onelink: "https://orangedate.onelink.me/6fot/official-website-platinum" };</script>
//    沒填的用 lib/platinum.js DEFAULT_CONFIG（checkoutPath 預設 /platinum/checkout）。
// 2. 載入：<script type="module" src="https://cdn.jsdelivr.net/gh/Project-Bright-Future/orangedate-pay@<tag>/src/platinum-landing.js"></script>
// 3. 導購頁 /platinum 的標記：
//    - 每個購買按鈕（Header「看看白金方案」、4 個「開始我的一個月」）加 data-od-cta="<position>"，
//      position＝header／hero／benefits／buy／closing（送進 platinum_cta_clicked）。
//      按鈕文字若包在子元素裡，在那個子元素加 data-od-cta-label；沒有就直接換整個按鈕的文字。
//      open 時 href 由 JS 設成 checkoutPath＋目前網址的 query string（保留 utm_*、fbclid）。
//    - 限額那兩行（主標區價格下方、價格卡數字下方）加 data-od-quota。
//    - 價格卡上方的說明加 data-od-closed-note，Webflow 預設設成隱藏（display:none）；JS 需要時填字並顯示。
//      要顯示成 display:block 以外的值，加 data-od-display="flex" 之類。
//    - 常見問題「怎麼申請退費？」裡的「退費申請表」連結加 data-od-refund-form-link（href 照 Webflow 填 /platinum/refund-request）。
// 4. 退費說明頁 /platinum/refund 的標記：
//    - <body> 或頁面任一容器加 data-od-page="refund"（有這個標記就不打 sale-status、不送導購頁事件）。
//    - 「填寫退費申請表」按鈕加 data-od-refund-form-link。
// 5. 兩頁 head 已有 PostHog 與 Meta Pixel（官網現有設定）；本檔不載 SDK，沒有就略過不報錯。
// ────────────────────────────────────────────────────────────────────
import { createApi } from "./lib/api.js";
import {
  readConfig, resolveApiBase, PRICE_TWD,
  detectDevice, detectInAppBrowser, captureAttribution, commonProps, createTracker, pixel,
} from "./lib/platinum.js";

export const SALE_STATES = ["open", "sold_out", "ended", "not_started", "disabled"];
export const SALE_STATUS_TIMEOUT_MS = 3000;

export const LANDING_COPY = {
  quotaOpen: "2026年白金方案限額 300 位，額滿就停止銷售",
  quotaSoldOut: "2026年白金方案 300 位已經額滿",
  noteSoldOut: "今年的 300 個名額已經額滿，謝謝大家的支持。想了解白金，可以在 App 的會員方案查看。",
  noteEnded: "這次的官網方案已經結束，想了解白金，可以在 App 的會員方案查看。",
  ctaApp: "打開 App 看看",
};

// GET sale-status/ 回應 → state；壞掉一律 open（結帳頁會再擋一次）
export function saleStateFromResponse(res) {
  const s = res && res.httpStatus === 200 && res.body && res.body.state;
  return SALE_STATES.includes(s) ? s : "open";
}

// 打 sale-status，3 秒逾時或任何錯誤 → open
export async function fetchSaleState(api, { timeoutMs = SALE_STATUS_TIMEOUT_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimer(() => resolve("open"), timeoutMs); });
  const req = Promise.resolve()
    .then(() => api("/sale-status/", { method: "GET" }))
    .then(saleStateFromResponse)
    .catch(() => "open");
  try { return await Promise.race([req, timeout]); } finally { clearTimer(timer); }
}

// state → 畫面（1-3 表格）
// cta: "checkout"｜"app"；quota: 字串（顯示）或 null（整行隱藏）；closedNote: 字串或 null（不顯示）
export function landingView(state) {
  switch (state) {
    case "sold_out":
      return { cta: "app", quota: LANDING_COPY.quotaSoldOut, closedNote: LANDING_COPY.noteSoldOut };
    case "ended":
    case "not_started":
    case "disabled":
      return { cta: "app", quota: null, closedNote: LANDING_COPY.noteEnded };
    default:
      return { cta: "checkout", quota: LANDING_COPY.quotaOpen, closedNote: null };
  }
}

// 結帳頁連結：保留目前網址的 query string（utm_*、fbclid）
export function checkoutHref(checkoutPath, search) {
  const q = String(search || "").replace(/^\?/, "");
  return q ? `${checkoutPath}${checkoutPath.includes("?") ? "&" : "?"}${q}` : checkoutPath;
}

// 頁面種類：有 data-od-page="refund" → refund；否則 landing
export const pageKind = (marker) => (marker === "refund" ? "refund" : "landing");

// 把 view 套到 DOM（doc 注入，方便測）
export function applyLandingView(doc, view, { checkoutPath, search, onelink }) {
  doc.querySelectorAll("[data-od-cta]").forEach((el) => {
    if (view.cta === "app") {
      const label = el.querySelector("[data-od-cta-label]") || el;
      label.textContent = LANDING_COPY.ctaApp;
      if (el.tagName === "A") { el.setAttribute("href", onelink); el.removeAttribute("target"); }
      el.setAttribute("data-od-cta-mode", "app");
    } else {
      // 設計稿裡 Header、權益區的按鈕是捲到 #buy；頁內錨點保留，只改連到結帳頁的
      // （單獨一個 "#" 是 Webflow 預設佔位，照樣換成結帳頁）
      const href = el.getAttribute("href") || "";
      const anchor = href.length > 1 && href.startsWith("#");
      if (el.tagName === "A" && !anchor) el.setAttribute("href", checkoutHref(checkoutPath, search));
      el.setAttribute("data-od-cta-mode", anchor ? "scroll" : "checkout");
    }
  });
  doc.querySelectorAll("[data-od-quota]").forEach((el) => {
    if (view.quota == null) { el.style.display = "none"; }
    else { el.textContent = view.quota; el.style.display = ""; }
  });
  doc.querySelectorAll("[data-od-closed-note]").forEach((el) => {
    if (view.closedNote == null) { el.style.display = "none"; el.hidden = true; }
    else {
      el.textContent = view.closedNote;
      el.hidden = false;
      el.style.display = el.getAttribute("data-od-display") || "block";
    }
  });
}

// ============================================================================
// Browser glue（vitest/node 略過）
// ============================================================================
async function initPlatinumLanding() {
  if (window.__odPlatinumLandingInit) return; // DOMContentLoaded 重觸發防呆
  window.__odPlatinumLandingInit = true;
  const CFG = readConfig(window.OD_PLATINUM);
  const ua = navigator.userAgent;
  const device = detectDevice(ua, window.innerWidth);
  const inApp = detectInAppBrowser(ua);
  let savedAttr = {};
  try { savedAttr = captureAttribution(location.search, location.href, sessionStorage); } catch (_) {}
  const tracker = createTracker(window, () => commonProps({ device, inAppBrowser: inApp, saved: savedAttr, env: CFG.env }));
  const track = tracker.track;
  tracker.register();

  const marker = document.querySelector("[data-od-page]");
  const kind = pageKind(marker && marker.getAttribute("data-od-page"));

  if (kind === "refund") {
    track("platinum_refund_page_viewed");
    document.addEventListener("click", (ev) => {
      const t = ev.target && ev.target.closest ? ev.target : null;
      if (!t) return;
      if (t.closest("[data-od-refund-form-link]")) track("platinum_refund_form_clicked", { from: "refund_page" });
      else if (t.closest('a[href*="line.me"]')) track("platinum_line_clicked", { page: "refund_page" });
    });
    return;
  }

  // ---- 導購頁 ----
  pixel(window, "ViewContent", { value: PRICE_TWD, currency: "TWD", content_name: "platinum_web" });
  const opts = { checkoutPath: CFG.checkoutPath, search: location.search, onelink: CFG.onelink };
  // 先用 open 畫（只補 href 的 query string），不讓整頁等 API
  applyLandingView(document, landingView("open"), opts);
  let saleState = "open";

  document.addEventListener("click", (ev) => {
    const t = ev.target && ev.target.closest ? ev.target : null;
    if (!t) return;
    const cta = t.closest("[data-od-cta]");
    if (cta) {
      track("platinum_cta_clicked", {
        position: cta.getAttribute("data-od-cta") || "",
        sale_state: saleState,
        target: cta.getAttribute("data-od-cta-mode") || "checkout",
      });
      return;
    }
    if (t.closest("[data-od-refund-form-link]")) { track("platinum_refund_form_clicked", { from: "landing_faq" }); return; }
    if (t.closest('a[href*="line.me"]')) track("platinum_line_clicked", { page: "landing" });
  });

  const API = createApi(resolveApiBase(CFG.apiBase));
  saleState = await fetchSaleState(API);
  if (saleState !== "open") applyLandingView(document, landingView(saleState), opts);
  track("platinum_landing_viewed", { sale_state: saleState });
  if (saleState !== "open") track("platinum_sale_closed_viewed", { page: "landing", reason: saleState });
}

if (typeof document !== "undefined") {
  if (document.readyState !== "loading") initPlatinumLanding();
  else document.addEventListener("DOMContentLoaded", initPlatinumLanding);
}
