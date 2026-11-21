# 本机工具清单核实（实测）

> 核实时间：2026-11-21 19:45–19:52 ｜ 环境：Windows 10 + PowerShell **5.1.19041.6157（Desktop）**（实测，非 pwsh 7）
> 纪律：本文件每条结论都对应本轮实际执行的命令，证据列给原始输出片段。探不到的写「未找到」，不写「应该装了」。

---

## 可用（含路径与版本）

| 工具 | 路径 | 版本/证据 | 典型用法一行 |
|---|---|---|---|
| git | `C:\Users\admin\AppData\Local\Programs\Git\cmd\git.exe` | `git version 2.56.0.windows.4`（exit=0） | `& 'C:\Users\admin\AppData\Local\Programs\Git\cmd\git.exe' -C E:\2 status` |
| 7z | `E:\7-Zip\7z.exe` | `7-Zip 24.09 (x64) : Copyright (c) 1999-2024 Igor Pavlov : 2024-11-29`；实测 `a`/`l` 打包与列表均 exit=0 | `& 'E:\7-Zip\7z.exe' a out.7z file` |
| tar | `C:\Windows\System32\tar.exe` | `bsdtar 3.5.2 - libarchive 3.5.2 zlib/1.2.5.f-ipp`；实测 `-cf`/`-tf` exit=0 | `& tar -cf x.tar -C dir file` |
| python | `E:\develop\Python\python.exe` | `Python 3.12.9`；`pip 24.3.1 from E:\develop\Python\Lib\site-packages\pip (python 3.12)` | `& 'E:\develop\Python\python.exe' script.py` |
| node | `E:\2\_nodebin\node.exe` | `v24.21.0`（exit=0） | `& 'E:\2\_nodebin\node.exe' x.mjs` |
| pnpm（**用 .cmd**） | `E:\2\_nodebin\pnpm.cmd` | `12.15.0`（exit=0）。⚠️ 同目录 `pnpm.ps1` 被 ExecutionPolicy 拦，见「坑」#2 | `& 'E:\2\_nodebin\pnpm.cmd' install` |
| ffmpeg | `E:\2\tools\ffmpeg\bin\ffmpeg.exe`（64,458,752 字节） | `ffmpeg version N-92722-gf22fcd4483 Copyright (c) 2000-2018`（gcc 8.2.1, 20181201 → **2018 年构建**） | `& 'E:\2\tools\ffmpeg\bin\ffmpeg.exe' -i in.mp4 -c:v libx264 out.mp4` |
| ffprobe | `E:\2\tools\ffmpeg\bin\ffprobe.exe`（80,995,328 字节） | `ffprobe version 2023-02-13-git-2296078397-essentials_build-www.gyan.dev`（**2023 构建，与 ffmpeg 代差大**） | `& 'E:\2\tools\ffmpeg\bin\ffprobe.exe' -v error -show_format -show_streams in.mp4` |
| rg（ripgrep） | `C:\Users\admin\AppData\Local\hermes\tools\ripgrep-15.2.0-win32-x64\rg.exe` | `ripgrep 15.2.0 (rev e89fff89ac)`（exit=0）；**不在 PATH** | `& 'C:\Users\admin\AppData\Local\hermes\tools\ripgrep-15.2.0-win32-x64\rg.exe' -n "pattern" .` |
| nvidia-smi | `C:\Windows\System32\nvidia-smi.exe` | `NVIDIA GeForce RTX 3060, 616.92, 12288 MiB`（驱动 616.92，显存 12 GB）；`NVIDIA-SMI 616.92` | `& nvidia-smi --query-gpu=name,memory.total --format=csv,noheader` |
| docker | `C:\Users\admin\AppData\Local\Programs\DockerDesktop\resources\bin\docker.exe` | `Docker version 29.8.2, build 7fc2dff`（exit=0）；`docker ps` exit=0 → **引擎在线**（0 个容器） | `& docker ps -a` |
| curl.exe | `C:\Windows\System32\curl.exe` | `curl 8.13.0 (Windows) libcurl/8.13.0 Schannel zlib/1.3.1 WinIDN`（Release-Date 2025-04-02） | `& curl.exe -sS -o out.bin URL` |
| Invoke-WebRequest | PowerShell 内置 cmdlet（PS 5.1） | `Get-Command Invoke-WebRequest` 命中；实测 `https://example.com` → **200**；`http://127.0.0.1:52500` → **401**（连接正常、需鉴权） | `Invoke-WebRequest -Uri URL -UseBasicParsing` |
| winget | `C:\Users\admin\AppData\Local\Microsoft\WindowsApps\winget.exe` | `Get-Command winget` 命中（仅核实存在，未执行安装） | `winget list` |

