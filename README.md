# whim-multi-dsh

[简体中文](README.zh-CN.md)

A DeepSeek Harness bundle that adds `whim_remote_nodes`, `whim_remote_projects`, `whim_remote_sync`, `whim_remote_shell`, and direct remote file tools (`whim_remote_list`, `whim_remote_read`, `whim_remote_write`, `whim_remote_edit`), a browser-side `本地执行` control, and a Go execution agent. When the control is enabled, DSH's native `read`, `write`, and `edit` tools use B's project filesystem through the same agent connection. DSH and conversation state stay on computer A. The Go agent on computer B opens an outbound WebSocket to A; commands and routed file operations run on B under the agent process account.

## Repository layout

| Path | Contents |
| --- | --- |
| `plugin/` | DSH lifecycle and runtime context in `index.ts`, tool schemas and handlers in `tools.ts` |
| `broker/` | Public broker API in `server.js`, with separate modules for WebSocket connections, project sync, direct file tools and the DSH filesystem adapter |
| `client/` | DSH slot registration, browser connection state, controls and styles |
| `agent/` | Go agent for B. Startup in `main.go`, with separate files for configuration, pairing, protocol, file operations, sync and shell execution. Copy `config.yaml.example` for a local configuration |
| `build.mjs`, `package.json`, `package-lock.json`, `cordis.patch.yml` | Plugin build, dependencies and DSH bundle registration |

The plugin build writes bundles to `dist/` and the installable tarball to the repository root. The agent keeps its executable, private `config.yaml` and default `data/` workspace together in `agent/` when built as shown below. Git tracks the configuration template.

## Requirements

- DSH with the Cordis plugin/bundle loader and Node.js 24+.
- This build targets DSH `0.2.2-rc.5`; the package declares that exact host version because the filesystem and tools APIs are host packages.
- Node.js 24 and npm to build the plugin (`/home/codex/node24/bin` in this development environment).
- Go to build the agent (`/home/codex/go/bin` in this development environment).
- A reachable secure WebSocket endpoint (`wss://`) for cross-network use.

## Install in DSH

Build a package tarball with Node.js 24, then install that tarball into the DSH profile. Avoid installing the checkout directory with `dsh plugin add .`: DSH records local directories as `link:` dependencies, and the linked-plugin resolver can fail to route host peer dependencies such as `@deepseek-ai/schemastery`.

```sh
export PATH="/home/codex/node24/bin:$PATH"
npm ci
npm run typecheck
npm run package:local
# Creates whim-multi-dsh-0.1.7.tgz in this directory.
dsh plugin --profile web add ./whim-multi-dsh-0.1.7.tgz
```

If the profile already has a `link:` install, remove that entry before adding the tarball, then restart DSH:

```sh
dsh plugin --profile web remove whim-multi-dsh
dsh plugin --profile web add ./whim-multi-dsh-0.1.7.tgz
dsh plugin --profile web list
```

The final `list` should no longer show `whim-multi-dsh@link:...`. Keep the tarball available when reinstalling; the installed profile owns its package copy.

The bundle inserts the host plugin and registers the broker's WebSocket upgrade route at `/whim-agent` on DSH's existing WebServer listener. The broker does not open a separate TCP port. The token can be configured from the DSH page after installation; `WHIM_DSH_TOKEN` remains an optional fallback for headless setups.

```sh
export WHIM_DSH_SOURCE_ROOT=/path/to/dsh-project-folders
```

`WHIM_DSH_SOURCE_ROOT` is optional for local execution. Native file tools use the calling session's workspace to map project files to `data/<project>` on B. Relative paths resolve against the session's current working directory. DSH can still perform host lookups such as checking ancestor Git directories. With local execution enabled, native file mutations reject targets that cannot be mapped to B. Set `WHIM_DSH_SOURCE_ROOT` when A-side project discovery or sync is needed. It should point to a directory whose direct child folders are candidate projects. The plugin exposes `whim_remote_projects` to list candidates and `whim_remote_sync` to transfer one selected project.

Restart DSH after installation. If Nginx sits in front of DSH, forward `/whim-agent` to the same DSH WebServer upstream that serves the page, and pass the WebSocket `Upgrade` and `Connection` headers. The browser derives the broker address from the DSH page origin and connects through that path. For use across networks, terminate TLS at the reverse proxy and expose only `wss://`; restrict source IPs with a firewall. Do not expose plain `ws://` to the internet.

In the DSH browser running on B, open the gear button beside the composer controls and enter B's agent address and port (normally `127.0.0.1` and `12345`) plus a non-empty shared token. There is no fixed token length. **保存并连接** writes the token into the A-side plugin's secret configuration and saves the B address and token in the browser's `localStorage`; it then pairs with B's local listener and connects to A. Set the same token in B's `config.yaml`. Pick B from the connected-node list, then turn on **本地执行**. While enabled and connected, DSH's `whim_remote_*` tools prefer that node, and the composer textarea gets diagonal stripes. Turning it off returns routing to the tool's explicitly requested node.

## Build and run B agent

```sh
cd agent
/home/codex/go/bin/go build -o whim-multi-dsh-agent .
[ -f config.yaml ] || cp config.yaml.example config.yaml
# Edit config.yaml with the same token used on A.
./whim-multi-dsh-agent
```

The agent writes action records to its console log (stderr): shell commands and exit status, file reads/writes/deletes, directory listings, and file sync outcomes. File contents and the shared token are not logged. To keep a local log file, run it with:

