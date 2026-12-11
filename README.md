# AgentSwitcher

一个类似 JetBrains Toolbox 的纯客户端 Codex 配置切换器。基于 Electron、React 和 TypeScript，支持 Windows 托盘和 macOS 菜单栏；点击图标时，在点击所在屏幕的图标附近打开面板，并限制在该屏幕的可用区域内。点击其他位置会保持面板打开，点击关闭按钮或再次点击同屏托盘图标才收起；收起后继续驻留。

## 下载安装

从 [GitHub Releases](https://github.com/TedGillXD/AgentSwitcher/releases/latest) 下载对应平台的安装包：

| 设备 | 安装包 |
| --- | --- |
| Windows Intel / AMD | `AgentSwitcher-版本-win-x64.exe` |
| Windows ARM64 | `AgentSwitcher-版本-win-arm64.exe` |
| macOS Intel | `AgentSwitcher-版本-mac-x64.dmg` |
| macOS Apple Silicon（M 系列） | `AgentSwitcher-版本-mac-arm64.dmg` |

macOS 安装包要求 macOS 13 或更新版本，同时提供 ZIP 包。安装前请退出旧版 AgentSwitcher。当前版本未配置 Windows 代码签名和 Apple Developer 签名/公证；macOS 的系统检查可能需要在“系统设置 → 隐私与安全性”中确认打开此应用。每个 Release 提供 `SHA256SUMS.txt` 校验文件。

## 功能

- 主面板和托盘可切换 ChatGPT 个人订阅、全部第三方 API 或任一单独配置。进入聚合模式后，可以直接在 Codex 的模型菜单中切换各套 API 的模型。
- 独立的配置管理窗口，支持新增、编辑、删除配置。内置 DeepSeek、GLM、Kimi 模板，也支持自定义名称、API 地址和 API Key。
- 自动读取服务商模型列表，每套配置可选择多个模型和默认模型；高级选项可以手动填写模型、接口协议，并按模型设置图片输入。
- 在「管理配置 → API 用量」查看第三方配置及模型的累计 token 数和缓存命中率。单独配置和聚合模式共用统计。
- 实验性双开：在配置卡片点击“独立启动”，保留主窗口，同时打开使用另一套配置的 Codex 桌面实例。两个实例的配置、聊天数据和 API 代理分别管理。
- 按模型管理上下文窗口和自动压缩阈值，显示 95% 可用预算，支持分别设置、恢复默认，并校验阈值不超过可用窗口。
- 密钥由 Windows DPAPI / macOS Keychain 提供的 Electron `safeStorage` 加密，仅存本机；不会返回给界面，不写入 `localStorage` 或 Codex 配置。
- 简体中文 / English，语言持久化；支持开机启动和托盘菜单切换。Windows 面板靠近托盘、macOS 面板位于菜单栏图标下方，支持多屏及不同缩放比例。
- 在“通用设置 → 应用更新”手动检查 GitHub 最新正式版，跟随系统代理（含 PAC）下载对应系统与架构的安装包，校验 SHA-256 后安装更新并重启。0.2.4 / 0.2.5 如出现浏览器能下载、应用内下载失败，请先从发布页手动安装新版一次。
- 保留配置注释、MCP、项目权限及其他无关设置；加密保存恢复信息、原子写入、检测外部编辑冲突，失败回滚，启动时恢复未完成事务。

AgentSwitcher 提供本机凭证代理，绑定 `127.0.0.1`，不同配置切换时更换随机令牌。Codex 的配置中保存的是该本机令牌，各配置的真实 API Key 分别加密保存，仅由主进程解密。请求直接从本机发往设置的服务商，无自建云端服务、账号系统、遥测或同步。

支持原生 Responses API 和 OpenAI 兼容 Chat Completions。自动检测模式先请求 Responses，仅在服务商明确返回 404、405 或 501 时适配 Chat Completions；认证、限流和服务器错误不会重试另一种协议。已知只支持 Chat Completions 的地址可在高级选项直接指定协议。

0.2.8 修复显式填写 `http://` 的内网 API 地址在发起请求前被本地校验拒绝的问题。HTTP / HTTPS 地址现在统一支持配置校验、模型发现、保存后重新加载和实际代理转发；仍拒绝 URL 内嵌用户名/密码、查询参数和片段，请求不跟随重定向。优先使用 HTTPS；HTTP 会明文传输 API Key 和请求内容，仅在受信任网络中使用。

## 开发与运行

需要 Node.js 22.16+（建议 24）及 pnpm 11.25.0。

```sh
pnpm install
pnpm dev
```

首次运行 Electron 会下载平台二进制文件。仅预览界面可使用 `pnpm dev:ui`；浏览器预览会明确标注，桌面操作不可用。

```sh
pnpm test                 # 配置、存储、进程和本机 HTTP 代理测试
pnpm build                # 类型检查与生产构建
pnpm test:electron        # 真实 Electron / IPC / 系统加密烟测，需先 build
pnpm test:update:mac      # macOS 临时应用自升级烟测，需设置 AGENT_SWITCHER_EXECUTABLE 为已打包应用的可执行文件
pnpm test:update:network  # 隔离会话的本地代理、重定向和流式取消验证，不请求外部网络
pnpm test:force-stop      # Windows：仅强制结束独立临时测试进程，需 Node 24
pnpm pack:dir             # 当前平台可运行目录
pnpm dist:win             # Windows x64 + ARM64 NSIS 安装包
pnpm dist:mac             # macOS Intel + Apple Silicon DMG / ZIP
```

产物位于 `release/`。Windows 包在 Windows 构建，macOS 包在 macOS 构建。仓库提供 GitHub Actions 双平台构建流程；正式分发可通过 electron-builder 的 `CSC_LINK` / `CSC_KEY_PASSWORD` 配置签名，macOS 公证另需 Apple 凭证。当前源码不包含签名证书或公证配置。

版本发布由 `.github/workflows/release.yml` 管理：先更新 `package.json` 的版本，再创建并推送同名的 `v版本` 标签，例如 `v0.2.1`。Windows、Intel Mac 和 Apple Silicon Mac 的构建与检查全部成功后，发布流程才会上传安装包并公开 Release；日常构建不发布版本。发布使用仓库内置的 `GITHUB_TOKEN`，无需另存个人访问令牌。

## 使用

1. 安装并至少启动一次 Codex 桌面应用。如果使用 ChatGPT，请先在 Codex 内完成原生登录。
2. 点击“管理配置”打开独立窗口，选择“新增配置”。可选择 GLM、Kimi、DeepSeek 模板，或直接填写自定义 API 地址和 API Key。名称可选，OpenAI 兼容连接保存时会查询地址下的 `/models`。不同账号、不同地址可分别保存为多套配置。
3. 如需核对模型，点击“测试并发现模型”；在“高级选项”选择默认模型或手动填写模型列表。服务商不提供模型列表时，官方模板可使用内置模型；自定义地址需要手动填写模型 ID。地址可填写 API 根路径，末尾的 `/responses`、`/chat/completions`、`/models` 会自动去除。
4. 自动识别传统 Codex 和新版使用 `ChatGPT.exe` / `ChatGPT.app` 的桌面应用；如未检测到，请在配置管理窗口的“通用设置”选择对应应用。
5. 在主面板选择配置并确认重启。先尝试正常退出，5 秒内未退出时强制终止桌面进程；运行中的任务会中断，未保存工作可能丢失，请先保存工作。切换后请在新聊天中使用目标配置：macOS 会自动打开新聊天，其他平台请手动新建。已有聊天保留原服务商，需要继续时请切回原配置。切回 ChatGPT 会复用现有登录；尚未登录时由 Codex 自己完成登录。

选择「全部第三方 API」可汇总所有已保存密钥的配置。Codex 以「模型名 · 配置名」显示模型，按各套配置的地址、密钥、协议和思考强度发送请求。在聚合模式内换模型无需重启。若在同一聊天中改选另一家服务商，新服务商会收到该聊天的可用上下文。需要隔离上下文时，请新建聊天。

自定义 API、GLM 和 Kimi 可在“高级选项”的“支持的思考强度”中按模型勾选服务商支持的档位。保存并切换到该配置后，可在 Codex 的模型菜单中选择档位。

使用兼容 CodeBuddy 的网关时，选择「自定义 API」，填写服务商提供的地址，在「高级选项 → 接口协议」选择「CodeBuddy 网关」。支持账号登录的网关可点「登录」在浏览器完成登录：不需要 API Key，登录后会自动读取网关的模型目录，并按目录写入模型列表、最大上下文窗口和图片输入能力；访问令牌到期前自动刷新，登录凭据用系统加密单独保存在本机。登录失效时若已保存 API Key，会自动改用 API Key。其他兼容网关仍可只填写 API Key 并手动填写模型 ID。图片输入、思考强度和上下文长度可按模型配置。单独配置和「全部第三方 API」均支持这类连接。点击「测试」会对所选模型发送最多 16 个输出 token 的简短请求，按服务商规则计费。

v0.3.2 起，可在「管理配置 → 目标 API 配置 → 高级选项 → 图片输入」为每个模型单独开启图片输入。先填入或发现模型 ID，再设置对应模型。未单独设置的模型沿用默认能力。保存后，切回该配置或「全部第三方 API」，Codex 会按新的模型能力识别图片。此设置需要服务商及目标模型实际支持图片输入，视觉能力需通过实际图片请求验证。

API 用量从 v0.3.1 开始按服务商返回的数据累计，仅在本地保存模型、配置标识和用量计数。缓存命中率等于命中的输入 token 数除以明确报告缓存用量的输入 token 数。缺少缓存数据的请求仍计入总 token 用量。ChatGPT 订阅用量由 ChatGPT 管理。

默认使用 `$CODEX_HOME`，否则使用 `~/.codex`。全局配置也会影响共用此目录的 CLI / IDE。程序不会修改 `auth.json`，也不会读取或重写操作系统中的 Codex 登录凭证。切换到 ChatGPT 会设置 `forced_login_method = "chatgpt"`，避免静默使用 OpenAI API 计费。

API 模式下需要保持 AgentSwitcher 驻留。主动退出会提示连接中断，重新打开后恢复原端口；如果端口被其他程序占用会报告错误。编辑或删除正在使用的配置前，请先切到 ChatGPT 或另一套配置。聚合模式下更改配置也需要先切走。OpenAI 兼容协议的测试和自动发现查询模型目录，CodeBuddy 协议的连接验证发送简短推理请求。关闭配置管理窗口会隐藏窗口并保留未保存草稿；有未保存改动时，切到其他配置会提示确认丢弃。

### 上下文管理与反复压缩

在“管理配置 → 选择 API 配置 → 上下文管理”中选择模型，可以分别填写上下文窗口和自动压缩阈值，单位均为 tokens。留空使用默认值，也可以恢复当前模型的默认值；其他模型的设置保持独立。保存后，下一次切换到该配置或「全部第三方 API」并重启 Codex 时生效，独立实例也使用相同的模型设置。正在使用的配置需要先切换主窗口，并停止使用该配置的独立实例，才能编辑。

未设置时，内置 DeepSeek Flash / V4 Pro 使用 1,048,576 tokens，其他模型沿用保守的 131,072 tokens。Codex 按窗口的 95% 计算可用预算；自动压缩阈值留空时由客户端决定，手动填写时必须为正整数且不超过可用预算。设置写入各模型的目录元数据，避免切换模型后仍使用上一个模型的全局窗口覆盖。切回 ChatGPT 会恢复切换前的全局上下文设置。

如果每次工具调用后都出现“上下文已自动压缩”，需要同时检查窗口大小和固定开销。系统指令、插件 / MCP 工具定义、历史和子智能体消息都会占用上下文；压缩历史后，固定指令和工具定义仍会随下一次请求发送。例如 128K 窗口的可用预算约 124,518 tokens，如果每次请求已占 118K，压缩历史也只能腾出很少空间。缓存 tokens 仍占上下文，不能从预算中扣除。

请根据服务商、模型及当前 API 套餐实际支持的容量填写窗口；填写更大的数字不会扩大服务商的真实上限。若服务商支持更大窗口，可以修正保守的默认值；若实际窗口只有 128K，可减少当前聊天启用的插件 / MCP，缩短项目指令和工具输出，并减少并行子智能体。单纯把压缩阈值推到窗口边缘会减少输出余量，不能消除固定开销。

Codex 的上下文窗口与自动压缩参数说明见[官方配置参考](https://developers.openai.com/codex/config-reference/)。本功能使用按模型的目录元数据，不要求手动修改全局 TOML 参数。

### 同时运行两套桌面配置（实验性）

在主面板的 ChatGPT 或已保存密钥的 API 配置卡片上点击“独立启动”。主窗口继续使用当前配置，额外窗口使用所选配置；也可以让两个窗口使用同一套 API 配置，再分别在 Codex 中选择该配置启用的不同模型。当前最多管理一个额外实例。需要更换额外窗口的配置时，先在独立实例状态区域点击停止，再启动目标配置。停止会中断该窗口的任务，请先保存工作。

额外实例使用 AgentSwitcher 应用数据目录下独立的 `instances/<配置 ID>/codex` 和 `desktop` 目录，不复制主窗口的登录凭证、聊天、MCP 或其他配置。选择 ChatGPT 时可能需要在独立窗口重新登录。停止后保留聊天和目录，下次启动同一配置可以继续使用。主窗口的配置切换和重启只影响主实例；额外实例使用的配置需先停止才能编辑或删除，运行期间也不能修改桌面应用路径。

额外 API 实例拥有独立的本机代理、端口和令牌，继续复用加密保存的服务商密钥。保持 AgentSwitcher 运行才能使用两个实例的 API 连接；退出或更新会断开所有本机代理，重新打开时恢复已保存的端口，不自动关闭或重新启动 Codex 窗口。

支持 macOS 和 Windows 常规桌面安装；Microsoft Store 版不能可靠传递实例隔离参数，暂不支持双开。此功能依赖桌面客户端的独立数据目录支持，已只读核对本机 ChatGPT 26.1021.31345 的对应实现；其他版本和 Windows 常规安装仍需实际双窗口验收。自动化验证使用模拟进程和本地代理，不会为了测试退出现有 Codex 或发送付费推理请求。

加载失败或操作仍在等待时，也可以点击关闭按钮收起窗口。保存或切换尚未完成时，退出会明确提示等待；完成后可再次退出。系统确认框会显示在所属窗口上方，避免被置顶面板遮挡。

应用更新从本项目的 GitHub Releases 获取最新正式版。打开“管理配置 → 通用设置 → 应用更新”，依次点击“检查更新”“下载更新”和“安装并重启”；检查和下载期间仍可收起窗口。安装前请保存草稿，安装期间 API 连接会短暂中断，已保存的配置与密钥会保留。macOS 校验应用后在退出时替换当前 `.app`，新版本成功启动后清理旧版备份；Windows 启动原位升级安装程序。开发模式可以检查版本，安装更新需要已打包的应用。从磁盘映像或受限目录启动的应用，请先安装到可写的位置，也可以通过“查看发布页”手动安装。

0.2.1 起不再失焦收起主面板，旧版启用过此选项的设置也会自动按新行为处理，已有配置和加密密钥保持不变。屏幕分辨率或缩放变化时只调整面板位置，不会抢回其他应用的焦点。

升级到 0.2.0 后，原有 DeepSeek 配置和加密密钥会迁移保留，无需重新输入。每套配置拥有独立的模型目录；在 Codex 内可选择该配置启用的模型，代理按每次请求的模型转发。原有 DeepSeek 的 Flash 和 Pro 会继续同时显示。如果你指定了其他模型目录文件，应用会保留该文件。

## 切换后旧聊天仍报 ChatGPT 模型不支持

如果切换到 DeepSeek 后，已有聊天出现 `The 'deepseek-flash' model is not supported when using Codex with a ChatGPT account.`，原因通常是 Codex 为每个聊天保存了 `model_provider`。原先通过 ChatGPT 创建的聊天仍使用 `openai` 连接，而切换后的全局默认模型已变为 `deepseek-flash`，两者不匹配。重启应用不会迁移该聊天的服务商连接。

请在新聊天中使用目标配置。0.2.7 起，macOS 在实际切换配置后自动打开 Codex 模式的新聊天；Windows 等其他平台请手动新建，普通重启不会打开新聊天。如需继续旧聊天，请切回创建它时的原配置。API 模式下保持 AgentSwitcher 驻留。不需要删除 `auth.json`、退出账号或修改聊天历史；AgentSwitcher 也不会执行这些操作。

## 实现与验证边界

- Windows 同时检测常规安装和 Microsoft Store 安装，只匹配桌面进程的完整路径，排除独立 CLI 与 Electron 子进程。用户确认切换或重启后，正常退出超时会重新核对进程路径，再对剩余桌面主进程使用 `taskkill /PID ... /T /F`；不会按进程名称批量结束。macOS 对目标主进程先发送 SIGTERM，超时后发送 SIGKILL，通过 LaunchServices 启动。强制终止后仍未退出时中止切换，保留原配置。
- 启动时自动恢复未完成事务只尝试正常退出，不会在后台强制终止桌面应用。
- 如启动时自动恢复因桌面程序拒绝正常退出而失败，请先手动退出桌面程序，再重新打开 AgentSwitcher；未完成的恢复日志会保留。
- Microsoft Store 激活无法可靠传递自定义 `CODEX_HOME`，初版因此只支持该安装方式的默认 `~/.codex`。需要自定义目录时使用常规桌面安装。
- 模型目录要求 Codex 0.144.0 或更新版本。模型能力和支持范围以服务商及客户端版本为准。DeepSeek 使用对应模型元数据，其他配置默认采用保守的文本能力描述，可在高级选项按模型开启图片输入。代理使用当前配置启用的模型。
- Chat Completions 适配支持文本、图片、函数工具、自定义工具和流式事件。服务商原生托管工具、加密历史、`previous_response_id` 和部分文件/音频输入无法通过通用适配表达时会明确报错。初版关闭内置网页搜索；不能保证所有仅提供地址和密钥的服务都实现 Codex 需要的完整工具能力。
- 内联 TOML 表中不能安全增删的目标字段会返回格式错误，不覆盖原配置。首次切换前可打开配置目录，手动将这些目标字段改为常规表。
- 自动恢复只会在当前文件与事务写入版本一致时执行；外部编辑产生冲突时保留文件并报错。完整恢复日志在应用数据目录的加密 `settings.json` 内。
- 开机启动仅在打包安装后可用。系统加密不可用或已有密钥不能解密时，程序保留密文并阻止覆盖。
- 自动化测试使用临时目录、模拟 Codex 进程及本地 HTTP 服务；Electron 烟测仅检查真实 IPC、界面和系统加密，不会退出你正在使用的 Codex，也不会调用付费模型。Windows/macOS 真机的登录、实际服务商请求与代码签名分发仍需对应环境验收。

## 目录

```text
electron/              托盘、IPC、配置事务、系统存储
electron/platform/     Windows / macOS 进程适配
electron/bridge/       本机 Responses API 凭证代理
renderer/              React 双语界面
shared/                主进程 / 界面类型契约
tests/                 配置、存储、代理、事务和进程测试
scripts/               图标生成、真实 Electron 烟测
```

配置依据：[OpenAI 配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)、[OpenAI 登录与凭证存储](https://learn.chatgpt.com/docs/auth)、[DeepSeek 官方 Codex 集成](https://api-docs.deepseek.com/quick_start/agent_integrations/codex/)、[GLM 官方 Codex 集成](https://docs.bigmodel.cn/cn/coding-plan/tool/codex)、[Kimi 官方 Codex 集成](https://platform.kimi.ai/docs/guide/codex-kimi)。模板地址和模型可随时在配置管理中修改，请使用与你的服务商账号和套餐匹配的接口。

## English

AgentSwitcher is a local desktop tray utility for Windows and macOS. Switch Codex between ChatGPT sign-in, All third-party APIs, and standalone API configurations. In All third-party APIs mode, choose a model from any configuration with a saved key in Codex without restarting. Model names include the configuration name, and requests use that configuration's URL, encrypted key, protocol and reasoning settings. Start a new chat to keep context separate when changing providers. A separate window manages DeepSeek, GLM, Kimi and custom providers. AgentSwitcher includes Chinese and English UI, model discovery, conflict detection, atomic updates, rollback and crash recovery.

Run `pnpm install && pnpm dev`. Build with `pnpm build`, run tests with `pnpm test`, and package on the target OS using `pnpm dist:win` or `pnpm dist:mac`. Output goes to `release/`. Keep AgentSwitcher running while an API profile is active; switch away before editing it. Existing ChatGPT credentials are reused without editing the native credential cache. Finish running Codex tasks before switching.

Use a new chat after switching providers. On macOS, changing configurations automatically opens a new chat; on other platforms, create one manually. A normal restart does not open a new chat. Existing chats retain their saved `model_provider`, so a ChatGPT chat can still use `openai` after the global model changes to DeepSeek. This mismatch causes errors such as `The 'deepseek-flash' model is not supported when using Codex with a ChatGPT account.` Switch back to the original configuration to continue an earlier chat. There is no need to delete `auth.json`, sign out, or edit chat history; AgentSwitcher leaves them intact.

The loopback proxy forwards native Responses API requests or adapts them to OpenAI-compatible Chat Completions. Automatic model discovery uses `/models`; custom services without discovery require manual model IDs. Your actual key is never written to Codex configuration or renderer storage. There is no AgentSwitcher cloud service. Platform login, real provider inference and signed distribution require acceptance testing on each target OS.

CodeBuddy gateways use the Custom API template with the CodeBuddy protocol. Gateways with account sign-in can be connected through the browser: no API key is needed, the gateway model catalog is loaded automatically along with each model's largest context window and image support, and access tokens refresh automatically. The sign-in is stored separately with system encryption. If a saved API key exists, it is used when the sign-in lapses. Other compatible gateways can still use an API key with manual model IDs.

Open Manage configurations → API usage to see cumulative third-party tokens by configuration and model. Local tracking starts with v0.3.1. The cache hit rate divides cached input tokens by input tokens from requests that reported a cache count. ChatGPT manages subscription usage separately.

Starting with v0.3.2, open Manage configurations → the target API configuration → Advanced options → Image input to enable images separately for each model. Discover models first or enter their IDs manually, then set the relevant models; models without an override keep their default capabilities. Save and switch back to that configuration or All third-party APIs so Codex reads the updated capabilities. The provider and selected model must support image input. Model discovery only queries the model list and does not test vision capabilities.

Version 0.2.8 fixes local validation rejecting explicitly entered `http://` intranet API URLs before a request was sent. HTTP and HTTPS now work consistently for validation, model discovery, saving and reloading profiles, and proxy forwarding. URLs with embedded credentials, query parameters or fragments remain rejected, and requests do not follow redirects. Prefer HTTPS; HTTP sends API keys and request content in plaintext and should only be used on trusted networks.

Use **Context management** in the configuration editor to set each model's context window and automatic compaction threshold. Blank fields keep defaults; custom thresholds must fit within the 95% usable budget. Save and switch to the configuration to apply. Use the provider's actual supported capacity: changing metadata does not expand its limits. Instructions and tool definitions still occupy context after history compaction, so reduce enabled plugins or MCP tools when fixed overhead nearly fills the window.

Experimental parallel desktop support: use **Launch separately** on a profile card to open one additional Codex instance with its own configuration, chat data and API proxy. Switching or restarting the primary instance leaves it running. Stop the additional instance before changing its profile or desktop app path. Its chat data is retained; ChatGPT may require a separate sign-in. Keep AgentSwitcher running for all API connections. macOS and regular Windows desktop installations are supported by the launcher; Microsoft Store installations are excluded. Client compatibility and actual parallel desktop operation still require acceptance testing.
