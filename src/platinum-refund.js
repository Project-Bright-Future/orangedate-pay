// 官網白金退費申請表（Webflow /platinum/refund-request 空殼頁，容器 #od-platinum-refund）。SPEC #27 v1.3 3-2～3-5、3-10、5-1。
// R1 手機 → R2 驗證碼（otp/verify 帶 purpose=refund）→ eligibility 判斷 → R3 選原因（eligible）／五種不能申請畫面 → 送出 → R4 完成。
// 純函式在上、瀏覽器 glue 在下（vitest/node 略過）。
// 🔴 補充說明的文字不送進 PostHog（只送 has_note）；任何事件都不帶手機號碼。
//
// Webflow 頁面要放：
//   <div id="od-platinum-refund"></div>
//   <script>window.OD_PLATINUM = { env: "production", apiBase: "https://api3.orangedate.com", landingPath: "/platinum", refundPath: "/platinum/refund" };</script>
//   <script type="module" src="https://cdn.jsdelivr.net/gh/Project-Bright-Future/orangedate-pay@<tag>/src/platinum-refund.js"></script>
//   頁面設 noindex。PostHog 放 head（同其他白金頁）。
import { createApi } from "./lib/api.js";
import { applyNavOffset } from "./lib/nav-offset.js";
import { OTP_COPY, otpCreateResult, otpVerifyError, resendText, renderOtpCells, OTP_STYLES } from "./lib/platinum-otp.js";
import {
  readConfig, resolveApiBase, PRICE_TWD, priceText, LINE_URL, GENERIC_BUSY,
  formatPhoneInput, normalizePlatinumPhone, formatMaskedPhone, formatTpeYmd, formatTpeYmdHm, tpeDaysBetween,
  detectDevice, detectInAppBrowser, captureAttribution, commonProps, createTracker, e, BASE_STYLES,
} from "./lib/platinum.js";

// ---- 文案（v1.3 3-2～3-5 逐字）----
export const REFUND_COPY = {
  phoneUnavailable: "這支號碼沒辦法在這裡申請，請到 LINE @orangedate 找我們。",
  tokenExpired: "驗證已經逾時，請重新驗證手機",
  reasonRequired: "請選一個原因",
  noteRequired: "選「其他」時，請寫幾個字讓我們知道",
  noteTooLong: "補充說明最多 500 字", // 文件只寫「最多 500 字」，沒給錯誤文案；maxlength 已擋，這句只在後端回 note_too_long 時出現
  busy: GENERIC_BUSY,
};
export const NOTE_MAX = 500;
export const NOTE_MIN_FOR_OTHER = 2;

// 3-3：代碼固定、順序固定；eligibility 有回 reasons 就用後端的
export const REFUND_REASONS = [
  { code: "mismatch", label: "推薦的對象不太符合我的期待" },
  { code: "hard_to_use", label: "App 不太會操作" },
  { code: "face_verify_failed", label: "真人認證沒有通過" },
  { code: "too_busy", label: "最近比較忙，沒有時間使用" },
  { code: "found_partner", label: "已經遇到合適的對象" },
  { code: "changed_mind", label: "考慮之後，決定先不用了" },
  { code: "other", label: "其他" },
];
export function reasonsFrom(data) {
  const r = data && data.reasons;
  return Array.isArray(r) && r.length && r.every((x) => x && x.code && x.label) ? r : REFUND_REASONS;
}

// ---- OTP（共用 lib/platinum-otp.js；403 phone_unavailable → 退費表自己的文案）----
export function refundOtpCreateRoute(res) {
  const r = otpCreateResult(res);
  return r.action === "unavailable" ? { action: "error", message: REFUND_COPY.phoneUnavailable, reason: r.reason } : r;
}
export function refundOtpVerifyRoute({ httpStatus, body }) {
  body = body || {};
  if (httpStatus === 200 && body.checkout_token) return { action: "verified", checkoutToken: body.checkout_token };
  const r = otpVerifyError({ httpStatus, body });
  return r.action === "unavailable" ? { action: "error", message: REFUND_COPY.phoneUnavailable, reason: r.reason, resend: false } : r;
}

