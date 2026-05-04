# Remote Sensor Panel

Remote Sensor Panel 是一个 Windows 局域网硬件监控面板。后端使用 ASP.NET Core 读取 AIDA64、MSI Afterburner、RTSS、Windows 性能计数器和当前媒体会话数据，前端使用 React/Vite 构建后由后端托管。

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

## HTTPS

默认发布配置不启用 HTTPS。需要局域网 HTTPS 时，先生成本地证书：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-local-https.ps1
```

脚本会生成：

- `certs/remote-sensor-panel.pfx`
- `certs/remote-sensor-panel-root-ca.cer`

证书和私钥不会进入 Git。安卓手机或 iOS 手机不安装证书也可以尝试访问 HTTPS 页面，在浏览器出现证书告警时选择继续访问或信任即可。不同系统和浏览器策略不同，如果告警页不允许继续访问，再手动安装并信任生成的 Root CA 证书。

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
