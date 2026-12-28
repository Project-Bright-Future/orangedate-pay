import { describe, it, expect } from "vitest";
import {
  COPY, otpCreateRoute, otpVerifyRoute, screenFor, screenAfterVerify, ackFor, remainingDays, stateView,
  confirmView, termsRoute, buildOrderPayload, orderRoute, stateChangedRoute, canSendOtp, canPay,
  saleStateFrom, saleClosedReason,
  saveVerify, loadVerify, VERIFY_KEY, renderK1, renderK2, renderStateScreen, renderK3, resendText, CANCEL_HELP_URL,
} from "../src/platinum-checkout.js";

const hdr = (v) => (name) => (name === "Retry-After" ? v : null);
const NOW = new Date("2026-12-24T04:00:00Z"); // 台灣 12/24 12:00

describe("otp/create 分流", () => {
  it("成功 → 遮罩加連字號", () => {
    expect(otpCreateRoute({ httpStatus: 201, body: { token: "T", phone_masked: "0912***678" } }))
      .toEqual({ action: "sent", token: "T", phoneMasked: "0912-***-678" });
  });
  it("403 phone_unavailable → K7", () => {
    expect(otpCreateRoute({ httpStatus: 403, body: { code: "phone_unavailable" } })).toMatchObject({ action: "screen", screen: "k7", reason: "banned" });
  });
  it("429：讀不到 Retry-After → 請稍等；≥ 1 小時 → 今天用完（C-3 #1 #2）", () => {
    expect(otpCreateRoute({ httpStatus: 429, body: {}, header: hdr(null) }).message).toBe(COPY.otpThrottled);
    expect(otpCreateRoute({ httpStatus: 429, body: {}, header: hdr("60") }).message).toBe(COPY.otpThrottled);
    expect(otpCreateRoute({ httpStatus: 429, body: {}, header: hdr("7200") })).toMatchObject({ message: COPY.otpDaily, reason: "throttled" });
    expect(otpCreateRoute({ httpStatus: 429, body: { retry_after: 7200 }, header: hdr(null) }).message).toBe(COPY.otpDaily);
  });
  it("503／其他 → 系統忙線；400 欄位錯 → 手機格式文案", () => {
    expect(otpCreateRoute({ httpStatus: 503, body: { code: "sms_service_error" } })).toMatchObject({ message: "系統忙線，請稍後再試", reason: "service_error" });
    expect(otpCreateRoute({ httpStatus: 400, body: { phone_number: ["x"] } })).toMatchObject({ message: COPY.invalidPhone });
  });
});

describe("otp/verify 分流", () => {
  const ok = {
    checkout_token: "CT", expires_in: 1800, phone_masked: "0912***678", user_state: "premium", sale_open: true,
    reregister_enabled: false, membership: { tier: "premium", source: "store_ios" }, deferral: { tier: "premium", days: 12 }, projected: null,
  };
  it("200 → verify 物件", () => {
    const r = otpVerifyRoute({ httpStatus: 200, body: ok });
    expect(r.action).toBe("verified");
    expect(r.verify).toMatchObject({ checkoutToken: "CT", phoneMasked: "0912-***-678", userState: "premium", saleOpen: true });
  });
  it("錯誤碼文案（C-1-2 K2）", () => {
    expect(otpVerifyRoute({ httpStatus: 400, body: { code: "otp_invalid" } }).message).toBe("驗證碼不對，再試一次");
    expect(otpVerifyRoute({ httpStatus: 400, body: { code: "otp_expired" } })).toMatchObject({ message: "驗證碼已經過期，請重新傳送", resend: true });
    expect(otpVerifyRoute({ httpStatus: 400, body: { code: "otp_max_attempts" } })).toMatchObject({ message: "錯太多次了，請重新傳送驗證碼", resend: true });
    expect(otpVerifyRoute({ httpStatus: 500, body: { code: "service_error" } }).message).toBe("系統忙線，請稍後再試");
    expect(otpVerifyRoute({ httpStatus: 403, body: { code: "phone_unavailable" } })).toMatchObject({ action: "screen", screen: "k7" });
  });
});