const isTokenError = (body) => body && (body.code === "checkout_token_expired" || body.code === "checkout_token_invalid");

// ---- eligibility ----
export function eligibilityRoute({ httpStatus, body }) {
  body = body || {};
  if (httpStatus === 200 && body.state) return { action: "ok", data: body };
  if (httpStatus === 401 || isTokenError(body)) return { action: "back_r1", message: REFUND_COPY.tokenExpired };
  return { action: "error", message: REFUND_COPY.busy };
}

// state → 要顯示哪個畫面：eligible → r3；already_requested 仍顯示 3-4 的「已經收到你的申請」畫面
export const STATE_SCREENS = ["already_refunded", "no_order", "already_requested", "refund_used", "window_passed"];
export function screenForState(state) {
  if (state === "eligible") return "r3";
  return STATE_SCREENS.includes(state) ? state : "error";
}

// 3-4 五種不能申請的畫面。line＝按鈕下方加「有其他狀況…」那行
export function stateScreenView(state, data) {
  const d = data || {};
  const o = d.order || {};
  const amount = priceText(o.amount || PRICE_TWD);
  const landing = { id: "landing", text: "回到白金方案介紹" };
  switch (state) {
    case "already_refunded": {
      const day = formatTpeYmd(o.refunded_at);
      return { title: "這筆訂單已經退費",
        body: `${day ? `我們在 ${day} 受理了退費` : "我們已經受理了退費"}，${amount}會在 10 個工作天內，退回你付款時用的方式。`,
        buttons: [landing], line: false };
    }
    case "no_order":
      return { title: "這支號碼沒有官網的白金訂單",
        body: "請確認是不是購買時驗證的那支手機號碼。如果你是在 App 裡訂閱的，退費要向 App Store 或 Google Play 申請。",
        buttons: [{ id: "change_phone", text: "換一支手機號碼" }], line: true };
    case "already_requested":
      return { title: "已經收到你的申請",
        body: `你在 ${formatTpeYmd(d.requested_at)} 送出了退費申請，我們正在處理，受理後會傳簡訊通知你。`,
        buttons: [landing], line: false };
    case "refund_used":
      return { title: "這支號碼已經退過一次",
        body: `每支手機號碼限退一次，所以這筆訂單沒辦法在這裡申請。白金方案可以繼續用到 ${formatTpeYmd(o.platinum_end_at)}。`,
        buttons: [landing], line: true };
    case "window_passed":
      return { title: "已經超過可以申請的時間",
        body: `這筆訂單在 ${formatTpeYmd(o.paid_at)} 付款，退費可以申請到 ${formatTpeYmdHm(o.refund_deadline)}。白金方案可以繼續用到 ${formatTpeYmd(o.platinum_end_at)}。`,
        buttons: [landing], line: true };
    default:
      return { title: "", body: REFUND_COPY.busy, buttons: [{ id: "change_phone", text: "重新驗證手機" }], line: true };
  }
}

// R3 訂單卡
export function orderCardRows(order) {
  const o = order || {};
  return [
    ["方案", "白金方案・一個月"],
    ["帳號", formatMaskedPhone(o.phone_masked)],
    ["付款日", formatTpeYmd(o.paid_at)],
    ["可以申請到", formatTpeYmdHm(o.refund_deadline)],
    ["退費金額", priceText(o.amount || PRICE_TWD)],
  ];
}

// platinum_refund_state_viewed 的 days_after_paid（付款當天＝0；沒有訂單 → null）
export function daysAfterPaid(order, now = new Date()) {
  return order && order.paid_at ? tpeDaysBetween(order.paid_at, now) : null;
}

