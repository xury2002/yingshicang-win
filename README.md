# 影音盒子

[![Version](https://img.shields.io/badge/version-v1.0.11-2fa8ff)](CHANGELOG.md)
[![License](https://img.shields.io/badge/license-MIT-16A34A)](LICENSE)

Windows 桌面播放器外壳，提供简洁的播放界面、常用控制、个人设置与本地数据管理。

> 本项目不附带、不收集、不托管、不发布任何音视频、播放地址、频道、清单或媒体数据库。请用户自行选择并使用合法内容。

## 功能概览

- **桌面界面**：清晰的导航与页面布局，支持浅色/深色外观和常用窗口操作。
- **播放控制**：提供播放、暂停、进度调整、全屏及外部播放器等通用操作。
- **兼容性保护**：检测音轨编码与 HDR / Dolby Vision 片源，可自动切换兼容线路或提示外部播放器。
- **字幕与音轨**：内置播放器支持外挂字幕切换与可解码多音轨切换。
- **内容管理**：支持数据源与频道的归集、管理与切换，配置与站点管理入口集中在设置页。
- **个人数据**：管理应用偏好、收藏与观看记录；数据保存在本地。
- **交互体验**：提供键盘快捷操作、列表状态管理与流畅的界面动效；支持自定义老板键隐藏 / 恢复窗口。
- **更新维护**：支持查看版本信息与应用更新。

## 下载与安装

前往 [GitHub Releases](https://github.com/xury2002/yingshicang-win/releases) 下载最新版本：

| 文件 | 说明 |
| --- | --- |
| `YingyinHezi-1.0.11-x64.exe` | Windows x64 安装版 |
| `YingyinHezi-1.0.11-x64.zip` | Windows x64 便携版 |

安装版可按向导选择安装位置；便携版解压后运行应用程序即可。首次运行如遇 Windows SmartScreen 提示，请按系统提示确认是否继续。

## 开发构建

需要 Node.js 22.12+ 与 npm。在 Windows 环境中运行：

```bash
npm ci
npm run typecheck
npm run build:win
```

构建产物输出到 `release/`。应用使用 Electron、React、ArtPlayer、hls.js 与 Zustand 等开源组件。

## 许可

本项目采用 MIT License。第三方依赖遵循各自的许可条款。

本仓库仅提供播放器外壳及相关软件代码，不包含或托管任何媒体内容。