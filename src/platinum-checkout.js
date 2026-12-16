// 官網白金結帳頁（Webflow /platinum/checkout，容器 #od-platinum-checkout）。SPEC #27 C-1-2～C-1-4、C-3、C-4。
// K1 手機＋同意 → K2 驗證碼 → 依 user_state 分流（K3／K4 系列／K5／K6／K6b／K7／檔期結束）→ K3 → 91APP txn_token → POST orders/。
// 純函式在上、瀏覽器 glue 在下（vitest/node 略過）。後端 contract 以 pbf-api pbf_websale/views.py 為準。
import { parseCookie } from "./lib/cookie.js";
import { createApi } from "./lib/api.js";
import { createCard91 } from "./lib/card91.js";
import { applyNavOffset } from "./lib/nav-offset.js";
import { retryAfterSeconds } from "./lib/otp.js";
import {
  readConfig, resolveApiBase, PRICE_TWD, priceText, LINE_URL, GENERIC_BUSY,
  formatPhoneInput, normalizePlatinumPhone, formatMaskedPhone, formatTpeYmd, formatTpeMD,
  detectDevice, detectInAppBrowser, captureAttribution, fbcFrom, buildAttribution,
  commonProps, createTracker, pixel, e, SHELL_HEADER, lineHelp, BASE_STYLES,
} from "./lib/platinum.js";

// ---- 文案（SPEC 逐字）----
export const COPY = {
  invalidPhone: "請輸入 09 開頭的 10 位數手機號碼",
  otpThrottled: "請稍等一下再重新傳送",
  otpDaily: "今天傳送驗證碼的次數已經用完，明天再試，或加入 LINE @orangedate 請我們協助",
  otpInvalid: "驗證碼不對，再試一次",
  otpExpired: "驗證碼已經過期，請重新傳送",
  otpMaxAttempts: "錯太多次了，請重新傳送驗證碼",
  busy: GENERIC_BUSY,
  tokenExpired: "驗證已經逾時，請重新驗證手機",
  stateChanged: "你的帳號狀態有變動，請重新驗證手機，我們會照最新的狀態說明。",
  termsOutdated: "條款已更新，請重新閱讀並勾選",
  termsMissing: "條款尚未設定，目前無法付款",
  cardInvalid: "信用卡資訊有誤，請確認卡號、有效期限與末三碼",
  cardLoadFailed: "付款元件載入失敗，請重新整理頁面",
};

// ---- OTP ----
// POST otp/create 回應分流。429 的 Retry-After 若讀得到且 ≥ 1 小時 → 今天用完。
// 🔴 後端 CORS 沒 expose Retry-After，瀏覽器目前讀不到 → 一律顯示「請稍等一下」；也看 body.retry_after 以便後端補。
export function otpCreateRoute({ httpStatus, body, header }) {
  body = body || {};
  if (httpStatus === 200 || httpStatus === 201) return { action: "sent", token: body.token, phoneMasked: formatMaskedPhone(body.phone_masked) };
  if (httpStatus === 403) return { action: "screen", screen: "k7", reason: "banned" };
  if (httpStatus === 429) {
    const secs = retryAfterSeconds((header && header("Retry-After")) || body.retry_after || null);
    return { action: "error", message: secs >= 3600 ? COPY.otpDaily : COPY.otpThrottled, reason: "throttled" };
  }
  if (httpStatus === 400 && body.phone_number) return { action: "error", message: COPY.invalidPhone, reason: "invalid_phone" };
  return { action: "error", message: COPY.busy, reason: "service_error" };
}

// POST otp/verify 回應分流。banned 由 403 phone_unavailable 表示（verify 不回 user_state=banned）。
export function otpVerifyRoute({ httpStatus, body }) {
  body = body || {};
  if (httpStatus === 200 && body.checkout_token) {
    return {
      action: "verified",
      verify: {
        checkoutToken: body.checkout_token,
        expiresIn: body.expires_in,
        phoneMasked: formatMaskedPhone(body.phone_masked),
        userState: body.user_state,
        saleOpen: body.sale_open !== false,
        reregisterEnabled: !!body.reregister_enabled,
        membership: body.membership || null,
        deferral: body.deferral || null,
        projected: body.projected || null,
      },
    };
  }
  if (httpStatus === 403) return { action: "screen", screen: "k7", reason: "banned" };
  switch (body.code) {
    case "otp_invalid": return { action: "error", message: COPY.otpInvalid, reason: "otp_invalid", resend: false };
    case "otp_expired": return { action: "error", message: COPY.otpExpired, reason: "otp_expired", resend: true };
    case "otp_max_attempts": return { action: "error", message: COPY.otpMaxAttempts, reason: "otp_max_attempts", resend: true };
    default: return { action: "error", message: COPY.busy, reason: "service_error", resend: false };
  }
}

// ---- 號碼狀態 → 畫面（C-1-3）----
export function screenFor(verify) {
  const v = verify || {};
  const m = v.membership || {};
  switch (v.userState) {
    case "new":
    case "free": return "k3";
    case "premium":
      if (m.is_trial) return "k4f";
      if (m.source === "store_ios") return "k4";
      if (m.source === "store_android") return "k4b";
      return "k4c"; // web／promo
    case "standard": return m.is_trial ? "k4f" : "k4d";
    case "platinum_web": return "k4e";
    case "platinum_store": return "k5";
    case "deleted_before": return "k6";
    case "deleted_unreleased": return "k6b";
    case "banned": return "k7";
    default: return "error";
  }
}