// ---- 表單驗證（3-3）----
export const noteLength = (s) => Array.from(String(s || "").trim()).length; // 以字元（code point）算，跟後端 len() 一致
export const hasNote = (s) => noteLength(s) > 0;
export function validateRefundForm({ reasonCode, note }) {
  const out = { ok: true, reasonError: "", noteError: "" };
  if (!reasonCode) { out.ok = false; out.reasonError = REFUND_COPY.reasonRequired; }
  const n = noteLength(note);
  if (n > NOTE_MAX) { out.ok = false; out.noteError = REFUND_COPY.noteTooLong; }
  else if (reasonCode === "other" && n < NOTE_MIN_FOR_OTHER) { out.ok = false; out.noteError = REFUND_COPY.noteRequired; }
  return out;
}

// ---- 送出 ----
export function submitRoute({ httpStatus, body }) {
  body = body || {};
  if ((httpStatus === 201 || httpStatus === 200) && body.state === "requested") return { action: "done", requestedAt: body.requested_at };
  if (httpStatus === 401 || isTokenError(body)) return { action: "back_r1", message: REFUND_COPY.tokenExpired, code: body.code || "checkout_token_expired" };
  if (httpStatus === 400) {
    if (body.code === "reason_required") return { action: "field", field: "reason", message: REFUND_COPY.reasonRequired, code: body.code };
    if (body.code === "note_required") return { action: "field", field: "note", message: REFUND_COPY.noteRequired, code: body.code };
    if (body.code === "note_too_long") return { action: "field", field: "note", message: REFUND_COPY.noteTooLong, code: body.code };
  }
  if (httpStatus === 409) {
    const state = body.state || (body.code === "already_requested" ? "already_requested" : "");
    if (state === "already_requested") return { action: "done", requestedAt: body.requested_at || null, code: body.code || "not_eligible" };
    if (STATE_SCREENS.includes(state)) return { action: "state", state, code: body.code || "not_eligible" };
  }
  return { action: "error", message: REFUND_COPY.busy, code: body.code || `http_${httpStatus}` };
}

// ---- 進度條：R1 一段、R2 兩段、R3（含不能申請畫面）三段；R4 不顯示 ----
export function progressLit(step) {
  return { r1: 1, r2: 2, r3: 3, state: 3 }[step] || 0;
}

// ---- render（HTML 字串；動態值一律 escape）----
const lineLink = (step) => `<a href="${LINE_URL}" target="_blank" rel="noopener" data-refund-line="${e(step)}">LINE @orangedate</a>`;
export const renderLineRow = (step) => `<p class="odp-help odp-line-help">不方便填表？到 ${lineLink(step)} 找我們，我們陪你完成。</p>`;
export const renderStateLine = () => `<p class="odp-help">有其他狀況想告訴我們，歡迎到 ${lineLink("state")} 找我們。</p>`;

export function renderProgress(lit) {
  return Array.from({ length: 3 }, (_, i) => `<span class="odp-prog-seg${i < lit ? " on" : ""}"></span>`).join("");
}

export function renderR1() {
  return `
<h2 class="odp-title">退費申請表</h2>
<p class="odp-sub">適用在橘時相遇官網購買的「白金方案・一個月」。付款 7 天內，任何原因都能全額退費。</p>
<label class="odp-label" for="odp-phone">購買時驗證的手機號碼</label>
<input id="odp-phone" class="odp-input" type="tel" inputmode="tel" autocomplete="tel" maxlength="16" placeholder="0912-345-678">
<p id="odp-phone-err" class="odp-err" role="alert"></p>
<p class="odp-box">我們會傳一組驗證碼到這支手機，確認是你本人申請。</p>
<button type="button" id="odp-send" class="odp-btn" disabled>傳送驗證碼</button>
<p id="odp-err1" class="odp-err" role="alert"></p>
${renderLineRow("r1")}`;
}

