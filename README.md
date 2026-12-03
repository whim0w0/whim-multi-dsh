# whim-multi-dsh

[简体中文](README.zh-CN.md)

A DeepSeek Harness bundle that adds `whim_remote_nodes`, `whim_remote_projects`, `whim_remote_sync`, `whim_remote_shell`, and direct remote file tools (`whim_remote_list`, `whim_remote_read`, `whim_remote_write`, `whim_remote_edit`), a browser-side `本地执行` control, and a Go execution agent. DSH and conversations stay on computer A. The browser on computer B connects to A and to the Go agent on computer C, relaying requests and results between them. With **本地执行** enabled, DSH's native `read`, `write`, and `edit` tools operate on C's project filesystem through the relay.

## Repository layout

| Path | Contents |
| --- | --- |
| `plugin/` | DSH lifecycle and runtime context in `index.ts`, tool schemas and handlers in `tools.ts` |
| `broker/` | Public broker API in `server.js`, with separate modules for WebSocket connections, project sync, direct file tools and the DSH filesystem adapter |
| `client/` | DSH slot registration, browser connection state, controls and styles |
| `agent/` | Go agent for C. Startup in `main.go`, with separate files for configuration, browser relay, protocol, file operations, sync and shell execution. Copy `config.yaml.example` for a local configuration |
| `build.mjs`, `package.json`, `package-lock.json`, `cordis.patch.yml` | Plugin build, dependencies and DSH bundle registration |

The plugin build writes bundles to `dist/` and the installable tarball to the repository root. The agent keeps its executable, private `config.yaml` and default `data/` workspace together in `agent/` when built as shown below. Git tracks the configuration template.

## Requirements

- DSH with the Cordis plugin/bundle loader and Node.js 24+.
- This build targets DSH `0.2.2-rc.5`. The package declares that exact host version because the filesystem and tools APIs are host packages.
- Node.js 24 and npm to build the plugin (`/home/codex/node24/bin` in this development environment).
- Go to build the agent (`/home/codex/go/bin` in this development environment).
- B's browser needs network access to A's DSH page and C's agent listener. Use secure WebSockets (`wss://`) for cross-network traffic.

## Install in DSH

Build a package tarball with Node.js 24 and install it into the DSH profile. DSH records local directories as `link:` dependencies. The linked-plugin resolver can fail to route host peer dependencies such as `@deepseek-ai/schemastery`.

```sh
export PATH="/home/codex/node24/bin:$PATH"
npm ci
npm run typecheck
npm run package:local
# Creates whim-multi-dsh-0.1.8.tgz in this directory.
dsh plugin --profile web add ./whim-multi-dsh-0.1.8.tgz
```

If the profile already has a `link:` install, replace that entry with the tarball using the commands below.

```sh
dsh plugin --profile web remove whim-multi-dsh
dsh plugin --profile web add ./whim-multi-dsh-0.1.8.tgz
dsh plugin --profile web list
```

The final `list` should show the packaged `whim-multi-dsh` version. The browser relay in 0.1.8 requires both the new DSH bundle on A and the new agent executable on C. Restart DSH after installing the bundle, then reload the DSH tab.

The bundle inserts the host plugin and registers the broker's WebSocket upgrade route at `/whim-agent` on DSH's existing WebServer listener. The broker shares DSH's existing TCP port. Configure the token from the DSH page or set `WHIM_DSH_TOKEN` as an optional fallback on A.

```sh
export WHIM_DSH_SOURCE_ROOT=/path/to/dsh-project-folders
```

`WHIM_DSH_SOURCE_ROOT` is optional for local execution. Native file tools use an explicit calling session workspace to map project files to `data/<project>` on C; DSH's ambient process cwd is not inferred as an agent project. When a source root is configured, the workspace must be a verified project under it (or the explicitly selected single-project root). Relative paths resolve against the session's current working directory. DSH can still perform host lookups such as checking ancestor Git directories. With local execution enabled, native file mutations reject targets that cannot be mapped to C. Set `WHIM_DSH_SOURCE_ROOT` when A-side project discovery or sync is needed. It should point to a directory whose direct child folders are candidate projects. The plugin exposes `whim_remote_projects` to list candidates and `whim_remote_sync` to transfer one selected project.

If Nginx sits in front of DSH, forward `/whim-agent` to the same DSH WebServer upstream that serves the page and pass the WebSocket `Upgrade` and `Connection` headers. B connects to `/whim-agent` at the current DSH page origin. C only needs to accept the connection from B, so A's loopback address or a tunnel available only on B can still serve the DSH page.

## Build and run the agent on C

```sh
cd agent
/home/codex/go/bin/go build -o whim-multi-dsh-agent .
[ -f config.yaml ] || cp config.yaml.example config.yaml
# Edit config.yaml with the same token used on A.
./whim-multi-dsh-agent
```

The agent logs shell commands, exit status, file operations and sync outcomes to stderr. Use the following command to keep a local log file.

```sh
./whim-multi-dsh-agent 2>&1 | tee -a ./agent.log
```

The agent reads `config.yaml` next to the executable and accepts browser WebSockets at `/relay`.

