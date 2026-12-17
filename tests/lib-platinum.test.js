import { describe, it, expect } from "vitest";
import {
  readConfig, resolveApiBase, formatTpeYmdHm, tpeDaysBetween, priceText, phoneDigits, formatPhoneInput, normalizePlatinumPhone,
  formatMaskedPhone, formatTpeYmd, formatTpeMD, formatCountdown, detectDevice, detectInAppBrowser,
  captureAttribution, ATTR_KEY, fbcFrom, buildAttribution, commonProps, createTracker, purchaseOnce, PIXEL_SENT_PREFIX,
} from "../src/lib/platinum.js";

const memStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), _m: m };
};

describe("設定", () => {
  it("readConfig 以預設補齊、覆寫優先", () => {
    const c = readConfig({ apiBase: "https://x", thanksPath: "/t" });
    expect(c.apiBase).toBe("https://x");
    expect(c.thanksPath).toBe("/t");
    expect(c.checkoutPath).toBe("/platinum/checkout");
  });
  it("resolveApiBase 收主機或完整路徑", () => {
    expect(resolveApiBase("https://api3.orangedate.com")).toBe("https://api3.orangedate.com/api/platinum-web");
    expect(resolveApiBase("https://api3.orangedate.com/")).toBe("https://api3.orangedate.com/api/platinum-web");
    expect(resolveApiBase("https://h/api/platinum-web/")).toBe("https://h/api/platinum-web");
  });
  it("價格寫「新台幣 2,390 元」", () => {
    expect(priceText(2390)).toBe("新台幣 2,390 元");
  });
});

describe("手機", () => {
  it("即時格式化 0912-345-678", () => {
    expect(formatPhoneInput("0912")).toBe("0912");
    expect(formatPhoneInput("09123")).toBe("0912-3");
    expect(formatPhoneInput("0912345678")).toBe("0912-345-678");
    expect(formatPhoneInput("0912 345 6789")).toBe("0912-345-678");
  });
  it("+886 9 開頭換成 09", () => {
    expect(phoneDigits("+886912345678")).toBe("0912345678");
    expect(phoneDigits("+886 0912-345-678")).toBe("0912345678");
    expect(phoneDigits("886912345678")).toBe("0912345678");
    expect(normalizePlatinumPhone("+886 912 345 678")).toBe("0912345678");
  });
  it("只收 09 開頭 10 碼", () => {
    expect(normalizePlatinumPhone("0912-345-678")).toBe("0912345678");
    expect(normalizePlatinumPhone("0812345678")).toBe("");
    expect(normalizePlatinumPhone("091234567")).toBe("");
    expect(normalizePlatinumPhone("")).toBe("");
  });
  it("後端遮罩 0912***678 → 0912-***-678", () => {
    expect(formatMaskedPhone("0912***678")).toBe("0912-***-678");
    expect(formatMaskedPhone("0912-***-678")).toBe("0912-***-678");
    expect(formatMaskedPhone(null)).toBe("");
  });
});

describe("日期／倒數", () => {
  it("台灣時區 YYYY/MM/DD 與 M/D（UTC 16:00 已是隔天）", () => {
    expect(formatTpeYmd("2026-12-31T16:30:00Z")).toBe("2027/01/01");
    expect(formatTpeMD("2026-12-31T16:30:00Z")).toBe("1/1");
    expect(formatTpeYmd(null)).toBe("");
    expect(formatTpeYmd("bad")).toBe("");
  });
  it("mm:ss", () => {
    expect(formatCountdown(3600)).toBe("60:00");
    expect(formatCountdown(59.9)).toBe("00:59");
    expect(formatCountdown(-3)).toBe("00:00");
  });
});

describe("裝置／內建瀏覽器", () => {
  const IG = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 300.0 FBAV/1";
  const FB = "Mozilla/5.0 (iPhone) Mobile/15E148 [FBAN/FBIOS;FBAV/440.0]";
  const LINE = "Mozilla/5.0 (Linux; Android 14) Mobile Safari/537.36 Line/14.0.0";
  it("device", () => {
    expect(detectDevice(FB, 390)).toBe("mobile");
    expect(detectDevice("Mozilla/5.0 (Windows NT 10.0) Chrome/120", 1280)).toBe("desktop");
    expect(detectDevice("Mozilla/5.0 (Windows NT 10.0) Chrome/120", 500)).toBe("mobile");
  });
  it("in_app_browser：Instagram 優先於 FB", () => {
    expect(detectInAppBrowser(IG)).toBe("instagram");
    expect(detectInAppBrowser(FB)).toBe("facebook");
    expect(detectInAppBrowser(LINE)).toBe("line");
    expect(detectInAppBrowser("Mozilla/5.0 Safari")).toBe("none");
  });
});

