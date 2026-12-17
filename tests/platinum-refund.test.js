import { describe, it, expect } from "vitest";
import {
  REFUND_COPY, REFUND_REASONS, reasonsFrom, refundOtpCreateRoute, refundOtpVerifyRoute, eligibilityRoute,
  screenForState, stateScreenView, orderCardRows, daysAfterPaid, validateRefundForm, hasNote, noteLength,
  submitRoute, progressLit, renderProgress, renderR1, renderR2, renderR3, renderR4, renderStateScreen, renderLineRow,
} from "../src/platinum-refund.js";
import { readConfig } from "../src/lib/platinum.js";

// 付款 台灣 2026/12/24 13:30；期限 12/31 23:59:59；白金到 2027/01/23
const ORDER = {
  merchant_order_id: "PLT-1", phone_masked: "0912***678", amount: 2390,
  paid_at: "2026-12-24T05:30:00Z", refund_deadline: "2026-12-31T15:59:59Z",
  platinum_end_at: "2027-01-23T05:30:00Z", refunded_at: "2026-12-26T02:00:00Z",
};

describe("OTP（退費表）", () => {
  it("otp/create 403 → 退費表文案，不是 K7", () => {
    expect(refundOtpCreateRoute({ httpStatus: 403, body: { code: "phone_unavailable" } }))
      .toEqual({ action: "error", message: "這支號碼沒辦法在這裡申請，請到 LINE @orangedate 找我們。", reason: "banned" });
  });
  it("otp/create 成功／429 照結帳頁 K2", () => {
    expect(refundOtpCreateRoute({ httpStatus: 201, body: { token: "T", phone_masked: "0912***678" } }))
      .toEqual({ action: "sent", token: "T", phoneMasked: "0912-***-678" });
    expect(refundOtpCreateRoute({ httpStatus: 429, body: {}, header: () => "7200" }).message)
      .toBe("今天傳送驗證碼的次數已經用完，明天再試，或加入 LINE @orangedate 請我們協助");
  });
  it("otp/verify", () => {
    expect(refundOtpVerifyRoute({ httpStatus: 200, body: { checkout_token: "CT" } })).toEqual({ action: "verified", checkoutToken: "CT" });
    expect(refundOtpVerifyRoute({ httpStatus: 400, body: { code: "otp_invalid" } }).message).toBe("驗證碼不對，再試一次");
    expect(refundOtpVerifyRoute({ httpStatus: 400, body: { code: "otp_expired" } })).toMatchObject({ resend: true });
    expect(refundOtpVerifyRoute({ httpStatus: 403, body: {} }).message).toBe(REFUND_COPY.phoneUnavailable);
  });
});

describe("eligibility", () => {
  it("分流", () => {
    expect(eligibilityRoute({ httpStatus: 200, body: { state: "eligible" } }).action).toBe("ok");
    expect(eligibilityRoute({ httpStatus: 401, body: { code: "checkout_token_expired" } }))
      .toEqual({ action: "back_r1", message: "驗證已經逾時，請重新驗證手機" });
    expect(eligibilityRoute({ httpStatus: 500, body: {} })).toEqual({ action: "error", message: "系統忙線，請稍後再試" });
  });
  it("state → 畫面", () => {
    expect(screenForState("eligible")).toBe("r3");
    for (const s of ["already_refunded", "no_order", "already_requested", "refund_used", "window_passed"]) expect(screenForState(s)).toBe(s);
    expect(screenForState("??")).toBe("error");
  });
  it("後端有回 reasons 就用，沒有用預設（順序固定）", () => {
    expect(reasonsFrom({}).map((r) => r.code)).toEqual(["mismatch", "hard_to_use", "face_verify_failed", "too_busy", "found_partner", "changed_mind", "other"]);
    expect(reasonsFrom({ reasons: [{ code: "x", label: "X" }] })).toEqual([{ code: "x", label: "X" }]);
    expect(REFUND_REASONS.find((r) => r.code === "other").label).toBe("其他");
  });
});

