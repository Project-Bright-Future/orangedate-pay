import { describe, it, expect } from "vitest";
import {
  POLL, isThanksDone, thanksState, deferredLine, offerSecondsLeft, defaultPack, offerMode, buyButtonText,
  purchasedText, pointsOrderRoute, isPointsDone, renderNextSteps, renderOffer, renderHead, renderSimple, qrSrc, DECLINED_COPY,
} from "../src/platinum-thanks.js";
import { readConfig } from "../src/lib/platinum.js";

const CFG = readConfig({ onelink: "https://ol/p", onelinkQr: "https://ol/qr" });

describe("輪詢設定", () => {
  it("每 3 秒、最多 60 秒", () => {
    expect(POLL.intervalMs * POLL.maxAttempts).toBe(60000);
    expect(POLL.intervalMs).toBe(3000);
  });
});

describe("白金單狀態", () => {
  it("停止條件：paid＋granted／failed、終態、找不到；paid＋pending 續輪", () => {
    expect(isThanksDone({ status: "paid", grant_status: "granted" })).toBe(true);
    expect(isThanksDone({ status: "paid", grant_status: "failed" })).toBe(true);
    expect(isThanksDone({ status: "paid", grant_status: "pending" })).toBe(false);
    expect(isThanksDone({ status: "pending_payment" })).toBe(false);
    expect(isThanksDone({ status: "expired" })).toBe(true);
    expect(isThanksDone({ code: "order_not_found" })).toBe(true);
    expect(isThanksDone(null)).toBe(false);
  });
  it("畫面對照", () => {
    expect(thanksState({ status: "paid", grant_status: "granted" })).toBe("t1");
    expect(thanksState({ status: "paid", grant_status: "failed" })).toBe("granting");
    expect(thanksState({ status: "paid", grant_status: "pending" }, true)).toBe("granting");
    expect(thanksState({ status: "pending_payment" }, false)).toBe("t2");
    expect(thanksState({ status: "pending_payment" }, true)).toBe("t2_timeout");
    expect(thanksState({ status: "failed" })).toBe("t3");
    expect(thanksState({ status: "expired" })).toBe("t3");
    expect(thanksState({ status: "refunded" })).toBe("refunded");
    expect(thanksState({ code: "order_not_found" })).toBe("not_found");
  });
  it("遞延那一行", () => {
    expect(deferredLine({ platinum_end_at: "2027-01-23T04:00:00Z", deferred: { tier: "premium", end_at: "2027-02-04T04:00:00Z" } }))
      .toBe("白金到 2027/01/23，接著是你原本的尊榮，到 2027/02/04。");
    expect(deferredLine({ deferred: null })).toBe("");
  });
});

