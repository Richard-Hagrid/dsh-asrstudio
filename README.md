# dsh-asrstudio

把 [ASRStudio](https://github.com/Richard-Hagrid/ASRStudio) 的转写能力接入
[DeepSeek Harness（DSH）](https://github.com/deepseek-ai)：一个 MCP 服务器
（工具随模型就绪动态出现）+ 一个 human-only `/asr` 命令。

这个包里**只有 MCP 部分**：没有转写引擎、没有浏览器前端、没有模型权重，
也不带任何本机绝对路径。转写由本机的 ASRStudio 服务执行，插件只负责把
`python -m sensevoice_batch.mcp_stdio` 注册给 DSH。

## 要求

- Windows 10/11，DSH ≥ 0.3.0-rc.3（`dsh-mcp-manager` 随 Web/Desktop profile 提供）
- 本机已部署 ASRStudio，并且**至少启动过一次服务**
  （`scripts\run_gui.ps1`）：服务会把 checkout 路径写到
  `%USERPROFILE%\.asrstudio\home`，插件靠它定位 Python 与 `runtime\service.json`
- 模型在 ASRStudio GUI 或 `sensevoice-batch models load` 里手动加载；
  MCP 不会拉起服务，也不会加载模型

## 安装

**方式 A（插件页，推荐）**：DSH 侧边栏 **Plugins** → **Add plugin**，粘贴下面之一：

```
https://github.com/Richard-Hagrid/dsh-asrstudio
git+https://github.com/Richard-Hagrid/ASRStudio.git#path:/integrations/dsh-asrstudio
```

第二种直接装主仓库里的子目录（pnpm 的 `#path:` 语法）；它是同一个包，
只是不要求单独建仓库。装完**新开会话**，`/asr` 与 `mcp__asrstudio__*` 才会出现。

**方式 B（命令行）**：

```powershell
dsh plugin add "https://github.com/Richard-Hagrid/dsh-asrstudio" --profile desktop
```

**本地开发**：`Add plugin` 里填这个目录的绝对路径即可，本地目录是链接 checkout，
改 JS 后重启 DSH 生效。

## 定位 ASRStudio 的顺序

插件按顺序找一个含 `src\sensevoice_batch` 的目录：

1. 插件行的 `projectRoot` 配置（profile 的 `cordis.patch.yml` 里覆盖本插件的行）；
2. 环境变量 `ASRSTUDIO_HOME`；
3. `%USERPROFILE%\.asrstudio\home`（运行过一次服务后才有）。

Python 解释器按顺序取：`python` 配置 → `ASRSTUDIO_PYTHON` →
`runtime\service.json` 里记录的 `python`（自动换成同目录的 `python.exe`）→
`<checkout>\.venv\Scripts\python.exe` → `python`。

需要固定指向某个 checkout 时，在 profile 的 `cordis.patch.yml` 加：

```yaml
- id: asrstudio-command
  name: 'dsh-asrstudio'
  config:
    projectRoot: 'D:\ASRStudio'
    python: 'D:\ASRStudio\.venv\Scripts\python.exe'
```

## `/asr` 命令（human-only）

| 命令 | 作用 |
|---|---|
| `/asr` / `/asr status` | checkout、python、服务、模型、MCP 云端开关、就绪后端 |
| `/asr cloud on` | 让 MCP 暴露云端后端 |
| `/asr cloud off` | 不再暴露云端 |

命令不进入模型上下文，也不消耗 token；模型的加载/卸载仍在 ASRStudio GUI。

## 提供的工具（就绪时）

| 工具 | 作用 |
|---|---|
| `transcribe` | 提交转写任务并等待（默认 45 秒）；`backend.enum` 只含已就绪后端 |
| `job_status` | 任务状态、进度、每文件结果 |
| `wait_job` | 有界等待（最多 55 秒） |
| `cancel_job` | 取消任务 |
| `list_jobs` | 最近任务 |
| `get_result` | 取某个文件的 txt / srt / json；dual 默认返回两版，可指定 version |
| `backend_status` | 服务、模型、四端就绪状态、MCP 云端开关 |

资源 `asr://models` 返回模型/就绪/云端状态的 JSON。没有本地模型且云端未开启时
`tools/list` 为空，这是预期：工具随模型状态动态出现。

## 后端与隐私

- `backend=local`（默认）：完全离线，使用本机 GPU 与本地 SenseVoiceSmall。
- `backend=cloud`：把抽出的音轨上传到 SiliconFlow；只返回文本，没有
  SRT、分段、情绪或事件。视频只上传音轨，画面不会离开本机。
- `backend=qwen3`：本机 Qwen3-ASR-1.7B（BF16），文本更准；无 SRT/时间戳。
- `backend=dual`：Qwen3 + SenseVoice 两版结果（txt 按模型分文件、JSON `versions`）。
- MCP 进程本身不持有云端密钥；密钥由本地服务从环境变量或
  `%USERPROFILE%\.sensevoice\credentials.json` 读取。
- 本地服务只监听 `127.0.0.1` 并需要 token，不是对外网络服务。

## 排障

- **`/asr` 说“checkout not found”**：先运行一次 `scripts\run_gui.ps1`（写 marker），
  或设置 `ASRSTUDIO_HOME`，然后重启 DSH。
- **MCP 连接失败（状态在 MCP 面板可见）**：确认 `python -m sensevoice_batch.mcp_stdio`
  能跑起来；通常是选错了 Python（没装 `sensevoice_batch` 的那个），用上面的配置固定它。
- **工具不出现**：`/asr status` 看 `mcp tools:`；没有模型就绪时为空是预期。
- **工具报 “service unavailable”**：服务没在跑；先 `scripts\run_gui.ps1`。
- **第一次本地调用很慢**：加载+预热 21–27 秒，是在 GUI 点“加载”时支付的。

## 发版

这个目录本身就是仓库根：`git subtree push --prefix integrations/dsh-asrstudio <remote> main`
（或直接复制出去 `git init`）。版本号在 `package.json`，DSH 的插件页会对 Registry
来源显示版本；Git 安装没有自动更新，升级 = 卸载重装。

## 许可

MIT，见 [LICENSE](LICENSE)。