// 檔期外（sale_open=false）：不能買的狀態（K5／K6b／K7）照樣顯示原畫面，其餘顯示檔期結束。
export function screenAfterVerify(verify) {
  const s = screenFor(verify);
  if (["k5", "k6b", "k7", "error"].includes(s)) return s;
  return verify.saleOpen ? s : "ended";
}

// 建單要帶的 acknowledged（後端 _check_state）
export function ackFor(userState) {
  if (["premium", "standard", "platinum_web"].includes(userState)) return "existing_plan";
  if (userState === "deleted_before") return "deleted_account";
  return "";
}

const TIER_NAME = { premium: "尊榮", standard: "誠心", platinum: "白金" };
const SOURCE_NAME = { store_ios: "App Store 訂閱", store_android: "Google Play 訂閱", web: "官網購買", promo: "活動贈送" };
const STORE_NAME = { store_ios: "App Store", store_android: "Google Play" };
export const CANCEL_HELP_URL = {
  store_ios: "https://support.apple.com/zh-tw/118428",
  store_android: "https://support.google.com/googleplay/answer/7018481?hl=zh-Hant",
};
// 🟡 設計稿的關閉方法文案讀不到，以下是暫用文字，拿到 CheckoutExisting／CheckoutExistingAndroid 後要逐字換掉
export const CANCEL_STEPS = {
  store_ios: "關閉方法：打開 iPhone 的「設定」→ 點最上面你的名字 →「訂閱」→「橘時相遇」→「取消訂閱」。",
  store_android: "關閉方法：打開 Google Play → 點右上角的頭像 →「付款和訂閱」→「訂閱」→「橘時相遇」→「取消訂閱」。",
};

// N 天：後端 deferral.days（以開通規則算）優先；沒有就 ceil(到期 − 現在)。
export function remainingDays(verify, now = new Date()) {
  if (verify && verify.deferral && Number.isFinite(verify.deferral.days)) return verify.deferral.days;
  const exp = verify && verify.membership && verify.membership.expires_at;
  const t = exp ? new Date(exp).getTime() : NaN;
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.ceil((t - now.getTime()) / 86400000));
}

// K4–K7、檔期結束 的畫面資料（render 用）
export function stateView(verify, screen, now = new Date()) {
  const v = verify || {};
  const m = v.membership || {};
  const p = v.projected || {};
  const tierKey = m.tier === "standard" ? "standard" : "premium";
  const tier = TIER_NAME[tierKey];
  const n = remainingDays(v, now);
  const store = m.source === "store_ios" || m.source === "store_android" ? m.source : null;
  const base = { screen, buttons: [], notes: [], lines: [] };

  if (["k4", "k4b", "k4c", "k4d", "k4f"].includes(screen)) {
    const platEnd = p.platinum_end_at || new Date(now.getTime() + 30 * 86400000).toISOString();
    const defEnd = p.deferred_end_at || new Date(new Date(platEnd).getTime() + n * 86400000).toISOString();
    const view = {
      ...base,
      title: screen === "k4f" ? `你正在免費試用${tier}` : `你在 App 裡已經有${tier}方案`,
      lines: [screen === "k4f"
        ? `白金會從付款這天開始，試用還沒用完的 ${n} 天會接在白金結束之後。`
        : `白金會從付款這天開始。${tier}還沒用完的 ${n} 天，會接在白金結束之後，一天都不會少。`],
      timeline: n > 0 ? {
        segments: [{ label: "白金 30 天", kind: "platinum" }, { label: `${tier} ${n} 天`, kind: "deferred" }],
        dates: [formatTpeMD(now), formatTpeMD(platEnd), formatTpeMD(defEnd)],
      } : null,
      planRows: [
        ["目前方案", `${tier}・${SOURCE_NAME[m.source] || "官網購買"}`],
        ["原本到期日", formatTpeYmd(m.expires_at)],
      ],
      renew: null,
      smallPrint: "實際日期以付款完成的時間計算",
      buttons: [
        { id: "continue", text: "我知道了，繼續付款", primary: true },
        { id: "decline", text: `先不用，繼續用${tier}` },
      ],
    };
    if (screen === "k4f" && store) {
      view.renew = {
        text: `試用結束時，${STORE_NAME[store]}會自動扣第一期的費用。不想續用，請在試用結束前取消。`,
        steps: CANCEL_STEPS[store], helpUrl: CANCEL_HELP_URL[store],
      };
    } else if (store && m.will_renew) {
      view.renew = { text: "自動續訂還開著。", steps: CANCEL_STEPS[store], helpUrl: CANCEL_HELP_URL[store] };
    } else if (store) {
      view.renew = { text: "自動續訂已經關閉，原本到期後不會再扣款。" };
    }
    return view;
  }
  switch (screen) {
    case "k4e":
      return { ...base, title: "你已經有官網買的白金",
        lines: [`再買一個月，會接在目前的白金之後，到 ${formatTpeYmd(p.platinum_end_at)}。`],
        smallPrint: "實際日期以付款完成的時間計算",
        buttons: [{ id: "continue", text: "繼續付款", primary: true }, { id: "landing", text: "回到白金方案介紹" }] };
    case "k5": {
      const until = formatTpeYmd(m.expires_at);
      return { ...base, title: "你已經是白金會員",
        lines: [`這支號碼在 App 裡已經有白金方案，不用再買一次。${until ? `目前白金到 ${until}。` : ""}`],
        buttons: [{ id: "app", text: "打開 App", primary: true }, { id: "landing", text: "回到白金方案介紹" }] };
    }
    case "k6":
      return { ...base, title: "這支號碼的舊帳號已經刪除",
        lines: ["付款後會用這支號碼建立新帳號。舊帳號的配對、聊天和點數不會回來，個人檔案要重新填寫。"],
        buttons: [{ id: "continue", text: "我知道了，繼續", primary: true }]
          .concat(v.reregisterEnabled ? [{ id: "change_phone", text: "換一支號碼" }] : []) };
    case "k6b":
      return { ...base, title: "",
        lines: ["這支號碼的舊帳號已經刪除，目前沒辦法用這支號碼購買。請換一支號碼，或加入 LINE 官方帳號 @orangedate 請我們協助。"],
        buttons: [{ id: "change_phone", text: "換一支號碼", primary: true }, { id: "line", text: "加入 LINE 官方帳號" }] };
    case "k7":
      // 不寫「停用」：App 對詐騙停權刻意不明講
      return { ...base, title: "",
        lines: ["目前沒辦法用這支號碼購買。如果有問題，請加入 LINE 官方帳號 @orangedate 告訴我們。"],
        buttons: [{ id: "line", text: "加入 LINE 官方帳號", primary: true }] };
    case "ended":
      // SPEC 沒畫檔期結束畫面：用 C-1-1 檔期外的文案＋「打開 App」
      return { ...base, title: "這次的官網方案已經結束",
        lines: ["想了解白金，可以在 App 的會員方案查看。"],
        buttons: [{ id: "app", text: "打開 App", primary: true }, { id: "landing", text: "回到白金方案介紹" }] };
    default:
      return { ...base, title: "", lines: [COPY.busy], buttons: [{ id: "change_phone", text: "重新驗證手機", primary: true }] };
  }
}

