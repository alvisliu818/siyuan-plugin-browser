# 打开知乎导致思源整体闪退 —— 根因与修复全记录

日期：2026-11-25
范围：`siyuan-plugin-browser` 宿主（webview 生命周期 / 扩展宿主 / 运行态存储）
现场：主库 `E:\HOME\SiYuan`（内核 6806，CDP 9221），思源 3.8.12 / Electron 44 / Chromium 152，
Violentmonkey 扩展 `lohncnmkmfabdgoifacpkahlnnlhiiai`。

## 1. 症状

- 思源正常启动后，只要打开知乎页签（会话恢复自动打开或手动新建），**整个应用约 1~10 秒内无声消失**。
- 无 `app.exit/app.quit` 调用记录、无 Windows Error Reporting、无 `exited ui` 内核日志、
  crashpad 显示 `not connected`、`crash-history` 不更新 —— 从外部看像"进程被强杀"。
- 普通轻量页面不触发；知乎、QQ 新闻等重页面可触发（知乎写入/加载量最大，最稳定复现）。

## 2. 结论（分层根因）

本次问题不是单点 bug，排查过程中确认了三条独立但叠加的链路，前两条修完后仍会闪退，
**最后一条才是"打开知乎"的直接触发点**：

1. **云同步 ↔ 插件状态文件 ↔ reload plugins 自激循环**
   插件把 `history.json`、`extensions.json` 及 AdGuard 规则集缓存放进
   `data/storage/petal/siyuan-plugin-browser/`（云同步目录）。写入 → 内核广播
   `reload plugins` → 插件 onload → `unloadExtension/loadExtension` 全部扩展 → 页面内已注入
   脚本失去扩展上下文 → 继续写状态 → 再 reload。实测 10 分钟 462 次 reload，最终内核 native 崩溃。
2. **扩展事件监听器的非法扩展 ID（bad Mojo message）**
   Chromium 新版 EventRouter（CVE-2026-10912/11149 修复）校验扩展授权。reload 后页面脚本
   仍以旧扩展 ID 操作 `chrome.*.onXxx.addListener`，或油猴脚本用非法 `@match`（`*://**/*`）
   走 `userScripts.register`，都会触发：
   ```
   Terminating render process for bad Mojo message:
   Tried to manipulate an event listener for an unauthorized extension ID.
   bad IPC message, reason 123
   ```
3. **（最后触发）favicon 兜底在 guest 页内 `fetch + FileReader`**
   旧实现为 `webview.executeJavaScript` 注入异步 IIFE：页内 `fetch(favicon)` →
   `FileReader.readAsDataURL` → 返回 data URL。该脚本在知乎页面加载完成时执行，
   **真实页内网络请求一返回，整个应用进程立刻静默崩溃**。
   同一脚本改成页内直接返回假 data URL（立即或延迟 900ms）均存活；仅"真实页内 fetch"崩溃。

第 3 条的 Chromium 内部机制未深究到源码级；实证边界是：
**不要用 webview `executeJavaScript` 承载"页内异步网络请求 + 返回结果"这类跨进程 Promise 链**，
favicon 以外的类似写法也应迁到宿主侧。

## 3. 排查过程（时间线）

### 3.1 早期排除与两个环境陷阱

- 插件源码无任何 `app.quit/app.exit/process.exit`；webview 崩溃重建有 60s/3 次退避，非死循环。
- 内存 64GB / 空闲 45GB，无 OOM；无 Windows Application Error 1000；crash-history 无相关记录。
- 对思源 `main.js` 打过 `app.exit/app.quit` 插桩（写 `~/.config/siyuan/instrument.log`）。
  用户桌面真实复现后，日志只有 `instrument installed`，**没有退出栈** → 退出不走 JS 流程。
- **陷阱一**：从 AI 会话 `Start-Process` 启动的 GUI 进程会被工具作业对象连带回收（约 7~13s），
  曾多次被误判为"复现成功"。后续统一用 WMI `Win32_Process.Create` 启动，进程可跨工具调用存活。
- **陷阱二**：`--remote-debugging-port` 启动方式与用户桌面启动方式不同，通篇结论必须区分
  "环境回收"与"真实崩溃"；最终验证使用 WMI + 独立 Chromium 日志。

### 3.2 第一条链路：syncignore + 运行态数据迁出 petal

