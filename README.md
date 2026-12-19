# PNX Studio

面向 Cortex-M 的嵌入式调试工作台，支持从工程编译、烧录和源码调试，到多通道采样、触发捕获和离线录波分析。桌面窗口使用 Electron，浏览器模式共用同一套界面和 Rust 探针内核。支持 Windows、macOS、Linux 和 WSL 2。

**第一次使用**可以在欢迎页选择“体验模拟目标”，直接查看 37 Hz 和 11 Hz 波形。连接实板、复用 VS Code 配置、导入变量和排查采样问题请看[工作流与验证指南](docs/WORKFLOWS.md)。

![同步子图、触发时刻、A/B 测量和分组监视](docs/screenshots/streaming.png)

## 常用操作

| 想做什么 | 操作 |
| --- | --- |
| 快速切换 | `Ctrl+P` 搜索文件、曲线页或最近工程。输入 `main.c:42` 跳到指定行，输入 `@imu.roll` 后按 `Enter` 加入监视、`Shift+Enter` 加到曲线。 |
| 编译与烧录 | `Ctrl+Shift+B` 或 `F7` 编译，`Shift+F7` 编译并检查待烧录的目标和镜像。支持 CMake Presets、Make、Ninja 和部分 VS Code 任务。点击编译诊断定位源码。 |
| 连接芯片 | 使用 CMSIS-DAP、DAPLink、ST-Link 或 J-Link。调试模式可以附加到已有程序，启动模式复位并运行到 `main`，监视模式仅允许只读操作。SWD/JTAG、时钟及复位下连接在连接选项里。 |
| 加变量 | 直接点击曲线里的“添加信号”或“+ 信号”。可搜索、跨筛选多选、粘贴名称、导入 TXT / CSV / TSV / JSON，也可从变量树和监视组拖入。右击图例可替换信号。 |
| 观察波形 | 选择 50 Hz 至 50 kHz 的请求速率与 1 ms 至 120 s 的时间窗。支持多子图、拖动分屏、同步缩放、单次边沿触发、A/B 游标、CSV 与 PNG 导出。实际速率和保留时长受设备与通道数限制。 |
| 调试 | `F5` 连接或继续，`F6` 暂停，`F9` 切换源码断点，`F10` / `F11` / `Shift+F11` 跳过、进入、跳出，`Shift+F5` 断开。可查看调用栈、局部变量、Thumb 反汇编和指令断点。 |
| 看运行状态 | 分组监视、变量回写、内核寄存器、xPSR 标志、SVD 外设位域、8/16/32 位内存、表达式控制台。隐藏检查器会停止相应轮询。 |
| 恢复视图 | 右上角可切换左栏、底栏、右栏，对应 `Ctrl+B`、`Ctrl+J`、`Ctrl+Alt+B`。`Ctrl+Alt+Enter` 临时专注。`Ctrl+Shift+T` 恢复误关的标签页。`Ctrl+Shift+P` 打开命令面板，可搜索“恢复默认布局”。 |

![调试、内存图像和寄存器变化](docs/screenshots/debugging.png)

## 内置工具

点击顶部“工具”、左侧“插件”中的工具名称或使用命令面板即可打开相应视图。

- **CSV 录制**支持独立选取变量或记录开始时已采样的通道。主进程按时间合并不同速率的批次。停止后点“查看录波”直接回看。
- **高速采集**通过当前会话批量读取 SRAM 环形缓冲区，支持整数测试流及带 DWT 时间戳的多通道 float32 流。选“体验模拟目标”即可试用双通道采集、预览和回看。实板需要对应固件，详见 [STM32H723 模板与实机流程](docs/HIGH_SPEED_ACQUISITION.md)。
- **内存图像**按地址或符号查看 RAM 帧缓冲，支持 GRAY8、RGB565、RGB888、RGBA8888、单色及 float32 热力图。支持定时刷新、适应窗口和导出 PNG。
- **IMU 姿态**可配置 Roll、Pitch、Yaw 和轴映射，显示相对姿态、漂移曲线与零漂速率。模拟目标提供 `imu` 结构体。
- **PnX 模板配置**编辑 `configs/user_config.json`，校验板卡资源、模块冲突及文件外部修改并保留未知字段。构建时重新生成配置头，也可在工程中运行 `cmake -P configs/scripts/generate_config.cmake`。
- **云台系统辨识**支持分析 Auto-ID V1 的 `raw.csv`，或用串口启动 Yaw 轴实验。在线实验要求固件实现 `AUTO_ID_START` / `AUTO_ID_ABORT`，默认 921600 波特，PnX STM32 模板默认不包含该协议。实验会驱动云台约 40 秒，中止按钮和关闭视图会请求固件停止，不能替代急停。原始数据和元数据保存在选定文件及其 `.meta.json` 旁文件中。使用电流指令与角速度拟合一阶模型及延迟，仅提供带符号的标定换算系数时计算 J、B。旧文件无元数据时按 40 秒和 20% 基线分析，丢样数未知。在线实验尚未经过本轮实机验证。
- **开发环境**可扫描和配置工具链，具体操作见下文。