// K3 確認訂單列
export function confirmView(verify) {
  const v = verify || {};
  const p = v.projected || {};
  const rows = [
    ["方案", "白金・一個月"],
    ["帳號", v.phoneMasked || ""],
    ["使用期間", v.userState === "platinum_web" ? `接在目前白金之後，到 ${formatTpeYmd(p.platinum_end_at)}` : "付款日起 30 天"],
  ];
  const d = v.deferral;
  if (d && d.tier && p.deferred_end_at) {
    rows.push([`原本的${TIER_NAME[d.tier] || ""}`, `接在白金之後，到 ${formatTpeYmd(p.deferred_end_at)}`]);
  }
  rows.push(["自動續訂", "不會"]);
  return { rows, total: priceText(PRICE_TWD), hasDeferral: !!(d && d.tier) };
}

// ---- 條款 ----
export function termsRoute({ httpStatus, body }) {
  body = body || {};
  if (httpStatus === 200 && body.tos && body.privacy && body.cooling_off_waiver_platinum) return { ok: true, terms: body };
  if (httpStatus === 503) return { ok: false, message: COPY.termsMissing };
  return { ok: false, message: COPY.busy };
}

// ---- 建單 ----
export function buildOrderPayload({ verify, txnToken, terms, acknowledged, attribution }) {
  return {
    checkout_token: verify.checkoutToken,
    txn_token: txnToken,
    consents: { terms_privacy: true, no_cooling_off: true },
    terms_version_ids: {
      tos: terms.tos.id,
      privacy: terms.privacy.id,
      cooling_off_waiver_platinum: terms.cooling_off_waiver_platinum.id,
    },
    acknowledged: acknowledged || "",
    user_state: verify.userState || "",
    attribution,
  };
}

// state_changed：409 只帶新的 user_state，沒有 membership／遞延資料 → 能直接顯示的（K5 無日期／K6b／K7）就顯示，
// 其他（例：驗證後在 App 買了尊榮 → K4 需要天數與日期）回 K1 重新驗證，拿到完整資料再確認。
export function stateChangedRoute(userState) {
  if (userState === "platinum_store") return { action: "screen", screen: "k5" };
  if (userState === "deleted_unreleased") return { action: "screen", screen: "k6b" };
  if (userState === "banned") return { action: "screen", screen: "k7" };
  return { action: "back_k1", message: COPY.stateChanged };
}