describe("不能申請的五種畫面（3-4 逐字）", () => {
  it("already_refunded", () => {
    const v = stateScreenView("already_refunded", { order: ORDER });
    expect(v.title).toBe("這筆訂單已經退費");
    expect(v.body).toBe("我們在 2026/12/26 受理了退費，新台幣 2,390 元會在 10 個工作天內，退回你付款時用的方式。");
    expect(v.buttons.map((b) => b.text)).toEqual(["回到白金方案介紹"]);
    expect(v.line).toBe(false);
  });
  it("no_order", () => {
    const v = stateScreenView("no_order", { order: null });
    expect(v.title).toBe("這支號碼沒有官網的白金訂單");
    expect(v.body).toBe("請確認是不是購買時驗證的那支手機號碼。如果你是在 App 裡訂閱的，退費要向 App Store 或 Google Play 申請。");
    expect(v.buttons).toEqual([{ id: "change_phone", text: "換一支手機號碼" }]);
    expect(v.line).toBe(true);
  });
  it("already_requested", () => {
    const v = stateScreenView("already_requested", { order: ORDER, requested_at: "2026-12-25T01:00:00Z" });
    expect(v.title).toBe("已經收到你的申請");
    expect(v.body).toBe("你在 2026/12/25 送出了退費申請，我們正在處理，受理後會傳簡訊通知你。");
    expect(v.line).toBe(false);
  });
  it("refund_used", () => {
    const v = stateScreenView("refund_used", { order: ORDER });
    expect(v.title).toBe("這支號碼已經退過一次");
    expect(v.body).toBe("每支手機號碼限退一次，所以這筆訂單沒辦法在這裡申請。白金方案可以繼續用到 2027/01/23。");
    expect(v.line).toBe(true);
  });
  it("window_passed：期限寫到分鐘", () => {
    const v = stateScreenView("window_passed", { order: ORDER });
    expect(v.title).toBe("已經超過可以申請的時間");
    expect(v.body).toBe("這筆訂單在 2026/12/24 付款，退費可以申請到 2026/12/31 23:59。白金方案可以繼續用到 2027/01/23。");
    expect(v.line).toBe(true);
  });
  it("render：＋LINE 那行與按鈕", () => {
    const h = renderStateScreen(stateScreenView("refund_used", { order: ORDER }));
    expect(h).toContain("有其他狀況想告訴我們，歡迎到 <a");
    expect(h).toContain('data-refund-line="state"');
    expect(h).toContain('data-act="landing"');
    expect(renderStateScreen(stateScreenView("already_requested", { order: ORDER }))).not.toContain("有其他狀況");
  });
});

describe("R3 訂單卡與日期", () => {
  it("訂單卡列", () => {
    expect(orderCardRows(ORDER)).toEqual([
      ["方案", "白金方案・一個月"], ["帳號", "0912-***-678"], ["付款日", "2026/12/24"],
      ["可以申請到", "2026/12/31 23:59"], ["退費金額", "新台幣 2,390 元"],
    ]);
  });
  it("days_after_paid：付款當天＝0，以台灣日期算", () => {
    expect(daysAfterPaid(ORDER, new Date("2026-12-24T15:00:00Z"))).toBe(0); // 台灣 12/24 23:00
    expect(daysAfterPaid(ORDER, new Date("2026-12-24T16:30:00Z"))).toBe(1); // 台灣 12/25 00:30
    expect(daysAfterPaid(ORDER, new Date("2026-12-31T15:59:00Z"))).toBe(7);
    expect(daysAfterPaid(null)).toBe(null);
  });
});

describe("表單驗證（3-3）", () => {
  it("沒選原因", () => {
    expect(validateRefundForm({ reasonCode: "", note: "" })).toEqual({ ok: false, reasonError: "請選一個原因", noteError: "" });
  });
  it("選其他：少於 2 字擋、2 字過；空白不算字", () => {
    expect(validateRefundForm({ reasonCode: "other", note: "" }).noteError).toBe("選「其他」時，請寫幾個字讓我們知道");
    expect(validateRefundForm({ reasonCode: "other", note: " 好 " }).noteError).toBe("選「其他」時，請寫幾個字讓我們知道");
    expect(validateRefundForm({ reasonCode: "other", note: "太貴" }).ok).toBe(true);
  });
  it("其他原因補充選填", () => {
    expect(validateRefundForm({ reasonCode: "too_busy", note: "" }).ok).toBe(true);
  });
  it("最多 500 字（以字元算）", () => {
    expect(validateRefundForm({ reasonCode: "mismatch", note: "字".repeat(500) }).ok).toBe(true);
    expect(validateRefundForm({ reasonCode: "mismatch", note: "字".repeat(501) }).noteError).toBe("補充說明最多 500 字");
    expect(noteLength("😀".repeat(3))).toBe(3);
  });
  it("has_note", () => {
    expect(hasNote("")).toBe(false);
    expect(hasNote("  ")).toBe(false);
    expect(hasNote("a")).toBe(true);
  });
});

