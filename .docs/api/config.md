# 后端 API — 配置管理

源文件：`src-tauri/src/config.rs`

## 存储结构

**当前格式（v1）**：所有配置（颜色预设 + 应用设置）统一存储在单个文件，便于整体导入导出和云端同步。

```
%APPDATA%\filter-manage\
  app.json    ← 唯一配置文件
```

`app.json` 结构：

```json
{
  "version": 1,
  "default_preset": "__default__",
  "presets": [
    { "name": "游戏模式", "icon": "sports_esports", "brightness": 10, "contrast": 5, "gamma": 1.2, "digital_vibrance": 80, "icc_profile": null }
  ],
  "settings": {
    "close_to_tray": true,
    "close_prompted": false,
    "autostart": false,
    "tray_presets": [],
    "shortcuts": [{ "shortcut": "Ctrl+Shift+1", "config_name": "游戏模式" }],
    "shortcut_notification": true
  }
}
```

**云端同步说明（2026-12-02 更新）**：使用独立的账号同步 manifest（仅包含用户方案、ICC 内容清单及可选规则/快捷键），不直接上传整份 `app.json`。`AppSettings` 新增本地专属偏好 `cloud_auto_sync`（默认 `false`）和 `cloud_sync_automation`（默认 `true`），均由 `cloud_sync_set_auto_config` 维护，且 `save_app_settings` 整包保存时自动保留原值不被覆盖。所有方案/规则/快捷键写入完成后触发 `cloud_sync::notify_local_change()` 驱动 8 秒防抖自动同步。见 [cloud-sync.md](./cloud-sync.md)。

原生 `add/update/delete_process_rule`、监听开关与快捷键绑定/解绑的设置读改写统一在 `update_app_settings` 事务内完成，避免先读旧设置、等待恢复完成后再覆盖新规则。云恢复不主动重订监听或注册快捷键；可选自动化在下次软件启动时生效。

**旧格式迁移**：启动时自动兼容三代旧格式（散文件 `*.json`、`profiles.json`、`__settings__.json`），迁移后删除旧文件，幂等。

**更新于**：2026-06-02 — 合并 profiles.json + __settings__.json 为单文件 app.json

## 数据类型

```ts
interface ColorConfig {
  name: string
  icon?: string | null
  brightness: number
  contrast: number
  gamma: number
  digital_vibrance: number
  rgb_r?: number   // -100 ~ 100，默认 0；旧方案缺字段按 0
  rgb_g?: number
  rgb_b?: number
  resolution?: string | null  // "宽x高@Hz"（如 "1024x768@60"，@Hz 可缺省）；null/缺省 = 不指定目标模式；若有本应用还原点则恢复原显示模式，否则不变
  icc_profile: string | null
}
```

**更新于**：2026-11-07 — 分享导入预检文案与 null 契约对齐：宽高不支持/字段无效时落库为 `resolution: null`，表示不携带目标分辨率；应用时若有本应用保存的还原点，会恢复原显示模式及刷新率，不能承诺始终保持导入时的当前模式。导入前预览与保存前复检均提示此边界；摘要为空显示「未携带分辨率」。刷新率降级与枚举失败兜底策略不变，无新字段/命令。

**更新于**：2026-11-06 — 方案分辨率兼容与保存范围（计划 `.docs/plans/2026-11-06-preset-resolution-compatibility.md`）：

- **应用路径**：方案应用（前端加载 / 托盘 / 快捷键 / 进程监听）改经 `icc::apply_preset_resolution_state`（命令 `apply_preset_resolution`，见 [icc.md](./icc.md)）。目标模式在当前显示器不支持时返回 `skipped_unsupported`（保留当前分辨率、继续配色），不再整单报错；手动分辨率卡片仍走严格入口 `apply_config_resolution` / `set_display_mode`。
- **还原点事务**：首次真正切换成功后才记录还原点；切换失败不污染既有还原点；`resolution: null` 恢复失败时保留还原点以便重试。
- **前端保存范围**：分辨率卡片新增「将分辨率和刷新率保存到方案」开关（`includeResolution`）。新建方案默认关闭（`resolution: null`）；加载含 `resolution` 的方案自动开启；关闭时不指定目标模式、必要时恢复本应用此前改过的分辨率。`buildColorFields` 按 `includeResolution ? currentResolution : null` 写入，只有用户保存/更新时落盘；`includeResolution` 参与 baseline 脏判断。远程开关隐藏该控件时：更新已有方案保留原 `resolution`，新建方案不携带。

