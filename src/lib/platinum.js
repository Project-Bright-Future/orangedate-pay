// 官網白金（SPEC #27）結帳頁與完成頁共用：設定、手機格式、日期、廣告來源、PostHog／Meta Pixel、基本樣式。
// 純函式為主；需要 window／storage 的都用參數注入，方便 vitest 在 node 跑。
import { escapeHtml, formatTwd } from "./format.js";

// ---- 設定 ----
// window.OD_PLATINUM = { publishableKey, env, apiBase, thanksPath, checkoutPath, landingPath, onelink, onelinkQr, ... }
export const DEFAULT_CONFIG = {
  env: "sandbox",
  apiBase: "https://dev-api.orangedate.com",
  thanksPath: "/platinum/thanks",
  checkoutPath: "/platinum/checkout",
  landingPath: "/platinum",
  refundPath: "/platinum/refund",
  refundRequestPath: "/platinum/refund-request",
  // 🔴 OneLink 預設值是照 -sms 那條的命名推的；上線前要在 Webflow 設定物件裡填實際網址
  onelink: "https://orangedate.onelink.me/6fot/official-website-platinum",
  onelinkQr: "https://orangedate.onelink.me/6fot/official-website-platinum-qr",
  qrImage: "", // 建議放一張預先產好的 QR 圖；空的話用 api.qrserver.com 即時產（只送公開的 OneLink 網址）
  appStoreBadge: "https://toolbox.marketingtools.apple.com/api/v2/badges/download-on-the-app-store/black/zh-tw",
  googlePlayBadge: "https://play.google.com/intl/en_us/badges/static/images/badges/zh-tw_badge_web_generic.png",
  blockInAppBrowsers: [], // C-3 #24：實測後若某內建瀏覽器不能付款，填 ["line"] 之類 → K3 改顯示「請改用 Safari 或 Chrome 開啟」
};

export function readConfig(raw) {
  return { ...DEFAULT_CONFIG, ...(raw || {}) };
}

// apiBase 可以填主機（https://api3.orangedate.com）或已含 /api/platinum-web 的完整路徑，兩種都收。
export function resolveApiBase(apiBase) {
  const s = String(apiBase || DEFAULT_CONFIG.apiBase).replace(/\/+$/, "");
  return /\/api\/platinum-web$/.test(s) ? s : `${s}/api/platinum-web`;
}

// ---- 文案常數 ----
export const PRICE_TWD = 2390;
export const priceText = (n) => `新台幣 ${formatTwd(n)} 元`; // 價格一律「新台幣 2,390 元」，不用 NT$
export const LINE_URL = "https://line.me/R/ti/p/@orangedate";
export const GENERIC_BUSY = "系統忙線，請稍後再試";

// ---- 手機 ----
// 輸入 → 只留數字；+886／886 開頭換成 0。最多 10 碼。
export function phoneDigits(raw) {
  let s = String(raw || "").trim();
  const plus = s.startsWith("+");
  let d = s.replace(/\D/g, "");
  if (plus && d.startsWith("886")) d = "0" + d.slice(3);
  else if (!plus && d.startsWith("886") && d.length >= 11) d = "0" + d.slice(3);
  d = d.replace(/^00+/, "0");
  return d.slice(0, 10);
}

// 即時格式化成 0912-345-678（輸入中逐段加連字號）
export function formatPhoneInput(raw) {
  const d = phoneDigits(raw);
  if (d.length <= 4) return d;
  if (d.length <= 7) return `${d.slice(0, 4)}-${d.slice(4)}`;
  return `${d.slice(0, 4)}-${d.slice(4, 7)}-${d.slice(7)}`;
}

// 合法台灣手機 → 09xxxxxxxx；不合法 → 空字串
export function normalizePlatinumPhone(raw) {
  const d = phoneDigits(raw);
  return /^09\d{8}$/.test(d) ? d : "";
}

