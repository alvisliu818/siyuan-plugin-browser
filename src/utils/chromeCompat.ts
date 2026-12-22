/**
 * Chromium 浏览器身份归一化（issue #14）。
 *
 * 背景：Electron 的 webview 默认身份带有明显“非标准浏览器”标记：
 *   - UA 里带 `SiYuan/x.y.z` 与 `Electron/x.y.z`（真实 Chrome 没有）；
 *   - 低熵 UA-CH（sec-ch-ua）只有 `Not?A_Brand` / `Chromium`，没有 `Google Chrome` 品牌，
 *     与 UA 里的 `Chrome/xxx` 自相矛盾；
 * 阿里云验证码 2.0（如链滴社区 ld246.com 登录的阿里云 ESA 滑块页）的风险策略会把这种
 * 客户端判成异常（VerifyCaptchaV2 返回 VerifyCode=F001 疑似攻击请求），表现就是滑块
 * 怎么拖都提示“验证失败，请刷新”，而同一台机器的 Edge 正常。
 *
 * 这里只做「把 webview 还原成标准桌面 Chrome」的最小归一化：
 *   1. 默认 UA：去掉 Electron/思源 标记 + Chrome 版本缩写为 `x.0.0.0`（与真实 Chrome 一致）；
 *   2. UA-CH 品牌列表：补上 Google Chrome 品牌（与 UA 里的 Chrome 版本一致），并且品牌
 *      顺序、GREASE 品牌/版本都按 Chromium `GenerateBrandVersionList` 的版本种子算法生成
 *      （Chrome/Edge 的品牌顺序是按主版本号做稳定置换的；如果顺序和真实 Chrome 不一致，
 *      同样是可被风控识别的身份指纹）。
 * 页面 JS 侧（navigator.userAgent / userAgentData）由 preload.js 同步做同样的归一化，
 * HTTP 请求头侧（User-Agent / sec-ch-ua*）由 BrowserTab 的 webRequest 改写，保证两侧一致。
 *
 * 用户显式配置了 settings.userAgent（自定义 UA）或处于 Edge 加载项商店伪装态时，
 * 不走这里的默认归一化（保持原有优先级）。
 */

export interface IChromeBrandVersion {
    brand: string;
    version: string;
}

export interface IChromeBrandList {
    /** Chromium 主版本号，如 "152" */
    major: string;
    /** Chromium 完整版本号，如 "152.0.7977.169" */
    full: string;
    brands: IChromeBrandVersion[];
    fullVersionList: IChromeBrandVersion[];
}

/** 取当前 Electron 内置 Chromium 的完整版本号（如 "152.0.7977.169"）；取不到返回 "" */
export function chromiumFullVersion(rawUA?: string): string {
    try {
        const v = (window as any).process?.versions?.chrome;
        if (v) return String(v);
    } catch {}
    const ua = rawUA || (typeof navigator !== "undefined" ? navigator.userAgent : "");
    const m = /\bChrome\/([\d.]+)/.exec(ua || "");
    return m ? m[1] : "";
}

/**
 * 真实 Chrome 的 GREASE 品牌（Not?A_Brand 等）及版本（8/99/24），
 * 按 Chromium components/embedder_support/user_agent_utils.cc 的算法随主版本号决定。
 */
export function chromeGreaseBrand(major: number): { brand: string; version: string } {
    const chars = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
    const brand = `Not${chars[major % chars.length]}A${chars[(major + 1) % chars.length]}Brand`;
    const version = ["8", "99", "24"][major % 3];
    return { brand, version };
}

/**
 * 按 Chromium `GenerateBrandVersionList`/`ShuffleBrandList` 的口径重排三个品牌：
 * 预排列表是 [GREASE, Chromium, Google Chrome]，再按主版本号 % 6 的稳定置换重排。
 * 例：Chrome 152 → `Chromium`、`Not?A_Brand`、`Google Chrome`；
 *     Edge 159   → `Microsoft Edge`、`Not/A)Brand`、`Chromium`。
 */
export function orderChromeBrands<T>(major: number, grease: T, chromium: T, chrome: T): T[] {
    const orders = [
        [0, 1, 2], [0, 2, 1], [1, 0, 2],
        [1, 2, 0], [2, 0, 1], [2, 1, 0],
    ];
    const order = orders[major % 6];
    const pre = [grease, chromium, chrome];
    const out: T[] = new Array(3);
    for (let i = 0; i < 3; i++) out[order[i]] = pre[i];
    return out;
}

/** 生成带 Google Chrome 品牌的标准 UA-CH 品牌列表（口径与 preload.js 的 userAgentData 归一化一致） */
export function chromeBrandList(rawUA?: string): IChromeBrandList | null {
    const full = chromiumFullVersion(rawUA);
    const mm = /^(\d+)/.exec(full);
    if (!mm) return null;
    const major = mm[1];
    const majorNum = Number(major);
    const grease = chromeGreaseBrand(majorNum);
    const brands = orderChromeBrands<IChromeBrandVersion>(
        majorNum,
        { brand: grease.brand, version: grease.version },
        { brand: "Chromium", version: major },
        { brand: "Google Chrome", version: major },
    );
    const fullVersionList = orderChromeBrands<IChromeBrandVersion>(
        majorNum,
        { brand: grease.brand, version: grease.version + ".0.0.0" },
        { brand: "Chromium", version: full },
        { brand: "Google Chrome", version: full },
    );
    return { major, full, brands, fullVersionList };
}

/**
 * 把 Electron/思源默认 UA 归一化成标准桌面 Chrome UA：
 *   "Mozilla/5.0 (...) ... SiYuan/3.9.0 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36"
 * → "Mozilla/5.0 (...) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36"
 * 识别不出平台段或 Chrome 版本时返回 ""（调用方回退原 UA）。
 */
export function cleanChromeUserAgent(rawUA?: string): string {
    const raw = rawUA || (typeof navigator !== "undefined" ? navigator.userAgent : "");
    if (!raw) return "";
    const full = chromiumFullVersion(raw);
    const mm = /^(\d+)/.exec(full);
    if (!mm) return "";
    const pm = /^Mozilla\/5\.0 \(([^)]*)\)/.exec(raw);
    if (!pm) return "";
    return `Mozilla/5.0 (${pm[1]}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${mm[1]}.0.0.0 Safari/537.36`;
}

/** `sec-ch-ua` 头值（品牌顺序与真实 Chrome 一致，如 `"Chromium";v="152", "Not?A_Brand";v="24", "Google Chrome";v="152"`） */
export function secChUaHeader(brands: IChromeBrandList): string {
    return brands.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(", ");
}

/** `sec-ch-ua-full-version-list` 头值（顺序与 `sec-ch-ua` 一致） */
export function secChUaFullVersionListHeader(brands: IChromeBrandList): string {
    return brands.fullVersionList.map((b) => `"${b.brand}";v="${b.version}"`).join(", ");
}
