import type { HistoryEntry } from "../types";
import { STORAGE_KEYS } from "../constants";
import { HISTORY_HARD_LIMIT } from "../constants";
import { loadRuntimeJson, saveRuntimeJson } from "./runtimeStore";

export class HistoryStore {
    private plugin: any;
    private items: HistoryEntry[] = [];
    private limit = 5000;
    private enabled = true;
    private listeners: Array<() => void> = [];
    /**
     * 落盘节流（2026-11-25）：history.json 在云同步目录下，每次 record 立即
     * saveData 会让同步反复检测到变化 → reload plugins → loadExtension 重载
     * → 内核 native 崩溃。改为内存即时更新 + 磁盘延迟合并写，且 unload 时补写。
     */
    private saveTimer: any = null;
    private dirty = false;
    private static readonly SAVE_DELAY_MS = 3000;

    constructor(plugin: any) {
        this.plugin = plugin;
    }

    /** 节流落盘：合并 SAVE_DELAY_MS 内的多次写入为一次。显式清库等操作走 saveNow。 */
    private scheduleSave(): void {
        this.dirty = true;
        if (this.saveTimer) return;
        this.saveTimer = setTimeout(() => { void this.flush(); }, HistoryStore.SAVE_DELAY_MS);
    }

    /** 立即把待写数据落盘（onunload / 显式操作用） */
    async flush(): Promise<void> {
        if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
        if (!this.dirty) return;
        this.dirty = false;
        try {
            await saveRuntimeJson("history", JSON.stringify(this.items));
        } catch (e) {
            console.warn("[browser-plugin] history flush failed:", e);
        }
    }

    async load(): Promise<void> {
        try {
            // 优先读运行态路径（非 petal，不触发内核 reloadPlugin 广播）
            let text = await loadRuntimeJson("history");
            if (!text) {
                // 迁移：从旧插件 storage（storage/petal/<plugin>/history.json）搬一次
                const old = await this.plugin.loadData(STORAGE_KEYS.history);
                if (old) {
                    text = typeof old === "string" ? old : JSON.stringify(old);
                    try {
                        await saveRuntimeJson("history", text);
                        console.log("[browser-plugin] history migrated to runtime path (non-petal)");
                    } catch (e) {
                        console.warn("[browser-plugin] history migrate write failed:", e);
                    }
                }
            }
            this.items = text ? JSON.parse(text) : [];
        } catch {
            this.items = [];
        }
        // Dock 面板在布局构建期就已 init 并订阅，数据此时才到达，必须通知刷新
        this.notify();
    }

    async save(): Promise<void> {
        // 显式保存先撤销待执行的节流写，避免随后又写一次
        if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
        this.dirty = false;
        await saveRuntimeJson("history", JSON.stringify(this.items));
        this.notify();
    }

    setLimit(limit: number): void {
        this.limit = Math.min(Math.max(0, limit), HISTORY_HARD_LIMIT);
    }

    setEnabled(enabled: boolean): void {
        this.enabled = enabled;
    }

    list(): HistoryEntry[] {
        return [...this.items];
    }

    /** 记录一次访问。同一 URL 在最近 10 分钟内只记一次，更新 visitTime */
    async record(entry: Omit<HistoryEntry, "visitTime"> & { visitTime?: number }): Promise<void> {
        if (!this.enabled) return;
        const now = entry.visitTime ?? Date.now();
        const recent = this.items.find((h) => h.url === entry.url && now - h.visitTime < 10 * 60 * 1000);
        if (recent) {
            recent.visitTime = now;
            recent.title = entry.title || recent.title;
            recent.favicon = entry.favicon || recent.favicon;
        } else {
            this.items.unshift({ url: entry.url, title: entry.title, favicon: entry.favicon, visitTime: now });
        }
        // 应用上限
        if (this.items.length > this.limit) {
            this.items = this.items.slice(0, this.limit);
        }
        // 节流落盘（内存已更新，Dock 立即刷新）；避免同步风暴下的 reload 死循环
        this.scheduleSave();
        this.notify();
    }

    async remove(url: string): Promise<void> {
        this.items = this.items.filter((h) => h.url !== url);
        await this.save();
    }

    async clearAll(): Promise<void> {
        this.items = [];
        await this.save();
    }

    /** 清空指定日期内的记录 */
    async clearByDate(date: Date): Promise<void> {
        const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
        const end = start + 24 * 60 * 60 * 1000;
        this.items = this.items.filter((h) => h.visitTime < start || h.visitTime >= end);
        await this.save();
    }

    /** 搜索 */
    search(keyword: string): HistoryEntry[] {
        if (!keyword.trim()) return this.list();
        const k = keyword.toLowerCase();
        return this.items.filter(
            (h) => h.url.toLowerCase().includes(k) || (h.title || "").toLowerCase().includes(k)
        );
    }

    /** 按日期分组（今天/昨天/7 天内/更早） */
    groupByDate(): { label: string; entries: HistoryEntry[] }[] {
        const now = new Date();
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const yesterdayStart = todayStart - 24 * 60 * 60 * 1000;
        const sevenDaysAgo = todayStart - 7 * 24 * 60 * 60 * 1000;

        const groups: Record<string, HistoryEntry[]> = {
            today: [],
            yesterday: [],
            last7: [],
            earlier: [],
        };
        for (const h of this.items) {
            if (h.visitTime >= todayStart) groups.today.push(h);
            else if (h.visitTime >= yesterdayStart) groups.yesterday.push(h);
            else if (h.visitTime >= sevenDaysAgo) groups.last7.push(h);
            else groups.earlier.push(h);
        }
        return [
            { label: "today", entries: groups.today },
            { label: "yesterday", entries: groups.yesterday },
            { label: "last7Days", entries: groups.last7 },
            { label: "earlier", entries: groups.earlier },
        ].filter((g) => g.entries.length > 0);
    }

    onChange(fn: () => void): () => void {
        this.listeners.push(fn);
        return () => {
            this.listeners = this.listeners.filter((l) => l !== fn);
        };
    }

    private notify(): void {
        this.listeners.forEach((l) => l());
    }
}