---

## 不可用 / 未找到

| 工具（命令名） | 探过哪些位置 | 结论 |
|---|---|---|
| `7z` / `7z.exe`（PATH 命令） | `Get-Command 7z`；`where.exe 7z` | **不在 PATH**。`where.exe 7z` → `INFO: Could not find files for the given pattern(s).` exit=1；直接 `& 7z` → `CommandNotFoundException`。**执行文件在 `E:\7-Zip\7z.exe`，必须写绝对路径** |
| `ffmpeg`（PATH 命令） | `Get-Command ffmpeg`；`where.exe ffmpeg` | **不在 PATH**：`where ffmpeg` exit=1。执行文件在 `E:\2\tools\ffmpeg\bin\ffmpeg.exe` |
| `ffprobe`（PATH 命令） | `Get-Command ffprobe`；`where.exe ffprobe` | **不在 PATH**：`where ffprobe` exit=1。执行文件在 `E:\2\tools\ffmpeg\bin\ffprobe.exe` |
| ffmpeg 猜测位置① `E:\ffmpeg` | `Test-Path 'E:\ffmpeg'`、`E:\ffmpeg\bin\ffmpeg.exe` | **不存在**（False） |
| ffmpeg 猜测位置② `E:\develop\ffmpeg` | `Test-Path`、`E:\develop\ffmpeg\bin\ffmpeg.exe` | **不存在**（False） |
| ffmpeg 猜测位置③ `C:\ffmpeg` | `Test-Path`、`C:\ffmpeg\bin\ffmpeg.exe` | **不存在**（False） |
| ffmpeg 猜测位置④ `%LOCALAPPDATA%\Microsoft\WinGet\Packages` | `Test-Path $env:LOCALAPPDATA\Microsoft\WinGet\Packages` → **False**；`Get-ChildItem` 无任何输出 | **该目录本身不存在**（winget.exe 在，但 WinGet\Packages 没有；没有 winget 安装产物可查） |
| `jq` | `E:\` 深 4 全盘搜 `jq.exe`；`C:\Users\admin\AppData\Local` 深 3；`C:\ProgramData` 深 3；`C:\Program Files`/`(x86)` 深 3；`C:\Program Files\Git\usr\bin\jq.exe`；`E:\develop\Python\Scripts\jq.exe` | **未找到** |
| `magick`（ImageMagick） | 同上范围；另 `C:\Program Files\ImageMagick-7*\magick.exe` | **未找到** |
| `WinRAR` | `C:\Program Files\WinRAR\WinRAR.exe`；`C:\Program Files (x86)\WinRAR\WinRAR.exe`；`C:\ProgramData` 深 3；`E:\` 深 4 | **未找到** |
| `Bandizip` | `C:\Program Files\Bandizip\Bandizip.exe`；`C:\Program Files (x86)\Bandizip\Bandizip.exe`；`C:\ProgramData` 深 3；`E:\` 深 4 | **未找到** |
| `pwsh` 7 | `Get-Command pwsh`；`where.exe pwsh` | **未安装**（where exit=1）。本会话「pwsh 工具」实测跑的是 **PowerShell 5.1 Desktop** |
| `python3` | `C:\Users\admin\AppData\Local\Microsoft\WindowsApps\python3.exe`；`python3 --version` | **不可用**：该文件 **0 字节**（Store 占位桩），执行 `--version` → exit=**9009**、无输出 |
| `unzip` | `Get-Command unzip` | **未找到**（可用 `tar -xf` 解 zip 的替代方案，本轮未实测 zip 解压） |

---

## git 仓库状态

| 目录 | 是否 git 仓库 | 证据 |
|---|---|---|
| `E:\2` | **否** | `git -C E:\2 rev-parse --is-inside-work-tree` → `fatal: not a git repository (or any of the parent directories): .git`，exit=**128**；`Test-Path E:\2\.git` → False；`Test-Path E:\2\.gitignore` → False |
| `E:\2\_dsh_memory` | **是** | → `true`，exit=0；`--show-toplevel` → `E:/2/_dsh_memory`；`rev-parse --abbrev-ref HEAD` → `master`；`log --oneline -1` → `6fc92cf chore(auto): 2026-11-21 17:45 · code · 1 个文件` |
| `E:\2\_dsh_memory\repos` | **是**（独立嵌套仓库） | → `true`，exit=0；`--show-toplevel` → `E:/2/_dsh_memory/repos`；HEAD → `master`；`log --oneline -1` → `d20e997 chore(auto): 2026-11-21 19:45 · data · 8 个文件`；父仓库 `check-ignore -v repos` → `.gitignore:14:repos/`（被父仓库忽略） |

补充实测（本轮现状，供注入系统参考）：`E:\2\_dsh_memory` 有未提交改动 —— `M bank/hooks/cot-watch.mjs`、`?? bank/test-tool-cue.mjs`、`?? bank/tool-cues.json`、`?? bank/tool-cues.mjs`；`E:\2\_dsh_memory\repos` 的 `status --short` 为空（干净）。

---

## Python 库可用性

解释器：`E:\develop\Python\python.exe`（3.12.9）。逐个 `import` 实测：

| 库 | 是否可 import |
|---|---|
| openpyxl | ❌ `ModuleNotFoundError: No module named 'openpyxl'` |
| docx（python-docx） | ❌ `ModuleNotFoundError: No module named 'docx'` |
| pptx（python-pptx） | ❌ `ModuleNotFoundError: No module named 'pptx'` |
| PIL（Pillow） | ✅ **12.3.0**（`from 'E:\develop\Python\Lib\site-packages\PIL\__init__.py'`） |
| pandas | ✅ **3.0.6**（`from 'E:\develop\Python\Lib\site-packages\pandas\__init__.py'`） |

> 原始五连命令 `python -c "import openpyxl,docx,pptx,PIL,pandas;print('ok')"` 会**在 openpyxl 处直接失败**，`ok` 永远不会打印。要判断单个库必须分开 import。

---

## ⚠️ 容易踩的坑（全部来自本轮实测）

1. **7z 不在 PATH，直接敲 `7z` 会报「无法将"7z"项识别为 cmdlet」**
   - 命令：`Get-Command 7z` → `NOTFOUND`；`& 7z` → `CommandNotFoundException`；`where.exe 7z` → `INFO: Could not find files...` exit=1
   - 正确写法：`& 'E:\7-Zip\7z.exe' a out.7z file`（实测 exit=0，`Everything is Ok`）

2. **`pnpm` 直接敲会被执行策略拦下 —— 因为 PATH 里 `pnpm` 先解析到 `pnpm.ps1`，而系统禁止运行脚本**
   - 命令：`Get-Command pnpm` → `E:\2\_nodebin\pnpm.ps1  [ExternalScript]`
   - `& pnpm --version` → `无法加载文件 E:\2\_nodebin\pnpm.ps1，因为在此系统上禁止运行脚本 … UnauthorizedAccess`
   - 可用：`& 'E:\2\_nodebin\pnpm.cmd' --version` → `12.15.0`，exit=0
   - 另外 `E:\2\_nodebin\pnpm`（无扩展名）是 `#!/bin/sh` 脚本（第 1 行实测），Windows 下不能直接执行