export function renderR2(phoneMasked) {
  return `
<h2 class="odp-title">輸入驗證碼</h2>
<p class="odp-sub">6 位數驗證碼已經傳到 ${e(phoneMasked)}。</p>
<label class="odp-label" for="odp-otp">驗證碼</label>
<div class="odp-otp-wrap">
  <div id="odp-otp-cells" class="odp-cells" aria-hidden="true">${renderOtpCells("", null)}</div>
  <input id="odp-otp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" aria-label="驗證碼 6 碼">
</div>
<p id="odp-err2" class="odp-err" role="alert"></p>
<p class="odp-help">沒收到？<button type="button" id="odp-resend" class="odp-link" disabled>${resendText(60)}</button>，或<button type="button" id="odp-change" class="odp-link">改手機號碼</button></p>
<button type="button" id="odp-verify" class="odp-btn" disabled>驗證</button>
${renderLineRow("r2")}`;
}

export function renderR3(data) {
  const d = data || {};
  const amount = priceText((d.order && d.order.amount) || PRICE_TWD);
  return `
<h2 class="odp-title">請告訴我們退費的原因</h2>
<p class="odp-sub">任何原因都可以退。你的回饋會幫助我們把服務做得更好。</p>
<div class="odp-rows">${orderCardRows(d.order).map(([k, v]) => `<div class="odp-row"><span>${e(k)}</span><strong>${e(v)}</strong></div>`).join("")}</div>
<fieldset class="odp-reasons">
  <legend class="odp-label">退費的原因（請選一項）</legend>
  ${reasonsFrom(d).map((r) => `<label class="odp-radio"><input type="radio" name="odp-reason" value="${e(r.code)}"> <span>${e(r.label)}</span></label>`).join("")}
</fieldset>
<p id="odp-reason-err" class="odp-err" role="alert"></p>
<label class="odp-label" for="odp-note">想多告訴我們一點嗎？（選填，選「其他」時請寫幾個字）</label>
<textarea id="odp-note" class="odp-textarea" rows="4" maxlength="${NOTE_MAX}"></textarea>
<p id="odp-note-err" class="odp-err" role="alert"></p>
<p class="odp-box">送出後，我們受理時會關閉白金和隱身，${amount}會在 10 個工作天內退回你付款時用的方式。每支手機號碼限退一次。</p>
<button type="button" id="odp-submit" class="odp-btn">送出退費申請</button>
<p id="odp-err3" class="odp-err" role="alert"></p>
${renderLineRow("r3")}`;
}

export function renderR4(cfg, amount) {
  return `
<h2 class="odp-title">已經收到你的退費申請</h2>
<p class="odp-sub">我們會在 5 個工作天內受理，受理後傳簡訊通知你。${priceText(amount || PRICE_TWD)}會在 10 個工作天內，退回你付款時用的方式。</p>
<p class="odp-sub">謝謝你告訴我們原因，我們會用來把服務做得更好。</p>
<a class="odp-btn odp-btn-secondary" href="${e(cfg.landingPath)}">回到白金方案介紹</a>`;
}

export function renderStateScreen(view) {
  return `
${view.title ? `<h2 class="odp-title">${e(view.title)}</h2>` : ""}
<p class="odp-sub">${e(view.body)}</p>
${view.buttons.map((b, i) => `<button type="button" class="odp-btn${i === 0 ? "" : " odp-btn-secondary"}" data-act="${e(b.id)}">${e(b.text)}</button>`).join("")}
${view.line ? renderStateLine() : ""}`;
}

