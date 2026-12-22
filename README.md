# 致敬影视仓（yingshicang-win）

[![Version](https://img.shields.io/badge/version-v1.0.8-2fa8ff)](CHANGELOG.md)
[![License](https://img.shields.io/badge/license-MIT-16A34A)](LICENSE)

Windows 桌面端影视仓风格聚合播放器。基于 TVBox 配置生态，支持单仓 / 多仓订阅、`csp_*` 虫包 jar、原生网盘蜘蛛、4K 网盘原画直连、聚合搜索、弹幕、直播与线路体检。

> **本版本不内置任何影视站点内容**。首次启动后请自行导入订阅地址或本地 JSON。

![首页](shots-ysc/01-home.png)

---

## 核心能力

- **影视仓风格界面**
  - 深色蓝紫背景、亮蓝强调色、玻璃感面板、九宫格导航、海报墙与详情页模糊背景。
  - 顶部已去掉实时时间；任务栏与窗口标题统一显示「致敬影视仓」。
- **TVBox 配置源**
  - 标准单仓 JSON、多仓清单 `{"urls":[{"name":"...","url":"..."}]}`、本地 JSON 文件。
  - 自动剥离 `spider` 字段的 `;md5;...` 后缀，兼容 `okhttp/3.15` UA 反爬配置源。
  - 多仓子仓切换、站点启用/停用、同步失败详情与缓存恢复。
- **csp 虫包 / 网盘 4K**
  - 通过 JVM companion sidecar 运行 `csp_*` jar / dex 蜘蛛，把 TVBox 返回转换为本地站点模型。
  - 夸克 / UC / 阿里 / 百度扫码或凭证登录，按需转存 + 本地 HTTP 代理透传 Range，优先 4K 原画。
  - 随包携带 FishGuard 原生库缓存，解决全新安装后虫包站点「站点组件尚未就绪」。
- **播放体验**
  - ArtPlayer + hls.js，聚合搜索、详情页选集、断点续播、弹幕、广告过滤、外部播放器。
  - 可选显示分辨率与估算码率；空格播放/暂停，回车全屏/恢复。
- **周边运营商直播**
  - IP 自动定位省份与运营商，优先从 `CHINA-IPTV` 的 `Unicast/{省拼音}/{telecom|unicom|mobile}.txt` 拉取分省单播清单。
  - 支持手动选择省份 / 全国公开清单 / 自定义 m3u、txt 清单；死链自动体检并隐藏。
- **升级通道**
  - 设置 → 关于可检查 GitHub Releases 更新，默认仓库 `xury2002/yingshicang-win`，可改成自己的 fork。

---

## 界面预览

| 首页 | 搜索 |
| --- | --- |
| ![首页](shots-ysc/01-home.png) | ![搜索](shots-ysc/02-search.png) |

| 详情 | 设置 |
| --- | --- |
| ![详情](shots-ysc/03-detail.png) | ![设置](shots-ysc/04-settings.png) |

| 线路 |
| --- |
| ![线路](shots-ysc/05-sites.png) |

---

## 下载与安装

从 Releases 下载：

| 文件 | 说明 |
| --- | --- |
| `YingshiCang-1.0.8-x64.exe` | NSIS 安装版，自动创建桌面与开始菜单快捷方式 |
| `YingshiCang-1.0.8-x64.zip` | 免安装便携版，解压后运行 `致敬影视仓.exe` |

> 应用未购买代码签名证书，首次运行若触发 Windows SmartScreen，请选择「更多信息」→「仍要运行」。请避免安装到 `C:\Program Files` 等只读目录，否则同级 `data/` 无法写入。

### 首次使用

1. 进入 **设置 → 配置源**，添加自己的 TVBox 订阅地址或本地 JSON。
2. 如需播放网盘 4K 资源，进入 **网盘** 扫码登录夸克 / UC / 阿里 / 百度账号。
3. 回到首页搜索片名，或在 **直播** 页搜索本地电信 / 联通 / 移动直播。

### 导入上一版内置的 12 个源

旧版「内置影视源」已完整导出为通用配置文件 [`samples/legacy-builtin-sources.json`](samples/legacy-builtin-sources.json)，也会随 Release 以 `legacy-builtin-sources.json` 附件提供。导入方法：

1. 下载该文件到本地。
2. 进入 **设置 → 配置源 → 选择文件…**，选中该 JSON。
3. 名称可保持「内置影视源」，点击 **添加** 后等待同步完成。

该文件包含 7 个 4K 网盘源与 5 个免登录直连源，不属于应用内置内容；是否导入完全由你决定。

---

## 源码构建

需要 Node.js 22.12+ 与 npm。

```bash
npm install
npm run typecheck
npm run build:win
```

国内网络可设置镜像：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
npm install
npm run build:win
```

> 源码仓库已包含 `resources/companion/` 运行时二进制（JRE、companion jar、FishGuard `.so`），可直接从源码构建；较大文件也被 GitHub 标为超过 50 MB 推荐限制，如需瘦身可改用 Git LFS 或仅从 Releases 获取安装包。

---

## 配置格式

支持标准 TVBox 订阅与多仓清单。示例：

```json
{
  "spider": "http://example.com/spider.jar;md5;abc123",
  "sites": [
    {
      "key": "example_cms",
      "name": "示例直连站",
      "type": "cms",
      "api": "https://example.com/api.php/provide/vod",
      "searchable": 1
    },
    {
      "key": "wogg_4k",
      "name": "玩偶 4K",
      "type": "netdisk_spider",
      "api": "csp_Wogg",
      "searchable": 1
    }
  ],
  "lives": [{ "name": "直播源", "url": "https://example.com/live.txt" }]
}
```

### 支持的站点类型

| `type` | 说明 |
| --- | --- |
| `cms` / `api` / `3` / `4` | 苹果 CMS 采集接口 |
| `html` / `1` | CSS 选择器网页规则 |
| `netdisk_spider` | 原生网盘蜘蛛模板（`wogg` / `fishcloud`） |
| `csp_jar` | 由未识别 `csp_*` 自动映射，经 JVM companion 调用 |
| `js_spider` | `data/spiders/*.js` 外置 JS 规则 |
| `t4` | 远程 T4 HTTP 蜘蛛协议 |

---

## 数据目录

便携模式下所有用户数据保存在程序同级 `data/`：

```text
data/
  settings.json          应用设置、升级通道、播放信息开关
  sources.json           配置源
  sites.json             站点启用状态
  netdisk.json           网盘凭证（本地保存，切勿泄露）
  history.json           观看历史
  favorites.json         收藏
  live-health.json       直播线路体检缓存
  companion/             JVM companion 工作目录与原生库缓存
  spiders/               外置 JS 规则
  session/               Chromium 缓存
```

---

## 已知限制

- 部分 `csp_*` 虫包依赖加固 so 与特定 JRE，仅随包提供已验证的 Windows x64 运行时。
- 直播源质量取决于第三方清单，自动定位失败时请手动选择省份或使用自定义源。
- 网盘 4K 播放需要登录用户自己的网盘账号，并按网盘规则进行按需转存。
- 本项目不包含、不托管、不分发任何影视或直播内容。

---

## 致谢

- [Guobamao/tvbox-desktop](https://github.com/Guobamao/tvbox-desktop)：本项目基础工程来源。
- [qfw66/xiugou-tv](https://github.com/qfw66/xiugou-tv)：JVM companion sidecar 方案来源。
- [xisohi/CHINA-IPTV](https://github.com/xisohi/CHINA-IPTV)：分省运营商直播清单。
- Electron、React、ArtPlayer、hls.js、Zustand 等开源项目。

---

## 免责声明

本项目仅作为本地播放器与配置解析工具，不提供、不托管、不存储任何音视频内容。请仅用于学习桌面应用开发，自行添加合法配置源，并遵守当地法律法规。