| Setting | Value |
| --- | --- |
| `listenHost` | Listener address. The default is `127.0.0.1` for a browser on the same computer. For a browser on B, use a LAN address on C that B can reach and allow B through C's firewall. |
| `listenPort` | Listener port. The default is `12345`. |
| `token` | Non-empty shared token that matches the value in the DSH page. |
| `node` | Execution node name. The default is the computer name. An existing name is fine. |
| `root` | Project data directory. The default is `data`, relative to the executable. |
| `is_sandbox` | Shell isolation for Linux and Windows. The default is `true`. Set to `false` to run shell commands with the agent account's permissions. Restart the agent after changing it. |
| `tlsCertFile`, `tlsKeyFile` | Optional TLS certificate and private key for `wss://`. Set both together. Relative paths resolve alongside `config.yaml`. |

For a secure connection from an HTTPS DSH page to C, use a certificate trusted by B's browser on the agent listener or on a reverse proxy that forwards WebSocket upgrades for `/relay` to C. Use the hostname covered by that certificate in the plugin settings. The browser may also request local network access.

By default, the agent creates and uses a `data` folder beside its executable as the data root. On the first routed filesystem operation or shell command, it automatically creates `data/<project>` using the exact DSH project folder name supplied by A.

```text
whim-multi-dsh-agent
data/                         # created at agent startup
  MyDshProject/               # created on first operation for this project
  AnotherProject/             # created when this project is first used
```

The `project` argument to `whim_remote_shell` must be the current DSH project's folder name. The optional `workdir` is relative to that project folder. To override the data root, set `root` in `config.yaml` to the parent of the project folders. On Windows, build with a Windows Go toolchain (`go build -o whim-multi-dsh-agent.exe .`) and keep `config.yaml` beside the `.exe`.

## Use

On B, open the DSH page and click the gear beside the composer. The saved agent address, port and token fields still apply. For a LAN setup, enter C's reachable address in the agent address field and its listener port in the port field. For TLS, enter `wss://agent.example.com` in the address field and the TLS listener port in the port field. Use the same shared token as C's `config.yaml`.

Click **保存** to save the address and token in the browser and write the shared token into A's plugin configuration. Click **本地执行** to start connecting. The browser gives the agent and DSH up to 10 seconds to connect and confirm the execution node. Once they confirm, local execution activates and the composer displays diagonal stripes. A failed attempt leaves local execution off.

Keep the DSH tab open during execution. B reconnects after a network interruption while local execution remains on. Turning off **本地执行** closes the relay. Click **本地执行** again after reopening the page to use the saved settings. An operation C already received can still finish after a disconnect.

With **本地执行** off, DSH's built-in file tools use A's workspace. Remote operations that need a destination take an explicit node. With it on, `read`, `write`, `edit` and the `whim_remote_*` tools that take a node use the selected execution node. A-side project paths map to the same-named directory under C's agent data root, and results show C's absolute paths. When a requested file is missing on C and available in A's configured sync source, the plugin transfers that file before reading it. Use `whim_remote_sync` to transfer a selected project.

The remote filesystem implements DSH's filesystem provider interface. The agent confines routed paths to `root/<project>` and rejects symbolic links. Remote text reads stream in WebSocket chunks. Writes use a staged transfer and atomic publication. For `workspace-write`, the plugin checks the matching A-side path against the DSH workspace before sending a mutation to C.

The plugin contributes the current execution mode as a dynamic DSH runtime-context snapshot for every model request. The context identifies A or the selected C node and tells the model to wait or report the selected node as unavailable if the relay is disconnected. A mode change applies to the next model request.

Shell commands require `workdir` to stay inside the selected project. The timeout is capped at 10 minutes, and stdout and stderr are each buffered up to 256,000 bytes. With `is_sandbox: true`, the agent blocks shell execution if it cannot set up isolation.

- **Linux** uses Bubblewrap (`bwrap`) to make the selected project the only writable host directory, with network access retained.
- **Windows** has an AppContainer test backend for Windows 10 version 1703 or later. It requires a local NTFS project directory and permission for the agent account to set its file and directory security. The agent grants access for the duration of the command and removes those grants afterward. Projects with reparse points, including junctions and symbolic links, or hard links are rejected. The restricted process has no network capability. The agent uses system PowerShell by default. Set `windowsShell: "cmd"` in `config.yaml` to use Command Prompt. Existing browser relay settings apply.
- **macOS** supports routed filesystem operations.

When A-side project files are needed on C, call `whim_remote_projects` to inspect candidate folders and their immediate contents, then use `whim_remote_sync` for the selected folder. Sync goes from A through B to C. It uses SHA-256 to skip unchanged regular files, ignores symlinks, and keeps extra files on C. Files are written below `data/<project>` on C. Configure the source folder on A with `WHIM_DSH_SOURCE_ROOT`.

For direct access to files already on C, use `whim_remote_list`, `whim_remote_read`, `whim_remote_write`, and `whim_remote_edit`. Each takes the exact DSH `project` folder name and a path relative to that project. Reads and edits support UTF-8 text and default to a 1 MiB file limit. `maxBytes` can raise the limit to 8 MiB. Writes are capped at 8 MiB and refuse to overwrite an existing file unless `overwrite=true`. Edits use exact `oldString` matching. Repeated matches require `replaceAll=true`. The agent checks all paths against its configured data root, so these operations do not need `WHIM_DSH_SOURCE_ROOT`, `whim_remote_sync`, or `whim_remote_shell`.

## Protocol and security

The browser authenticates both endpoints with the shared token in WebSocket messages. Keep the token private, use TLS over untrusted networks and restrict access to the agent port. Run the agent under a dedicated OS account with a project data root limited to the workspaces it needs. Direct file tools are confined to the selected project directory on C, and writes use create-only or version-checked publication. Commands can execute after a connection drops or a request times out. Check the result before retrying an operation with side effects.
