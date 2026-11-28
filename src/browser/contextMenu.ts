import { Menu } from "siyuan";
import type { IContextMenuParams, IWebviewTag } from "../types";
import { copyText } from "../utils/dom";

/**
 * 浏览器插件菜单单例。
 *
 * webview 是独立 document：在里面右键时宿主 document 收不到 contextmenu，
 * SiYuan Menu 自带的「点外部关闭」因此失效，旧菜单会叠在新菜单后面。
 * 这里统一登记菜单，并在宿主右键 / webview context-menu 时显式 close。
 */
let activeMenu: Menu | null = null;

export function closeActiveBrowserMenu(): void {
    const m = activeMenu;
    activeMenu = null;
    if (!m) return;
    // 运行时 Menu 实例没有 close()（只有 remove/removeImmediately），
    // 之前调 close() 被 try/catch 静默吞掉，正是右键关不掉菜单的根因。
    const anyMenu = m as any;
    try {
        if (typeof anyMenu.removeImmediately === "function") anyMenu.removeImmediately();
        else if (typeof anyMenu.remove === "function") anyMenu.remove();
        else if (typeof (m as any).close === "function") (m as any).close();
    } catch {}
}

export function trackBrowserMenu(menu: Menu): void {
    closeActiveBrowserMenu();
    activeMenu = menu;
}

// 不用 window 全局标志：插件 reload 时 window 不重建，全局标志会让新模块
// 拿不到事件监听；重复绑定只会多关一次已经关闭的旧菜单，无副作用。
if (typeof document !== "undefined") {
    // 右键点在 webview/宿主任意位置都先关掉本插件上一个菜单
    document.addEventListener("contextmenu", () => closeActiveBrowserMenu(), true);
    // 左键点菜单外也兜底（SiYuan 自己有关闭逻辑，这里只处理本插件登记的菜单）
    document.addEventListener("pointerdown", (e) => {
        const m = activeMenu;
        if (!m) return;
        const target = e.target as Node | null;
        if (target && m.element && !m.element.contains(target)) closeActiveBrowserMenu();
    }, true);
}

/** 扩展（如 SiYuan Clip）经 SW 注册的 contextMenus 项，宿主右键菜单代为展示 */
export interface IExtensionMenuItem {
    /** contextMenus.create 的 id */
    id: string;
    /** 本地化标题（SW 里 chrome.i18n 解析后的） */
    title: string;
    /** 所属扩展的 electronId + path（触发用） */
    electronId: string;
    extPath: string;
}

/**
 * 在 webview 上触发 context-menu 事件时弹出菜单。
 * 思源插件运行在 Electron 渲染进程中，`Menu` 由 siyuan 注入。
 */
