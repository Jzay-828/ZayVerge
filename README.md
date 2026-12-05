<div align="center">
  <img src="src/assets/image/logo.svg" alt="ZayVerge Logo" width="96" height="96" />
  <h1>ZayVerge</h1>
  <p><strong>基于 Clash Verge Rev 深度定制的 iOS 26 液态玻璃风格 Windows 代理客户端</strong></p>

  <p>
    <a href="https://github.com/Jzay-828/ZayVerge/releases/latest">
      <img src="https://img.shields.io/github/v/release/Jzay-828/ZayVerge?label=Release&color=007AFF&style=flat-square" alt="Latest Release" />
    </a>
    <a href="https://jzay-828.github.io/ZayVerge/">
      <img src="https://img.shields.io/badge/Docs-%E4%BD%BF%E7%94%A8%E6%89%8B%E5%86%8C-34C759?style=flat-square" alt="User Manual" />
    </a>
    <a href="https://github.com/Jzay-828/ZayVerge/blob/main/LICENSE">
      <img src="https://img.shields.io/badge/License-GPL--3.0-orange?style=flat-square" alt="License" />
    </a>
    <a href="https://wpa.qq.com/msgrd?v=3&uin=255229174&site=qq&menu=yes">
      <img src="https://img.shields.io/badge/QQ-%E8%81%94%E7%B3%BB%E4%BD%9C%E8%80%85-12B7F5?style=flat-square" alt="QQ Contact" />
    </a>
  </p>

  <p>
    <a href="https://jzay-828.github.io/ZayVerge/">📖 在线使用手册</a> ·
    <a href="docs/MANUAL.md">📄 Markdown 手册</a> ·
    <a href="https://github.com/Jzay-828/ZayVerge/releases/latest">⬇️ 下载最新版</a> ·
    <a href="https://github.com/Jzay-828/ZayVerge/issues">🐛 问题反馈</a> ·
    <a href="https://wpa.qq.com/msgrd?v=3&uin=255229174&site=qq&menu=yes">💬 QQ 临时会话</a>
  </p>
</div>

---

## ✨ 核心特性

- **iOS 26 液态玻璃视觉体系（Liquid Glass）**
  - 原生光学 SVG 折射与色散透镜侧边栏、分段切换器、果冻弹簧开关与玻璃弹窗过渡。
  - 无系统标题栏圆角窗口，浅色 / 深色双主题自适应，针对 Windows 125% 等高分缩放像素级居中对齐。
  - 全链路高帧率优化：静止态零多余 `backdrop-filter` 开销，交互态自动冻结底层动态流光，兼顾通透光学质感与流畅帧率。
- **开箱即用的默认体验**
  - 安装完成后默认启用：**开机自启**、**使用系统服务**、**统一延迟测试**、**浅色主题**、**无系统标题栏**。
  - 首次启动自动弹窗推荐开启**虚拟网卡模式（TUN）**，点击同意后在弹窗内以实时进度条全自动完成系统服务安装、服务模式切换与虚拟网卡启用。
- **独立隔离与稳定共存**
  - 独立的应用标识（`io.github.zhi-anyi.zayverge`）、配置目录、定时开机任务与端口冲突自动顺延保护。
  - 支持在设置中随时一键切换「使用系统服务 / 独立 Sidecar 模式」。
- **内置安全自动更新**
  - 基于 Tauri v2 Updater 与 ZayVerge 专属 Ed25519 密钥签名校验，内置国内加速镜像与 GitHub 直连回退，后续新版本可在软件内一键升级。

---

## ⬇️ 下载与安装

前往 [Releases 页面](https://github.com/Jzay-828/ZayVerge/releases/latest) 下载：

| 安装包类型 | 文件名示例 | 适用人群 |
| --- | --- | --- |
| **Windows 安装向导（推荐）** | `ZayVerge_1.0.0_x64-setup.exe` | 绝大多数用户，支持自动创建快捷方式、首次 TUN 引导与软件内自动更新 |
| **绿色免安装便携版** | `ZayVerge_1.0.0_x64-portable.zip` | 解压即用，无需安装向导 |

详细图文使用说明请查看 👉 **[ZayVerge 在线使用手册](https://jzay-828.github.io/ZayVerge/)** 或仓库内 [docs/MANUAL.md](docs/MANUAL.md)。

---

## 🚀 开发者与推送更新指南

### 1. 本地开发热更新
```powershell
.\dev-zayverge.ps1
```

### 2. 本地编译签名正式版与安装包
确保您的私钥已放置在 `%USERPROFILE%\.zayverge-keys\zayverge.key`（切勿提交至 Git）：
```powershell
.\build-zayverge.ps1
```

### 3. 一键推送新版本（所有用户软件内自动检测更新）
```powershell
$env:GITHUB_TOKEN = "你的 GitHub Personal Access Token"
.\publish-update.ps1 -Version "1.0.1" -Notes "优化液态玻璃细节，修复若干已知问题。"
```
该脚本会自动同步全项目版本号、执行签名打包、生成 `latest.json` 更新清单、推送 Git 标签并发布 GitHub Release。

---

## 📄 开源协议与致谢

本项目基于 [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev)（GPL-3.0）与 [Mihomo (Clash.Meta)](https://github.com/MetaCubeX/mihomo) 构建，遵循 **GNU General Public License v3.0** 协议开源。

- 液态玻璃交互灵感参考：`zakisheriff/Liquid-Glass` 与 `9und30/glassy-liquid`（MIT）。
- 作者：**枝安忆**（GitHub：[@Jzay-828](https://github.com/Jzay-828) · [QQ 临时会话](https://wpa.qq.com/msgrd?v=3&uin=255229174&site=qq&menu=yes)）
