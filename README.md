# Remote Sensor Panel

Remote Sensor Panel 是一个 Windows 局域网硬件监控面板。后端使用 ASP.NET Core 读取 AIDA64、MSI Afterburner、RTSS、Windows 性能计数器和当前媒体会话数据，前端使用 React/Vite 构建后由后端托管。前端是 EVA 风格的实时监控界面，基于 `@mdrbx/nerv-ui` 项目提供的组件和视觉语言制作。

本项目完全基于 Codex 辅助开发完成。作者本人不熟悉 C# 和前端开发，因此代码结构、实现细节和部署脚本主要由 Codex 生成与整理。

![Remote Sensor Panel demo](./demo.png)

## Features

- EVA / NERV 风格监控面板：使用 `@mdrbx/nerv-ui` 的组件体系，配合 Matisse 字体、状态色、告警面板和高密度数据排版，适合放在局域网设备上做实时展示。
- Hardware Sensors：汇总 AIDA64、MSI Afterburner、RTSS 和 Windows 性能计数器数据，展示 CPU、GPU、内存、网络、磁盘、帧率等关键指标。
- Music：读取 Windows 当前媒体会话，优先识别网易云音乐，显示歌曲名、歌手、播放状态、进度和时长。
- Top Process：可在前端开关启用，实时追踪 CPU、内存、GPU、网络下载/上传、磁盘读写占用最高的进程，便于定位系统负载来源。
- MAGI：用 MELCHIOR、BALTHASAR、CASPER 三节点表现当前系统状态，对温度、负载、网络连通性和数据源健康度做动态判定。
- MAGI.LOG：记录传感器源切换、网络检查、Top Process 状态和 MAGI 节点判定变化；MAGI 状态变化会联动写入 MAGI.LOG，形成可追踪的运行时间线。
- Display Target：前端主要适配 `2340x1080` 分辨率，适合横屏手机或窄长副屏作为常驻监控面板。

## 交互指南

- 点击页面标题中的 `HOST-UI` 可以进入全屏显示。
- 点击 `TOP PROCESS OFF` 可以开启 Top Process，按钮会变为 `TOP PROCESS ON`。
- Top Process 会持续读取和排序进程级 CPU、内存、GPU、网络、磁盘占用，可能带来较高性能开销，建议只在需要排查负载来源时开启，平时慎用。

## 环境要求

- Windows 10 19041 或更新版本
- PowerShell 5+
- .NET 8 SDK
- Node.js LTS
- 可选：AIDA64 Extreme，开启 Shared Memory
- 可选：MSI Afterburner / RTSS，用于补充 GPU、帧率等指标

部署脚本会在缺少 .NET 8 SDK 或 Node.js 时尝试通过 `winget` 自动安装。

## 一键部署

建议使用管理员终端执行部署，尤其是需要自动安装依赖或设置开机自启动时。

操作方式：右键 Windows 开始菜单，选择“终端(管理员)”或“Windows PowerShell(管理员)”，进入项目根目录后运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\deploy.ps1
```

脚本会自动执行：

1. 检查并安装必要依赖。
2. 执行 `npm ci` 或 `npm install`。
3. 构建前端到 `wwwroot/`。
4. 发布后端到 `publish/`。
5. 询问是否注册 Windows 开机自启动。
6. 启动后端服务。

非交互模式：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\deploy.ps1 -NoPrompt
```

启用开机自启动需要管理员 PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\deploy.ps1 -EnableAutostart
```

取消开机自启动：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\deploy.ps1 -DisableAutostart
```

## 访问地址

默认 HTTP 端口：

```text
http://127.0.0.1:5077/
```

同一局域网内其他设备可访问：

```text
http://<运行本程序的电脑局域网 IP>:5077/
```

启用 HTTPS 后，本机访问：

```text
https://127.0.0.1:5078/
```

同一局域网内其他设备可访问：

```text
https://<运行本程序的电脑局域网 IP>:5078/
```

## HTTPS

默认发布配置不启用 HTTPS。需要局域网 HTTPS 时，先生成本地证书：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-local-https.ps1
```

脚本会生成：

- `certs/remote-sensor-panel.pfx`
- `certs/remote-sensor-panel-root-ca.cer`

证书和私钥不会进入 Git。安卓手机或 iOS 手机不安装证书也可以尝试访问 HTTPS 页面，在浏览器出现证书告警时选择继续访问或信任即可。不同系统和浏览器策略不同，如果告警页不允许继续访问，再手动安装并信任生成的 Root CA 证书。

如果不用 HTTPS，移动端浏览器通常无法使用保持屏幕常亮相关能力，页面长时间展示时可能会自动熄屏。需要把手机作为常驻监控屏使用时，建议启用 HTTPS 后访问 HTTPS 地址。

## API

```text
GET  /api/health
GET  /api/sensors
GET  /api/summary
GET  /api/top-process/enabled
POST /api/top-process/enabled
```

## 开发

后端：

```powershell
dotnet run --project .\remoteSensorPenal.csproj
```

前端：

```powershell
cd frontend
npm install
npm run dev
```

Vite 开发服务器默认监听：

```text
http://127.0.0.1:5173/
```

## AIDA64 配置

在 AIDA64 Extreme 中开启：

```text
Preferences > Hardware Monitoring > External Applications > Shared Memory
```

MSI Afterburner 作为补充数据源，主要用于 AIDA64 缺少部分 GPU 指标时兜底。