<details>
<summary>查看模板配置与离线辨识示例</summary>

![PnX STM32 模板的图形化配置](docs/screenshots/template-config.png)

![云台系统辨识的离线拟合结果](docs/screenshots/system-identification.png)

</details>

## 架构

```
┌──────────────────────── Electron ─────────────────────────┐
│ renderer/ (沙箱窗口, ES modules, 无构建步骤)              │
│   shell · 视图 · session 控制器 · 插件 API (renderer 半)  │
│              ▲ contextBridge: window.host                 │
│ electron/main.cjs                                         │
│   IPC · studio:// 协议 · 插件宿主 (main 半)               │
│   core/adapter.cjs ── DAP(JSON, stdio) ──┐                │
│                    ◄─ 二进制采样流(TCP) ─┤                │
└──────────────────────────────────────────┼────────────────┘
                                           ▼
             native/ studio-adapter (Rust)
               studio-core   ELF/DWARF 符号、行号表、SVD、表达式
               studio-probe  Backend trait · probe-rs 后端 · 模拟后端 · 采样 worker
               vendor/probe-rs  CMSIS-DAP 事务批处理补丁
```

- **控制面**使用 Debug Adapter Protocol，并扩展了 `studio/*` 请求（`coreRegisters`、`readRegisters`、`readValues`、`writeValue`、`setSubscriptions`、`flash`、`loadSvd` 等）与 `studio.*` 事件。因此 `studio-adapter` 本身也可以被 VS Code 等 DAP 客户端使用。
- **数据面**是独立的本地 TCP 通道，传输 `CKIT` 二进制采样批次（10 ms 合并），避免高频数据挤占调试命令。
- 渲染进程开启 `sandbox` + `contextIsolation`，只能通过 `window.host` 访问主进程能力。

## 平台支持