describe("點數加購", () => {
  const offer = {
    expires_at: "2026-12-24T05:00:00Z", server_now: "2026-12-24T04:10:00Z",
    packs: [{ points: 300, price: 480, list_price: 600 }, { points: 800, price: 960, list_price: 1200 }, { points: 2400, price: 2400, list_price: 3000 }],
    purchased_points: null,
  };
  it("倒數用伺服器時間差，扣掉取得後經過的時間", () => {
    expect(offerSecondsLeft(offer, 0)).toBe(3000);
    expect(offerSecondsLeft(offer, 10_500)).toBe(2989);
    expect(offerSecondsLeft(offer, 4_000_000)).toBe(0);
    expect(offerSecondsLeft(null, 0)).toBe(0);
  });
  it("預設 800 點", () => {
    expect(defaultPack(offer)).toBe(800);
    expect(defaultPack({ packs: [{ points: 300 }] })).toBe(300);
  });
  it("模式：沒優惠／時間到 → hidden；已加購 → purchased", () => {
    expect(offerMode(null, 100)).toBe("hidden");
    expect(offerMode(offer, 0)).toBe("hidden");
    expect(offerMode(offer, 10)).toBe("open");
    expect(offerMode({ ...offer, purchased_points: 800 }, 0)).toBe("purchased");
  });
  it("按鈕與已加購文案", () => {
    expect(buyButtonText(offer.packs[1])).toBe("加購 800 點，新台幣 960 元");
    expect(buyButtonText(offer.packs[2])).toBe("加購 2,400 點，新台幣 2,400 元");
    expect(purchasedText(800)).toBe("已加購 800 點，登入 App 就會看到。");
  });
  it("加購區 render：三包價格與 App 內原價", () => {
    const h = renderOffer(offer, 800, 3000);
    expect(h).toContain("白金會員加購");
    expect(h).toContain("這個價格還有 <b id=\"odp-cd\">50:00</b>");
    expect(h).toContain("橘子點數 8 折");
    expect(h).toContain("300 點");
    expect(h).toContain("新台幣 480 元");
    expect(h).toContain("App 內 1,200 元");
    expect(h).toContain("加購 800 點，新台幣 960 元");
    expect(h).toContain("先不用，看下一步");
    expect(h).not.toContain("只有付款完成後這段時間");
    expect(h).toContain("橘子點數可以用在");
    expect(h).toContain("<li>探索區看到心動的人，送愛心主動認識（每顆 150 點）</li>");
    expect(h).toContain("<li>聊天室過期了還想再聊，重新開啟（每次 49 點）</li>");
    expect(h).toContain("<li>見面邀約要改時間或取消的時候</li>");
  });
  it("points-orders 分流", () => {
    expect(pointsOrderRoute({ httpStatus: 200, body: { status: "paid", merchant_order_id: "PT-1", amount: 960, points: 800 } }))
      .toMatchObject({ action: "paid", orderId: "PT-1", amount: 960, points: 800 });
    expect(pointsOrderRoute({ httpStatus: 200, body: { status: "pending_payment", redirect_url: "https://3ds" } }).action).toBe("redirect");
    expect(pointsOrderRoute({ httpStatus: 200, body: { status: "pending_payment", order_token: "x" } }).action).toBe("poll");
    expect(pointsOrderRoute({ httpStatus: 400, body: { code: "offer_expired" } }).action).toBe("expired");
    expect(pointsOrderRoute({ httpStatus: 409, body: { code: "offer_used" } }).action).toBe("refresh");
    expect(pointsOrderRoute({ httpStatus: 409, body: { code: "order_pending", order_token: "P" } })).toEqual({ action: "pending", orderToken: "P" });
    expect(pointsOrderRoute({ httpStatus: 400, body: { code: "payment_declined" } }).message).toBe(DECLINED_COPY);
  });
  it("加購單停止條件", () => {
    expect(isPointsDone({ status: "paid" })).toBe(true);
    expect(isPointsDone({ status: "pending_payment" })).toBe(false);
    expect(isPointsDone({ status: "failed" })).toBe(true);
  });
});

describe("完成頁 render", () => {
  it("T1 頁首用 0912-***-678，有遞延加一行", () => {
    const h = renderHead("t1", { phone_masked: "0912***678", platinum_end_at: "2027-01-23T04:00:00Z", deferred: { tier: "standard", end_at: "2027-02-04T04:00:00Z" } });
    expect(h).toContain("付款完成");
    expect(h).toContain("白金方案已經加到 0912-***-678 這個帳號。");
    expect(h).toContain("接著是你原本的誠心");
  });
  it("開通失敗 → 白金正在開通（不是失敗頁）", () => {
    expect(renderHead("granting", { phone_masked: "0912***678" })).toContain("付款完成，白金正在開通");
  });
  it("T2／T2 逾時／T3", () => {
    expect(renderSimple("t2", null, CFG)).toContain("我們正在確認付款結果，通常幾秒鐘就好。");
    expect(renderSimple("t2_timeout", { phone_masked: "0912***678" }, CFG)).toContain("完成後，我們會傳簡訊到 0912-***-678。");
    const t3 = renderSimple("t3", {}, CFG);
    expect(t3).toContain("這次付款沒有成功");
    expect(t3).toContain("/platinum/checkout?retry=1");
  });
  it("下一步：手機只有徽章；桌機 QR＋徽章，page 參數不同", () => {
    const m = renderNextSteps({ phoneMasked: "0912-***-678", device: "mobile", cfg: CFG });
    expect(m).not.toContain("odp-qr");
    expect(m).toContain('data-page="thanks"');
    expect(m).toContain('href="https://ol/p"');
    expect(m).toContain("用 0912-***-678 登入");
    expect(m).toContain("記得：你要先按喜歡，對方才看得到你。隱身時，只有你按過喜歡的人看得到你。");
    const d = renderNextSteps({ phoneMasked: "x", device: "desktop", cfg: CFG });
    expect(d).toContain("odp-qr");
    expect(d).toContain('data-page="thanks_desktop"');
  });
  it("QR 圖：有設定就用設定，沒有就用 OneLink QR 網址即時產", () => {
    expect(qrSrc({ ...CFG, qrImage: "https://cdn/qr.png" })).toBe("https://cdn/qr.png");
    expect(qrSrc(CFG)).toContain(encodeURIComponent("https://ol/qr"));
  });
});
