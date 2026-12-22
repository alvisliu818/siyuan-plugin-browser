import { BROWSER_PARTITION } from "../constants";

/**
 * 通过 @electron/remote 获取主进程 session 对象。
 *
 * 思源在 main 进程调用了 require("@electron/remote/main").initialize()，
 * 渲染进程（nodeIntegration + contextIsolation 关闭）可以直接 require("@electron/remote")
 * 拿到主进程的 session —— webRequest / loadExtension 等 API 只有主进程能调用。
 * 拿不到（非 Electron、remote 被禁用）时返回 null，调用方自行降级。
 */
export function remoteSession(partition: string = BROWSER_PARTITION): any | null {
    try {
        const req = (window as any).require;
        const remote = req?.("@electron/remote");
        if (!remote?.session?.fromPartition) return null;
        return remote.session.fromPartition(partition);
    } catch {
        return null;
    }
}

/**
 * 通过 @electron/remote 把 <webview> 映射到主进程侧 webContents。
 * 用于需要主进程专属能力（如 executeJavaScriptInIsolatedWorld）的场景；失败返回 null。
 */
export function remoteWebContents(webview: any): any | null {
    try {
        const remote = (window as any).require?.("@electron/remote");
        const wid = webview?.getWebContentsId?.();
        if (!remote?.webContents?.fromId || wid == null) return null;
        const wc = remote.webContents.fromId(wid);
        return wc && !wc.isDestroyed?.() ? wc : null;
    } catch {
        return null;
    }
}

/** 取 Electron userData 路径（扩展 storage / IndexedDB 所在分区的父目录） */
export function electronUserData(): string | null {
    try {
        const remote = (window as any).require?.("@electron/remote");
        return remote?.app?.getPath?.("userData") || null;
    } catch {
        return null;
    }
}

/**
 * 打开系统原生文件夹选择器（Windows 资源管理器 / macOS Finder）。
 *
 * 思源渲染进程开启 nodeIntegration 且 contextIsolation 关闭，`@electron/remote`
 * 可用（同文件里 remoteSession 已依赖这一点）。remote 不可用或对话框报错时抛错，
 * 交由调用方提示用户手动输入路径；用户取消返回 null。
 */
export async function pickFolder(options: { title?: string; defaultPath?: string } = {}): Promise<string | null> {
    let remote: any = null;
    try {
        remote = (window as any).require?.("@electron/remote");
    } catch {}
    if (!remote?.dialog?.showOpenDialog) {
        throw new Error("@electron/remote dialog unavailable");
    }
    const opts: any = {
        title: options.title || "选择文件夹",
        properties: ["openDirectory", "createDirectory"],
    };
    if (options.defaultPath) opts.defaultPath = options.defaultPath;
    const win = remote.BrowserWindow?.getFocusedWindow?.();
    let result: any;
    try {
        result = win
            ? await remote.dialog.showOpenDialog(win, opts)
            : await remote.dialog.showOpenDialog(opts);
    } catch (e: any) {
        throw new Error(String(e?.message || e));
    }
    if (result?.canceled || !result?.filePaths?.length) return null;
    return result.filePaths[0];
}
