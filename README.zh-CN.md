# whim-multi-dsh

[English](README.md)

whim-multi-dsh 是一个 DeepSeek Harness（DSH）插件，提供浏览器端的「本地执行」开关、用于配对和执行的 Go 代理，以及 `whim_remote_*` 工具。

- **A 端**运行 DSH，保存对话，并提供 Web 页面和 WebSocket 转发。
- **B 端**运行代理，并在浏览器打开 A 提供的 DSH 页面。配对后，代理主动连向 A。开启「本地执行」后，DSH 的内置 `read`、`write` 和 `edit` 会通过这条连接操作 B 上的项目文件。

## 目录结构

| 路径 | 用途 |
| --- | --- |
| `plugin/` | DSH 插件入口、运行时上下文和工具定义 |
| `broker/` | WebSocket 连接、项目同步、远程文件工具和 DSH 文件系统适配 |
| `client/` | 浏览器界面、连接状态和样式 |
| `agent/` | B 端 Go 代理，包含配对、文件操作、同步、命令执行和配置模板 |
| `build.mjs`、`package.json`、`package-lock.json`、`cordis.patch.yml` | 插件构建、依赖和 DSH 注册配置 |

插件构建输出到 `dist/`，安装包 `.tgz` 生成在仓库根目录。B 端代理从可执行文件所在目录读取 `config.yaml`，默认也在该目录下创建 `data/`。仓库提供的配置模板为 `agent/config.yaml.example`。

## 环境要求

- A 端使用 DSH `0.2.2-rc.5`。插件依赖该版本提供的 Cordis 加载器、文件系统和工具接口。
- 构建插件需要 Node.js 24 或更高版本及 npm。当前开发环境的 Node.js 安装在 `/home/codex/node24/bin`。
- 构建代理需要 Go。当前开发环境的 Go 安装在 `/home/codex/go/bin`。
- 跨网络使用时，B 端需要能够访问 A 的 `wss://` 地址。

## 在 A 端安装插件

在仓库根目录执行：

```sh
export PATH="/home/codex/node24/bin:$PATH"
npm ci
npm run typecheck
npm run package:local
dsh plugin --profile web add ./whim-multi-dsh-0.1.7.tgz
```

安装完成后重启 DSH。请使用 `.tgz` 安装。直接安装源码目录会产生 `link:` 依赖，DSH 加载插件时可能找不到 `@deepseek-ai/schemastery` 等宿主依赖。

如果此前通过 `link:` 安装过，先删除旧条目，再安装打包版本：

```sh
dsh plugin --profile web remove whim-multi-dsh
dsh plugin --profile web add ./whim-multi-dsh-0.1.7.tgz
dsh plugin --profile web list
```

插件在 DSH 已有的 Web 端口上注册 `/whim-agent`。如果前面有 Nginx，将该路径转发到承载 DSH 页面的同一上游，并传递 WebSocket 升级需要的 `Upgrade` 和 `Connection` 请求头。跨网络部署时，在反向代理终止 TLS，使用 `wss://`，并通过防火墙限制来源。

共享令牌通常从 DSH 页面设置。无浏览器配置场景可用 `WHIM_DSH_TOKEN` 作为 A 端的备用配置。需要列出项目或从 A 同步到 B 时，在启动 DSH 的环境中设置项目父目录：

```sh
export WHIM_DSH_SOURCE_ROOT=/path/to/dsh-project-folders
```

父目录的直接子目录是候选项目。仅使用 B 上已有的项目文件时，可以省略此环境变量。

## 在 B 端构建和运行代理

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
| `listenHost` | 配对监听地址，默认 `127.0.0.1` |
| `listenPort` | 配对监听端口，默认 `12345` |
| `node` | 节点名称，默认使用计算机名 |
| `root` | 项目数据根目录，默认 `data`。相对路径以配置文件所在目录为准 |
| `token` | 共享令牌，须为非空字符串，并与 DSH 页面填写的值一致 |

代理在启动时创建数据根目录，在首次操作某个项目时按 DSH 的项目目录名创建对应子目录。例如项目名为 `MyDshProject`，默认工作区为 `data/MyDshProject/`。