export const REFUND_STYLES = `
${OTP_STYLES}
  .odp-back { display: inline-block; color: #777; font-size: .92rem; text-decoration: none; margin: 0 0 12px; }
  .odp-back::before { content: "‹ "; }
  .odp-progress { display: flex; gap: 6px; margin: 0 0 20px; }
  .odp-prog-seg { flex: 1 1 0; height: 4px; border-radius: 2px; background: #eee; }
  .odp-prog-seg.on { background: #ff6b35; }
  .odp-reasons { border: 0; padding: 0; margin: 16px 0 0; }
  .odp-reasons legend { padding: 0; margin-bottom: 6px; }
  .odp-radio { display: flex; gap: 10px; align-items: center; border: 1px solid #ddd; border-radius: 10px; padding: 10px 12px; margin: 0 0 8px; cursor: pointer; }
  .odp-radio input { flex: none; width: 18px; height: 18px; margin: 0; accent-color: #ff6b35; }
  .odp-radio.sel { border-color: #ff6b35; box-shadow: 0 0 0 2px rgba(255,107,53,.2); }
  .odp-textarea { width: 100%; min-height: 96px; padding: 10px 12px; border: 1px solid #ddd; border-radius: 8px; font-size: 16px; font-family: inherit; line-height: 1.6; resize: vertical; }
  .odp-textarea.invalid { border-color: #e53935; }
  .odp-root .odp-line-help a, .odp-root .odp-help a { color: #ff6b35; }
`;

