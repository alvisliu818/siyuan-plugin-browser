/**
 * 运行态数据存储（非插件 storage 路径）。
 *
 * ★ 为什么不用 plugin.saveData（2026-11-25 根因修复）：
 *   思源内核 `pluginStorageName()`(kernel/model/push_reload.go:117) 只把
 *   `/data/storage/petal/<插件名>/...` 认作"插件存储"。任何对该路径的写入，
 *   经 `/api/file/putFile` 会调用 `PushPluginStorageDataChanged(absPath, app)`；
 *   若 app 未命中排除（或写入来自 kernel 侧/其它 app 上下文），内核就向所有前端
 *   广播 `reloadPlugin` → 前端 reload 插件 → onload → unloadExtension/loadExtension
 *   全部 Chromium 扩展 → 页面里已注入的脚本失去扩展上下文 →
 *   以扩展 ID 操作事件监听器 → Chromium 新版 EventRouter 授权校验失败
 *   （CVE-2026-10912 修复）→ bad Mojo message "unauthorized extension ID" →
 *   杀渲染进程 → 内核/UI 连锁退出（思源闪退，且无 app.exit/WER 痕迹）。
 *   history 等运行态写入极频繁（导航即写），是 reload 风暴的持续源。
 *
 *   因此把高频运行态改写到 `/data/storage/siyuan-plugin-browser-runtime/`：
 *   位于 data 下（便于备份/管理），但不在 petal 下 → 内核不认作插件存储 →
 *   不广播 reloadPlugin，从根上切断"自己写自己 → 自己被重载"的自激循环。
 *
 * 注意：该目录需在 `.siyuan/syncignore` 中排除云同步（否则同步差异仍会触发
 *       repository.go 的 petal 检测/或产生同步风暴）。
 */

const RUNTIME_NS = "siyuan-plugin-browser-runtime";
const RUNTIME_BASE = `/data/storage/${RUNTIME_NS}`;

function runtimePath(name: string): string {
    return `${RUNTIME_BASE}/${name}.json`;
}

/** 写入运行态 JSON。失败抛错（调用方决定是否降级）。 */
export async function saveRuntimeJson(name: string, text: string): Promise<void> {
    const fileName = `${name}.json`;
    const fd = new FormData();
    fd.append("path", runtimePath(name));
    fd.append("isDir", "false");
    fd.append("modTime", String(Math.floor(Date.now() / 1000)));
    fd.append("file", new File([new Blob([text], { type: "application/json" })], fileName));
    const resp = await fetch("/api/file/putFile", { method: "POST", body: fd });
    let envelope: any = null;
    try {
        envelope = await resp.json();
    } catch {
        // 非 JSON：按 HTTP 状态判定
        if (resp.ok) return;
        throw new Error(`putFile ${resp.status} for ${name}`);
    }
    if (!envelope || envelope.code !== 0) {
        throw new Error(`putFile failed [${name}]: ${envelope?.msg || resp.status}`);
    }
}

/**
 * 读取运行态 JSON。不存在返回 null。
 * `/api/file/getFile` 成功时直接返回文件正文；文件缺失时返回 `{"code":404,...}`，
 * 需按此区分（正文本身是 JSON 数组/对象，不会以 `{"code"` 开头）。
 */
export async function loadRuntimeJson(name: string): Promise<string | null> {
    const resp = await fetch("/api/file/getFile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: runtimePath(name) }),
    });
    if (!resp.ok) return null;
    const text = await resp.text();
    if (!text) return null;
    const trimmed = text.trim();
    if (trimmed.startsWith('{"code"') || trimmed.startsWith('{"code":')) {
        try {
            const j = JSON.parse(trimmed);
            if (typeof j?.code === "number" && j.code !== 0) return null;
        } catch {
            /* 正文恰好以 {"code" 开头但非信封，按内容处理 */
        }
    }
    return text;
}

/** 删除运行态文件（不存在静默成功）。 */
export async function removeRuntimeJson(name: string): Promise<void> {
    try {
        await fetch("/api/file/removeFile", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: runtimePath(name) }),
        });
    } catch {
        /* 删除失败不致命 */
    }
}
