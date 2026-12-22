/**
 * webview preload 脚本
 *
 * 在每个 webview 页面加载前注入，用于：
 * 1. 拦截 window.open() 调用 → 通过 ipcRenderer.sendToHost 通知父进程在新页签打开
 * 2. 拦截所有 <a> 链接点击 → 同上（在思源新标签页打开，而非在当前 webview 内导航）
 * 3. 拦截 form[target=_blank] 提交
 * 4. 扩展页面（chrome-extension://）下补齐 Electron 缺失的 chrome.storage.sync
 *
 * 注意：该脚本由 Electron webview 在隔离上下文中执行，可直接 require('electron')。
 * 不经过 webpack 打包，作为静态资源由 CopyWebpackPlugin 复制到 .src/preload.js。
 */
(function () {
    try {
        const { ipcRenderer, webFrame } = require("electron");

        // === -1. 扩展页面（chrome-extension://）：抑制原生 confirm/alert/prompt + 收集未捕获异常 ===
        // Electron 下 window.confirm 是**原生同步对话框**（标题=主窗口标题），扩展
        // JS 的全局 onerror 兜底一弹，整个页面 JS 线程假死（实测 TM Dashboard 的
        // "An internal error occurred" 弹框，CDP evaluate/Debugger 全部超时）。
        // preload 与页面共享 window（webpreferences contextIsolation=no）且先于
        // 页面脚本执行 —— 主世界从这里就挂上抑制；隔离世界的重放脚本由
        // ext-popup.ts 的 POPUP_JS_PRELUDE 另行挂钩（本段不覆盖那个世界）。
        // 与 PRELUDE 语义一致：吞掉对话框、返回"取消"，记录到 __syBlockedDialogs
        // 供诊断；异常进 __syErrors（window.onerror 只留一行日志，栈拿不到）。
        if (/^chrome-extension:\/\//i.test(location.href)) {
            window.__syBlockedDialogs = [];
            window.__syErrors = [];
            window.confirm = function (msg) {
                try { window.__syBlockedDialogs.push("confirm: " + String(msg).slice(0, 500)); } catch (e) {}
                return false;
            };
            window.alert = function (msg) {
                try { window.__syBlockedDialogs.push("alert: " + String(msg).slice(0, 500)); } catch (e) {}
            };
            window.prompt = function (msg, dflt) {
                try { window.__syBlockedDialogs.push("prompt: " + String(msg).slice(0, 500)); } catch (e) {}
                return dflt === undefined ? null : dflt;
            };
            self.addEventListener("error", function (e) {
                try {
                    window.__syErrors.push({
                        msg: String((e && e.message) || e).slice(0, 300),
                        stack: String((e && e.error && e.error.stack) || "").slice(0, 3000),
                        file: e && e.filename,
                        line: e && e.lineno,
                        col: e && e.colno,
                        ts: Date.now(),
                    });
                } catch (e2) {}
            });
            self.addEventListener("unhandledrejection", function (e) {
                try {
                    var r = e && e.reason;
                    window.__syErrors.push({
                        msg: "unhandledrejection: " + String((r && (r.stack || r.message)) || r).slice(0, 800),
                        ts: Date.now(),
                    });
                } catch (e2) {}
            });
        }

        // === 0. Ctrl+滚轮 / Ctrl+0 页面缩放（Chromium page zoom，webFrame 渲染进程标准 API）===
        // 缩放后固定宽度站点会横向溢出并出现滚动条（与真浏览器行为一致）。
        try {
            const ZOOM_MIN = 0.25;
            const ZOOM_MAX = 3;
            window.addEventListener(
                "wheel",
                (e) => {
                    if (!e.ctrlKey) return;
                    e.preventDefault();
                    const cur = webFrame.getZoomFactor();
                    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, cur * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
                    if (Math.abs(next - cur) > 1e-6) webFrame.setZoomFactor(next);
                },
                { passive: false }
            );
            window.addEventListener(
                "keydown",
                (e) => {
                    if (!e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
                    // Ctrl+0 重置；Ctrl+= / Ctrl+- 步进缩放（对齐 Chrome 快捷键）
                    if (e.key === "0" || e.code === "Digit0") {
                        e.preventDefault();
                        webFrame.setZoomLevel(0); // 0 = 100%
                    } else if (e.key === "=" || e.key === "+") {
                        e.preventDefault();
                        const next = Math.min(ZOOM_MAX, webFrame.getZoomFactor() * 1.1);
                        if (Math.abs(next - webFrame.getZoomFactor()) > 1e-6) webFrame.setZoomFactor(next);
                    } else if (e.key === "-") {
                        e.preventDefault();
                        const next2 = Math.max(ZOOM_MIN, webFrame.getZoomFactor() / 1.1);
                        if (Math.abs(next2 - webFrame.getZoomFactor()) > 1e-6) webFrame.setZoomFactor(next2);
                    }
                },
                { passive: false }
            );
            // F12 转发到宿主：打开扩展 popup/options 的 DevTools
            window.addEventListener(
                "keydown",
                (e) => {
                    if (e.key === "F12") {
                        e.preventDefault();
                        ipcRenderer.sendToHost("sy-open-devtools");
                    }
                },
            );
            // 扩展弹窗关闭桥：弹窗 overlay 的外部点击监听在宿主文档上，
            // 而 webview 内的鼠标事件不会冒泡到宿主 DOM —— 点页面内容
            // （弹窗外的页面区域）时宿主无感知，弹窗永远关不掉。
            // 这里把 mousedown 通知宿主（弹窗 overlay 自己的 webview 不走
            // WebviewController 的 ipc-message 监听，点弹窗内部不会误关）。
            // 注意必须限 http/https 页：扩展页面和弹窗自身不发。
            try {
                if (/^https?:\/\//i.test(location.href)) {
                    document.addEventListener("mousedown", function (e) {
                        // 只处理左键：右键的 mousedown 与 Electron context-menu 存在竞态，
                        // 会把刚打开的右键菜单立刻关掉。右键关闭旧菜单由 context-menu 链路负责。
                        if (e && e.button !== 0) return;
                        try { ipcRenderer.sendToHost("sy-guest-mousedown"); } catch (e) {}
                    }, true);
                }
            } catch (e) {}
            // 扩展页 localStorage 回灌通道：overlay 的模拟扩展文档跑在 about:blank
            // （不透明源）上，localStorage 被原生拒绝，guest 里的垫片（POPUP_JS_PRELUDE）
            // 写入后经此把快照回灌宿主页持久化。仅 about:blank 主帧暴露 —— 真实站点
            // （http/https）绝不暴露，防网页伪造扩展存储。
            try {
                if (location.protocol === "about:" && window.top === window) {
                    window.__syExtLsSend = function (extId, data) {
                        try { ipcRenderer.sendToHost("sy-ext-ls-write", { extId: String(extId || ""), data: data }); } catch (e) {}
                    };
                }
            } catch (e) {}
        } catch (e) {
            console.warn("[browser-preload] zoom init failed:", e);
        }

        const openInNewTab = function (rawUrl) {
            if (!rawUrl) return;
            // 解析为绝对 URL（相对路径基于当前 location.href）
            let absUrl;
            try {
                absUrl = new URL(rawUrl, location.href).href;
            } catch {
                absUrl = String(rawUrl);
            }
            // 跳过 javascript: / mailto: / tel: 等非 http(s) 协议
            if (!/^https?:\/\//i.test(absUrl)) return;
            ipcRenderer.sendToHost("browser-open-new-tab", absUrl);
        };

        // 判断 URL 是否为 http(s) 协议
        const isHttpUrl = function (rawUrl) {
            try {
                var abs = new URL(rawUrl, location.href).href;
                return /^https?:\/\//i.test(abs);
            } catch {
                return false;
            }
        };

        // === 1. 拦截 window.open ===
        const originalOpen = window.open;
        // 创建一个"假窗口"对象，模拟 window.open 返回的窗口引用。
        // 网页常做 `var w = window.open(); w.location.href = url;`，
        // 若返回 null 会导致 `Cannot read properties of null (reading 'location')` 报错。
        // 这里返回 stub，网页对 location 的赋值会被转发到 openInNewTab。
        const createFakeWindow = function (openedUrl) {
            const fake = {
                closed: false,
                name: "",
                opener: window,
                length: 0,
                focus: function () { return fake; },
                blur: function () { return fake; },
                close: function () { fake.closed = true; },
                postMessage: function () {},
                moveTo: function () {},
                resizeTo: function () {},
                setTimeout: function (fn, t) { return setTimeout(fn, t); },
                setInterval: function (fn, t) { return setInterval(fn, t); },
                clearTimeout: function (id) { clearTimeout(id); },
                clearInterval: function (id) { clearInterval(id); },
                addEventListener: function () {},
                removeEventListener: function () {},
                document: {
                    write: function () {},
                    writeln: function () {},
                    open: function () {},
                    close: function () {},
                    createElement: function () { return { style: {}, setAttribute: function () {}, appendChild: function () {} }; },
                    getElementsByTagName: function () { return []; },
                    body: { appendChild: function () {} },
                    head: { appendChild: function () {} },
                    readyState: "complete",
                    referrer: location.href,
                    domain: location.hostname,
                    location: location.href,
                },
                navigator: { userAgent: navigator.userAgent },
                // location 通过 defineProperty 设置（见下），支持赋值重定向
            };
            // location：支持 w.location.href = url 和 w.location = url
            const fakeLocation = {
                href: openedUrl || "",
                assign: function (u) { if (u) openInNewTab(u); },
                replace: function (u) { if (u) openInNewTab(u); },
                reload: function () {},
                toString: function () { return this.href; },
            };
            // 让 fakeLocation.href = url 触发新标签页
            try {
                Object.defineProperty(fakeLocation, "href", {
                    configurable: true,
                    enumerable: true,
                    get: function () { return openedUrl || ""; },
                    set: function (v) {
                        openedUrl = String(v);
                        openInNewTab(v);
                    },
                });
            } catch {
                fakeLocation.href = openedUrl || "";
            }
            // 让 fake.location = url 触发新标签页（整体赋值）
            try {
                Object.defineProperty(fake, "location", {
                    configurable: true,
                    enumerable: true,
                    get: function () { return fakeLocation; },
                    set: function (v) {
                        if (typeof v === "string") {
                            openInNewTab(v);
                            openedUrl = v;
                        }
                    },
                });
            } catch {
                fake.location = fakeLocation;
            }
            return fake;
        };
        window.open = function (url, target, features) {
            let absUrl = "";
            if (url) {
                try { absUrl = new URL(url, location.href).href; } catch { absUrl = String(url); }
                openInNewTab(url);
            }
            // 返回 stub 窗口而非 null，避免网页脚本访问 .location 等属性时崩溃
            return createFakeWindow(absUrl);
        };
        // 被拦截替换的 window.open 保持 native 函数外观：风控/反爬会比对
        // window.open.toString()（true 浏览器是 "function open() { [native code] }"），
        // 换上普通函数体就是明牌"被注入"。只对 window.open 一个函数返回 native 串，
        // 其余函数一律交还原始 Function.prototype.toString（issue #14）。
        // 注意：WebviewController 的兜底注入脚本（did-stop-loading 时执行）会把
        // window.open 再替换一次，所以这里不能只在安装时登记一次函数引用，而是
        // 每次调用都动态比对当前的 window.open（否则后替换的那份仍会暴露源码）。
        try {
            if (/^https?:\/\//i.test(location.href)) {
                const origFnToString = Function.prototype.toString;
                const nativeStrMap = new WeakMap();
                const patchedToString = function toString() {
                    if (nativeStrMap.has(this)) return nativeStrMap.get(this);
                    try {
                        if (this === window.open) return "function open() { [native code] }";
                    } catch (e) {}
                    return origFnToString.call(this);
                };
                nativeStrMap.set(patchedToString, "function toString() { [native code] }");
                nativeStrMap.set(window.open, "function open() { [native code] }");
                Function.prototype.toString = patchedToString;
            }
        } catch (e) {}
        // 注意：这里**绝不能**把 window.open 锁成只读
        // （Object.defineProperty(window, "open", {configurable:false, writable:false})）。
        // 实测 SiYuan 伺服页面（/stage/build/desktop/）在启动链里会自己给 window.open 赋值，
        // 锁定后该赋值抛 "Cannot assign to read only property 'open' of object '#<Window>'"，
        // 异常落在 promise 里直接中断前端初始化 —— 表现为页面卡在思源 loading 图标、
        // 控制台只有这一条异常、网络全部 200。
        // 保持属性可写：页面想改就让它改，did-stop-loading 的兜底注入会再夺回拦截。

        // === 2. 链接点击拦截：行为与浏览器一致 ===
        // - 普通左键：放行，让 webview 在当前页导航（替换当前页）
        //   * target=_top / _parent 在无框架的 webview 中等同于 _self（当前页导航）
        // - Ctrl/Cmd+左键、Shift+左键、中键、target=_blank：拦截并开新标签页
        document.addEventListener(
            "click",
            function (e) {
                if (e.button !== 0 && e.button !== 1) return;
                const target = e.target;
                if (!target || typeof target.closest !== "function") return;
                const link = target.closest("a");
                if (!link) return;
                const href = link.href;
                if (!href) return;
                if (!isHttpUrl(href)) return;
                // 判断是否需要开新标签页（浏览器行为）
                // 注意：_top/_parent 在无框架 webview 中等同于 _self，不开新标签页
                const openNewTab =
                    e.button === 1 ||
                    e.ctrlKey ||
                    e.metaKey ||
                    e.shiftKey ||
                    link.target === "_blank";
                if (!openNewTab) {
                    // 普通左键：放行，webview 在当前页导航
                    return;
                }
                // 需要开新标签页：拦截默认导航
                e.preventDefault();
                e.stopPropagation();
                openInNewTab(href);
            },
            true
        );

        // 中键 auxclick（部分浏览器 click 不触发中键）
        document.addEventListener(
            "auxclick",
            function (e) {
                if (e.button !== 1) return;
                const target = e.target;
                if (!target || typeof target.closest !== "function") return;
                const link = target.closest("a");
                if (!link || !link.href || !isHttpUrl(link.href)) return;
                e.preventDefault();
                e.stopPropagation();
                openInNewTab(link.href);
            },
            true
        );

        // === 3. 拦截 form 提交到 _blank ===
        document.addEventListener(
            "submit",
            function (e) {
                const form = e.target;
                if (!form || form.tagName !== "FORM") return;
                if (form.target === "_blank") {
                    e.preventDefault();
                    e.stopPropagation();
                    try {
                        const formData = new FormData(form);
                        const params = new URLSearchParams();
                        formData.forEach(function (v, k) {
                            params.append(k, String(v));
                        });
                        const url = new URL(form.action || location.href);
                        url.search = params.toString();
                        openInNewTab(url.href);
                    } catch {}
                }
            },
            true
        );

        // === 4. 页面 → 宿主事件桥（白名单通道） ===
        // 注入脚本（executeJavaScript，页面主世界）通过 CustomEvent("sy-browser-host")
        // 把白名单内的动作转给宿主，页面本身拿不到 ipcRenderer。
        // 白名单：browser-open-new-tab（新页签）/ browser-edge-install（商店安装）
        window.addEventListener("sy-browser-host", function (ev) {
            try {
                const d = ev && ev.detail;
                if (!d || typeof d.type !== "string") return;
                if (d.type === "browser-open-new-tab" && d.payload) {
                    openInNewTab(typeof d.payload === "string" ? d.payload : d.payload.url);
                } else if (d.type === "browser-edge-install" && d.payload && d.payload.id) {
                    ipcRenderer.sendToHost("browser-edge-install", String(d.payload.id));
                }
            } catch (e) {}
        });

        // === 4. 扩展页面：把 chrome.storage.sync 代理到 local ===
        //
        // Electron 只实现了 chrome.storage.local。sync **属性存在**（读它是 object），
        // 但一调用就抛
        //   Error: "sync" is not available in this instance of Chrome
        // （sync 依赖 Google 账号同步服务，Electron 没有）。
        // 实测 SiYuan Clip 把设置几乎全存在 sync 里 —— 一读就抛错，
        // 整个设置页渲染中断变成空白页。
        //
        // 所以这里**无条件**把 sync 代理到 local：读写语义一致，只是不同步到云端。
        // 不能用 `if (!chrome.storage.sync)` 判断要不要代理 —— 属性是存在的，
        // 那样判断永远不成立（实测踩过）。
        try {
            if (/^chrome-extension:\/\//i.test(location.href) && typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
                Object.defineProperty(chrome.storage, "sync", {
                    configurable: true,
                    get: function () { return chrome.storage.local; },
                });
            }
        } catch (e) {}

        // === 4.5 浏览器身份归一化（http/https 页面）：让 webview 以标准 Chrome 身份示人 ===
        //
        // issue #14：阿里云验证码 2.0（如链滴社区 ld246.com 登录的阿里云 ESA 滑块页）的
        // 风险策略会把 Electron 默认身份判成异常客户端 —— VerifyCaptchaV2 返回
        // VerifyCode=F001（疑似攻击请求），页面上表现就是滑块怎么拖都“验证失败，请刷新”，
        // 而同一台机器的 Edge 正常。
        //
        // Electron webview 与标准 Chrome 的 JS 层差异：
        //   1) navigator.userAgent 带 SiYuan/x + Electron/x；UA-CH 只有 Not?A_Brand + Chromium，
        //      缺 Google Chrome 品牌（和 UA 里的 Chrome/xxx 自相矛盾）；
        //   2) window.chrome 缺 app / csi / loadTimes（Chrome 都有）；
        // 这里只补齐 JS 表层（与 BrowserTab.ts 的默认 UA / sec-ch-ua 请求头改写同一口径，
        // 见 utils/chromeCompat.ts），不改任何网络行为。用户自定义 UA 或 Edge 商店伪装
        // （UA 里不再含 Electron/思源 标记）时自动跳过；商店分支在后面会用 Edge 品牌覆盖。
        try {
            // Edge 加载项商店有自己的伪装分支（见下方第 5 节，UA 带 Edg/ 品牌），
            // 这里整体跳过，避免把商店页的 UA/品牌列表改成普通 Chrome。
            if (/^https?:\/\//i.test(location.href) && !/^https?:\/\/microsoftedge\.microsoft\.com\//i.test(location.href)) {
                const rawUA = String(navigator.userAgent || "");
                const isElectronUA = /\b(?:Electron|SiYuan)\//.test(rawUA);
                const chromeMatch = /\bChrome\/([\d.]+)/.exec(rawUA);
                const chromeUA = chromeMatch ? chromeMatch[1] : "";
                const chromeMajor = chromeUA ? chromeUA.split(".")[0] : "";
                if (isElectronUA && chromeMajor) {
                    // 1) UA / appVersion：去 Electron、思源 标记，Chrome 版本缩写为 x.0.0.0
                    const platMatch = /^Mozilla\/5\.0 \(([^)]*)\)/.exec(rawUA);
                    const cleanUA = platMatch
                        ? "Mozilla/5.0 (" + platMatch[1] + ") AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + chromeMajor + ".0.0.0 Safari/537.36"
                        : rawUA.replace(/\b(?:SiYuan|Electron)\/[\d.]+\s*/g, "");
                    try {
                        Object.defineProperty(navigator, "userAgent", { configurable: true, get: function () { return cleanUA; } });
                    } catch (e) {}
                    try {
                        Object.defineProperty(navigator, "appVersion", {
                            configurable: true,
                            get: function () { return cleanUA.replace(/^Mozilla\//, ""); },
                        });
                    } catch (e) {}
                    }
                if (chromeMajor) {
                    // 2) userAgentData：补 Google Chrome 品牌（GREASE 品牌沿用 Electron 原生那条）。
                    //    即使 UA 已被 wc.setUserAgent 归一化（UA 里 Chrome 版本缩写成 x.0.0.0），
                    //    原生 uaData.brands 仍是 Not?A_Brand + Chromium，这里一样要补；
                    //    完整版本号在高熵值里现场取原生 fullVersionList 的 Chromium 版本。
                    try {
                        const uad = navigator.userAgentData;
                        let hasChromeBrand = false;
                        try {
                            const origList = uad && uad.brands ? Array.prototype.slice.call(uad.brands) : [];
                            hasChromeBrand = origList.some(function (b) {
                                return b && /google chrome/i.test(String(b.brand));
                            });
                        } catch (e) {}
                        if (uad && !hasChromeBrand && typeof uad.getHighEntropyValues === "function") {
                            let greaseBrand = "Not?A_Brand";
                            let greaseVer = "24";
                            try {
                                const list = uad.brands || [];
                                for (let i = 0; i < list.length; i++) {
                                    if (list[i] && !/chrom/i.test(String(list[i].brand))) {
                                        greaseBrand = String(list[i].brand);
                                        greaseVer = String(list[i].version);
                                        break;
                                    }
                                }
                            } catch (e) {}
                            const brands = [
                                { brand: "Google Chrome", version: chromeMajor },
                                { brand: "Chromium", version: chromeMajor },
                                { brand: greaseBrand, version: greaseVer },
                            ];
                            const origHE = uad.getHighEntropyValues.bind(uad);
                            const uaDataShim = {
                                brands: brands,
                                mobile: !!uad.mobile,
                                platform: uad.platform,
                                getHighEntropyValues: function (hints) {
                                    return Promise.resolve(origHE(hints)).then(function (v) {
                                        const out = {};
                                        for (const k in v) out[k] = v[k];
                                        let full = chromeUA;
                                        try {
                                            const fl = v && v.fullVersionList;
                                            if (fl && fl.length) {
                                                for (let i = 0; i < fl.length; i++) {
                                                    if (fl[i] && /^chromium$/i.test(String(fl[i].brand)) && fl[i].version) full = String(fl[i].version);
                                                }
                                            } else if (v && v.uaFullVersion) {
                                                full = String(v.uaFullVersion);
                                            }
                                        } catch (e) {}
                                        if (!/^\d+\.\d+\.\d+\.\d+$/.test(full)) full = chromeMajor + ".0.0.0";
                                        out.brands = brands;
                                        out.fullVersionList = [
                                            { brand: "Google Chrome", version: full },
                                            { brand: "Chromium", version: full },
                                            { brand: greaseBrand, version: greaseVer + ".0.0.0" },
                                        ];
                                        out.uaFullVersion = full;
                                        return out;
                                    });
                                },
                                toJSON: function () {
                                    return { brands: brands, mobile: !!uad.mobile, platform: uad.platform };
                                },
                            };
                            Object.defineProperty(navigator, "userAgentData", { configurable: true, get: function () { return uaDataShim; } });
                        }
                    } catch (e) {}
                }
                // 3) window.chrome 补齐 Chrome 有而 Electron 缺的 app / csi / loadTimes
                try {
                    const ch = window.chrome;
                    if (ch && typeof ch === "object") {
                        if (!ch.app) {
                            ch.app = {
                                isInstalled: false,
                                InstallState: { DISABLED: "disabled", INSTALLED: "installed", NOT_INSTALLED: "not_installed" },
                                RunningState: { CANNOT_RUN: "cannot_run", READY_TO_RUN: "ready_to_run", RUNNING: "running" },
                                getDetails: function () { return null; },
                                getIsInstalled: function () { return false; },
                            };
                        }
                        if (typeof ch.csi !== "function") {
                            ch.csi = function csi() {
                                const out = { onloadT: 0, pageT: performance.now(), startE: 0, tran: 15 };
                                try {
                                    const nav = performance.getEntriesByType("navigation")[0];
                                    if (nav) {
                                        out.onloadT = nav.domContentLoadedEventEnd || 0;
                                        out.startE = nav.startTime || 0;
                                    }
                                } catch (e) {}
                                return out;
                            };
                        }
                        if (typeof ch.loadTimes !== "function") {
                            ch.loadTimes = function loadTimes() {
                                const now = Date.now() / 1000;
                                const out = {
                                    commitLoadTime: now,
                                    connectionInfo: "h2",
                                    finishDocumentLoadTime: now,
                                    finishLoadTime: now,
                                    firstPaintTime: now,
                                    firstPaintAfterLoadTime: 0,
                                    navigationType: "Other",
                                    npnNegotiatedProtocol: "h2",
                                    requestTime: now,
                                    startLoadTime: now,
                                    wasAlternateProtocolAvailable: false,
                                    wasFetchedViaSpdy: true,
                                    wasNpnNegotiated: true,
                                };
                                try {
                                    const nav = performance.getEntriesByType("navigation")[0];
                                    if (nav) out.startLoadTime = now - (nav.startTime || 0) / 1000;
                                } catch (e) {}
                                return out;
                            };
                        }
                    }
                } catch (e) {}
            // 4) 窗口外框尺寸归一化（反「开发者工具」误判）：
                //    Electron webview 里 window.outerWidth/outerHeight 返回的是宿主 SiYuan 窗口尺寸，
                //    而 innerWidth/innerHeight 是 webview 视口尺寸；SiYuan 左侧文档树 / 右侧面板一开，
                //    差值轻松超过 300px（实测 1707-1336=371）。阿里云 FeiLin 校验 tS() 把
                //    outerWidth-innerWidth>300 或 outerHeight-innerHeight>300 判成「已开启开发者工具」，
                //    计入设备风险 → VerifyCaptchaV2 返回 F001（滑块怎么拖都失败）。
                //    真实 Chrome 的窗口边框 + 标签栏 + 地址栏只有几十像素，这里按正常浏览器外框补齐。
                try {
                    Object.defineProperty(window, "outerWidth", {
                        configurable: true,
                        enumerable: true,
                        get: function () { return Math.max(0, window.innerWidth || 0) + 16; },
                    });
                    Object.defineProperty(window, "outerHeight", {
                        configurable: true,
                        enumerable: true,
                        get: function () { return Math.max(0, window.innerHeight || 0) + 88; },
                    });
                } catch (e) {}

                // 5) 不要改写 navigator.languages（issue #14 关键教训）：
                //    FeiLin 的 checkProps 会检查 navigator 原生属性是否被实例级覆盖，
                //    在 navigator 上 defineProperty('languages') 会被记为设备风险位
                //    0x20000（向量字段 fdsgfd3423=131072）→ VerifyCaptchaV2 F001。
                //    Electron 原生 languages 首项与 navigator.language 同前缀，保持原生即可。
            }
        } catch (e) {}

        // === 4.55 对齐 Chrome 的 SharedStorage 与 IndexedDB usage 统计（issue #14，0.3.22）===
        //
        // 继续对照真实 Chrome 152 / Edge 159 与 Electron 的 FeiLin 富载荷，剩余两处差异：
        //   1) window.sharedStorage：Chrome 152/Edge 均为 undefined，Electron 仍暴露该 API；
        //      FeiLin 字段 vcx4321 记为 1（风险位）。删除该属性即可归零（且不影响页面功能，
        //      Chrome 本身也没有此 API，站点会走特性检测回退）。
        //   2) navigator.storage.estimate() 的 IndexedDB usage 统计：FeiLin 会先 estimate()，
        //      打开一个全新 IndexedDB 后再 estimate()，用两次 usage/usageDetails.indexedDB 的
        //      增量检测真实浏览器存储。Chrome 中新建库会立即计入 +73728 字节；Electron 的
        //      QuotaManager 统计滞后且会因清理旧 tombstone 反而下降（实测 21280 -> 20704），
        //      导致 FeiLin 向量字段 bgnb89435 第 21 位为 0（Chrome/Edge 均为 1）。
        //      这里按 Chrome 的计量规则为新库补记 73728 字节，并在删除库后扣回。
        try {
            if (/^https?:\/\//i.test(location.href)) {
                try {
                    delete window.sharedStorage;
                } catch (e) {}
                try {
                    ["SharedStorage", "SharedStorageWorklet", "SharedStorageOperation"].forEach(function (k) {
                        if (Object.prototype.hasOwnProperty.call(window, k)) {
                            try { delete window[k]; } catch (e) {}
                        }
                    });
                } catch (e) {}
                try {
                    const smProto = window.StorageManager && StorageManager.prototype;
                    const idbProto = window.IDBFactory && IDBFactory.prototype;
                    if (
                        smProto &&
                        typeof smProto.estimate === "function" &&
                        idbProto &&
                        typeof idbProto.open === "function" &&
                        typeof idbProto.deleteDatabase === "function"
                    ) {
                        const origEstimate = smProto.estimate;
                        const origOpen = idbProto.open;
                        const origDeleteDatabase = idbProto.deleteDatabase;
                        const VIRTUAL_NEW_DB_BYTES = 73728; // Chrome 152 新建空 IndexedDB 的实测占用
                        const virtualIdbUsage = new Map();
                        const addVirtualUsage = function (name) {
                            const key = String(name);
                            if (!virtualIdbUsage.has(key)) virtualIdbUsage.set(key, VIRTUAL_NEW_DB_BYTES);
                        };
                        const removeVirtualUsage = function (name) {
                            try { virtualIdbUsage.delete(String(name)); } catch (e) {}
                        };
                        const getVirtualUsage = function () {
                            let total = 0;
                            try {
                                virtualIdbUsage.forEach(function (v) { total += v; });
                            } catch (e) {}
                            return total;
                        };
                        const wrappedOpen = function open(name, version) {
                            const req = origOpen.apply(this, arguments);
                            try {
                                const key = String(name);
                                req.addEventListener("upgradeneeded", function (ev) {
                                    try {
                                        if (ev && ev.oldVersion === 0) addVirtualUsage(key);
                                    } catch (e) {}
                                });
                            } catch (e) {}
                            return req;
                        };
                        try { Object.defineProperty(wrappedOpen, "length", { value: origOpen.length }); } catch (e) {}
                        try {
                            Object.defineProperty(idbProto, "open", {
                                configurable: true,
                                enumerable: true,
                                writable: true,
                                value: wrappedOpen,
                            });
                        } catch (e) {}
                        const wrappedDeleteDatabase = function deleteDatabase(name) {
                            const req = origDeleteDatabase.apply(this, arguments);
                            try {
                                const key = String(name);
                                req.addEventListener("success", function () {
                                    removeVirtualUsage(key);
                                });
                            } catch (e) {}
                            return req;
                        };
                        try { Object.defineProperty(wrappedDeleteDatabase, "length", { value: origDeleteDatabase.length }); } catch (e) {}
                        try {
                            Object.defineProperty(idbProto, "deleteDatabase", {
                                configurable: true,
                                enumerable: true,
                                writable: true,
                                value: wrappedDeleteDatabase,
                            });
                        } catch (e) {}
                        const wrappedEstimate = function estimate() {
                            const basePromise = origEstimate.apply(this, arguments);
                            const extra = getVirtualUsage();
                            if (!extra) return basePromise;
                            return Promise.resolve(basePromise).then(function (res) {
                                const out = {};
                                try {
                                    if (res) {
                                        for (const k in res) out[k] = res[k];
                                    }
                                } catch (e) {}
                                const baseUsage = Number(res && res.usage) || 0;
                                out.quota = (Number(res && res.quota) || 0) + extra;
                                out.usage = baseUsage + extra;
                                const details = {};
                                try {
                                    if (res && res.usageDetails) {
                                        for (const k in res.usageDetails) details[k] = res.usageDetails[k];
                                    }
                                } catch (e) {}
                                details.indexedDB = (Number(details.indexedDB) || 0) + extra;
                                out.usageDetails = details;
                                return out;
                            });
                        };
                        try { Object.defineProperty(wrappedEstimate, "length", { value: origEstimate.length }); } catch (e) {}
                        try {
                            Object.defineProperty(smProto, "estimate", {
                                configurable: true,
                                enumerable: true,
                                writable: true,
                                value: wrappedEstimate,
                            });
                        } catch (e) {}
                    }
                } catch (e) {}
            }
        } catch (e) {}

        // === 4.56 权限与媒体设备枚举归一化（issue #14，0.3.23）===
        //
        // 0.3.22 后真实拖动仍 F001，继续对照 Chrome 152 / Edge 159 的 FeiLin 富载荷：
        //   - 字段 35（dfghfg64，媒体设备枚举）：Electron 默认自动授权，直接暴露 7 个带真实
        //     设备 label/deviceId/groupId 的设备；真实 Chrome 未授权时只返回每种 kind 一条空标签占位。
        //   - Permissions.query({name:"notifications"})：Electron 返回 granted，
        //     Notification.permission 也是 granted；真实 Chrome 首次访问为 prompt / default。
        // 这里在页面脚本执行前把首次访问状态还原成 Chrome 默认值：未调用
        // Notification.requestPermission() / getUserMedia() 前，Notification.permission 报 default，
        // notifications 权限查询报 prompt，enumerateDevices() 按 kind 返回空标签占位；
        // 站点真正请求并获得授权后恢复原生行为，不影响正常功能。
        try {
            if (/^https?:\/\//i.test(location.href)) {
                let notificationGranted = false;
                try {
                    const notif = window.Notification;
                    if (notif) {
                        try {
                            Object.defineProperty(notif, "permission", {
                                configurable: true,
                                enumerable: true,
                                get: function () {
                                    return notificationGranted ? "granted" : "default";
                                },
                            });
                        } catch (e) {}
                        try {
                            const origReq = notif.requestPermission;
                            if (typeof origReq === "function") {
                                const wrappedReq = function requestPermission(callback) {
                                    let p;
                                    try {
                                        p = Promise.resolve(origReq.call(this));
                                    } catch (e) {
                                        p = Promise.resolve("denied");
                                    }
                                    return p.then(function (res) {
                                        if (res === "granted") notificationGranted = true;
                                        try {
                                            if (typeof callback === "function") callback(res);
                                        } catch (e) {}
                                        return res;
                                    });
                                };
                                Object.defineProperty(notif, "requestPermission", {
                                    configurable: true,
                                    enumerable: true,
                                    writable: true,
                                    value: wrappedReq,
                                });
                            }
                        } catch (e) {}
                    }
                } catch (e) {}
                try {
                    const permProto = window.Permissions && Permissions.prototype;
                    if (permProto && typeof permProto.query === "function") {
                        const origQuery = permProto.query;
                        const makePermStatus = function (name, state) {
                            let status;
                            try {
                                if (typeof PermissionStatus === "function") status = Object.create(PermissionStatus.prototype);
                            } catch (e) {}
                            if (!status) status = {};
                            try {
                                Object.defineProperties(status, {
                                    name: { configurable: true, enumerable: false, get: function () { return name; } },
                                    state: { configurable: true, enumerable: false, get: function () { return state; } },
                                    onchange: {
                                        configurable: true,
                                        enumerable: false,
                                        get: function () { return null; },
                                        set: function () {},
                                    },
                                    addEventListener: { configurable: true, writable: true, value: function () {} },
                                    removeEventListener: { configurable: true, writable: true, value: function () {} },
                                    dispatchEvent: { configurable: true, writable: true, value: function () { return true; } },
                                });
                            } catch (e) {}
                            return status;
                        };
                        const wrappedQuery = function query(desc) {
                            let pname = "";
                            try {
                                pname = desc && desc.name ? String(desc.name) : "";
                            } catch (e) {}
                            if (pname === "notifications") {
                                return Promise.resolve(makePermStatus("notifications", notificationGranted ? "granted" : "prompt"));
                            }
                            return origQuery.apply(this, arguments);
                        };
                        Object.defineProperty(permProto, "query", {
                            configurable: true,
                            enumerable: true,
                            writable: true,
                            value: wrappedQuery,
                        });
                    }
                } catch (e) {}
                try {
                    // 注意：**不能**改写 MediaDevices.prototype.enumerateDevices / getUserMedia。
                    // FeiLin 的 checkProps 会跨 iframe 用原生 Function.prototype.toString 等方式
                    // 校验方法是否被替换 —— 实测替换 enumerateDevices 会置向量第 18 位 = 1，
                    // 替换 getUserMedia 会置第 16 位 = 1（Chrome 152 对照组同样复现）。
                    // 改为只改写 MediaDeviceInfo.prototype 的 label/deviceId/groupId getter，
                    // 让原生 enumerateDevices 返回的设备在未授权外观下为空标签；该 getter 不在
                    // FeiLin 的方法完整性校验范围内（Chrome 对照向量保持全 0）。
                    // 站点真正获得媒体权限后（主进程 permission handler 在 getUserMedia 批准前
                    // 派发 __sy-browser-media-granted 事件，并写入 sessionStorage 供同标签重载/
                    // 同源 iframe 识别），getter 恢复原生实现，避免影响选麦克风/摄像头、记忆 deviceId。
                    const MEDIA_GRANTED_KEY = "__sy_browser_media_granted_v1";
                    let mediaGranted = false;
                    try {
                        mediaGranted = window.sessionStorage.getItem(MEDIA_GRANTED_KEY) === "1";
                    } catch (e) {}
                    try {
                        window.addEventListener("__sy-browser-media-granted", function () {
                            mediaGranted = true;
                            try {
                                window.sessionStorage.setItem(MEDIA_GRANTED_KEY, "1");
                            } catch (e) {}
                        });
                    } catch (e) {}
                    const infoProto = window.MediaDeviceInfo && MediaDeviceInfo.prototype;
                    if (infoProto) {
                        ["label", "deviceId", "groupId"].forEach(function (prop) {
                            try {
                                const desc = Object.getOwnPropertyDescriptor(infoProto, prop);
                                if (desc && typeof desc.get === "function" && desc.configurable !== false) {
                                    const origGet = desc.get;
                                    Object.defineProperty(infoProto, prop, {
                                        configurable: true,
                                        enumerable: !!desc.enumerable,
                                        get: function () {
                                            if (!mediaGranted) {
                                                try {
                                                    if (window.sessionStorage.getItem(MEDIA_GRANTED_KEY) === "1") {
                                                        mediaGranted = true;
                                                    }
                                                } catch (e) {}
                                            }
                                            if (mediaGranted) {
                                                try {
                                                    return origGet.call(this);
                                                } catch (e) {}
                                            }
                                            return "";
                                        },
                                    });
                                }
                            } catch (e) {}
                        });
                    }
                } catch (e) {}
            }
        } catch (e) {}

        // === 4.6 修复 FeiLin 重启后残留持久化 WAF cookie 导致的风险位 ===
        //
        // issue #14（0.3.20）：FeiLin 1.5.4 的 cookie 检查（check36，wrapper f9）
        // 在 document.cookie 里没有 _c_WBKFRo 时，会生成一个持久化（1 年）的
        // _c_WBKFRo 并同时写入会话级标记 _nb_ioWEgULi；但如果持久化的
        // _c_WBKFRo 已存在，它直接返回旧值，不再补写 _nb_ioWEgULi。
        // 重启思源/浏览器后，会话 cookie _nb_ioWEgULi 被清掉而 _c_WBKFRo 仍在，
        // 于是 check132 的 document.cookie.includes("_nb_ioWEgULi") 变为 0，
        // 富载荷字段 asdjf789 记为风险位，VerifyCaptchaV2 返回 F001。
        // 这里在页面脚本执行前发现「有持久化 _c_WBKFRo 但无会话标记」时，
        // 主动过期掉旧 _c_WBKFRo，让 FeiLin 初始化时重新同时生成两者。
        try {
            if (/^https?:\/\//i.test(location.href)) {
                var feilinCookies = String(document.cookie || "");
                var hasFeilinToken = /(?:^|;\s*)_c_WBKFRo=/.test(feilinCookies);
                var hasFeilinMarker = /(?:^|;\s*)_nb_ioWEgULi=/.test(feilinCookies);
                if (hasFeilinToken && !hasFeilinMarker) {
                    var feilinExpired = "expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
                    // 删除 host-only cookie
                    try {
                        document.cookie = "_c_WBKFRo=; " + feilinExpired;
                    } catch (e) {}
                    // 删除 domain cookie（覆盖 domain=.ld246.com 等父域写法）
                    var feilinHost = String(location.hostname || "").replace(/\.$/, "");
                    var feilinParts = feilinHost ? feilinHost.split(".") : [];
                    if (!/^\d+(?:\.\d+){3}$/.test(feilinHost)) {
                        for (var feilinIdx = 0; feilinIdx <= feilinParts.length - 2; feilinIdx++) {
                            var feilinDomain = feilinParts.slice(feilinIdx).join(".");
                            if (!feilinDomain) continue;
                            try {
                                document.cookie = "_c_WBKFRo=; " + feilinExpired + "; domain=" + feilinDomain;
                            } catch (e) {}
                        }
                    }
                }
            }
        } catch (e) {}

        // === 5. Edge 加载项商店：补齐 navigator.userAgentData 的 Edge 品牌 ===
        //
        // 商店只在**页面加载时判定一次**浏览器兼容性（实测：加载后无论怎么改 UA /
        // userAgentData，「获取」按钮都不会重新变绿），所以必须在页面脚本执行前
        // 就准备好 —— preload 正好是这个时机（webpreferences 里 contextIsolation=no，
        // preload 与页面共享 window，这里改 navigator 页面看得到）。
        //
        // webContents.setUserAgent() 只能改 UA 字符串，改不动 userAgentData：
        // 实测 UA 已是 "…Edg/141.0.0.0"，但 brands 仍是 [Not?A_Brand, Chromium/152]，
        // 商店据此判定"与你的浏览器不兼容"并禁用「获取」。
        try {
            if (/^https?:\/\/microsoftedge\.microsoft\.com\//i.test(location.href)) {
                const edgeBrands = [
                    {brand: "Not?A_Brand", version: "24"},
                    {brand: "Chromium", version: "141"},
                    {brand: "Microsoft Edge", version: "141"},
                ];
                const fullVersionList = [
                    {brand: "Chromium", version: "141.0.0.0"},
                    {brand: "Microsoft Edge", version: "141.0.0.0"},
                ];
                const uaData = {
                    brands: edgeBrands,
                    mobile: false,
                    platform: "Windows",
                    architecture: "x86",
                    bitness: "64",
                    getHighEntropyValues: function () {
                        return Promise.resolve({
                            architecture: "x86",
                            bitness: "64",
                            model: "",
                            platformVersion: "15.0.0",
                            uaFullVersion: "141.0.0.0",
                            fullVersionList: fullVersionList,
                        });
                    },
                    toJSON: function () {
                        return {brands: edgeBrands, mobile: false, platform: "Windows"};
                    },
                };
                Object.defineProperty(navigator, "userAgentData", {
                    configurable: true,
                    get: function () { return uaData; },
                });
            }
        } catch (e) {}

        // 标记已注入，便于父进程通过 executeJavaScript 验证
        window.__browserPluginPreloadInjected = true;
    } catch (err) {
        // preload 失败不应阻塞页面加载
        // eslint-disable-next-line no-console
        console.warn("[browser-plugin preload] init failed:", err);
    }
})();