**更新于**：2026-10-11 — `ColorConfig` 新增 `resolution`（`#[serde(default)]`，旧方案为 null 不指定目标模式；应用方案时经 `icc::apply_resolution_state` 切换/还原分辨率，托盘/快捷键/进程监听/前端加载共用；2026-11-06 起该函数由 `apply_preset_resolution_state` 替代）

**更新于**：2026-07-24 — `ColorConfig` 新增 `rgb_r` / `rgb_g` / `rgb_b`（`#[serde(default)]`，旧方案自动为 0）

**更新于**：2026-06-11 — `ColorConfig` 新增 `icon` 字段（`Option<String>`，Material Icon 名称，旧配置自动为 `null`）

## 命令列表

### `save_config`
保存（或覆盖）一个颜色配置预设。

```ts
await invoke('save_config', {
  config: {
    name: '游戏模式',
    icon: 'sports_esports',
    brightness: 10,
    contrast: 5,
    gamma: 1.2,
    digital_vibrance: 80,
    icc_profile: null
  }
})
```

---

### `load_config`
按名称加载配置预设。

```ts
const config: ColorConfig = await invoke('load_config', { name: '游戏模式' })
```

---

### `list_configs`
列出所有用户配置预设（不含内部默认配置 `__default__` 与设置文件 `__settings__`），返回完整 `ColorConfig` 列表（含 `icon` 字段），按名称排序。

```ts
const configs: ColorConfig[] = await invoke('list_configs')
```

**更新于**：2026-06-11 — 返回类型由 `string[]` 改为 `ColorConfig[]`，前端无需再逐个调用 `load_config` 获取 `icon`

---

### `delete_config`

```ts
await invoke('delete_config', { name: '游戏模式' })
```

---

### `rename_config`

原子重命名配置预设（读旧文件 → 更新 `name` 字段 → 写新文件 → 删旧文件）。

```ts
await invoke('rename_config', { oldName: '游戏模式', newName: '电竞模式' })
```

- `oldName === newName` 时直接返回成功（幂等）
- 旧名不存在 → 返回错误 `"Config '...' not found"`
- 新名已存在 → 返回错误 `"Config '...' already exists"`

**新增于**：2026-06-02

---

### `save_default_config`
保存启动默认值（仅首次调用生效，文件已存在时跳过）。

```ts
await invoke('save_default_config', { config })
```

---

### `load_default_config`
加载启动默认值，文件不存在时返回 `null`。

```ts
const config: ColorConfig | null = await invoke('load_default_config')
```

---

### `overwrite_default_config`
强制覆盖默认值（用户手动设置默认时调用）。

```ts
await invoke('overwrite_default_config', { config })
```

---

## 应用设置 API

**新增于**：2026-05-28

设置文件存储路径：`%APPDATA%\filter-manage\__settings__.json`

### 数据类型

```ts
interface ShortcutBinding {
  shortcut: string;      // 快捷键，如 "Ctrl+Shift+1"
  config_name: string;   // 绑定的方案名
}

interface AppSettings {
  close_to_tray: boolean;        // 关闭时最小化到托盘（默认 true）
  close_prompted: boolean;       // 是否已通过弹窗选择过关闭行为（默认 false）
  autostart: boolean;            // 开机自启（默认 false）
  tray_presets: string[];        // 托盘展示的方案名列表（空=默认前5个）
  shortcuts: ShortcutBinding[];  // 快捷键绑定
}
```

### `get_app_settings`

获取应用设置，文件不存在时返回默认值。

```ts
const settings = await invoke<AppSettings>('get_app_settings');
```

**更新于**：2026-05-31 — `AppSettings` 新增 `close_prompted` 字段（首次关闭弹窗用，`serde(default)` 兼容旧文件）