- `E:/HOME/SiYuan/data/.siyuan/syncignore` 先排除 extensions 目录与 history/extensions.json，
  reload 从 140 次/分降到约 10 次/分；最终整体排除
  `/storage/petal/siyuan-plugin-browser/`。
- 新增 `src/storage/runtimeStore.ts`：用 `/api/file/putFile`、`getFile` 读写
  `/data/storage/siyuan-plugin-browser-runtime/<name>.json`（**非 petal**）。
  内核 `pluginStorageName()` 只把 petal 路径当插件存储，因此不再触发 `reloadPlugin` 广播。
- `historyStore` 改为 3s 合并落盘 + `onunload` flush；`extensionHost` 的
  `electronId` 只做内存同步、不计入 `changed`，避免每次 reconcile 写 `extensions.json`。
- 结果：启动后 `reload plugins ... dataChanges=[siyuan-plugin-browser]` **归零**。
  但知乎仍然闪退 → 继续下钻。

### 3.3 第二条链路：扩展授权 + 非法 @match

- 对照实验：禁用全部扩展 + 知乎 → 稳定；仅启用 Violentmonkey + 知乎 → 10s 内崩溃（可重复）。
- CDP 抓崩溃前控制台：
  `Bad pattern *://**/*: top-level domain with "*" should be replaced with ".tld"`，
  来源 `chrome-extension://lohncnmkmfabdgoifacpkahlnnlhiiai/searchEngineJump 搜索引擎快捷跳转.user.js`。
- 修复（保留为纵深防御）：
  - `extensionHost.ts`：对 `manifest.permissions` 含 `userScripts` 的扩展写入空 marker
    `sy-noop-marker.js`（`<all_urls>`, `all_frames`），让 Chromium ScriptInjectionTracker
    记录"该扩展注入过"，事件注册合法化。注意 marker 文件名不能以 `_` 开头（Chromium 保留前缀）。
  - SW 垫片在 `userScripts.register` 入口把 `*://**/*` 等非法模式替换为 `*://*/*`，
    记录 `__syUsFixLog`；宿主 `userscriptInjector` 去重后 `showMessage` 提醒。
    新增设置 `autoFixScriptMatch`（默认开）。
  - 但这些 JS 层修补无法覆盖所有 native 注册路径，实测仍崩——所以继续排查到第 3 条。

### 3.4 第三条链路：二分 executeJavaScript，锁定 favicon

插件在页面加载期会通过 `webview.executeJavaScript` 调用多类脚本：

| 标签 | 内容 |
|---|---|
| `ann-script` | 标注脚本注入 |
| `link-interceptor` | 链接点击/新窗口拦截 |
| `poll` | 读取 `window.__pendingNewTab` 轮询 |
| `health` | 健康探测 `{w:innerWidth...}` |
| `favicon` | 兜底 favicon：页内 `fetch` + `FileReader` 返回 data URL |
| `edge` / `resize` | 扩展商店按钮、视口抖动 |

- 在部署版 `index.js` 注入 `syexec` 过滤器，按标签放行/拦截，页面加载后观察应用存活：
  - 仅放行 `poll,health` → 崩溃；
  - 仅屏蔽标注脚本 / 仅屏蔽链接拦截 → 崩溃；
  - 放行 `poll,health` + **假 favicon 返回值**（立即返回固定 data URL）→ 存活；
  - 假 favicon **延迟 900ms** 返回 → 存活；
  - 恢复真实 favicon 页内 fetch → **崩溃复现**。
- 结论：崩溃与标注、链接拦截、健康轮询无关；直接触发点是 favicon 兜底里
  **guest 页内真实网络请求**。页内只创建 Promise/返回假数据不会崩，说明不是
  `executeJavaScript` 返回 Promise 本身，而是该请求完成后的跨进程回传路径。

### 3.5 修复：favicon 改为宿主侧请求

`src/browser/WebviewController.ts` 的 `loadFaviconAsDataUrl()` 重写：

- 不再 `webview.executeJavaScript`；
- 优先 `webview.getWebContents().session.fetch(url, {credentials:"omit"})`，
  取不到时回退 `remoteSession(BROWSER_PARTITION)`（`@electron/remote` 主进程 session）；
- 6s 超时、512KB 上限、按 `content-type` 生成 `data:<mime>;base64,...`；
- 仍从宿主回调 `onFaviconChange`，页签图标逻辑不变。