代理向标准错误输出操作日志，包括命令及其退出状态、文件操作和同步结果。在 Linux 或 macOS 上可将日志同时保存到文件：

```sh
./whim-multi-dsh-agent 2>&1 | tee -a ./agent.log
```

## 配对与本地执行

1. 在 B 的浏览器中打开 A 提供的 DSH 页面，点击输入框旁的齿轮按钮。
2. 填写 B 的代理地址和端口，通常为 `127.0.0.1` 和 `12345`，再填写与 B 端配置一致的共享令牌。令牌长度不限。
3. 点击「保存并连接」。浏览器保存代理地址和令牌，并将共享令牌写入 A 端插件配置。HTTPS 页面访问本地代理时，浏览器可能要求授予本地网络访问权限。
4. 选择已在线的执行节点并开启「本地执行」。启用且节点在线时，输入框显示斜条纹。

浏览器从当前页面地址推导 A 的 `/whim-agent` 地址，并在配对时发送给 B。B 随后主动建立到 A 的 WebSocket 连接。网络中断后，运行中的代理会尝试重连。代理进程重启后，B 上的浏览器会用已保存的设置重新配对，也可点击「重新连接」。

开启时，DSH 内置文件工具将会话工作区映射到 B 上的同名项目目录。相对路径以会话当前工作目录为准。写入范围仍受 DSH 文件策略约束，代理也会将文件操作限制在 B 的项目目录内。关闭后，DSH 内置文件工具恢复操作 A 的工作区。使用 `whim_remote_*` 执行需要目标节点的操作时，可以显式传入节点名。

插件会在下一次模型请求组装上下文时提供当前执行模式。启用后若 B 离线，上下文会指示模型等待节点恢复或报告不可用，避免回退到 A 写文件。

## 工具与同步

| 工具 | 用途 |
| --- | --- |
| `whim_remote_nodes` | 查看已连接的执行节点 |
| `whim_remote_projects` | 查看 A 上的候选项目及其一级目录内容 |
| `whim_remote_sync` | 将一个指定项目从 A 增量同步到 B |
| `whim_remote_shell` | 在选定项目目录中运行命令 |
| `whim_remote_list`、`whim_remote_read`、`whim_remote_write`、`whim_remote_edit` | 直接列出、读取、写入或编辑 B 的项目文件 |

**文件同步。** 设置了 `WHIM_DSH_SOURCE_ROOT` 后，可以先调用 `whim_remote_projects` 查看候选目录，再用 `whim_remote_sync` 选择一个相关项目。同步方向为 A → B，按 SHA-256 跳过内容相同的文件，忽略符号链接，并保留 B 上已有的额外文件。内置工具读取 B 缺失的文件时，如果能在 A 的同步源中定位到对应文件，插件会先复制该文件。

**直接文件操作。** `project` 使用 DSH 项目的实际目录名，`path` 使用项目内的相对路径。文本读取和编辑支持 UTF-8，默认上限为 1 MiB，`maxBytes` 最高可设为 8 MiB。写入上限为 8 MiB，传入 `overwrite=true` 才能覆盖已有文件。编辑按 `oldString` 精确匹配，多个匹配需显式指定 `replaceAll=true`，并在发布前校验文件版本。

**Shell 执行。** 目前仅 Linux 支持该操作。B 端需要安装并能运行 Bubblewrap（`bwrap`）。沙箱仅允许写入所选项目目录，Linux 运行时以只读方式挂载，保留网络访问。沙箱启动失败会拒绝执行。指定 `workdir` 时，它必须位于项目目录内。单次调用最长 10 分钟，命令的标准输出和标准错误各缓存最多 256,000 字节。Windows 和 macOS 可使用文件操作。

## 连接与权限

代理通过建立连接后的第一帧 WebSocket 消息提交令牌。B 端配对监听默认绑定回环地址，适用于浏览器和代理运行在同一台机器上的场景。请保护 `config.yaml` 中的令牌，并让代理使用权限受限的系统账号和项目数据根目录。

当前版本的命令执行没有交互式终端，也没有逐工具审批、多用户访问控制或持久化审计。网络超时时，命令可能已经开始执行。重复执行会产生额外影响的命令应先确认结果，再决定是否重试。