3. **`python3` 是 0 字节的 WindowsApps 占位桩，敲它会 exit=9009 且没有输出**
   - 命令：`Get-Item ...\WindowsApps\python3.exe` → `Length : 0`；`python3 --version` → exit=**9009**
   - 必须用 `python`（`where python` 首选 `E:\develop\Python\python.exe`）

4. **ffmpeg 不在 PATH，且用户猜的四个位置（E:\ffmpeg、E:\develop\ffmpeg、C:\ffmpeg、WinGet Packages）全部不存在；真身在 `E:\2\tools\ffmpeg\bin\`（工作区自带）**
   - 命令：`Get-Command ffmpeg` → NOTFOUND；`where.exe ffmpeg` → exit=1
   - `Test-Path 'E:\ffmpeg'` / `'E:\develop\ffmpeg'` / `'C:\ffmpeg'` → 全 False；`Test-Path $env:LOCALAPPDATA\Microsoft\WinGet\Packages` → False（目录都没有）
   - 全盘 `E:\` 深 4 搜 `ffmpeg.exe` 命中：`E:\2\tools\ffmpeg\bin\ffmpeg.exe`（另有 `E:\2\_apps\EVCapture_green\ffmpeg.exe`、`E:\GamePP\PCBenchmark\ffmpeg.exe`，均非标准安装）
   - 命令里直接写 `ffmpeg` 会失败，**必须绝对路径**

5. **ffmpeg 与 ffprobe 版本代差大**：ffmpeg 是 `N-92722-gf22fcd4483`（2000-2018，gcc 8.2.1/20181201），ffprobe 是 `2023-02-13-git-...-essentials_build`。用较新编码参数前先 `ffmpeg -version` 确认能力，别默认两者同版本。

6. **`E:\2` 根目录不是 git 仓库（exit 128），别对它跑 `git status`**；仓库边界是 `E:\2\_dsh_memory`（分支 master）与其下被 `.gitignore:14:repos/` 忽略的独立仓库 `E:\2\_dsh_memory\repos`。`git -C E:\2 ...` 一律报 `fatal: not a git repository`。

7. **本会话标称「pwsh」的通道实测是 PowerShell 5.1 Desktop，机器上没装 pwsh 7**
   - 命令：`$PSVersionTable.PSVersion` → `5.1.19041.6157`，`PSEdition` → `Desktop`；`Get-Command pwsh` → 未找到；`where.exe pwsh` → exit=1
   - 影响：`??`、`-Parallel`、三目 `? :` 等 PS 7 语法别用；依赖 pwsh 7 的脚本会直接跑不起来

8. **openpyxl / docx / pptx 三个 Python 库全缺，而 PIL、pandas 在**。任何「用 python 生成 xlsx/docx/pptx」的现成脚本在本机现在都跑不通（除非另装库或换解释器）。给注入系统做「能力判断」时，Excel/Word/PPT 相关提醒必须带上「库未安装」这个前提。

9. **rg 装了但不在 PATH**：`C:\Users\admin\AppData\Local\hermes\tools\ripgrep-15.2.0-win32-x64\rg.exe`（15.2.0）。直接敲 `rg` 不行（`Get-Command rg` 未找到、`where rg` exit=1），要写全路径；同时 `E:\Microsoft VS Code` 目录存在但里面没有 ripgrep 目录。

10. **Invoke-WebRequest 可用，但访问本机 DSH GUI `http://127.0.0.1:52500` 会返回 401**（需要鉴权）—— 401 只说明「网络通、被拒」，别误判成「连不上」或「服务没起」。公网 `https://example.com` 实测 200。