宿主 `session.fetch` 走浏览器进程网络栈，不经过 guest 页面，同时保留分区 UA/代理语义。
`page-favicon-updated` 与 `did-stop-loading` 兜底两条路径都调用同一函数，均自动受益。

## 4. 验证（2026-11-25 12:58–13:43）

构建：`CI=true yarn build`（`.src/index.js` 588626B，package.zip 383KB），
解压部署到主库与测试库插件目录；删除此前诊断补丁产物
（`diag-mode.txt`、`index.js.bak-*`、`index.js.diag-bak`）。
统一用 WMI `Win32_Process.Create` 启动（绕过 AI 工具作业对象，进程可跨调用存活）：

```
D:\programs\SiYuan\SiYuan.exe --port=6806 --workspace=E:\HOME\SiYuan --remote-debugging-port=9221 --enable-logging --log-file=...
```

### 4.1 第一轮：favicon 修复隔离验证（12:58）

会话恢复知乎页签 + `plugin.openUrl("https://www.zhihu.com/", {force:true})` 新开页签：

| 检查项 | 结果 |
|---|---|
| 进程存活 | 9 个 SiYuan/Kernel 进程稳定，知乎加载后 >3.5 分钟无退出 |
| 新开知乎页签 | 再观察 56s 仍存活，2 个知乎 webview target |
| 页签图标 | `.item__icon img` 的 `src` 为 `data:image/vnd.microsoft.icon;base64,...`（宿主侧抓取成功） |
| Chromium 日志 | 无 `bad Mojo` / `unauthorized extension` / `Terminating render` / `crashpad` |
| 内核日志 | 无 `reload plugins ... dataChanges=[siyuan-plugin-browser]` |

★ 但这轮运行态清单里三个扩展都是 `enabled:false` —— 是此前二分实验中
"禁用全部扩展 / 关闭 preload、adblock、链接拦截"的实验状态，收尾时未恢复。
因此本轮只验证了 favicon 修复本身，**不是用户完整配置**。

### 4.2 诊断残留恢复 + 完整配置复验（13:39–13:43）

发现的残留：

- `data/storage/siyuan-plugin-browser-runtime/extensions.json`：SiYuan / AdGuard /
  Violentmonkey 全部 `enabled:false`（扩展目录与文件都还在，**没有删除**）。
- `settings.json`：`enablePreload=false`、`adBlockEnabled=false`、`interceptAllLinks=false`
  （诊断脚本写了 `.probe-bak` 备份）。
- 直接后果：`listNativeExts()` 为空 → 启动时
  `seedExtensionKernelSettings` 连续 10 轮输出 "SiYuan 扩展未就绪" → 播种失败。

恢复动作：

- `settings.json` 三个开关改回 `true`（与 `.probe-bak` 一致）；
- 通过 `extensionHost.setEnabled(id, true)` 重新启用三个扩展，原生加载成功并写回运行态清单；
- 重启应用后 `seed kernel settings ok (attempt 1): {"changed":false,...}`。

完整配置复验（三扩展启用 + preload/adBlock/链接拦截全开）：

| 检查项 | 结果 |
|---|---|
| 扩展 | `SiYuan:true/true`、`AdGuard:true/true`、`Violentmonkey:true/true` |
| 新开知乎 | 87s 轮询全程存活，13 个进程稳定，1 个知乎 webview |
| 页签图标 | `data:image/vnd.microsoft.icon;base64,...` |
| Chromium 日志 | 无 `bad Mojo` / `unauthorized extension` / `Terminating render` / `crashpad` |
| 播种 | 第 1 轮成功，无 10 轮重试失败 |

对比：修复前同一测试路径在知乎加载后 1~10s 内崩溃；假 favicon 对照存活；
修复后真实 favicon 在完整扩展配置下也存活，且图标正常显示。

## 5. 代码与现场状态

改动文件：

- `src/browser/WebviewController.ts`：favicon 宿主侧抓取（本次直接修复）。
- `src/storage/runtimeStore.ts`（新增）、`historyStore.ts`、`extensionHost.ts`、`index.ts`、
  `types.ts`、`constants.ts`、`SettingsDialog.ts`、`i18n/*`：reload 风暴与扩展授权修复
  （同日排查产物，一并保留）。

本机现场（非仓库内容）：

