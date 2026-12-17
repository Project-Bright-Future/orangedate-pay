// 官網白金手機驗證碼（otp/create、otp/verify）共用：結帳頁 K1／K2 與退費申請表 R1／R2。
// 錯誤文案、429 判斷、驗證碼方格、重送冷卻文字都在這裡，兩頁一致。後端 contract 以 pbf-api pbf_websale/views.py 為準。
import { retryAfterSeconds } from "./otp.js";
import { GENERIC_BUSY, formatMaskedPhone, e } from "./platinum.js";

export const OTP_COPY = {
  invalidPhone: "請輸入 09 開頭的 10 位數手機號碼",
  otpThrottled: "請稍等一下再重新傳送",
  otpDaily: "今天傳送驗證碼的次數已經用完，明天再試，或加入 LINE @orangedate 請我們協助",
  otpInvalid: "驗證碼不對，再試一次",
  otpExpired: "驗證碼已經過期，請重新傳送",
  otpMaxAttempts: "錯太多次了，請重新傳送驗證碼",
  busy: GENERIC_BUSY,
};

export const RESEND_COOLDOWN_SEC = 60;

// POST otp/create 回應分流。429 的 Retry-After 若讀得到且 ≥ 1 小時 → 今天用完。
// 🔴 後端 CORS 沒 expose Retry-After，瀏覽器目前讀不到 → 一律顯示「請稍等一下」；也看 body.retry_after 以便後端補。
// 403（phone_unavailable）回 action "unavailable"，由各頁決定畫面（結帳 → K7；退費 → 錯誤訊息）。
export function otpCreateResult({ httpStatus, body, header }) {
  body = body || {};
  if (httpStatus === 200 || httpStatus === 201) return { action: "sent", token: body.token, phoneMasked: formatMaskedPhone(body.phone_masked) };
  if (httpStatus === 403) return { action: "unavailable", reason: "banned" };
  if (httpStatus === 429) {
    const secs = retryAfterSeconds((header && header("Retry-After")) || body.retry_after || null);
    return { action: "error", message: secs >= 3600 ? OTP_COPY.otpDaily : OTP_COPY.otpThrottled, reason: "throttled" };
  }
  if (httpStatus === 400 && body.phone_number) return { action: "error", message: OTP_COPY.invalidPhone, reason: "invalid_phone" };
  return { action: "error", message: OTP_COPY.busy, reason: "service_error" };
}

// POST otp/verify 失敗分流（200 由各頁自己解析）。403 → "unavailable"。
export function otpVerifyError({ httpStatus, body }) {
  body = body || {};
  if (httpStatus === 403) return { action: "unavailable", reason: "banned" };
  switch (body.code) {
    case "otp_invalid": return { action: "error", message: OTP_COPY.otpInvalid, reason: "otp_invalid", resend: false };
    case "otp_expired": return { action: "error", message: OTP_COPY.otpExpired, reason: "otp_expired", resend: true };
    case "otp_max_attempts": return { action: "error", message: OTP_COPY.otpMaxAttempts, reason: "otp_max_attempts", resend: true };
    default: return { action: "error", message: OTP_COPY.busy, reason: "service_error", resend: false };
  }
}

export function resendText(left) {
  return left > 0 ? `重新傳送（${left} 秒）` : "重新傳送";
}

export function renderOtpCells(value, activeIndex) {
  const v = String(value || "");
  return Array.from({ length: 6 }, (_, i) =>
    `<span class="odp-cell${i === activeIndex ? " active" : ""}">${e(v[i] || "")}</span>`).join("");
}

export const OTP_STYLES = `
  .odp-otp-wrap { position: relative; margin: 8px 0; }
  .odp-cells { display: flex; gap: 8px; }
  .odp-cell { flex: 1 1 0; height: 52px; display: flex; align-items: center; justify-content: center;
    border: 1px solid #ddd; border-radius: 8px; background: #fff; font-size: 1.4rem; font-weight: 700; }
  .odp-cell.active { border-color: #ff6b35; box-shadow: 0 0 0 2px rgba(255,107,53,.2); }
  .odp-otp-wrap input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; margin: 0; padding: 0; border: 0; font-size: 16px; }
`;