describe("user_state → 畫面（C-1-3）", () => {
  const v = (userState, membership = null) => ({ userState, membership, saleOpen: true });
  it.each([
    ["new", null, "k3"], ["free", null, "k3"],
    ["premium", { source: "store_ios" }, "k4"], ["premium", { source: "store_android" }, "k4b"],
    ["premium", { source: "web" }, "k4c"], ["premium", { source: "promo" }, "k4c"],
    ["premium", { source: "store_ios", is_trial: true }, "k4f"],
    ["standard", { source: "store_ios" }, "k4d"],
    ["platinum_web", { source: "web" }, "k4e"], ["platinum_store", {}, "k5"],
    ["deleted_before", null, "k6"], ["deleted_unreleased", null, "k6b"], ["banned", null, "k7"], ["???", null, "error"],
  ])("%s %j → %s", (s, m, out) => expect(screenFor(v(s, m))).toBe(out));

  it("檔期外：能買的狀態 → ended；K5／K6b 照原畫面", () => {
    expect(screenAfterVerify({ userState: "new", saleOpen: false })).toBe("ended");
    expect(screenAfterVerify({ userState: "premium", membership: { source: "web" }, saleOpen: false })).toBe("ended");
    expect(screenAfterVerify({ userState: "platinum_store", saleOpen: false })).toBe("k5");
    expect(screenAfterVerify({ userState: "deleted_unreleased", saleOpen: false })).toBe("k6b");
    expect(screenAfterVerify({ userState: "new", saleOpen: true })).toBe("k3");
  });
  it("acknowledged 對照後端 _check_state", () => {
    expect(ackFor("premium")).toBe("existing_plan");
    expect(ackFor("standard")).toBe("existing_plan");
    expect(ackFor("platinum_web")).toBe("existing_plan");
    expect(ackFor("deleted_before")).toBe("deleted_account");
    expect(ackFor("new")).toBe("");
    expect(ackFor("free")).toBe("");
  });
});