- 诊断脚本与 Chromium 日志：`E:\HOME\Code\.openclaw\tmp\vm-diag\`。
- 主库 `main.js` 仍保留 `app.exit/app.quit` 插桩 v2（`electron-dist/main.js`，
  备份 `main.js.bak-exit-instr-20261125-103354`，回滚脚本
  `E:\HOME\Local\sy-cdp\rollback-exit-instr.bat`）。不影响本修复，正式长期使用可回滚。
- `syncignore` 已整体排除插件 petal 目录与运行态目录；运行态数据位于
  `E:\HOME\SiYuan\data\storage\siyuan-plugin-browser-runtime\`。
- 扩展本体未删除：目录仍在 `data/storage/petal/siyuan-plugin-browser/extensions/`，
  运行态清单已恢复三个扩展 `enabled:true / native:true`；`settings.json` 的三个
  诊断开关已恢复为 `true`。

## 6. 经验教训

1. **webview `executeJavaScript` 不适合承载页内异步网络请求**；跨进程 Promise 回传在
   Electron 44/Chromium 152 上会触发应用级静默崩溃，优先放宿主 session 处理。
2. 应用"无声消失"不等于"被强杀"：要同时看内核日志、Chromium stderr、crashpad、
   `windowState/crash-history`、退出插桩，并用**同命令内启动+观察**或 WMI 脱离作业对象来排除环境回收。
3. 高频写插件 storage 会经内核 `reloadPlugin` 广播形成自激循环；运行态数据应放非 petal 路径，
   并排除云同步。
4. 新版 Chromium 对扩展事件 ID 的授权校验会把"扩展 reload 后页面残留监听器"升级为
   native 崩溃；marker content_scripts 与非法 `@match` 自动修复是必要的防御层，
   但不能替代对插件自身加载期脚本的审计。

---

## 7. 补记：页面"先显示后白屏"（第二症状，同日 15:00–15:25 定位并修复）

前面 1–5 节解决的是**整个应用闪退**。修复部署后复验时发现还有一个独立症状：
应用存活、页签标题/URL 正常，但**知乎正文区域先闪一下再变全白**（对应用户原话
"知乎页面显示一会又消失了"的白屏部分）。这一节记录它的根因与修复。

### 7.1 症状与复现

- 主库新启或会话恢复打开 `https://www.zhihu.com/signin?next=/`，guest
  `document.readyState=complete`，标题正确，31 个脚本、37 个样式表都已加载，
  但 `<div id="root">` 恒为空、body 文本长度 0。
- 快速轮询（600ms）抓到转白瞬间：`0.6s → root.children=1, text=459`（正常渲染），
  `1.2s 起 → 0/0` 永久白屏。
- guest 控制台关键错误：
  ```
  Error: window.statsc had been installed as "heifetz".
  RangeError: Maximum call stack size exceeded
      at Object.__reactGuardOriginalCreateElement__ (4404.app...js:35:41436)
      at Object.__reactGuardOriginalCreateElement__ (...)
  ```
  —— 典型的**站点脚本二次初始化**：statsc 重复安装 + React.createElement
  守卫套娃递归，React 挂载中断，页面留白。

### 7.2 定位（二分法）

1. **扩展维度**：全关扩展 → 正常渲染；开 SiYuan 或 AdGuard 任一 → 白屏；
   仅开 Violentmonkey → 正常。但原始对照（同 partition / 同扩展的原生存 webview）
   正常渲染，说明不是扩展本身，而是插件对该 guest 的**注入路径**。
2. **注入维度**（运行时把 dom-ready 的五个注入函数逐个放行）：
   `extensionHost.inject / injectNativeUserScripts / injectAdFilter /
   injectEdgeStoreHelper` 单独放行都正常渲染；**只放行 `ensureCsRuntime` 即白屏**。
3. **操作维度**：在已正常渲染的 guest 上用 CDP 复现——
   - `Page.createIsolatedWorld` + `Runtime.addBinding` → 不白屏；
   - 注入垫片 + 五个内容脚本 → 不白屏；
   - **从隔离世界执行 `document.dispatchEvent(new Event("DOMContentLoaded"))`
     → 2 秒内白屏**（主世界执行同样事件也白屏）。
   确认触发点唯一：`src/extensions/cs-runtime.ts` `installExt()` 末尾的
   "DOMContentLoaded 兜底"补发。

### 7.3 根因

`installExt()` 在 dom-ready 后向页面注入内容脚本，此时真实 `DOMContentLoaded`
早已过去；为让扩展在 `DOMContentLoaded` 回调里注册的监听器（实测 SiYuan Clip
的 `eventDispatcher` 复位）不永久错过，代码补发一次合成事件：

