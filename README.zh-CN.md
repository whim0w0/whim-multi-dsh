# whim-multi-dsh

[English](README.md)

whim-multi-dsh 是一个 DeepSeek Harness（DSH）插件，提供浏览器端的「本地执行」开关、Go 执行代理和 `whim_remote_*` 工具。

- **A 端**运行 DSH，保存对话，并提供 Web 页面和 `/whim-agent`。
- **B 端**在浏览器打开 DSH 页面。浏览器同时连接 A 和 C，在两条 WebSocket 之间转发请求和结果。
- **C 端**运行 Go 代理，监听 `/relay`。开启「本地执行」后，DSH 的内置 `read`、`write` 和 `edit` 会通过 B 的浏览器操作 C 上的项目文件。

## 目录结构

| 路径 | 用途 |
| --- | --- |
| `plugin/` | DSH 插件入口、运行时上下文和工具定义 |
| `broker/` | WebSocket 连接、项目同步、远程文件工具和 DSH 文件系统适配 |
| `client/` | 浏览器界面、连接状态和样式 |
| `agent/` | C 端 Go 代理，包含浏览器中继、文件操作、同步、命令执行和配置模板 |
| `build.mjs`、`package.json`、`package-lock.json`、`cordis.patch.yml` | 插件构建、依赖和 DSH 注册配置 |

插件构建输出到 `dist/`，安装包 `.tgz` 生成在仓库根目录。C 端代理从可执行文件所在目录读取 `config.yaml`，默认也在该目录下创建 `data/`。仓库提供的配置模板为 `agent/config.yaml.example`。

## 环境要求

- A 端使用 DSH `0.2.2-rc.5`。插件依赖该版本提供的 Cordis 加载器、文件系统和工具接口。
- 构建插件需要 Node.js 24 或更高版本及 npm。当前开发环境的 Node.js 安装在 `/home/codex/node24/bin`。
- 构建代理需要 Go。当前开发环境的 Go 安装在 `/home/codex/go/bin`。
- B 的浏览器需要能访问 A 的 DSH 页面和 C 的代理端口。跨网络时使用 `wss://`。

## 在 A 端安装插件

在仓库根目录执行以下命令。

```sh
export PATH="/home/codex/node24/bin:$PATH"
npm ci
npm run typecheck
npm run package:local
dsh plugin --profile web add ./whim-multi-dsh-0.1.8.tgz
```

0.1.8 的浏览器中继要求同时更新 A 的插件和 C 的代理。安装插件后重启 DSH，再刷新 B 的 DSH 页面。请使用 `.tgz` 安装。直接安装源码目录会产生 `link:` 依赖，DSH 加载插件时可能找不到 `@deepseek-ai/schemastery` 等宿主依赖。

如果此前通过 `link:` 安装过，先删除旧条目，再用以下命令安装打包版本。

```sh
dsh plugin --profile web remove whim-multi-dsh
dsh plugin --profile web add ./whim-multi-dsh-0.1.8.tgz
dsh plugin --profile web list
```

插件在 DSH 已有的 Web 端口上注册 `/whim-agent`。如果前面有 Nginx，将该路径转发到承载 DSH 页面的同一上游，并传递 WebSocket 升级需要的 `Upgrade` 和 `Connection` 请求头。B 从当前页面地址推导 A 的 `/whim-agent` 地址。A 仍可监听 `127.0.0.1:1411`，B 可沿用现有隧道或反向代理访问页面。

共享令牌通常从 DSH 页面设置。也可以用 `WHIM_DSH_TOKEN` 作为 A 端的备用配置。需要列出项目或从 A 同步到 C 时，在启动 DSH 的环境中设置项目父目录。

```sh
export WHIM_DSH_SOURCE_ROOT=/path/to/dsh-project-folders
```

父目录的直接子目录是候选项目。仅使用 C 上已有的项目文件时，可以省略此环境变量。

## 在 C 端构建和运行代理

```sh
cd agent
/home/codex/go/bin/go build -o whim-multi-dsh-agent .
[ -f config.yaml ] || cp config.yaml.example config.yaml
# 编辑 config.yaml 中的 token 后再启动
./whim-multi-dsh-agent
```

在 Windows 的 `agent/` 目录中，可用 `go build -o whim-multi-dsh-agent.exe .` 构建。将 `config.yaml` 放在 `.exe` 同目录。

| 配置项 | 用途 |
| --- | --- |
| `listenHost` | 代理的监听地址，默认 `127.0.0.1`。B、C 分开时，填 C 上 B 可以访问的局域网 IP，并在 C 的防火墙放行来自 B 的连接 |
| `listenPort` | 代理的监听端口，默认 `12345` |
| `node` | 节点名称，默认使用计算机名。可沿用原值 |
| `root` | 项目数据根目录，默认 `data`。相对路径以配置文件所在目录为准 |
| `is_sandbox` | Linux 和 Windows 的 Shell 沙箱开关，默认 `true`。设为 `false` 时，Shell 以代理账号的权限运行。修改后重启代理 |
| `windowsShell` | Windows 上的 Shell，默认 `powershell`。用命令提示符时填 `cmd` |
| `token` | 共享令牌，须为非空字符串，并与 DSH 页面填写的值一致 |
| `tlsCertFile`、`tlsKeyFile` | 可选的 TLS 证书和私钥。两项一起设置。相对路径以 `config.yaml` 所在目录为准 |