describe("K4 系列畫面資料", () => {
  const premiumIos = {
    userState: "premium", phoneMasked: "0912-***-678",
    membership: { tier: "premium", source: "store_ios", expires_at: "2027-01-05T04:00:00Z", will_renew: true, is_trial: false },
    deferral: { tier: "premium", days: 12 },
    projected: { platinum_end_at: "2027-01-23T04:00:00Z", deferred_end_at: "2027-02-04T04:00:00Z" },
  };
  it("N 天用後端 deferral.days；沒有就 ceil(到期−現在)", () => {
    expect(remainingDays(premiumIos, NOW)).toBe(12);
    expect(remainingDays({ membership: { expires_at: "2027-01-05T05:00:00Z" } }, NOW)).toBe(13); // 12 天又 1 小時 → 13
    expect(remainingDays({}, NOW)).toBe(0);
  });
  it("K4：標題、說明、時間軸三個日期、方案行、續訂提醒", () => {
    const v = stateView(premiumIos, "k4", NOW);
    expect(v.title).toBe("你在 App 裡已經有尊榮方案");
    expect(v.lines[0]).toBe("白金會從付款這天開始。尊榮還沒用完的 12 天，會接在白金結束之後，一天都不會少。");
    expect(v.timeline.dates).toEqual(["12/24", "1/23", "2/4"]);
    expect(v.timeline.segments.map((s) => s.label)).toEqual(["白金 30 天", "尊榮 12 天"]);
    expect(v.planRows).toEqual([["目前方案", "尊榮・App Store 訂閱"], ["原本到期日", "2027/01/05"]]);
    expect(v.renew.text).toBe("自動續訂還開著。");
    expect(v.renew.steps).toBe("App Store 會照原本的日期繼續扣款，我們沒辦法幫你停。想先停，請到 iPhone 的「設定 › 你的名字 › 訂閱」關閉。");
    expect(v.renew.helpUrl).toBe(CANCEL_HELP_URL.store_ios);
    expect(v.smallPrint).toBe("實際日期以付款完成的時間計算");
    expect(v.buttons.map((b) => b.text)).toEqual(["我知道了，繼續付款", "先不用，繼續用尊榮"]);
  });
  it("K4b Google Play；will_renew=true → 設計稿逐字，畫面看得到", () => {
    const v = stateView({ ...premiumIos, membership: { ...premiumIos.membership, source: "store_android" } }, "k4b", NOW);
    const text = "Google Play 會照原本的日期繼續扣款，我們沒辦法幫你停。想先停，請打開 Google Play，點右上角的頭像，到「付款和訂閱 › 訂閱」，選橘時相遇後取消。";
    expect(v.renew).toEqual({ text: "自動續訂還開著。", steps: text, helpUrl: CANCEL_HELP_URL.store_android });
    expect(renderStateScreen(v)).toContain(text);
  });
  it("K4b Google Play；will_renew=false → 已關閉一行", () => {
    const v = stateView({ ...premiumIos, membership: { ...premiumIos.membership, source: "store_android", will_renew: false } }, "k4b", NOW);
    expect(v.planRows[0][1]).toBe("尊榮・Google Play 訂閱");
    expect(v.renew).toEqual({ text: "自動續訂已經關閉，原本到期後不會再扣款。" });
  });
  it("K4c 官網／活動：不顯示續訂提醒", () => {
    const web = stateView({ ...premiumIos, membership: { ...premiumIos.membership, source: "web" } }, "k4c", NOW);
    expect(web.planRows[0][1]).toBe("尊榮・官網購買");
    expect(web.renew).toBeNull();
    const promo = stateView({ ...premiumIos, membership: { ...premiumIos.membership, source: "promo" } }, "k4c", NOW);
    expect(promo.planRows[0][1]).toBe("尊榮・活動贈送");
  });
  it("K4d 誠心：文案與次按鈕換成誠心", () => {
    const v = stateView({ ...premiumIos, membership: { ...premiumIos.membership, tier: "standard" }, deferral: { tier: "standard", days: 5 } }, "k4d", NOW);
    expect(v.title).toBe("你在 App 裡已經有誠心方案");
    expect(v.lines[0]).toContain("誠心還沒用完的 5 天");
    expect(v.buttons[1].text).toBe("先不用，繼續用誠心");
  });
  it("K4f 試用：試用文案＋扣款提醒", () => {
    const v = stateView({ ...premiumIos, membership: { ...premiumIos.membership, is_trial: true } }, "k4f", NOW);
    expect(v.title).toBe("你正在免費試用尊榮");
    expect(v.lines[0]).toBe("白金會從付款這天開始，試用還沒用完的 12 天會接在白金結束之後。");
    expect(v.renew.text).toBe("試用結束時，App Store會自動扣第一期的費用。不想續用，請在試用結束前取消。");
    expect(v.renew.steps).toContain("關閉方法"); // 試用畫面不寫「照原本的日期繼續扣款」，扣款說明在上一句
  });
  it("K4e／K5／K6／K6b／K7／檔期結束", () => {
    expect(stateView({ projected: { platinum_end_at: "2027-02-22T04:00:00Z" } }, "k4e", NOW).lines[0])
      .toBe("再買一個月，會接在目前的白金之後，到 2027/02/22。");
    expect(stateView({ membership: { expires_at: "2027-01-10T04:00:00Z" } }, "k5", NOW).lines[0])
      .toBe("這支號碼在 App 裡已經有白金方案，不用再買一次。目前白金到 2027/01/10。");
    expect(stateView({}, "k5", NOW).lines[0]).toBe("這支號碼在 App 裡已經有白金方案，不用再買一次。");
    expect(stateView({ reregisterEnabled: false }, "k6", NOW).buttons.map((b) => b.id)).toEqual(["continue"]);
    expect(stateView({ reregisterEnabled: true }, "k6", NOW).buttons.map((b) => b.text)).toEqual(["我知道了，繼續", "換一支號碼"]);
    expect(stateView({}, "k7", NOW).lines[0]).not.toContain("停用");
    expect(stateView({}, "ended", NOW).title).toBe("這次的官網方案已經結束");
  });
});