// POST orders/ 回應分流
export function orderRoute({ httpStatus, body }) {
  body = body || {};
  const ids = { orderId: body.merchant_order_id, orderToken: body.order_token, userId: body.user_id };
  if (httpStatus === 200) {
    if (body.status === "paid") return { action: "thanks", ...ids };
    if (body.redirect_url) return { action: "redirect", url: body.redirect_url, ...ids };
    return { action: "thanks", ...ids };
  }
  switch (body.code) {
    case "checkout_token_expired":
    case "checkout_token_invalid":
      return { action: "back_k1", message: COPY.tokenExpired };
    case "state_changed":
      return stateChangedRoute(body.user_state);
    case "platinum_store_active":
      return { action: "screen", screen: "k5" };
    case "phone_unavailable":
      return { action: "screen", screen: "k7" };
    case "sale_closed":
      return { action: "screen", screen: "ended" };
    case "order_pending":
      return body.order_token ? { action: "pending", orderToken: body.order_token } : { action: "error", message: COPY.busy };
    case "payment_declined":
      return { action: "declined" };
    case "terms_outdated":
      return { action: "reconsent", message: COPY.termsOutdated };
    case "acknowledgement_required":
      return { action: "reshow_state" };
    case "terms_not_configured":
      return { action: "unavailable", message: COPY.termsMissing };
    case "consent_required":
      return { action: "reconsent", message: body.detail || "請勾選兩項同意條款" };
    default: // payment_error／service_error／其他
      return { action: "error", message: body.detail || COPY.busy };
  }
}

export const canSendOtp = ({ phoneOk, c1, c2, busy }) => !!(phoneOk && c1 && c2 && !busy);
export const canPay = ({ termsOk, consentsOk, cardOk, busy }) => !!(termsOk && consentsOk && cardOk && !busy);

// ---- 驗證結果暫存（T3「再試一次」回 K3 用，checkout_token 30 分鐘內免重驗）----
export const VERIFY_KEY = "od_platinum_verify";
export function saveVerify(storage, verify, acknowledged, nowMs) {
  try {
    const expiresAt = nowMs + (Number(verify.expiresIn) || 1800) * 1000;
    storage.setItem(VERIFY_KEY, JSON.stringify({ verify, acknowledged, expiresAt }));
  } catch (_) {}
}
// 剩不到 2 分鐘就當過期（付款本身要時間）
export function loadVerify(storage, nowMs) {
  try {
    const rec = JSON.parse(storage.getItem(VERIFY_KEY) || "null");
    if (!rec || !rec.verify || !(rec.expiresAt - nowMs > 120000)) return null;
    return rec;
  } catch (_) { return null; }
}

// ---- render（HTML 字串；動態值一律 escape）----
export function renderOtpCells(value, activeIndex) {
  const v = String(value || "");
  return Array.from({ length: 6 }, (_, i) =>
    `<span class="odp-cell${i === activeIndex ? " active" : ""}">${e(v[i] || "")}</span>`).join("");
}

export function renderK1({ terms, refundUrl }) {
  const a = (url, text) => `<a href="${e(url)}" target="_blank" rel="noopener">${text}</a>`;
  return `
<h2 class="odp-title">留下你的手機號碼</h2>
<p class="odp-sub">這支號碼就是你登入 App 的帳號。我們會傳一組驗證碼給你。</p>
<input id="odp-phone" class="odp-input" type="tel" inputmode="tel" autocomplete="tel" maxlength="16" placeholder="0912-345-678" aria-label="手機號碼">
<p id="odp-phone-err" class="odp-err" role="alert"></p>
<label class="odp-check"><input type="checkbox" id="odp-c1"> <span>我已閱讀並同意${a(terms.tos.content_url, "使用條款")}與${a(terms.privacy.content_url, "隱私權政策")}</span></label>
<label class="odp-check"><input type="checkbox" id="odp-c2"> <span>我同意數位服務在付款後開始提供，不適用七日解除權；退費依${a(refundUrl, "退費說明")}辦理</span></label>
<p class="odp-help">橘時相遇限 35 歲以上的單身者使用，未滿 35 歲無法註冊。</p>
<p class="odp-help">這支號碼如果曾經刪除帳號，或已經在 App 裡買了方案，我們會在付款前先告訴你。</p>
<button type="button" id="odp-send" class="odp-btn" disabled>傳送驗證碼</button>
<p id="odp-err1" class="odp-err" role="alert"></p>`;
}

export function resendText(left) {
  return left > 0 ? `重新傳送（${left} 秒）` : "重新傳送";
}

export function renderK2(phoneMasked) {
  return `
<h2 class="odp-title">輸入驗證碼</h2>
<p class="odp-sub">6 位數驗證碼已經傳到 ${e(phoneMasked)}。</p>
<div class="odp-otp-wrap">
  <div id="odp-otp-cells" class="odp-cells" aria-hidden="true">${renderOtpCells("", null)}</div>
  <input id="odp-otp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" aria-label="驗證碼 6 碼">
</div>
<p id="odp-err2" class="odp-err" role="alert"></p>
<p class="odp-help">沒收到？<button type="button" id="odp-resend" class="odp-link" disabled>${resendText(60)}</button>，或<button type="button" id="odp-change" class="odp-link">改手機號碼</button></p>`;
}