从 HTTPS 页面安全连接 C 时，给代理配置 B 浏览器信任的证书，或由反向代理提供 TLS 并转发 `/relay` 的 WebSocket 升级请求。在插件中用证书覆盖的主机名连接。浏览器可能还会请求本地网络访问权限。

代理在启动时创建数据根目录，在首次操作某个项目时按 DSH 的项目目录名创建对应子目录。例如项目名为 `MyDshProject`，默认工作区为 `data/MyDshProject/`。

代理向标准错误输出操作日志，包括命令及其退出状态、文件操作和同步结果。在 Linux 或 macOS 上可用以下命令同时保存日志到文件。

```sh
./whim-multi-dsh-agent 2>&1 | tee -a ./agent.log
```

## 浏览器连接与本地执行

1. 在 B 的浏览器中打开 A 提供的 DSH 页面，点击输入框旁的齿轮按钮。
2. 沿用原来的代理地址、端口和共享令牌输入项。「执行代理地址」填 B 能访问的 C 的 IP 或主机名，「执行代理端口」填 C 的监听端口。如果使用 TLS，地址填 `wss://agent.example.com` 这类带 `wss://` 的主机地址，端口填 TLS 入口的端口。令牌与 C 的 `config.yaml` 保持一致。
3. 点击「保存」。浏览器保存地址和端口，并将共享令牌写入 A 端插件配置。
4. 点击「本地执行」后，浏览器开始连接，并显示「等待连接」。代理和 DSH 在 10 秒内确认执行节点后，开关才会开启，输入框也会显示斜条纹。连接失败时开关保持关闭。

执行期间请保持 B 的 DSH 标签页打开。「本地执行」开启期间，浏览器会在网络中断后重连。关闭开关会断开代理。重新打开或刷新页面后，点击「本地执行」即可使用已保存的配置连接。C 已收到的操作仍可能执行完成。

开启时，DSH 内置文件工具将明确的会话工作区映射到 C 上的同名项目目录。相对路径以会话当前工作目录为准。未明确会话工作区且未通过 `WHIM_DSH_SOURCE_ROOT` 验证项目时，DSH 自身进程工作目录不会被自动映射为代理项目。写入范围仍受 DSH 文件策略约束，代理也会将文件操作限制在 C 的项目目录内。关闭「本地执行」后，DSH 内置文件工具恢复操作 A 的工作区，此时需要目标节点的远程工具可显式传入节点名。

插件会在下一次模型请求组装上下文时提供当前执行模式。启用后若所选节点离线，上下文会指示模型等待节点恢复或报告不可用，避免回退到 A 写文件。

## 工具与同步

| 工具 | 用途 |
| --- | --- |
| `whim_remote_nodes` | 查看已连接的执行节点 |
| `whim_remote_projects` | 查看 A 上的候选项目及其一级目录内容 |
| `whim_remote_sync` | 将一个指定项目从 A 增量同步到 C |
| `whim_remote_shell` | 在选定项目目录中运行命令 |
| `whim_remote_list`、`whim_remote_read`、`whim_remote_write`、`whim_remote_edit` | 直接列出、读取、写入或编辑 C 的项目文件 |

**文件同步。** 设置了 `WHIM_DSH_SOURCE_ROOT` 后，可以先调用 `whim_remote_projects` 查看候选目录，再用 `whim_remote_sync` 选择一个相关项目。文件从 A 经 B 传到 C，按 SHA-256 跳过内容相同的文件，忽略符号链接，并保留 C 上已有的额外文件。内置工具读取 C 缺失的文件时，如果能在 A 的同步源中定位到对应文件，插件会先复制该文件。

**直接文件操作。** `project` 使用 DSH 项目的实际目录名，`path` 使用项目内的相对路径。文本读取和编辑支持 UTF-8，默认上限为 1 MiB，`maxBytes` 最高可设为 8 MiB。写入上限为 8 MiB，传入 `overwrite=true` 才能覆盖已有文件。编辑按 `oldString` 精确匹配，多个匹配需显式指定 `replaceAll=true`，并在发布前校验文件版本。

**Shell 执行。** 指定 `workdir` 时，它必须位于项目目录内。单次调用最长 10 分钟，标准输出和标准错误各缓存最多 256,000 字节。`is_sandbox: true` 时，代理在隔离设置失败后拒绝执行命令。

- **Linux** 使用 Bubblewrap（`bwrap`），仅将所选项目目录作为可写的宿主目录，保留网络访问。
- **Windows** 使用 AppContainer 测试版执行器。要求 Windows 10 1703 或更新版本、本机 NTFS 项目目录，以及运行代理的账号能够修改项目文件和目录的权限。代理在执行前临时授权，并在命令结束后回收授权。包含符号链接、目录联接、其他重解析点或硬链接的项目会被拒绝。Shell 使用系统 PowerShell 或 CMD，限制宿主文件写入并关闭沙盒进程的网络访问。浏览器中继继续使用已有地址、端口和令牌。
- **macOS** 支持文件操作。

## 连接与权限

B 通过 WebSocket 消息向 A 和 C 提交共享令牌。请保护 `config.yaml` 中的令牌，通过防火墙限制代理端口的访问来源，并让代理使用权限受限的系统账号和项目数据根目录。跨不受信任的网络时使用 TLS。

当前版本的命令执行没有交互式终端，也没有逐工具审批、多用户访问控制或持久化审计。网络超时时，命令可能已经开始执行。重复执行会产生额外影响的命令应先确认结果，再决定是否重试。