describe("K3 確認訂單", () => {
  it("一般新用戶", () => {
    const cv = confirmView({ userState: "new", phoneMasked: "0912-***-678" });
    expect(cv.rows).toEqual([["方案", "白金・一個月"], ["帳號", "0912-***-678"], ["使用期間", "付款日起 30 天"], ["自動續訂", "不會"]]);
    expect(cv.total).toBe("新台幣 2,390 元");
    expect(cv.hasDeferral).toBe(false);
  });
  it("續買 platinum_web；有遞延加一列", () => {
    expect(confirmView({ userState: "platinum_web", projected: { platinum_end_at: "2027-02-22T04:00:00Z" } }).rows[2][1])
      .toBe("接在目前白金之後，到 2027/02/22");
    const cv = confirmView({ userState: "premium", deferral: { tier: "premium", days: 3 }, projected: { platinum_end_at: "2027-01-23T04:00:00Z", deferred_end_at: "2027-01-26T04:00:00Z" } });
    expect(cv.rows[3]).toEqual(["原本的尊榮", "接在白金之後，到 2027/01/26"]);
    expect(cv.hasDeferral).toBe(true);
  });
});

describe("條款／建單", () => {
  const terms = { tos: { id: 1, content_url: "/tos" }, privacy: { id: 2, content_url: "/pp" }, cooling_off_waiver_platinum: { id: 3, content_url: "/platinum/refund" } };
  it("termsRoute：要有白金專用的 cooling_off_waiver_platinum", () => {
    expect(termsRoute({ httpStatus: 200, body: terms }).ok).toBe(true);
    expect(termsRoute({ httpStatus: 200, body: { tos: {}, privacy: {}, cooling_off_waiver: {} } }).ok).toBe(false);
    expect(termsRoute({ httpStatus: 503, body: {} }).message).toBe(COPY.termsMissing);
  });
  it("buildOrderPayload 欄位齊、不帶手機", () => {
    const p = buildOrderPayload({ verify: { checkoutToken: "CT", userState: "premium" }, txnToken: "TX", terms, acknowledged: "existing_plan", attribution: { utm_source: "fb" } });
    expect(p).toEqual({
      checkout_token: "CT", txn_token: "TX",
      consents: { terms_privacy: true, no_cooling_off: true },
      terms_version_ids: { tos: 1, privacy: 2, cooling_off_waiver_platinum: 3 },
      acknowledged: "existing_plan", user_state: "premium", attribution: { utm_source: "fb" },
    });
  });
  it("orderRoute：200 三種形狀", () => {
    expect(orderRoute({ httpStatus: 200, body: { status: "paid", order_token: "OT", user_id: 9 } })).toMatchObject({ action: "thanks", orderToken: "OT", userId: 9 });
    expect(orderRoute({ httpStatus: 200, body: { status: "pending_payment", redirect_url: "https://3ds", order_token: "OT" } })).toMatchObject({ action: "redirect", url: "https://3ds" });
    expect(orderRoute({ httpStatus: 200, body: { status: "pending_payment", order_token: "OT" } })).toMatchObject({ action: "thanks", orderToken: "OT" });
  });
  it("orderRoute：錯誤碼", () => {
    const r = (code, extra = {}, httpStatus = 400) => orderRoute({ httpStatus, body: { code, ...extra } });
    expect(r("checkout_token_expired", {}, 401)).toEqual({ action: "back_k1", message: "驗證已經逾時，請重新驗證手機" });
    expect(r("checkout_token_invalid", {}, 401).action).toBe("back_k1");
    expect(r("platinum_store_active", {}, 409)).toEqual({ action: "screen", screen: "k5" });
    expect(r("phone_unavailable", {}, 403)).toEqual({ action: "screen", screen: "k7" });
    expect(r("sale_closed")).toEqual({ action: "screen", screen: "ended", reason: "ended" });
    expect(r("sale_closed", { reason: "not_started" })).toEqual({ action: "screen", screen: "ended", reason: "not_started" });
    expect(r("sale_closed", { reason: "sold_out" })).toEqual({ action: "screen", screen: "sold_out", reason: "sold_out" });
    expect(r("order_pending", { order_token: "P1" }, 409)).toEqual({ action: "pending", orderToken: "P1" });
    expect(r("order_pending", {}, 409).action).toBe("error");
    expect(r("payment_declined")).toEqual({ action: "declined" });
    expect(r("terms_outdated").action).toBe("reconsent");
    expect(r("acknowledgement_required").action).toBe("reshow_state");
    expect(r("terms_not_configured", {}, 503).action).toBe("unavailable");
    expect(r("payment_error", { detail: "付款系統忙線，請稍後再試" })).toEqual({ action: "error", message: "付款系統忙線，請稍後再試" });
    expect(r("service_error", {}, 503)).toEqual({ action: "error", message: "系統忙線，請稍後再試" });
  });
  it("state_changed：能直接顯示的就顯示，其他回 K1 重驗", () => {
    expect(stateChangedRoute("platinum_store")).toEqual({ action: "screen", screen: "k5" });
    expect(stateChangedRoute("banned")).toEqual({ action: "screen", screen: "k7" });
    expect(stateChangedRoute("premium").action).toBe("back_k1");
    expect(orderRoute({ httpStatus: 409, body: { code: "state_changed", user_state: "deleted_unreleased" } })).toEqual({ action: "screen", screen: "k6b" });
  });
});