export function renderStateScreen(view) {
  const tl = view.timeline ? `
<div class="odp-timeline">
  <div class="odp-tl-bar">${view.timeline.segments.map((s) => `<span class="odp-tl-${s.kind}">${e(s.label)}</span>`).join("")}</div>
  <div class="odp-tl-dates">${view.timeline.dates.map((d) => `<span>${e(d)}</span>`).join("")}</div>
</div>` : "";
  const rows = view.planRows ? `<div class="odp-rows">${view.planRows.map(([k, v]) => `<div class="odp-row"><span>${e(k)}</span><span>${e(v)}</span></div>`).join("")}</div>` : "";
  const renew = view.renew ? `
<div class="odp-note">
  <p><strong>${e(view.renew.text)}</strong></p>
  ${view.renew.steps ? `<p class="odp-help">${e(view.renew.steps)}</p>` : ""}
  ${view.renew.helpUrl ? `<p><a href="${e(view.renew.helpUrl)}" target="_blank" rel="noopener">看圖解步驟</a></p>` : ""}
</div>` : "";
  return `
${view.title ? `<h2 class="odp-title">${e(view.title)}</h2>` : ""}
${view.lines.map((l) => `<p class="odp-sub">${e(l)}</p>`).join("")}
${tl}${rows}${renew}
${view.smallPrint ? `<p class="odp-small">${e(view.smallPrint)}</p>` : ""}
${view.buttons.map((b) => `<button type="button" class="odp-btn${b.primary ? "" : " odp-btn-secondary"}" data-act="${e(b.id)}">${e(b.text)}</button>`).join("")}`;
}

export function renderConfirmRows(cv) {
  return `<div class="odp-rows">
  ${cv.rows.map(([k, v]) => `<div class="odp-row"><span>${e(k)}</span><strong>${e(v)}</strong></div>`).join("")}
  <div class="odp-row odp-total"><span>合計</span><strong>${e(cv.total)}</strong></div>
</div>`;
}

// K3：條款重新勾選區（terms_outdated 後才顯示）＋ 91APP 卡片三個 iframe 掛載點（只 render 一次，重 render 會毀掉 iframe）
export function renderK3(cv, { blockedInApp }) {
  return `
<h2 class="odp-title">確認訂單</h2>
<div id="odp-confirm-rows">${renderConfirmRows(cv)}</div>
<p class="odp-help">付款後，下載 App、用這支號碼登入，白金和隱身就已經開啟。要正常使用，一定要通過真人認證，這是平台的要求。</p>
<div id="odp-reconsent" hidden></div>
${blockedInApp ? `
<div class="odp-note">
  <p><strong>請改用 Safari 或 Chrome 開啟</strong></p>
  <button type="button" id="odp-copy-url" class="odp-btn odp-btn-secondary">複製網址</button>
</div>` : `
<div id="od-card" class="odp-card">
  <div id="card-number"></div>
  <div id="card-expiration-date"></div>
  <div id="card-ccv"></div>
</div>
<button type="button" id="odp-pay" class="odp-btn" disabled>前往付款</button>
<p class="odp-small">付款頁面由 91APP 提供，會開立電子發票</p>`}
<p id="odp-err3" class="odp-err" role="alert"></p>`;
}

export function renderDeclined() {
  return `
<h2 class="odp-title">這次付款沒有成功</h2>
<p class="odp-sub">卡片沒有被扣款。你可以換一張卡再試一次，或聯繫發卡銀行。</p>
<button type="button" class="odp-btn" data-act="retry">再試一次</button>`;
}

export function renderPending(thanksUrl) {
  return `
<h2 class="odp-title">你有一筆付款還沒完成</h2>
<p class="odp-sub">先看看那筆的結果，60 分鐘內沒有完成會自動取消。</p>
<a class="odp-btn" href="${e(thanksUrl)}">查看付款結果</a>`;
}

export const CHECKOUT_STYLES = `
  .odp-check { display: flex; gap: 8px; align-items: flex-start; margin: 10px 0; cursor: pointer; }
  .odp-check input { margin-top: 6px; flex: none; width: 18px; height: 18px; }
  .odp-check a { color: #ff6b35; }
  .odp-otp-wrap { position: relative; margin: 8px 0; }
  .odp-cells { display: flex; gap: 8px; }
  .odp-cell { flex: 1 1 0; height: 52px; display: flex; align-items: center; justify-content: center;
    border: 1px solid #ddd; border-radius: 8px; background: #fff; font-size: 1.4rem; font-weight: 700; }
  .odp-cell.active { border-color: #ff6b35; box-shadow: 0 0 0 2px rgba(255,107,53,.2); }
  .odp-otp-wrap input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; margin: 0; padding: 0; border: 0; font-size: 16px; }
  .odp-timeline { margin: 16px 0; }
  .odp-tl-bar { display: flex; border-radius: 8px; overflow: hidden; font-size: .9rem; font-weight: 700; text-align: center; }
  .odp-tl-bar span { padding: 8px 6px; }
  .odp-tl-platinum { flex: 3; background: #2b2b2b; color: #fff; }
  .odp-tl-deferred { flex: 2; background: #ffe3d6; color: #a13c12; }
  .odp-tl-dates { position: relative; display: flex; justify-content: space-between; color: #777; font-size: .85rem; margin-top: 4px; }
  .odp-tl-dates span:nth-child(2) { position: absolute; left: 60%; transform: translateX(-50%); } /* 對齊 3:2 分界 */
  .odp-card { display: flex; flex-direction: column; gap: 10px; margin: 16px 0 4px; }
  .odp-card > div { min-height: 44px; }
`;