export function showWebViewContextMenu(
    webview: IWebviewTag,
    params: IContextMenuParams,
    i18n: Record<string, string>,
    callbacks: {
        openInNewTab?: (url: string) => void;
        saveAs?: (url: string, suggestedName?: string) => void;
        copyImage?: (src: string) => void;
        excerpt?: (mode: "article" | "part") => void;
        /** 标注到思源：有选区→选中文字，无选区→整页（右键菜单入口） */
        annotate?: (hasSelection: boolean) => void;
        /** 点击扩展菜单项（触发 SW 的 onClicked） */
        onExtensionMenuItem?: (item: IExtensionMenuItem) => void;
    },
    /** 扩展注册的菜单项（预热缓存；空则不显示扩展区） */
    extensionItems: IExtensionMenuItem[] = [],
): void {
    const menu = new Menu("sy-browser-ctx-menu");
    if (!menu) return;
    trackBrowserMenu(menu);

    // 后退/前进/刷新
    menu.addItem({
        id: "back",
        iconHTML: iconBack(),
        label: i18n.back,
        click: () => webview.goBack(),
    });
    menu.addItem({
        id: "forward",
        iconHTML: iconForward(),
        label: i18n.forward,
        click: () => webview.goForward(),
    });
    menu.addItem({
        id: "reload",
        iconHTML: iconReload(),
        label: i18n.reload,
        click: () => webview.reload(),
    });
    menu.addSeparator();

    // 链接相关
    if (params.linkURL) {
        menu.addItem({
            id: "openInNewTab",
            iconHTML: iconTab(),
            label: i18n.openInNewTab,
            click: () => callbacks.openInNewTab?.(params.linkURL),
        });
        menu.addItem({
            id: "copyLink",
            iconHTML: iconCopy(),
            label: i18n.copyLink,
            click: () => copyText(params.linkURL),
        });
    }

    // 图片相关
    if (params.mediaType === "image" && params.srcURL) {
        menu.addItem({
            id: "copyImage",
            iconHTML: iconCopy(),
            label: i18n.copyImage,
            click: () => callbacks.copyImage?.(params.srcURL),
        });
        menu.addItem({
            id: "saveImage",
            iconHTML: iconSave(),
            label: i18n.saveAs,
            click: () => callbacks.saveAs?.(params.srcURL),
        });
    }

    // 另存为页面（仅在无链接/图片时）
    if (!params.linkURL && params.mediaType !== "image" && params.pageURL) {
        menu.addItem({
            id: "savePage",
            iconHTML: iconSave(),
            label: i18n.saveAs,
            click: () => callbacks.saveAs?.(params.pageURL),
        });
    }

    if (params.selectionText) {
        menu.addItem({
            id: "copySelection",
            iconHTML: iconCopy(),
            label: i18n.copyLink,
            click: () => copyText(params.selectionText),
        });
    }

    menu.addSeparator();

    // 摘录到思源（与官方剪藏扩展一致：整页走 Readability，选区复制 Markdown 到剪贴板）
    menu.addItem({
        id: "excerptArticle",
        iconHTML: iconExcerpt(),
        label: i18n.excerpt || "摘录到思源",
        click: () => callbacks.excerpt?.("article"),
    });
    // 标注：始终显示；有选区标注选中文字，无选区标注整页
    const hasSelection = !!String(params.selectionText || "").trim();
    menu.addItem({
        id: "annotate",
        iconHTML: iconExcerpt(),
        label: hasSelection
            ? (i18n.annotateSelection || "标注选中文字")
            : (i18n.annotatePageMenu || "标注此页"),
        click: () => callbacks.annotate?.(hasSelection),
    });
    if (hasSelection) {
        menu.addItem({
            id: "excerptPart",
            iconHTML: iconExcerpt(),
            label: i18n.excerptSelection || "摘录选区到剪贴板",
            click: () => callbacks.excerpt?.("part"),
        });
    }

    // 扩展经 SW 注册的 contextMenus 项（如 SiYuan Clip 的「复制到思源/发送」）。
    // 按 create 时声明的 contexts 过滤（manifest 惯例：selection/image → 需选区或图片；
    // page → 总是显示）。缓存来自预热查询；SW 不在（无 CDP/未唤醒）时为空不显示。
    if (extensionItems.length > 0) {
        menu.addSeparator();
        for (const item of extensionItems) {
            menu.addItem({
                id: "ext-" + item.id,
                iconHTML: iconPuzzle(),
                label: item.title,
                click: () => callbacks.onExtensionMenuItem?.(item),
            });
        }
    }

    // 查看源代码
    menu.addItem({
        id: "viewSource",
        iconHTML: iconCode(),
        label: i18n.viewSource,
        click: async () => {
            const url = webview.getURL();
            if (url) {
                callbacks.openInNewTab?.("view-source:" + url);
            }
        },
    });

    // 检查元素
    menu.addItem({
        id: "inspect",
        iconHTML: iconCode(),
        label: i18n.inspect,
        click: () => {
            try {
                webview.openDevTools();
            } catch (e) {
                console.warn("openDevTools failed", e);
            }
        },
    });

    menu.open({
        x: params.x,
        y: params.y,
    });
}

// 内联 SVG 图标
const iconBack = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>`;
const iconForward = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M12 4l-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8z"/></svg>`;
const iconReload = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M17.65 6.35A7.958 7.958 0 0012 4a8 8 0 108 8h-2a6 6 0 11-6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>`;
const iconTab = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 3H5c-1.11 0-2 .89-2 2v14a2 2 0 002 2h14c1.11 0 2-.89 2-2V5a2 2 0 00-2-2zm0 16H5V5h14v14z"/></svg>`;
const iconCopy = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M16 1H4a2 2 0 00-2 2v14h2V3h12V1zm3 4H8a2 2 0 00-2 2v14a2 2 0 002 2h11a2 2 0 002-2V7a2 2 0 00-2-2zm0 16H8V7h11v14z"/></svg>`;
const iconSave = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M17 3H5a2 2 0 00-2 2v14a2 2 0 002 2h14c1.1 0 2-.9 2-2V7l-4-4zm-5 16a3 3 0 110-6 3 3 0 010 6zm3-10H5V5h10v4z"/></svg>`;
const iconCode = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0L19.2 12l-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>`;
const iconExcerpt = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-5 14H7v-2h7v2zm3-4H7v-2h10v2zm0-4H7V7h10v2z"/></svg>`;
const iconPuzzle = () => `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M20.5 11H19V7a2 2 0 0 0-2-2h-4V3.5A2.5 2.5 0 0 0 10.5 1 2.5 2.5 0 0 0 8 3.5V5H4a2 2 0 0 0-2 2v3.8h1.5A2.7 2.7 0 0 1 6.2 13.5 2.7 2.7 0 0 1 3.5 16.2H2V20a2 2 0 0 0 2 2h3.8v-1.5A2.7 2.7 0 0 1 10.5 17.8a2.7 2.7 0 0 1 2.7 2.7V22H17a2 2 0 0 0 2-2v-4h1.5a2.5 2.5 0 0 0 2.5-2.5 2.5 2.5 0 0 0-2.5-2.5z"/></svg>`;