```sh
./whim-multi-dsh-agent 2>&1 | tee -a ./agent.log
```

The agent reads `config.yaml` from the same directory as its executable. `listenHost` defaults to `127.0.0.1`, `listenPort` to `12345`, `node` to the computer name, and `root` to `data`. `token` must match the token saved from the DSH page on A; it only needs to be non-empty. A relative `root` is resolved against the config file's directory. Keep the token private (for example, `chmod 600 config.yaml` on Linux/macOS). The URL for A is supplied by the DSH page during pairing; it is not saved in this file.

With the agent running on B, open the DSH page on B and enter B's host and port in the plugin settings. When the page is served over HTTPS, the browser may ask to allow access to the local agent. Saving the settings pairs the agent and starts its outbound connection to A. Reopening the DSH page or restarting the agent repeats pairing automatically from the saved browser settings.

By default, the agent creates and uses a `data` folder beside its executable as the data root. On the first routed filesystem operation or shell command, it automatically creates `data/<project>` using the exact DSH project folder name supplied by A. You do not need to create this project folder manually:

```text
whim-multi-dsh-agent
data/                         # created at agent startup
  MyDshProject/               # created on first operation for this project
  AnotherProject/             # created when this project is first used
```

The `project` argument to `whim_remote_shell` must be the current DSH project's folder name. The optional `workdir` is relative to that project folder. Set `root` in `config.yaml` to override the data root; it should point to the parent folder containing the project-named directories. On Windows, build with a Windows Go toolchain (`go build -o whim-multi-dsh-agent.exe .`) and keep `config.yaml` beside the `.exe`. The agent reconnects after network loss.

## Use

The input control receives the online node list from A. With **本地执行** off, DSH's built-in file tools use A's normal filesystem and remote tools need an explicit node. With it on, `read`, `write`, `edit`, and the `whim_remote_*` tools route to the selected B node. A-side project paths map to the same-named directory under B's agent data root, and tool results show the absolute path returned by B. If a requested source file exists on A but not B, the plugin transfers that one file before reading it; it does not copy the entire project automatically. Use `whim_remote_sync` when the task needs a larger project sync. Turning the control off restores A-side file operations.

The remote filesystem is mounted in place of DSH's filesystem sandbox provider; DSH keeps its native file tools, schemas, version guards, and sandbox-policy events. The agent confines routed paths to `root/<project>` and rejects symbolic links. Remote text reads are streamed in WebSocket chunks; writes use a staged transfer and atomic publication. For `workspace-write`, the plugin checks the matching A-side path against the DSH workspace before sending a mutation to B.

The plugin contributes the current execution mode as a dynamic DSH runtime-context snapshot for every model request. Enabling local execution tells the model to use B; disabling it tells the model to use A. If the selected B node is disconnected, the context tells the model not to call built-in file tools or fall back to A. A mode change applies to the next model request; clicking the toggle does not add a visible chat message or interrupt an in-flight request.

Shell commands are isolated to the selected project's directory with Bubblewrap on Linux. The project is the only writable host directory; the sandbox exposes the Linux runtime as read-only and hides home directories, sibling projects, and other host paths. Network access is retained. Linux B needs `bwrap` installed and usable by the agent account; if sandbox setup fails, the agent blocks shell execution. Windows and macOS shell execution currently fails closed, while the routed filesystem operations remain available. `workdir`, when provided, must remain inside the selected project folder. Timeout is capped at 10 minutes; stdout/stderr are bounded to 256 KB each.

When A-side project files need to be present on B, the AI can call `whim_remote_projects` to inspect candidate folder names and immediate contents, choose the folder relevant to the task, then call `whim_remote_sync` for that one folder. Sync is A→B and incremental by SHA-256: unchanged regular files are skipped, symlinks are ignored, and extra files already on B are not deleted. Files are written below `data/<project>` on B, and `whim_remote_shell` and native file tools can then use that project. The source folder should be configured on A with `WHIM_DSH_SOURCE_ROOT`.

For direct access to files already on B, use `whim_remote_list`, `whim_remote_read`, `whim_remote_write`, and `whim_remote_edit`. Each takes the exact DSH `project` folder name and a path relative to that project. Reads and edits are UTF-8 text only and default to a 1 MiB file limit; `maxBytes` can raise the limit to 8 MiB. Writes are capped at 8 MiB and refuse to overwrite an existing file unless `overwrite=true`. Edits use exact `oldString` matching; repeated matches require `replaceAll=true`. The agent checks all paths against its configured data root, so these operations do not need `WHIM_DSH_SOURCE_ROOT`, `whim_remote_sync`, or `whim_remote_shell`.

The browser setting is B's local agent address and port. A's broker endpoint is derived from the current DSH page as `/whim-agent`; the browser sends it to B during pairing, and B opens the outbound connection. The browser also reports the selected node and toggle state to A; A routes DSH tool calls over B's agent connection.

## Protocol and security

The agent sends its token in the first WebSocket frame, not in the URL. Treat every connected agent as granting the DSH host shell execution under that agent's account. The local pairing listener binds only to loopback by default; keep it there when the browser runs on B. Use a dedicated OS account and narrow workspace root, protect the token, use TLS, and firewall the broker. The sync tool transfers files from the configured A-side source root to B; review that root and the selected project folder accordingly. Direct file tools are confined to the selected project directory on B, and writes use create-only or version-checked publication. This first version has no PTY/interactive stdin, per-tool approval UI, multi-user access control, or durable audit store. A network timeout can occur after a command starts; avoid automatic retries for non-idempotent commands.