// ============================================================================
// Browser glue（vitest/node 略過）
// ============================================================================
async function initPlatinumRefund() {
  const root = document.querySelector("#od-platinum-refund");
  if (!root || root.getAttribute("data-odp-init")) return;
  root.setAttribute("data-odp-init", "1");
  const CFG = readConfig(window.OD_PLATINUM);
  const API = createApi(resolveApiBase(CFG.apiBase));
  const ua = navigator.userAgent;
  const device = detectDevice(ua, window.innerWidth);
  const inApp = detectInAppBrowser(ua);
  let savedAttr = {};
  try { savedAttr = captureAttribution(location.search, location.href, sessionStorage); } catch (_) {}
  const tracker = createTracker(window, () => commonProps({ device, inAppBrowser: inApp, saved: savedAttr, env: CFG.env }));
  const track = tracker.track;
  tracker.register();

  if (!document.getElementById("odp-styles-refund")) {
    const s = document.createElement("style");
    s.id = "odp-styles-refund"; s.textContent = BASE_STYLES + REFUND_STYLES;
    document.head.appendChild(s);
  }
  root.classList.add("odp-root");
  const navPad = () => applyNavOffset(root, { basePx: 16 });
  navPad(); window.addEventListener("resize", navPad);

  root.innerHTML = `
<a class="odp-back" href="${e(CFG.refundPath)}">回到退費說明</a>
<div class="odp-progress" id="odp-progress"></div>
<section data-s="r1" hidden></section><section data-s="r2" hidden></section><section data-s="r3" hidden></section>
<section data-s="state" hidden></section><section data-s="r4" hidden></section>`;
  const $ = (sel) => root.querySelector(sel);
  const sec = (name) => $(`[data-s="${name}"]`);
  const setText = (sel, t) => { const el = $(sel); if (el) el.textContent = t || ""; };
  const show = (name) => {
    ["r1", "r2", "r3", "state", "r4"].forEach((n) => { sec(n).hidden = n !== name; });
    const lit = progressLit(name);
    const bar = $("#odp-progress");
    bar.hidden = lit === 0; bar.innerHTML = renderProgress(lit);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  root.addEventListener("click", (ev) => {
    const a = ev.target.closest && ev.target.closest("a[data-refund-line]");
    if (a) track("platinum_refund_line_clicked", { step: a.getAttribute("data-refund-line") });
  });

  const st = { phone: "", otpToken: "", phoneMasked: "", checkoutToken: "", elig: null, busy: false, cooldown: null, verifyCode: "" };

  // ---- R1 ----
  sec("r1").innerHTML = renderR1();
  const phoneEl = $("#odp-phone");
  const refreshSend = () => { $("#odp-send").disabled = !normalizePlatinumPhone(phoneEl.value) || st.busy; };
  const phoneError = (force) => {
    const digits = phoneEl.value.replace(/\D/g, "");
    const bad = digits.length > 0 && !normalizePlatinumPhone(phoneEl.value) && (force || digits.length >= 10);
    phoneEl.classList.toggle("invalid", bad);
    setText("#odp-phone-err", bad ? OTP_COPY.invalidPhone : "");
  };
  phoneEl.addEventListener("input", () => { phoneEl.value = formatPhoneInput(phoneEl.value); phoneError(false); refreshSend(); });
  phoneEl.addEventListener("blur", () => phoneError(true));
  phoneEl.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !$("#odp-send").disabled) sendOtp(); });
  $("#odp-send").addEventListener("click", sendOtp);

  function backToR1(message, { clearPhone = false } = {}) {
    clearInterval(st.cooldown);
    st.otpToken = ""; st.checkoutToken = ""; st.elig = null; st.busy = false;
    if (clearPhone) { st.phone = ""; phoneEl.value = ""; }
    else if (st.phone) phoneEl.value = formatPhoneInput(st.phone);
    $("#odp-send").textContent = "傳送驗證碼";
    refreshSend();
    setText("#odp-err1", message || "");
    show("r1");
  }

  async function sendOtp() {
    const phone = normalizePlatinumPhone(phoneEl.value);
    if (!phone) { phoneError(true); return; }
    if (st.busy) return;
    st.busy = true; refreshSend();
    const btn = $("#odp-send"); btn.textContent = "傳送中…"; setText("#odp-err1", "");
    let r;
    try { r = refundOtpCreateRoute(await API("/otp/create/", { method: "POST", body: JSON.stringify({ phone_number: phone }) })); }
    catch (err) { console.error("otp/create", err); r = { action: "error", message: OTP_COPY.busy, reason: "service_error" }; }
    st.busy = false; btn.textContent = "傳送驗證碼"; refreshSend();
    if (r.action === "sent") {
      st.phone = phone; st.otpToken = r.token; st.phoneMasked = r.phoneMasked;
      track("platinum_refund_otp_sent");
      mountR2();
    } else {
      track("platinum_refund_otp_failed", { reason: r.reason });
      setText("#odp-err1", r.message);
    }
  }

  // ---- R2 ----
  function startCooldown() {
    let left = 60;
    clearInterval(st.cooldown);
    const tick = () => {
      const b = $("#odp-resend"); if (!b) return;
      b.textContent = resendText(left); b.disabled = left > 0;
      if (left <= 0) clearInterval(st.cooldown);
      left -= 1;
    };
    tick(); st.cooldown = setInterval(tick, 1000);
  }
  function allowResendNow() {
    clearInterval(st.cooldown);
    const b = $("#odp-resend"); if (b) { b.disabled = false; b.textContent = resendText(0); }
  }
  const otpValue = () => String(($("#odp-otp") && $("#odp-otp").value) || "");
  const refreshVerifyBtn = () => {
    const b = $("#odp-verify"); if (!b) return;
    // 驗證碼已過、eligibility 失敗 → 按鈕改「再試一次」重查
    b.disabled = st.busy || (!st.checkoutToken && otpValue().length !== 6);
  };
  function mountR2() {
    sec("r2").innerHTML = renderR2(st.phoneMasked);
    const otp = $("#odp-otp");
    const sync = (ev) => {
      const v = String(otp.value || "").replace(/\D/g, "").slice(0, 6);
      if (v !== otp.value) otp.value = v;
      $("#odp-otp-cells").innerHTML = renderOtpCells(v, document.activeElement === otp ? Math.min(v.length, 5) : null);
      refreshVerifyBtn();
      if (ev.type === "input" && v.length === 6) verifyOtp(v); // 只在輸入時自動送出
    };
    ["input", "focus", "blur"].forEach((ev) => otp.addEventListener(ev, sync));
    $("#odp-otp-cells").addEventListener("click", () => otp.focus());
    $("#odp-resend").addEventListener("click", resendOtp);
    $("#odp-change").addEventListener("click", () => backToR1(""));
    $("#odp-verify").addEventListener("click", () => {
      if (st.checkoutToken) loadEligibility();
      else if (otpValue().length === 6) verifyOtp(otpValue());
    });
    show("r2");
    otp.focus();
    startCooldown();
  }
  async function resendOtp() {
    if (st.busy) return;
    st.busy = true; $("#odp-resend").disabled = true; setText("#odp-err2", "");
    let r;
    try { r = refundOtpCreateRoute(await API("/otp/create/", { method: "POST", body: JSON.stringify({ phone_number: st.phone }) })); }
    catch (_) { r = { action: "error", message: OTP_COPY.busy, reason: "service_error" }; }
    st.busy = false;
    if (r.action === "sent") {
      st.otpToken = r.token; st.checkoutToken = ""; track("platinum_refund_otp_sent");
      $("#odp-verify").textContent = "驗證";
      $("#odp-otp").value = ""; $("#odp-otp-cells").innerHTML = renderOtpCells("", 0); $("#odp-otp").focus();
      refreshVerifyBtn();
      startCooldown();
    } else { track("platinum_refund_otp_failed", { reason: r.reason }); setText("#odp-err2", r.message); allowResendNow(); }
  }
  async function verifyOtp(code) {
    if (st.busy || !st.otpToken) return;
    st.busy = true; refreshVerifyBtn(); setText("#odp-err2", "");
    let r;
    try {
      r = refundOtpVerifyRoute(await API("/otp/verify/", {
        method: "POST", body: JSON.stringify({ phone_number: st.phone, otp: code, token: st.otpToken, purpose: "refund" }),
      }));
    } catch (err) { console.error("otp/verify", err); r = { action: "error", message: OTP_COPY.busy, reason: "service_error" }; }
    st.busy = false;
    if (r.action === "verified") {
      clearInterval(st.cooldown);
      st.checkoutToken = r.checkoutToken; st.otpToken = "";
      track("platinum_refund_otp_verified");
      await loadEligibility();
    } else {
      track("platinum_refund_otp_verify_failed", { reason: r.reason });
      setText("#odp-err2", r.message);
      $("#odp-otp").value = ""; $("#odp-otp-cells").innerHTML = renderOtpCells("", 0);
      refreshVerifyBtn();
      if (r.resend) allowResendNow();
    }
  }

  // ---- eligibility ----
  async function fetchEligibility() {
    try {
      return eligibilityRoute(await API("/refund-requests/eligibility/", { method: "POST", body: JSON.stringify({ checkout_token: st.checkoutToken }) }));
    } catch (err) { console.error("eligibility", err); return { action: "error", message: REFUND_COPY.busy }; }
  }
  async function loadEligibility() {
    if (st.busy) return;
    st.busy = true; refreshVerifyBtn(); setText("#odp-err2", "");
    const r = await fetchEligibility();
    st.busy = false;
    if (r.action === "ok") { showEligibility(r.data); return; }
    if (r.action === "back_r1") { backToR1(r.message); return; }
    // 驗證碼已經用掉、token 還在 → 留在 R2，按鈕改「再試一次」重查
    setText("#odp-err2", r.message);
    const b = $("#odp-verify"); if (b) b.textContent = "再試一次";
    refreshVerifyBtn();
  }
  function showEligibility(data) {
    st.elig = data;
    if (data.user_id != null && data.user_id !== "") tracker.identify(data.user_id);
    track("platinum_refund_state_viewed", { state: data.state, days_after_paid: daysAfterPaid(data.order) });
    const screen = screenForState(data.state);
    if (screen === "r3") mountR3(data);
    else showStateScreen(screen, data);
  }

  // ---- 不能申請 ----
  function showStateScreen(state, data) {
    const box = sec("state");
    box.innerHTML = renderStateScreen(stateScreenView(state, data));
    box.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => {
      const act = b.getAttribute("data-act");
      if (act === "landing") window.location.href = CFG.landingPath;
      else if (act === "change_phone") backToR1("", { clearPhone: true });
    }));
    show("state");
  }

  // ---- R3 ----
  function mountR3(data) {
    sec("r3").innerHTML = renderR3(data);
    const box = sec("r3");
    const noteEl = $("#odp-note");
    box.querySelectorAll('input[name="odp-reason"]').forEach((r) => r.addEventListener("change", () => {
      box.querySelectorAll(".odp-radio").forEach((l) => l.classList.toggle("sel", l.contains(r)));
      setText("#odp-reason-err", "");
      if (r.value !== "other") { setText("#odp-note-err", ""); noteEl.classList.remove("invalid"); }
    }));
    noteEl.addEventListener("input", () => { setText("#odp-note-err", ""); noteEl.classList.remove("invalid"); });
    $("#odp-submit").addEventListener("click", submit);
    show("r3");
  }
  const selectedReason = () => { const r = sec("r3").querySelector('input[name="odp-reason"]:checked'); return r ? r.value : ""; };

  async function submit() {
    if (st.busy) return;
    const reasonCode = selectedReason();
    const noteEl = $("#odp-note");
    const note = String(noteEl.value || "").trim();
    const v = validateRefundForm({ reasonCode, note });
    setText("#odp-reason-err", v.reasonError); setText("#odp-note-err", v.noteError);
    noteEl.classList.toggle("invalid", !!v.noteError);
    setText("#odp-err3", "");
    if (!v.ok) return;
    const props = { reason_code: reasonCode, has_note: hasNote(note) };
    track("platinum_refund_submit_clicked", props);
    const btn = $("#odp-submit");
    st.busy = true; btn.disabled = true; btn.textContent = "送出中…";
    const restore = () => { st.busy = false; btn.disabled = false; btn.textContent = "送出退費申請"; };
    let r;
    try {
      r = submitRoute(await API("/refund-requests/", {
        method: "POST", body: JSON.stringify({ checkout_token: st.checkoutToken, reason_code: reasonCode, note }),
      }));
    } catch (err) { console.error("refund-requests", err); r = { action: "error", message: REFUND_COPY.busy, code: "network_error" }; }
    restore();
    switch (r.action) {
      case "done":
        track("platinum_refund_submitted", props);
        sec("r4").innerHTML = renderR4(CFG, st.elig && st.elig.order && st.elig.order.amount);
        show("r4");
        return;
      case "field":
        track("platinum_refund_submit_failed", { code: r.code });
        if (r.field === "reason") setText("#odp-reason-err", r.message);
        else { setText("#odp-note-err", r.message); noteEl.classList.add("invalid"); }
        return;
      case "back_r1":
        track("platinum_refund_submit_failed", { code: r.code });
        backToR1(r.message);
        return;
      case "state": {
        track("platinum_refund_submit_failed", { code: r.code });
        // 送出時伺服器重判（3-10 #1）：重查一次拿最新日期；查不到就用手上的資料
        const again = await fetchEligibility();
        if (again.action === "ok" && again.data.state !== "eligible") { showEligibility(again.data); return; }
        if (again.action === "back_r1") { backToR1(again.message); return; }
        showEligibility({ ...(st.elig || {}), state: r.state });
        return;
      }
      default: // 斷網／500：填的內容留著，可以再按一次（3-10 #10）
        track("platinum_refund_submit_failed", { code: r.code });
        setText("#odp-err3", r.message);
    }
  }

  // ---- 開始 ----
  show("r1");
  track("platinum_refund_form_viewed");
}

if (typeof document !== "undefined") {
  if (document.readyState !== "loading") initPlatinumRefund();
  else document.addEventListener("DOMContentLoaded", initPlatinumRefund);
}