| 系统 | 说明 |
| --- | --- |
| Windows x64 | CMSIS-DAP v2 / DAPLink 免驱；ST-Link 需安装 ST 官方 USB 驱动（STSW-LINK009）。 |
| macOS (Intel / Apple Silicon) | 免驱。未签名构建首次打开需在“隐私与安全性”中确认。 |
| Linux x64 | 安装 udev 规则后重新插拔探针：`sudo install -m 644 assets/70-embedded-studio-probes.rules /etc/udev/rules.d/ && sudo udevadm control --reload-rules && sudo udevadm trigger`。 |
| WSL 2 | WSL 没有直接的 USB 访问。在管理员 PowerShell 中 `usbipd list`、`usbipd bind --busid <id>`（一次）和 `usbipd attach --wsl --busid <id>`（每次插拔），WSL 内再安装上面的 udev 规则。界面通过 WSLg 显示，需要 `sudo apt install libnss3 libasound2t64 libgtk-3-0 libgbm1`；界面字体（Inter、JetBrains Mono、Noto Sans SC）已随应用打包，无需另装中文字体。也可以直接运行 Windows 版并通过 `\\wsl$\` 打开工程。 |

欢迎页会自动识别当前系统（包括 WSL）并给出对应的探针权限提示。

打开工程文件夹时，程序优先使用该工程已保存的固件；若没有有效的固件路径，会搜索工程内的 ELF、AXF 和 OUT 文件，选择修改时间最新的固件文件。也可以手动选择固件。首次打开工程时，程序会在工程根目录创建 `.embedded-studio.json`，连接参数、曲线布局和颜色、监视变量及 SVD 等工作区设置自动保存在该文件中，下次打开工程时恢复；旧版本保存在应用设置中的工程配置会在首次打开时迁移。工程目录内的固件使用相对路径保存，移动工程后仍可恢复；目录外的固件和 SVD 使用绝对路径。

## 开发

需要 Node.js 20+ 与 Rust（stable，≥ 1.85）。

```sh
npm ci
npm run build:native   # 编译 Rust 内核并放到 bin/<platform>-<arch>/
npm start              # 启动；npm run start:mock 启动后自动连接模拟目标
npm test               # Node 测试（含对真实 studio-adapter 的端到端模拟会话）
npm run bench:sampling # 独立模拟采样基准，加 -- --mixed 可切换为快慢两组
cargo test --manifest-path native/Cargo.toml --workspace --exclude probe-rs
```

界面冒烟测试会启动完整应用、执行脚本场景并截图：

```sh
node scripts/smoke.mjs scripts/smoke/streaming.js out.png
node scripts/smoke.mjs scripts/smoke/debugging.js out.png
node scripts/smoke.mjs scripts/smoke/workbench.js out.png --lang zh
```

### 浏览器模式（命令行启动，浏览器渲染）

```sh
./studio-web            # 或 npm run web；参数：--port 7420、--no-open、--mock
```

启动本地服务（只监听 127.0.0.1，每次运行生成随机访问令牌），并自动用默认浏览器打开界面。在 WSL 中会打开 **Windows 的浏览器**，文字按 Windows 的 DPI 原生渲染，不经过 WSLg 缩放，所以清晰。Rust 内核、文件访问和插件都在服务端（WSL 内）运行；浏览器里的“打开文件/文件夹”使用页内路径选择器，浏览的是服务端的文件系统。刷新页面或新开标签页会接管正在运行的调试会话。按 Ctrl+C 停止服务。

### WSLg 下窗口发虚

Windows 缩放大于 100% 时，WSLg 会把按 1× 绘制的窗口整体放大，所以发虚。可选办法：

1. 使用上面的浏览器模式，或安装 Windows 版（见下节）。推荐。
2. 关闭 WSLg 自身的 HiDPI 拉伸，让应用自己按比例绘制：在 `%USERPROFILE%\.wslgconfig` 写入

   ```ini
   [system]
   WESTON_RDP_HI_DPI_SCALING=false
   ```

   执行 `wsl --shutdown` 后，用 `STUDIO_SCALE=2 npm start` 启动（数值等于 Windows 缩放比例，例如 150% 用 1.5）。注意：这会影响所有 WSL 图形程序，其他程序会变小。
3. 也可以尝试 `npm start -- --ozone-platform=wayland`，作为原生 Wayland 客户端运行。在部分 WSLg 版本上会卡住，因此默认不启用。

### 在 WSL 里开发，从 Windows 资源管理器启动

在 WSL 中执行一条命令，即可交叉编译 Windows 版 Rust 内核、打包 Windows 版 Electron，安装到 `%LOCALAPPDATA%\Programs\Embedded Studio`，并创建开始菜单和桌面快捷方式：

```sh
rustup target add x86_64-pc-windows-gnu
sudo apt install gcc-mingw-w64-x86-64   # 无 sudo 时可将 mingw-w64 的 deb 解包到 ~/.local/opt/mingw
npm run install:windows                 # 交互选择插件；只改了界面/JS 时加 -- --skip-native
npm run install:windows -- --skip-native --plugins=csv-recorder,imu-attitude  # 非交互选择
```

Windows 版直接使用 Windows 的 USB 栈访问探针，无需 usbipd；工程可放在 `\\wsl$\<发行版>\...` 下直接打开。源码开发时重新运行该命令可覆盖安装，需先关闭正在运行的程序。`--plugins=all` 或 `--plugins=none` 可选择全部或不安装插件；未指定参数时，交互式安装可选择插件，非交互安装保留上次选择（首次默认全部）。

打包：`npm run dist`（electron-builder；Windows 生成 NSIS 安装包与 ZIP，macOS 生成 DMG，Linux 生成 AppImage 与 tar.gz）。`.github/workflows/build.yml` 在四个平台上构建、测试、冒烟并上传产物。

Windows NSIS 安装器提供插件选择页；未选中的内置插件不会安装，更新时保留选择。若之后需要添加未安装的插件，可重新运行安装器并勾选。ZIP、DMG 和 AppImage 包含全部内置插件；插件面板可启用或禁用已安装的插件。

### 检查更新

在欢迎页、设置或 `Ctrl+Shift+P` 命令面板选择“检查更新”。程序查询 [GitHub 正式发布版](https://github.com/HKUSTGZ-ROBOMASTER-PNX/pnx_studio/releases/latest)，仅在有更新版本时提供下载。关闭弹窗后下载继续，在同一次运行中重新打开可以查看进度、取消下载或找到已校验的文件。安装包须通过 SHA-256 校验。

已注册的 Windows 用户级 NSIS 安装可在保存工作并断开目标后选择“安装并退出”。ZIP、WSL 脚本安装、macOS、Linux 和浏览器模式需要手动处理下载的文件。Linux 版下载的 AppImage 已设为当前用户可执行。内置插件随程序更新，用户插件不会被覆盖。

若旧版（含 `v2.1.0`）检查时出现 `HTTP 415`，需手动安装包含修复的新构建一次。只推送分支或生成 Actions 产物不会触发客户端更新。

### 发布 GitHub Release

仅修改 README 等文档时，直接提交并推送 `main` 即可，无需修改版本号或创建标签。普通的 `main` 推送和 Pull Request 只运行构建并上传 Actions 产物，不会创建 GitHub Release。

需要发布程序安装包时，先提交并推送要发布的代码，再推送一个尚未使用的 `vMAJOR.MINOR.PATCH` 版本标签。工作流会使用标签版本打包；四个平台全部通过后才创建或更新对应的 GitHub Release，并附上各平台安装包与 SHA-256 校验文件。

标签指向的提交必须包含发布工作流和要发布的更改。重跑旧标签仍会构建该标签原来指向的提交，并更新同名附件，不会包含后续代码。需要在仓库设置中允许 GitHub Actions 使用 `GITHUB_TOKEN` 写入内容；具体构建状态可在 Actions 中查看。

## 插件

插件是包含 `plugin.json` 的文件夹，可同时有运行在主进程的 `main`（Node.js）与运行在窗口中的 `renderer`（ES module）两部分，可以贡献视图（编辑区 / 底部面板 / 检查器 / 侧边栏）、命令、工具栏按钮，订阅采样流，访问调试会话，甚至提供替代的调试内核（任何实现同一 DAP 扩展的可执行文件）。

用户插件放在 `<数据目录>/plugins/`（插件侧栏中可直接打开该目录），同 id 会覆盖内置插件。完整 API 与示例见 [docs/PLUGINS.md](docs/PLUGINS.md)。

## 已知限制

- 栈回溯、局部变量和源码单步依赖匹配的 ELF 与 DWARF。缺少信息时回退到 PC 或指令单步，优化掉的局部变量可能无法读取。悬停及控制台求值面向全局变量和表达式。
- 反汇编基于目标内存中的 Cortex-M Thumb 指令。当前没有 ETM 指令追踪，也不要求或实现 FreeMASTER 固件协议。
- 编译使用本机工具链，工程脚本可执行本机命令。请先检查预览，仅编译可信工程。打开目录和导入符号不会自动编译或烧录。
- 探针内核沿用 pnx_studio：其 ST-Link 与 CMSIS-DAP 只读采样曾在 Windows 实板上验证；烧录、单步等调试控制，以及 macOS / Linux / WSL 上的实板连接，在本仓库中尚未经过硬件验证。本仓库的自动测试使用模拟后端。
- 插件与应用同权限运行（与 VS Code 扩展相同的信任模型），请只安装可信插件。

界面字体 Inter、JetBrains Mono 与 Noto Sans SC 以 SIL OFL 1.1 授权随应用分发，见 `renderer/fonts/LICENSE-*.txt`。
反汇编使用 Capstone 的 ARM 后端，相关许可随应用分发，见 [assets/licenses](assets/licenses)。

## 嵌入式环境配置插件

在命令面板运行“打开嵌入式环境配置”，选择安装目录后，可只扫描或扫描并配置。界面自动识别运行主机平台，显示扫描目录、候选工具、脚本输出与交互问题；安装、旧版本处理及 PATH 写入仍需按脚本提示逐项选择。扫描不执行候选工具。`Scan and configure` 首次提示输入 `I` 开始配置；CubeMX 使用其安装向导。结束后请查看输出中的各工具状态和退出代码，退出代码为零也可能代表用户选择退出或跳过步骤。更新 PATH 后需重新打开终端或父应用。

勾选组件并点击“直接安装所选组件”，可跳过全盘扫描，只检查 PATH 和所选目录中的常见位置，再安装缺少的组件并配置环境。已发现的版本不兼容时，默认跳过；需要替换时为该组件选择“重装到目标位置”。直接安装可能无法发现其他目录中已有的副本；涉及删除旧版本的步骤仍会询问。

安装流程结束时会自动清理本次生成的下载和解压暂存文件；如果选择仅下载 CubeMX，安装器及其运行文件会保留在 `CubeMX-installer-*` 文件夹中。

插件随应用携带 `embedded_setup` 的三个平台脚本；扫描默认遍历所有可访问的磁盘，可能耗时较长。Linux/macOS 图形界面不能处理 sudo 密码提示，提权操作需已有 sudo 授权，包管理器或其他需要终端交互的情况请在终端运行插件目录中的脚本。受限目录、未挂载卷及 CubeMX 安装结果以脚本输出为准。详细版本、下载和行为见 [脚本说明](plugins/embedded-setup/UPSTREAM.md)。

WSL 的 `npm run install:windows` 需要将 `rcedit-x64.exe` 放在 `~/.cache/embedded-studio/`，用于写入 Windows 可执行文件图标和产品名称；缺少时脚本会在安装前退出。