describe("按鈕啟用", () => {
  it("傳送驗證碼：手機對＋兩個勾＋非處理中", () => {
    expect(canSendOtp({ phoneOk: true, c1: true, c2: true, busy: false })).toBe(true);
    expect(canSendOtp({ phoneOk: true, c1: true, c2: false, busy: false })).toBe(false);
    expect(canSendOtp({ phoneOk: false, c1: true, c2: true, busy: false })).toBe(false);
    expect(canSendOtp({ phoneOk: true, c1: true, c2: true, busy: true })).toBe(false);
  });
  it("前往付款：條款＋（重勾）＋卡片＋非處理中", () => {
    expect(canPay({ termsOk: true, consentsOk: true, cardOk: true, busy: false })).toBe(true);
    expect(canPay({ termsOk: true, consentsOk: false, cardOk: true, busy: false })).toBe(false);
    expect(canPay({ termsOk: true, consentsOk: true, cardOk: false, busy: false })).toBe(false);
  });
  it("重送倒數文字", () => {
    expect(resendText(45)).toBe("重新傳送（45 秒）");
    expect(resendText(0)).toBe("重新傳送");
  });
});

describe("驗證結果暫存（T3 再試一次）", () => {
  const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
  it("30 分鐘內可取回；剩不到 2 分鐘當過期", () => {
    const s = mem();
    saveVerify(s, { checkoutToken: "CT", expiresIn: 1800 }, "existing_plan", 0);
    expect(loadVerify(s, 60_000)).toMatchObject({ acknowledged: "existing_plan", verify: { checkoutToken: "CT" } });
    expect(loadVerify(s, 1800_000 - 119_000)).toBeNull();
    expect(loadVerify(mem(), 0)).toBeNull();
    const bad = mem(); bad.setItem(VERIFY_KEY, "{not json");
    expect(loadVerify(bad, 0)).toBeNull();
  });
});