### `save_app_settings`

保存应用设置。写入前自动按现有方案剔除指向不存在方案的孤儿快捷键、进程规则和托盘方案（保留 `__default__`），并对快捷键去重；移除的孤儿快捷键会同步向系统注销。

```ts
await invoke('save_app_settings', { settings });
```

**更新于**：2026-12-01 — 写入前强制清理孤儿绑定并同步注销移除的全局热键；`delete_config` / `rename_config` 同步注销或重注册热键并触发进程监听重订

### `cleanup_orphan_bindings`

扫描并自动清理指向不存在方案的孤儿快捷键、进程规则和托盘方案（含重复快捷键去重），有变动时落盘、注销失效热键并刷新托盘/进程监听。供启动初始化及「设置 → 快捷键」Tab 自动检测使用。

```ts
const result = await invoke<{
  settings: AppSettings;
  removedShortcuts: ShortcutBinding[];
  removedProcessRules: number;
  removedTrayPresets: number;
}>('cleanup_orphan_bindings');
```

**新增于**：2026-12-01

### `bind_shortcut`

绑定快捷键到方案（一对一）。冲突时返回错误。

```ts
await invoke('bind_shortcut', { shortcut: 'Ctrl+Shift+1', configName: '游戏模式' });
```

### `unbind_shortcut`

解绑方案的快捷键。

```ts
await invoke('unbind_shortcut', { configName: '游戏模式' });
```

### `list_shortcut_bindings`

获取所有快捷键绑定列表。

```ts
const bindings = await invoke<ShortcutBinding[]>('list_shortcut_bindings');
```

### `pause_shortcuts`

暂停（注销）所有全局快捷键。前端录制新快捷键时调用，避免待录制的组合键被已注册的全局快捷键拦截，导致录制框收不到按键。

```ts
await invoke('pause_shortcuts');
```

**新增于**：2026-05-31

### `resume_shortcuts`

恢复所有全局快捷键。录制结束/取消（含 Esc、失焦、组件卸载）后调用，从 `__settings__.json` 重新注册全部绑定（幂等）。

```ts
await invoke('resume_shortcuts');
```

**新增于**：2026-05-31

### `enable_autostart`

启用开机自启。

```ts
await invoke('enable_autostart');
```

### `disable_autostart`

禁用开机自启。

```ts
await invoke('disable_autostart');
```

### `is_autostart_enabled`

查询开机自启是否已启用。

```ts
const enabled = await invoke<boolean>('is_autostart_enabled');
```

### `refresh_tray_menu`

刷新托盘菜单（方案列表变化后调用）。

```ts
await invoke('refresh_tray_menu');
```

**更新于**：2026-05-31 — 托盘以 `with_id("main")` 创建，使 `tray_by_id("main")` 能正确找到并热更新菜单；并移除 `tauri.conf.json` 中重复的 `trayIcon` 配置（其默认 id 也是 `main`，会与代码托盘冲突导致刷新作用在错误的托盘上）

## 接口环境（server_env，2026-10-29）

Rust 模块 `src/server_env.rs` 统一解析线上 / 预发接口地址。环境判定 `cfg!(debug_assertions)`：`tauri dev` / debug 构建为开发环境，`tauri build` 正式产物恒为线上——`AppSettings.api_env`（"" = 线上，"staging" = 预发）只在开发构建生效，正式版强制忽略。

- `update_api_hosts()`：API 主机列表（预发单域名、线上双域名竞速），updater / announcements / features 调用
- `market_api_base()`：市场接口基址（`import_market_icc` 下载用；前端 market.ts / submissions.ts 经 `get_runtime_env` 同步）

### `get_runtime_env`

返回 `{ isDev, apiEnv, apiHosts, marketApiBase }`，前端 `lib/serverEnv.ts` 启动时加载并缓存。

### `set_api_env(env)`

切换接口环境并持久化（仅开发构建，正式版直接报错）。生效范围：功能开关、ICC 市场浏览/投稿/下载即刻生效（请求时解析）；公告、更新检查下次启动生效。`save_app_settings` 整包保存时保护 api_env 不被前端表单清空（同 contributor_id 模式）。