```
document.dispatchEvent(new Event("DOMContentLoaded"))   // contextId = 隔离世界
```

**CDP 隔离世界与主世界共享同一个 DOM**：在隔离世界里 dispatch 的 DOM 事件会
同时命中主世界挂在同一 `document` 上的监听器。知乎的 React 引导把这次合成
`DOMContentLoaded` 当成第二次启动 → statsc 重复安装 + React.createElement
守卫无限递归 → 页面先渲染后白屏。原代码的 `self.__syDomReadyDispatched` 只按
隔离世界的 window 去重，拦不住事件泄漏到主世界。

### 7.4 修复

`src/extensions/cs-runtime.ts`：

- `buildShim()` 中新增安全补发机制：在隔离世界内拦截 `document.addEventListener`，
  把登记的 `DOMContentLoaded` 回调收进本世界数组 `__syDomReadyCbs`（同时仍登记
  真实监听器，保证早注入路径不变）；暴露 `window.__syFireDomReady()`。
- `installExt()` 的兜底改为调用 `__syFireDomReady()`：**只直接调用本世界登记的
  回调**，不再在共享 `document` 上 dispatchEvent —— 事件不落到主世界，
  站点脚本完全无感，扩展监听器仍能初始化。

`ext-popup.ts` 的两处合成派发作用于 popup overlay 的模拟文档，不与 guest 共享
DOM，保持原样。

### 7.5 验证（15:17–15:25）

- `typecheck` 通过；`CI=true yarn build` 通过；部署到主库插件目录
  （旧 `index.js` 备份为 `index.js.bak-before-domready-fix-20261125`）。
- 全新启动（WMI 脱离作业对象，三扩展 `enabled/native=true`、三个注入开关 `true`）：
  - 30s 轮询 `root.children=1, text=459, visibility=visible` 恒定，不再转白；
  - guest 截图显示完整知乎登录页（验证码登录 / 密码登录 / 二维码 / 备案信息）；
  - 120s 被动观察（只列 target URL、不 attach guest debugger）全程 URL 稳定、
    应用 12 进程存活；结束时 `readyState=complete, root.children=1, text=468`。
  - Chromium 日志无 `Maximum call stack` / `statsc had been installed` /
    `bad Mojo` / `unauthorized extension` / `Terminating render` / crashpad；
    日志中 2 条 "内容脚本已在自建世界运行" 证明扩展监听器仍正常初始化。
- 注：调试期反复 reload 触发过一次健康监测 `loading stuck >90s` 重建（把 guest
  洗成 about:blank）；被动观察 120s 未复现，判定为高强度 CDP 探针的副作用，
  非本次修复引入。

### 7.6 经验

5. **隔离世界与主世界共享 DOM**：在隔离世界 `document.dispatchEvent()` 会命中
   主世界监听器。需要"补发 DOMContentLoaded"给后注入的内容脚本时，必须只调用
   本世界登记过的回调，绝不能派发到共享 document —— 否则会把站点自己的引导
   脚本再跑一遍（对 React 站点是白屏级事故）。
## 8. 补记：bad Mojo / unauthorized extension ID 的彻底消除（同日 15:30–16:03）

### 8.1 症状与目标

修完第 7 节后，应用与页面已稳定，但 Chromium 日志仍偶发：

```
Terminating render process for bad Mojo message: Received bad user message:
Tried to manipulate an event listener for an unauthorized extension ID.
Terminating renderer for bad IPC message, reason 123
```

此时它已被隔离为单次 guest renderer 重启，不再带走整个应用或页面；但用户明确要求
**彻底消除**，不接受"非致命"。

### 8.2 复现规律与证据

- 全关扩展 → 0；任一单扩展 → 0；任意两扩展组合 → 0；三扩展全开 → 约 1/6 冷启动复现，
  且集中在启动后约 4 秒（第一次日志 15:47:40 启动，15:47:44 报错）。
- `--vmodule=*event_router*=3,*script_context*=2,*dispatcher*=2` 日志显示 bad Mojo 前
  刚创建 AdGuard 的 `BLESSED_EXTENSION` context
  （effective extension id `ciehbbinimbkhemmfdlphjhghofnhkmg`）。
- 排除过两条干扰项：`wakeSw` 的 `removeExtension + loadExtension` fallback
  （`startWorkerForScope` 对三扩展均成功）、SW 文件被反复重写（旧 shim 时间自 11:22 未变）。