// 後端遮罩 0912***678 → 0912-***-678；已經有連字號或格式不認得就原樣
export function formatMaskedPhone(masked) {
  const s = String(masked || "");
  const m = s.match(/^(\d{4})(\*+)(\d{3})$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : s;
}

// ---- 日期（台灣時區）----
const TPE_YMD = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" });
const TPE_MD = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric" });
const toDate = (v) => {
  if (v == null || v === "") return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
// YYYY/MM/DD
export function formatTpeYmd(v) {
  const d = toDate(v);
  return d ? TPE_YMD.format(d).replace(/-/g, "/") : "";
}
// M/D（時間軸用）
export function formatTpeMD(v) {
  const d = toDate(v);
  return d ? TPE_MD.format(d) : "";
}

// YYYY/MM/DD HH:mm（24 小時制；退費期限用）
const TPE_HM = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function formatTpeYmdHm(v) {
  const d = toDate(v);
  return d ? `${formatTpeYmd(d)} ${TPE_HM.format(d)}` : "";
}
// 台灣日曆日相差幾天（from 當天＝0）；任一壞值 → null
export function tpeDaysBetween(from, to) {
  const a = toDate(from); const b = toDate(to);
  if (!a || !b) return null;
  const day = (d) => Date.parse(`${TPE_YMD.format(d)}T00:00:00Z`);
  return Math.round((day(b) - day(a)) / 86400000);
}

// 倒數：秒 → mm:ss（最多 60:00；負數當 0）
export function formatCountdown(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

// ---- 裝置／內建瀏覽器 ----
export function detectDevice(ua, viewportWidth) {
  const s = String(ua || "");
  if (/Mobi|Android|iPhone|iPod/i.test(s)) return "mobile";
  if (/iPad/i.test(s)) return "mobile";
  if (typeof viewportWidth === "number" && viewportWidth > 0 && viewportWidth < 768) return "mobile";
  return "desktop";
}

// Instagram 的 UA 也可能帶 FBAV → 先判 Instagram
export function detectInAppBrowser(ua) {
  const s = String(ua || "");
  if (/Instagram/i.test(s)) return "instagram";
  if (/FBAN|FBAV|FB_IAB|FBIOS|FB4A/i.test(s)) return "facebook";
  if (/\bLine\//i.test(s)) return "line";
  return "none";
}

// ---- 廣告來源（utm_*、fbclid → sessionStorage）----
export const ATTR_KEY = "od_platinum_attr";
export const ATTR_QUERY_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "fbclid"];

// 網址帶了任一 utm_*／fbclid → 覆寫保存（含 landing_url）；沒帶 → 保留既有。回傳目前保存的物件。
export function captureAttribution(search, href, storage) {
  const q = new URLSearchParams(search || "");
  const hit = ATTR_QUERY_KEYS.some((k) => q.get(k));
  let saved = {};
  try { saved = JSON.parse((storage && storage.getItem(ATTR_KEY)) || "{}") || {}; } catch (_) { saved = {}; }
  if (hit) {
    saved = { landing_url: String(href || "") };
    ATTR_QUERY_KEYS.forEach((k) => { if (q.get(k)) saved[k] = q.get(k); });
    try { storage && storage.setItem(ATTR_KEY, JSON.stringify(saved)); } catch (_) {}
  }
  return saved;
}

// Meta 的 fbc 格式：fb.1.<毫秒>.<fbclid>。cookie 沒有 _fbc 但有 fbclid → 自己組。
export function fbcFrom(cookieFbc, fbclid, nowMs) {
  if (cookieFbc) return cookieFbc;
  return fbclid ? `fb.1.${nowMs}.${fbclid}` : "";
}

// POST orders/ 的 attribution 物件（每欄字串、最長 255 由後端截）
export function buildAttribution({ saved, fbc, fbp, device, href }) {
  saved = saved || {};
  return {
    utm_source: saved.utm_source || "",
    utm_medium: saved.utm_medium || "",
    utm_campaign: saved.utm_campaign || "",
    utm_content: saved.utm_content || "",
    fbclid: saved.fbclid || "",
    fbc: fbc || "",
    fbp: fbp || "",
    landing_url: saved.landing_url || href || "",
    device: device || "",
  };
}

// ---- PostHog（C-4-1）----
// 🔴 任何事件都不得帶手機號（明碼或遮罩都不要）。environment／event_source 對齊 KOL。
export const analyticsEnvironment = (sdkEnv) => (sdkEnv === "production" ? "prod" : "dev");

export function commonProps({ device, inAppBrowser, saved, env }) {
  saved = saved || {};
  return {
    device,
    in_app_browser: inAppBrowser,
    utm_source: saved.utm_source || "",
    utm_campaign: saved.utm_campaign || "",
    utm_content: saved.utm_content || "",
    environment: analyticsEnvironment(env),
    event_source: "web",
  };
}

// win 注入；posthog 不在就 no-op。
export function createTracker(win, getCommon) {
  const ph = () => (win && win.posthog) || null;
  return {
    register() {
      try { const p = ph(); if (p && p.register) { const c = getCommon(); p.register({ environment: c.environment, event_source: "web" }); } } catch (_) {}
    },
    track(name, extra) {
      try { const p = ph(); if (p && p.capture) p.capture(name, { ...getCommon(), ...(extra || {}) }); } catch (_) {}
    },
    identify(userId) {
      try { const p = ph(); if (userId != null && p && p.identify) p.identify(String(userId)); } catch (_) {}
    },
  };
}

// ---- Meta Pixel（C-4-3）----
export function pixel(win, event, params, eventId) {
  try {
    if (!win || typeof win.fbq !== "function") return false;
    if (eventId) win.fbq("track", event, params || {}, { eventID: String(eventId) });
    else win.fbq("track", event, params || {});
    return true;
  } catch (_) { return false; }
}

// 同一個單號只送一次 Purchase（localStorage 記）。fbq 不在就不記，下次進來還能補送。
export const PIXEL_SENT_PREFIX = "od_platinum_px_";
export function purchaseOnce(win, storage, orderId, params) {
  if (!orderId) return false;
  const key = PIXEL_SENT_PREFIX + orderId;
  try { if (storage && storage.getItem(key)) return false; } catch (_) {}
  const ok = pixel(win, "Purchase", params, orderId);
  if (ok) { try { storage && storage.setItem(key, "1"); } catch (_) {} }
  return ok;
}

// ---- 共用 render 片段 ----
export const e = escapeHtml;
export const SHELL_HEADER = () => `
<header class="odp-head">
  <div class="odp-head-plan">白金方案・一個月</div>
  <div class="odp-head-price">${priceText(PRICE_TWD)}</div>
</header>`;

export function lineHelp(page) {
  return `<p class="odp-help odp-line-help">需要幫忙？<a href="${LINE_URL}" target="_blank" rel="noopener" data-line="${e(page)}">加入 LINE 官方帳號 @orangedate</a>，我們陪你一步一步完成。</p>`;
}

// 樣式由 JS 注入（避免 Webflow 清掉沒用到的 class）。桌機白卡置中、最寬 520px。
export const BASE_STYLES = `
  .odp-root { box-sizing: border-box; max-width: 520px; margin: 0 auto; padding: 16px 16px 40px; line-height: 1.7; color: #333; }
  .odp-root * { box-sizing: border-box; }
  @media (min-width: 768px) {
    .odp-root { margin: 32px auto; padding: 32px 36px 40px; background: #fff; border-radius: 16px; box-shadow: 0 4px 24px rgba(0,0,0,.08); }
  }
  .odp-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding-bottom: 12px; margin-bottom: 20px; border-bottom: 1px solid #eee; }
  .odp-head-plan { font-weight: 700; }
  .odp-head-price { font-weight: 800; color: #ff6b35; white-space: nowrap; }
  .odp-title { font-size: 1.35rem; font-weight: 700; margin: 0 0 8px; line-height: 1.4; }
  .odp-sub { margin: 0 0 12px; }
  .odp-help { color: #666; font-size: .9rem; margin: 6px 0; }
  .odp-small { color: #888; font-size: .82rem; margin: 6px 0; }
  .odp-err { color: #e53935; font-size: .92rem; min-height: 1.2em; margin: 6px 0 0; }
  .odp-label { display: block; font-weight: 700; margin: 0 0 4px; }
  .odp-input { width: 100%; height: 48px; padding: 0 12px; border: 1px solid #ddd; border-radius: 8px; font-size: 16px; }
  .odp-input.invalid { border-color: #e53935; }
  .odp-btn { display: block; width: 100%; text-align: center; background: #ff6b35; color: #fff; border: 0; border-radius: 999px;
    padding: 14px 24px; font-size: 1.05rem; font-weight: 700; cursor: pointer; text-decoration: none; margin: 12px 0 0; }
  .odp-btn[disabled] { background: #ccc; color: #fff; cursor: not-allowed; }
  .odp-btn-secondary { background: #fff; color: #ff6b35; border: 2px solid #ff6b35; }
  .odp-btn-secondary[disabled] { background: #fff; color: #bbb; border-color: #ddd; }
  .odp-link { background: none; border: 0; padding: 0; color: #ff6b35; text-decoration: underline; cursor: pointer; font: inherit; display: inline; }
  .odp-link[disabled] { color: #aaa; text-decoration: none; cursor: default; }
  .odp-box { background: #f7f7f7; border-radius: 10px; padding: 12px 14px; margin: 12px 0; }
  .odp-note { background: #fff3ee; border-left: 4px solid #ff6b35; padding: 10px 14px; border-radius: 6px; margin: 12px 0; }
  .odp-rows { border: 1px solid #eee; border-radius: 12px; padding: 4px 16px; margin: 12px 0; }
  .odp-row { display: flex; justify-content: space-between; gap: 12px; padding: 10px 0; border-bottom: 1px solid #f2f2f2; }
  .odp-row:last-child { border-bottom: 0; }
  .odp-row > span:first-child { color: #777; white-space: nowrap; }
  .odp-row > strong, .odp-row > span:last-child { text-align: right; }
  .odp-total strong { color: #ff6b35; font-size: 1.1rem; }
  .odp-root a { display: inline; }
  .odp-line-help { margin-top: 20px; }
`;