describe("廣告來源", () => {
  it("網址帶 utm／fbclid → 存 sessionStorage；沒帶 → 保留原本的", () => {
    const s = memStorage();
    const a = captureAttribution("?utm_source=facebook&utm_campaign=c1&fbclid=F1&x=1", "https://w/platinum/checkout?utm_source=facebook", s);
    expect(a).toEqual({ landing_url: "https://w/platinum/checkout?utm_source=facebook", utm_source: "facebook", utm_campaign: "c1", fbclid: "F1" });
    expect(JSON.parse(s.getItem(ATTR_KEY)).utm_campaign).toBe("c1");
    const b = captureAttribution("?order=abc", "https://w/platinum/thanks?order=abc", s);
    expect(b.utm_campaign).toBe("c1");
  });
  it("新的一組 utm 整組覆寫（不混舊的 utm_content）", () => {
    const s = memStorage();
    captureAttribution("?utm_source=a&utm_content=old", "u1", s);
    const b = captureAttribution("?utm_source=b", "u2", s);
    expect(b).toEqual({ landing_url: "u2", utm_source: "b" });
  });
  it("storage 壞掉不會丟例外", () => {
    const bad = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); } };
    expect(captureAttribution("?utm_source=a", "u", bad)).toEqual({ landing_url: "u", utm_source: "a" });
  });
  it("fbc：cookie 優先，沒有就用 fbclid 組", () => {
    expect(fbcFrom("fb.1.1.AAA", "F", 5)).toBe("fb.1.1.AAA");
    expect(fbcFrom(null, "F", 5)).toBe("fb.1.5.F");
    expect(fbcFrom(null, "", 5)).toBe("");
  });
  it("buildAttribution 九個欄位都在", () => {
    const a = buildAttribution({ saved: { utm_source: "fb", landing_url: "L" }, fbc: "c", fbp: "p", device: "mobile", href: "H" });
    expect(Object.keys(a).sort()).toEqual(["device", "fbc", "fbclid", "fbp", "landing_url", "utm_campaign", "utm_content", "utm_medium", "utm_source"]);
    expect(a.landing_url).toBe("L");
    expect(buildAttribution({ saved: {}, href: "H" }).landing_url).toBe("H");
  });
});

describe("PostHog", () => {
  it("共同參數；不含手機", () => {
    const p = commonProps({ device: "mobile", inAppBrowser: "line", saved: { utm_source: "fb", utm_campaign: "c" }, env: "production" });
    expect(p).toEqual({ device: "mobile", in_app_browser: "line", utm_source: "fb", utm_campaign: "c", utm_content: "", environment: "prod", event_source: "web" });
  });
  it("tracker：posthog 不在 no-op；在就帶共同參數、identify 轉字串", () => {
    expect(() => createTracker({}, () => ({})).track("x")).not.toThrow();
    const calls = [];
    const win = { posthog: { capture: (n, p) => calls.push(["c", n, p]), identify: (id) => calls.push(["i", id]) } };
    const t = createTracker(win, () => ({ device: "desktop" }));
    t.track("platinum_pay_clicked", { a: 1 });
    t.identify(42);
    expect(calls).toEqual([["c", "platinum_pay_clicked", { device: "desktop", a: 1 }], ["i", "42"]]);
  });
});

describe("Meta Pixel Purchase 只送一次", () => {
  it("同單號第二次不送；fbq 不在時不記、下次可補", () => {
    const s = memStorage();
    expect(purchaseOnce({}, s, "PL-1", { value: 2390 })).toBe(false);
    expect(s.getItem(PIXEL_SENT_PREFIX + "PL-1")).toBeNull();
    const calls = [];
    const win = { fbq: (...a) => calls.push(a) };
    expect(purchaseOnce(win, s, "PL-1", { value: 2390, currency: "TWD" })).toBe(true);
    expect(purchaseOnce(win, s, "PL-1", { value: 2390, currency: "TWD" })).toBe(false);
    expect(calls).toEqual([["track", "Purchase", { value: 2390, currency: "TWD" }, { eventID: "PL-1" }]]);
  });
});

describe("v1.3 日期", () => {
  const rc = readConfig;
  it("YYYY/MM/DD HH:mm 台灣時間", () => {
    expect(formatTpeYmdHm("2026-12-31T15:59:59Z")).toBe("2026/12/31 23:59");
    expect(formatTpeYmdHm("2026-12-31T16:05:00Z")).toBe("2027/01/01 00:05");
    expect(formatTpeYmdHm("")).toBe("");
    expect(formatTpeYmdHm("bad")).toBe("");
  });
  it("台灣日曆日差", () => {
    expect(tpeDaysBetween("2026-12-24T15:59:00Z", "2026-12-24T16:00:00Z")).toBe(1);
    expect(tpeDaysBetween("2026-12-24T00:00:00Z", "2026-12-24T15:00:00Z")).toBe(0);
    expect(tpeDaysBetween(null, "2026-12-24T00:00:00Z")).toBe(null);
  });
  it("退費申請表路徑預設", () => {
    expect(rc({}).refundRequestPath).toBe("/platinum/refund-request");
  });
});