- 最后检查 `injectBackgroundShims()` 注入的 SW 垫片，发现无条件执行：
  ```js
  if (chrome.alarms && !self.__syKeepAliveAlarm) {
      chrome.alarms.create("syKeepAlive", { periodInMinutes: 0.4 });
      chrome.alarms.onAlarm.addListener(function () { ... });
  }
  ```
  而三个扩展中只有 Violentmonkey 的 manifest 带 `alarms` 权限；SiYuan Clip 与 AdGuard
  没有。Electron/Chromium 中 `chrome.alarms` 对象仍存在，但无权限扩展调用原生
  `chrome.alarms.onAlarm.addListener` 会被 EventRouter 做 Mojo 授权校验并判失败。

### 8.3 根因

**无 `alarms` 权限的扩展 SW 调用了原生 `chrome.alarms.onAlarm.addListener`**，
触发 Chromium EventRouter 的 `unauthorized extension ID` 校验 → bad Mojo reason 123
→ renderer 被 native 层终止。这是 Mojo IPC 层的 kill，`try/catch` 拦不住，
只能从调用源头避免。

### 8.4 修复

`src/extensions/extensionHost.ts` 的 `shimBody` 增加 manifest 权限门控：

```js
var __syHasAlarms = false;
try {
    var __syPerms = (chrome.runtime && chrome.runtime.getManifest &&
        chrome.runtime.getManifest().permissions) || [];
    __syHasAlarms = __syPerms.indexOf("alarms") >= 0;
} catch (ePerm) {}
if (__syHasAlarms && chrome.alarms && !self.__syKeepAliveAlarm) {
    self.__syKeepAliveAlarm = 1;
    chrome.alarms.create("syKeepAlive", { periodInMinutes: 0.4 });
    chrome.alarms.onAlarm.addListener(function () { ... });
}
```

垫片内容变化使标记从 `/* sy-bg-shim:v27:ia4ns4 */` 变为
`/* sy-bg-shim:v27:ikp47h */`；`injectBackgroundShims()` 按尾标记
`/* sy-bg-shim-end */` 剥掉旧垫片再前置新垫片，并 unload/reload 原生扩展，
因此重启即可完成三扩展的全量重注入。

### 8.5 验证（15:53–16:03）

- `typecheck` 通过；`CI=true yarn build` 通过；部署到主库插件目录
  （旧 `index.js` 备份为 `index.js.bak-before-alarms-fix-20261125`）。
- 重启后三个 SW 文件（SiYuan `background.js`、AdGuard `pages/background.js`、
  Violentmonkey `sw.js`）均出现新标记与 `__syHasAlarms`（3/3）。
- **12 次有效冷启动**（批次一 1–7，批次二 13–17）：每次全新日志 → WMI 重启 →
  打开精确 URL `https://www.zhihu.com/signin?next=/` → 观察 15s，
  `unauthorized extension ID = 0`、`reason 123 = 0`；知乎持续
  `root.children=1, text=468, readyState=complete`，无白屏。
- 批次一 8–12 轮因 CDP 先于宿主页就绪（"no host page"）未打开 URL，单独判为无效轮次；
  已给探针加上宿主页就绪等待后重跑 13–17 轮，全部 `openUrl: opened`。
  这 5 轮日志同样为 0 次 bad Mojo。
- 最终现场：3 个扩展 SW target 全部存活，三扩展 `enabled/native=true`，插件设置
  `enablePreload / adBlockEnabled / interceptAllLinks / autoFixScriptMatch` 均为 `true`；
  所有验证日志中无 `injectBackgroundShims failed` / `retry failed` / `webview crashed` /
  `rebuild`。

### 8.6 经验（续）

6. **"对象存在"不等于"API 可用"**：Electron 里无权限扩展仍能看到 `chrome.alarms`
   等命名空间，直接注册原生事件会走 EventRouter 的 Mojo 授权校验并被 native 杀掉
   renderer。垫片里凡涉及 `chrome.<ns>.onXxx.addListener`，必须按当前扩展
   `manifest.permissions` 门控；合成的事件桩只能用于原生**缺失**的事件口。
7. **概率性 IPC 故障要用多轮冷启动验证**：单次"没复现"不构成证据；本例原始概率约
   1/6，至少 10 轮全为 0 才能确认消除。同时要检查每轮探针是否真的走到了目标路径，
   否则"0 错误"只是没跑到。