// ============================================================================
// Browser glue（vitest/node 略過）
// ============================================================================
async function initPlatinumCheckout() {
  const root = document.querySelector("#od-platinum-checkout");
  if (!root) return;
  const CFG = readConfig(window.OD_PLATINUM);
  const API = createApi(resolveApiBase(CFG.apiBase));
  const card = createCard91();
  const ua = navigator.userAgent;
  const device = detectDevice(ua, window.innerWidth);
  const inApp = detectInAppBrowser(ua);
  let savedAttr = {};
  try { savedAttr = captureAttribution(location.search, location.href, sessionStorage); } catch (_) {}
  const tracker = createTracker(window, () => commonProps({ device, inAppBrowser: inApp, saved: savedAttr, env: CFG.env }));
  const track = tracker.track;

  if (!document.getElementById("odp-styles")) {
    const s = document.createElement("style");
    s.id = "odp-styles"; s.textContent = BASE_STYLES + CHECKOUT_STYLES;
    document.head.appendChild(s);
  }
  root.classList.add("odp-root");
  const navPad = () => applyNavOffset(root, { basePx: 16 });
  navPad(); window.addEventListener("resize", navPad);

  tracker.register();
  track("platinum_checkout_started");
  pixel(window, "InitiateCheckout", { value: PRICE_TWD, currency: "TWD" });

  root.innerHTML = `${SHELL_HEADER()}
<section data-s="k1" hidden></section><section data-s="k2" hidden></section>
<section data-s="state" hidden></section><section data-s="k3" hidden></section><section data-s="msg" hidden></section>
${lineHelp("checkout")}`;
  const $ = (sel) => root.querySelector(sel);
  const sec = (name) => $(`[data-s="${name}"]`);
  const setText = (sel, t) => { const el = $(sel); if (el) el.textContent = t || ""; };
  const show = (name) => {
    ["k1", "k2", "state", "k3", "msg"].forEach((n) => { sec(n).hidden = n !== name; });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  root.addEventListener("click", (ev) => {
    const a = ev.target.closest && ev.target.closest("a[data-line]");
    if (a) track("platinum_line_clicked", { page: a.getAttribute("data-line") });
  });

  const st = {
    terms: null, phone: "", otpToken: "", phoneMasked: "", cooldown: null,
    verify: null, acknowledged: "", screen: "", busy: false, cardOk: false,
    k3Rendered: false, needReconsent: false, reconsentOk: true,
  };

  // ---- 條款 ----
  async function loadTerms() {
    try { return termsRoute(await API("/terms/current/", { method: "GET" })); }
    catch (_) { return { ok: false, message: COPY.busy }; }
  }
  sec("k1").innerHTML = `<p class="odp-help">載入中…</p>`; show("k1");
  const t = await loadTerms();
  if (!t.ok) { sec("msg").innerHTML = `<p class="odp-note">${e(t.message)}</p>`; show("msg"); return; }
  st.terms = t.terms;
  const refundUrl = (t.terms.cooling_off_waiver_platinum && t.terms.cooling_off_waiver_platinum.content_url) || CFG.refundPath;

  // ---- K1 ----
  sec("k1").innerHTML = renderK1({ terms: st.terms, refundUrl });
  const phoneEl = $("#odp-phone");
  const refreshSend = () => {
    $("#odp-send").disabled = !canSendOtp({
      phoneOk: !!normalizePlatinumPhone(phoneEl.value), c1: $("#odp-c1").checked, c2: $("#odp-c2").checked, busy: st.busy,
    });
  };
  const phoneError = (force) => {
    const digits = phoneEl.value.replace(/\D/g, "");
    const bad = digits.length > 0 && !normalizePlatinumPhone(phoneEl.value) && (force || digits.length >= 10);
    phoneEl.classList.toggle("invalid", bad);
    setText("#odp-phone-err", bad ? COPY.invalidPhone : "");
  };
  phoneEl.addEventListener("input", () => { phoneEl.value = formatPhoneInput(phoneEl.value); phoneError(false); refreshSend(); });
  phoneEl.addEventListener("blur", () => phoneError(true));
  phoneEl.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !$("#odp-send").disabled) sendOtp(); });
  $("#odp-c1").addEventListener("change", refreshSend);
  $("#odp-c2").addEventListener("change", refreshSend);
  $("#odp-send").addEventListener("click", sendOtp);

  function backToK1(message) {
    clearInterval(st.cooldown);
    st.verify = null; st.otpToken = "";
    if (st.phone) phoneEl.value = formatPhoneInput(st.phone); // 保留號碼與勾選
    st.busy = false; $("#odp-send").textContent = "傳送驗證碼";
    refreshSend();
    setText("#odp-err1", message || "");
    show("k1");
  }

  async function sendOtp() {
    const phone = normalizePlatinumPhone(phoneEl.value);
    if (!phone) { phoneError(true); return; }
    if (st.busy) return;
    st.busy = true; refreshSend();
    const btn = $("#odp-send"); btn.textContent = "傳送中…"; setText("#odp-err1", "");
    let r;
    try { r = otpCreateRoute(await API("/otp/create/", { method: "POST", body: JSON.stringify({ phone_number: phone }) })); }
    catch (err) { console.error("otp/create", err); r = { action: "error", message: COPY.busy, reason: "service_error" }; }
    st.busy = false; btn.textContent = "傳送驗證碼"; refreshSend();
    if (r.action === "sent") {
      st.phone = phone; st.otpToken = r.token; st.phoneMasked = r.phoneMasked;
      track("platinum_otp_sent");
      mountK2();
    } else if (r.action === "screen") {
      track("platinum_otp_failed", { reason: r.reason });
      showState(r.screen);
    } else {
      track("platinum_otp_failed", { reason: r.reason });
      setText("#odp-err1", r.message);
    }
  }

  // ---- K2 ----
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
  function mountK2() {
    sec("k2").innerHTML = renderK2(st.phoneMasked);
    const otp = $("#odp-otp");
    const sync = (ev) => {
      const v = String(otp.value || "").replace(/\D/g, "").slice(0, 6);
      if (v !== otp.value) otp.value = v;
      $("#odp-otp-cells").innerHTML = renderOtpCells(v, document.activeElement === otp ? Math.min(v.length, 5) : null);
      if (ev.type === "input" && v.length === 6) verifyOtp(v); // 只在輸入時自動送出（blur／focus 不送，避免重送）
    };
    ["input", "focus", "blur"].forEach((ev) => otp.addEventListener(ev, sync));
    $("#odp-otp-cells").addEventListener("click", () => otp.focus());
    $("#odp-resend").addEventListener("click", resendOtp);
    $("#odp-change").addEventListener("click", () => backToK1(""));
    show("k2");
    otp.focus();
    startCooldown();
  }
  async function resendOtp() {
    if (st.busy) return;
    st.busy = true; $("#odp-resend").disabled = true; setText("#odp-err2", "");
    let r;
    try { r = otpCreateRoute(await API("/otp/create/", { method: "POST", body: JSON.stringify({ phone_number: st.phone }) })); }
    catch (_) { r = { action: "error", message: COPY.busy, reason: "service_error" }; }
    st.busy = false;
    if (r.action === "sent") {
      st.otpToken = r.token; track("platinum_otp_sent");
      $("#odp-otp").value = ""; $("#odp-otp-cells").innerHTML = renderOtpCells("", 0); $("#odp-otp").focus();
      startCooldown();
    } else if (r.action === "screen") { track("platinum_otp_failed", { reason: r.reason }); showState(r.screen); }
    else { track("platinum_otp_failed", { reason: r.reason }); setText("#odp-err2", r.message); allowResendNow(); }
  }
  async function verifyOtp(code) {
    if (st.busy || !st.otpToken) return;
    st.busy = true; setText("#odp-err2", "");
    let r;
    try {
      r = otpVerifyRoute(await API("/otp/verify/", { method: "POST", body: JSON.stringify({ phone_number: st.phone, otp: code, token: st.otpToken }) }));
    } catch (err) { console.error("otp/verify", err); r = { action: "error", message: COPY.busy, reason: "service_error" }; }
    st.busy = false;
    if (r.action === "verified") {
      clearInterval(st.cooldown);
      st.verify = r.verify; st.otpToken = ""; // 驗證碼用過了；再進 K2 要重新傳送
      track("platinum_otp_verified", { user_state: r.verify.userState });
      routeAfterVerify();
    } else if (r.action === "screen") {
      track("platinum_otp_verify_failed", { reason: r.reason }); showState(r.screen);
    } else {
      track("platinum_otp_verify_failed", { reason: r.reason });
      setText("#odp-err2", r.message);
      $("#odp-otp").value = ""; $("#odp-otp-cells").innerHTML = renderOtpCells("", 0);
      if (r.resend) allowResendNow();
    }
  }

  function routeAfterVerify() {
    const screen = screenAfterVerify(st.verify);
    if (screen === "k3") { st.acknowledged = ""; enterK3(); }
    else showState(screen);
  }

  // ---- K4–K7／檔期結束 ----
  function showState(screen) {
    st.screen = screen;
    const view = stateView(st.verify || {}, screen);
    const box = sec("state");
    box.innerHTML = renderStateScreen(view);
    box.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => onStateAction(b.getAttribute("data-act"))));
    if (screen !== "ended" && screen !== "error") track("platinum_state_screen_viewed", { screen });
    show("state");
  }
  function planProps() {
    const m = (st.verify && st.verify.membership) || {};
    return { tier: m.tier || "", source: m.source || "", will_renew: !!m.will_renew };
  }
  function onStateAction(act) {
    const isK4 = /^k4/.test(st.screen);
    switch (act) {
      case "continue":
        if (isK4) track("platinum_existing_plan_confirmed", planProps());
        st.acknowledged = ackFor(st.verify.userState);
        enterK3();
        return;
      case "decline":
        track("platinum_existing_plan_declined", planProps());
        window.location.href = CFG.landingPath;
        return;
      case "landing": window.location.href = CFG.landingPath; return;
      case "app": window.open(CFG.onelink, "_blank", "noopener"); return;
      case "line": track("platinum_line_clicked", { page: "checkout" }); window.open(LINE_URL, "_blank", "noopener"); return;
      case "change_phone": st.phone = ""; phoneEl.value = ""; backToK1(""); return;
      default:
    }
  }

  // ---- K3 ----
  function refreshPay() {
    const b = $("#odp-pay"); if (!b) return;
    b.disabled = !canPay({ termsOk: !!st.terms, consentsOk: !st.needReconsent || st.reconsentOk, cardOk: st.cardOk, busy: st.busy });
  }
  function enterK3() {
    const cv = confirmView(st.verify);
    const blocked = (CFG.blockInAppBrowsers || []).includes(inApp);
    if (!st.k3Rendered) {
      sec("k3").innerHTML = renderK3(cv, { blockedInApp: blocked });
      st.k3Rendered = true;
      if (blocked) {
        $("#odp-copy-url").addEventListener("click", async () => {
          try { await navigator.clipboard.writeText(location.href); $("#odp-copy-url").textContent = "已複製"; }
          catch (_) { window.prompt("複製這個網址，用 Safari 或 Chrome 開啟", location.href); }
        });
      } else {
        $("#odp-pay").addEventListener("click", pay);
      }
    } else {
      // 只更新訂單列，不動卡片 iframe
      $("#odp-confirm-rows").innerHTML = renderConfirmRows(cv);
    }
    setText("#odp-err3", "");
    show("k3");
    try { saveVerify(sessionStorage, st.verify, st.acknowledged, Date.now()); } catch (_) {}
    track("platinum_order_confirm_viewed", { has_deferral: cv.hasDeferral });
    if (!blocked) {
      if (!card.available) { setText("#odp-err3", COPY.cardLoadFailed); return; }
      card.setup(CFG.publishableKey || "", CFG.env || "sandbox");
      card.mount();
      if (!st.cardListening) { st.cardListening = true; card.onUpdate((u) => { st.cardOk = !!(u && u.canGetToken); refreshPay(); }); }
      refreshPay();
    }
  }
  async function showReconsent(message) {
    const t2 = await loadTerms();
    if (!t2.ok) { sec("msg").innerHTML = `<p class="odp-note">${e(t2.message)}</p>`; show("msg"); return; }
    st.terms = t2.terms;
    const ref = (t2.terms.cooling_off_waiver_platinum && t2.terms.cooling_off_waiver_platinum.content_url) || CFG.refundPath;
    const box = $("#odp-reconsent");
    // 借用 K1 的兩個同意 HTML（換 id）
    const k1 = renderK1({ terms: t2.terms, refundUrl: ref });
    const checks = k1.match(/<label class="odp-check">[\s\S]*?<\/label>/g).join("").replace(/odp-c([12])/g, "odp-rc$1");
    box.innerHTML = checks; box.hidden = false;
    st.needReconsent = true; st.reconsentOk = false;
    const sync = () => { st.reconsentOk = $("#odp-rc1").checked && $("#odp-rc2").checked; refreshPay(); };
    $("#odp-rc1").addEventListener("change", sync); $("#odp-rc2").addEventListener("change", sync);
    setText("#odp-err3", message);
    refreshPay();
  }

  async function pay() {
    if (st.busy) return;
    const btn = $("#odp-pay");
    st.busy = true; btn.disabled = true; btn.textContent = "處理中…"; setText("#odp-err3", "");
    track("platinum_pay_clicked");
    const restore = () => { st.busy = false; btn.textContent = "前往付款"; refreshPay(); };
    try {
      const txnToken = await card.getTxnToken();
      if (!txnToken) { setText("#odp-err3", COPY.cardInvalid); restore(); return; }
      let fbp = "", fbc = "";
      try { fbp = parseCookie(document.cookie, "_fbp") || ""; fbc = fbcFrom(parseCookie(document.cookie, "_fbc"), savedAttr.fbclid, Date.now()); } catch (_) {}
      const payload = buildOrderPayload({
        verify: st.verify, txnToken, terms: st.terms, acknowledged: st.acknowledged,
        attribution: buildAttribution({ saved: savedAttr, fbc, fbp, device, href: location.href }),
      });
      const r = orderRoute(await API("/orders/", { method: "POST", body: JSON.stringify(payload) }));
      if (r.userId != null) tracker.identify(r.userId);
      const thanksUrl = (token) => `${CFG.thanksPath}?order=${encodeURIComponent(token)}`;
      switch (r.action) {
        case "thanks": window.location.href = thanksUrl(r.orderToken); return;
        case "redirect": window.location.href = r.url; return;
        case "back_k1": restore(); backToK1(r.message); return;
        case "screen": restore(); showState(r.screen); return;
        case "reshow_state": restore(); showState(screenFor(st.verify)); return;
        case "pending": restore(); sec("msg").innerHTML = renderPending(thanksUrl(r.orderToken)); show("msg"); return;
        case "declined":
          restore();
          sec("msg").innerHTML = renderDeclined();
          sec("msg").querySelector('[data-act="retry"]').addEventListener("click", () => { show("k3"); });
          show("msg");
          return;
        case "reconsent": restore(); await showReconsent(r.message); return;
        case "unavailable": restore(); sec("msg").innerHTML = `<p class="odp-note">${e(r.message)}</p>`; show("msg"); return;
        default: setText("#odp-err3", r.message); restore();
      }
    } catch (err) {
      console.error("orders", err);
      setText("#odp-err3", COPY.busy);
      restore();
    }
  }

  // T3「再試一次」帶 ?retry=1 回來：checkout_token 還有效就直接到 K3，否則從 K1 開始
  const retry = new URLSearchParams(location.search).get("retry") === "1";
  const saved = retry ? loadVerify(sessionStorage, Date.now()) : null;
  if (saved) {
    st.verify = saved.verify; st.acknowledged = saved.acknowledged || "";
    enterK3();
  } else {
    show("k1");
  }
}

if (typeof document !== "undefined") {
  if (document.readyState !== "loading") initPlatinumCheckout();
  else document.addEventListener("DOMContentLoaded", initPlatinumCheckout);
}
