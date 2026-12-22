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
 *   2. UA-CH 品牌列表：补上 Google Chrome 品牌（与 UA 里的 Chrome 版本一致）。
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

/** 生成带 Google Chrome 品牌的标准 UA-CH 品牌列表（口径与 preload.js 的 userAgentData 归一化一致） */
export function chromeBrandList(rawUA?: string): IChromeBrandList | null {
    const full = chromiumFullVersion(rawUA);
    const mm = /^(\d+)/.exec(full);
    if (!mm) return null;
    const major = mm[1];
    // GREASE 品牌直接沿用 Electron 原生 uaData.brands 里非 Chromium 的那一条（如 "Not?A_Brand"/"24"），
    // 只把缺失的 Google Chrome 品牌补回去，避免造出真实 Chrome 不会出现的品牌组合。
    let greaseBrand = "Not?A_Brand";
    let greaseVer = "24";
    try {
        const bs = (navigator as any).userAgentData?.brands;
        if (Array.isArray(bs)) {
            const g = bs.find((b: any) => b && !/chrom/i.test(String(b.brand)));
            if (g) {
                greaseBrand = String(g.brand);
                greaseVer = String(g.version);
            }
        }
    } catch {}
    const brands: IChromeBrandVersion[] = [
        { brand: "Google Chrome", version: major },
        { brand: "Chromium", version: major },
        { brand: greaseBrand, version: greaseVer },
    ];
    const fullVersionList: IChromeBrandVersion[] = [
        { brand: "Google Chrome", version: full },
        { brand: "Chromium", version: full },
        { brand: greaseBrand, version: greaseVer + ".0.0.0" },
    ];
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

/** `sec-ch-ua` 头值：`"Google Chrome";v="152", "Chromium";v="152", "Not?A_Brand";v="24"` */
export function secChUaHeader(brands: IChromeBrandList): string {
    return brands.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(", ");
}

/** `sec-ch-ua-full-version-list` 头值：`"Google Chrome";v="152.0.7977.169", "Chromium";v="152.0.7977.169", "Not?A_Brand";v="24.0.0.0"` */
export function secChUaFullVersionListHeader(brands: IChromeBrandList): string {
    return brands.fullVersionList.map((b) => `"${b.brand}";v="${b.version}"`).join(", ");
}