describe("render", () => {
  const terms = { tos: { content_url: "https://t/tos" }, privacy: { content_url: "https://t/pp" } };
  it("K1 文案與連結", () => {
    const h = renderK1({ terms, refundUrl: "/platinum/refund" });
    expect(h).toContain("留下你的手機號碼");
    expect(h).toContain("這支號碼就是你登入 App 的帳號。我們會傳一組驗證碼給你。");
    expect(h).toContain('href="https://t/tos"');
    expect(h).toContain('href="/platinum/refund"');
    expect(h).toContain("橘時相遇限 35 歲以上的單身者使用，未滿 35 歲無法註冊。我們不保證配對、聊天或見面，交友要看雙方的意願。");
    expect(h).toContain("這支號碼如果曾經刪除帳號，或已經在 App 裡買了方案，我們會在付款前先告訴你。");
    expect(h).toContain("不適用七日解除權");
  });
  it("K2 遮罩、K3 小字、狀態畫面 escape", () => {
    expect(renderK2("0912-***-678")).toContain("6 位數驗證碼已經傳到 0912-***-678。");
    const k3 = renderK3(confirmView({ userState: "new", phoneMasked: "0912-***-678" }), { blockedInApp: false });
    expect(k3).toContain("付款頁面由 91APP 提供，會開立電子發票");
    expect(k3).toContain('id="card-number"');
    expect(renderK3(confirmView({}), { blockedInApp: true })).toContain("請改用 Safari 或 Chrome 開啟");
    const h = renderStateScreen({ title: "<b>", lines: ["x"], buttons: [{ id: "a", text: "<i>", primary: true }] });
    expect(h).toContain("&lt;b&gt;");
    expect(h).not.toContain("<i>");
  });
});

describe("v1.3 額滿（1-4）", () => {
  it("otp/verify 的 sale_state：有就用；舊後端只有 sale_open 時推回", () => {
    expect(saleStateFrom({ sale_state: "sold_out", sale_open: false })).toBe("sold_out");
    expect(saleStateFrom({ sale_open: false })).toBe("ended");
    expect(saleStateFrom({ sale_open: true })).toBe("open");
    expect(saleStateFrom({ sale_state: "???", sale_open: true })).toBe("open");
    const r = otpVerifyRoute({ httpStatus: 200, body: { checkout_token: "CT", user_state: "new", sale_open: false, sale_state: "sold_out" } });
    expect(r.verify).toMatchObject({ saleOpen: false, saleState: "sold_out" });
  });
  it("sold_out → 額滿畫面；K5／K6b／K7 優先", () => {
    expect(screenAfterVerify({ userState: "new", saleOpen: false, saleState: "sold_out" })).toBe("sold_out");
    expect(screenAfterVerify({ userState: "premium", membership: { source: "store_ios" }, saleOpen: false, saleState: "sold_out" })).toBe("sold_out");
    expect(screenAfterVerify({ userState: "platinum_store", saleOpen: false, saleState: "sold_out" })).toBe("k5");
    expect(screenAfterVerify({ userState: "deleted_unreleased", saleOpen: false, saleState: "sold_out" })).toBe("k6b");
    expect(screenAfterVerify({ userState: "banned", saleOpen: false, saleState: "sold_out" })).toBe("k7");
    expect(screenAfterVerify({ userState: "new", saleOpen: false, saleState: "not_started" })).toBe("ended");
  });
  it("額滿畫面文案（逐字）", () => {
    const v = stateView({}, "sold_out");
    expect(v.title).toBe("300 個名額已經額滿");
    expect(v.lines).toEqual(["2026年白金方案限額 300 位，名額已經滿了，謝謝你的支持。想了解白金，可以在 App 的會員方案查看。"]);
    expect(v.buttons.map((b) => b.text)).toEqual(["打開 App", "回到白金方案介紹"]);
  });
  it("platinum_sale_closed_viewed 的 reason", () => {
    expect(saleClosedReason("sold_out", "open")).toBe("sold_out");
    expect(saleClosedReason("ended", "not_started")).toBe("not_started");
    expect(saleClosedReason("ended", "disabled")).toBe("disabled");
    expect(saleClosedReason("ended", "open")).toBe("ended");
    expect(saleClosedReason("ended", undefined)).toBe("ended");
  });
});