describe("送出分流", () => {
  it("201 → R4", () => {
    expect(submitRoute({ httpStatus: 201, body: { state: "requested", requested_at: "2026-12-25T01:00:00Z" } }))
      .toEqual({ action: "done", requestedAt: "2026-12-25T01:00:00Z" });
  });
  it("400 欄位錯", () => {
    expect(submitRoute({ httpStatus: 400, body: { code: "reason_required" } })).toMatchObject({ action: "field", field: "reason", message: "請選一個原因" });
    expect(submitRoute({ httpStatus: 400, body: { code: "note_required" } })).toMatchObject({ action: "field", field: "note" });
    expect(submitRoute({ httpStatus: 400, body: { code: "note_too_long" } })).toMatchObject({ action: "field", field: "note", message: "補充說明最多 500 字" });
  });
  it("409：already_requested 直接 R4；其他換對應畫面", () => {
    expect(submitRoute({ httpStatus: 409, body: { code: "not_eligible", state: "already_requested" } }).action).toBe("done");
    expect(submitRoute({ httpStatus: 409, body: { code: "not_eligible", state: "window_passed" } }))
      .toEqual({ action: "state", state: "window_passed", code: "not_eligible" });
  });
  it("401 → 回 R1", () => {
    expect(submitRoute({ httpStatus: 401, body: { code: "checkout_token_expired" } }))
      .toMatchObject({ action: "back_r1", message: "驗證已經逾時，請重新驗證手機" });
    expect(submitRoute({ httpStatus: 401, body: { code: "checkout_token_invalid" } }).action).toBe("back_r1");
  });
  it("500／其他 → 系統忙線，帶 code", () => {
    expect(submitRoute({ httpStatus: 500, body: {} })).toEqual({ action: "error", message: "系統忙線，請稍後再試", code: "http_500" });
  });
});

describe("render（逐字）", () => {
  it("進度條", () => {
    expect(progressLit("r1")).toBe(1); expect(progressLit("r2")).toBe(2); expect(progressLit("r3")).toBe(3);
    expect(progressLit("r4")).toBe(0);
    expect(renderProgress(2).match(/odp-prog-seg on/g)).toHaveLength(2);
  });
  it("R1", () => {
    const h = renderR1();
    expect(h).toContain("退費申請表");
    expect(h).toContain("適用在橘時相遇官網購買的「白金方案・一個月」。付款 7 天內，任何原因都能全額退費。");
    expect(h).toContain("購買時驗證的手機號碼");
    expect(h).toContain("我們會傳一組驗證碼到這支手機，確認是你本人申請。");
    expect(h).toContain("傳送驗證碼");
    expect(h).toContain('data-refund-line="r1"');
  });
  it("LINE 那行", () => {
    expect(renderLineRow("r2").replace(/<[^>]+>/g, "")).toBe("不方便填表？到 LINE @orangedate 找我們，我們陪你完成。");
  });
  it("R2", () => {
    const h = renderR2("0912-***-678");
    expect(h).toContain("6 位數驗證碼已經傳到 0912-***-678。");
    expect(h).toContain(">驗證碼</label>");
    expect(h).toContain(">驗證</button>");
    expect(h).toContain("改手機號碼");
  });
  it("R3", () => {
    const h = renderR3({ order: ORDER });
    expect(h).toContain("請告訴我們退費的原因");
    expect(h).toContain("任何原因都可以退。你的回饋會幫助我們把服務做得更好。");
    expect(h).toContain("退費的原因（請選一項）");
    expect(h).toContain("想多告訴我們一點嗎？（選填，選「其他」時請寫幾個字）");
    expect(h).toContain("送出後，我們受理時會關閉白金和隱身，新台幣 2,390 元會在 10 個工作天內退回你付款時用的方式。每支手機號碼限退一次。");
    expect(h).toContain("送出退費申請");
    expect(h).toContain('maxlength="500"');
    expect(h.indexOf("推薦的對象不太符合我的期待")).toBeLessThan(h.indexOf("App 不太會操作"));
  });
  it("R4", () => {
    const h = renderR4(readConfig({ landingPath: "/platinum" }), 2390);
    expect(h).toContain("已經收到你的退費申請");
    expect(h).toContain("我們會在 5 個工作天內受理，受理後傳簡訊通知你。新台幣 2,390 元會在 10 個工作天內，退回你付款時用的方式。");
    expect(h).toContain("謝謝你告訴我們原因，我們會用來把服務做得更好。");
    expect(h).toContain('href="/platinum"');
    expect(h).toContain("回到白金方案介紹");
  });
});