11. **docker 客户端与引擎都在线**（`docker ps` exit=0，仅表头、无容器）；`docker` 在 PATH 解析到 `DockerDesktop\resources\bin\docker.exe`（29.8.2）。若要跑容器，默认环境可用，但本轮没建容器，不代表镜像已拉取。

12. **`E:\2\_dsh_memory` 当前有未提交改动**（`M bank/hooks/cot-watch.mjs`、`?? bank/test-tool-cue.mjs`、`?? bank/tool-cues.json`、`?? bank/tool-cues.mjs`）。注入系统若把这些文件当「已完成事实」读，先注意它们尚未入库。

13. **PowerShell 5.1 的 `Get-Content` 默认按 ANSI（GBK）解码，读 UTF-8 中文文件会整段乱码** —— 本轮实测：`Get-Content 'E:\2\_dsh_memory\reports\tool-cues-probe.md'` 最后一行输出成「褰撳墠鏈夋湭鎻愪氦鏀瑰姩…」乱码；同一文件加 `-Encoding UTF8` 后中文完全正常，DSH `read` 工具读也正常。文件本身是 **UTF-8 无 BOM**（前 3 字节 `23 20 E6`）。注入系统若用 PowerShell 读中文报告/记忆页，务必带 `-Encoding UTF8`（或走 Node/Python 读）。