# ASRStudio 转写（MCP + `/asr` 命令）

这个 bundle 把 ASRStudio 注册到 DeepSeek Harness：一个 MCP 服务器（工具动态出现）
和一个 human-only `/asr` 命令（模型状态、云端开关）。它不包含转写逻辑。

## 提供的能力

`/asr`（不进入模型上下文）：

```
/asr                状态
/asr cloud on       让 MCP 暴露云端
/asr cloud off      不暴露云端
```

MCP 工具（**只在有模型就绪时出现**；无本地模型且云端未开时 `tools/list` 为空）：

| 工具 | 作用 |
|---|---|
| `transcribe` | 提交转写任务并等待（默认 45 秒）；`backend.enum` 只含已就绪后端 |
| `job_status` | 查看任务状态与每文件结果 |
| `wait_job` | 有界等待（最多 55 秒） |
| `cancel_job` | 取消任务 |
| `list_jobs` | 最近任务 |
| `get_result` | 取某个文件的 txt / srt / json；dual 默认返回两版 |
| `backend_status` | 服务、模型、四端就绪状态、MCP 云端开关 |

资源 `asr://models` 给出模型/就绪/云端状态。

## 后端与隐私

- `backend=local`（默认）：完全离线，使用本机 `models/` 下的 SenseVoiceSmall。
- `backend=cloud`：把抽出的音轨上传到 SiliconFlow；只返回文本，没有 SRT/分段/情绪/事件。
- `backend=qwen3`：本机 Qwen3-ASR-1.7B BF16；只有文本，无 SRT。
- `backend=dual`：Qwen3 + SenseVoice 两版；txt 分文件、JSON `versions`，无 SRT。
- MCP 进程不持有云端密钥；密钥由本地服务读取（环境变量或 `%USERPROFILE%\.sensevoice\credentials.json`）。

## 运行前提

1. 项目环境已就绪（`.venv` 存在），且**服务至少启动过一次**——服务会把 checkout 路径
   写到 `%USERPROFILE%\.asrstudio\home`，插件靠它定位 Python 与 `runtime\service.json`。
2. **先在 GUI 或 `sensevoice-batch models` 手动加载模型**；MCP 不会自动拉起服务、
   也不会加载模型。没有模型时工具为空，`/asr status` 会说明。
3. 模型加载/预热约 21–27 秒；之后调用复用同一个服务进程。
4. 云端后端需要先保存 SiliconFlow Key；`/asr cloud on` 只控制 MCP 是否暴露它。

## 安装

在 DSH 侧边栏 **Plugins** → **Add plugin** 粘贴 `https://github.com/Richard-Hagrid/dsh-asrstudio`
（或主仓库子目录的 `git+https://github.com/Richard-Hagrid/ASRStudio.git#path:/integrations/dsh-asrstudio`）。
本地开发可直接填 `integrations/dsh-asrstudio` 的绝对路径——本地目录是链接 checkout。

插件包不含绝对路径：checkout 与 Python 在运行时解析（插件行配置 → `ASRSTUDIO_HOME` →
`%USERPROFILE%\.asrstudio\home` → `<checkout>\.venv\Scripts\python.exe`），项目移动或重建
`.venv` 后不需要改插件文件。安装或修改配置后需要重启 DSH，新会话里才会出现这些工具。

不想用插件时，也可以直接在 MCP 面板里手工加一个 stdio 服务器：名称 `asrstudio`、
命令 `<checkout>\.venv\Scripts\python.exe`、参数 `-m sensevoice_batch.mcp_stdio`、
工作目录 `<checkout>`。

## 已知限制

- 云端后端没有逐句时间戳，因此不提供 SRT；`formats` 只接受 txt/json。
- 长音频在云端按 600 秒分块，分块边界可能截断句子。
- 同一个 `AutoModel` 实例不能并发推理，本地任务串行；云端任务走独立 lane。
- 本项目不是多用户服务，服务只监听 `127.0.0.1` 并需要 token。
- 插件不含 UI 面板；界面请用 `scripts\run_gui.ps1`。

## 验证

安装后在 DSH 新会话里：

1. 先 `/asr status`：应看到服务、两个模型、MCP 云端开关。
2. 未加载模型时 `mcp__asrstudio__*` 工具列表为空（预期）。
3. 在 GUI 加载模型（或 `sensevoice-batch models load ...`），几秒后工具出现；
   `backend_status` 的 `ready_backends` 应包含 `local`/`qwen3`/`dual` 中对应项。
4. 调用 `mcp__asrstudio__transcribe`，参数 `{"inputs":["C:\\path\\to\\audio.mp3"]}`；
   长任务用返回的 job id 调 `wait_job` / `get_result`。
5. `/asr cloud on|off` 控制云端是否进入工具列表。
