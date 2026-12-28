# 记忆银行批量检索与离线评测

提问脚本的单次查询只构造本轮用到的词项。主动使用 `bank/cli.mjs recall` 时保留原始扫描和访问记录。实验命令提供可复用的只读会话、可选的 Rust 匹配器和离线报告，不注册服务或更改设置。建议先使用 Node.js 24。下列命令从 _dsh_memory 目录执行。

## 不装其他工具也能使用的模式

```powershell
node bank/lab/cli.mjs check --dir repos/e-2
node bank/lab/cli.mjs serve --dir repos/e-2
```

serve 按行接收 JSON，按行输出 JSON。把多条查询送进同一个进程才能复用索引。标准输入结束后退出，子进程同时关闭。每个进程绑定一个仓库。不开放网络端口。返回正文只适合在本机使用。

```json
{"query":"本地的检索方案","k":4,"budget":1100}
{"stats":true}
```

check 固定计分时刻，把扫描、单次查询和缓存的结果逐条比较，包括顺序、分数、联想和文本。加入 --rust 后同时核对候选行和最终结果。若输入在过程中改变，检查会中止，可对同一份快照重试。

## 提问入口和回退

支持复用的 DSH 插件通过私有进程通道处理同一工作区的提问。切换目录、脚本更新或空闲 120 秒会释放工作进程。忙碌时走原单次入口，超时或断开后暂停复用 15 秒。超时预算来自宿主，回退只使用剩余时间。收尾成功时可以预热已启动的工作进程。索引换版时只解析一遍，词表和倒排表共用这份输入。独立 Node 子进程在换版预热后回收旧索引，不给普通提问或桌面主进程启用强制回收。设置进程环境变量 `MEM_BANK_SINGLE_SHOT=1` 后再启动宿主，即可只使用单次路径。单次 Codex 提问脚本无需常驻进程。

客户端发出采用确认后才登记命中记录。确认后若进程退出，已接受的回答会返回，访问记录可能未写完。客户端接纳不代表下游一定已显示。索引变动时按文件版本重载，词表遇到换日、精确时间到期、时钟回拨或换版会重建。日期使用上海时区。精确时刻使用带时区的 ISO 格式，包含秒。

每轮检索仅跳过有明确通用表达的短请求。项目、偏好、故障及指代继续检索。人工触发词独立工作。每组题同时统计主记忆和包含低分提示、联想的结果。阈值体检和主动命令保持原样。

## 历史编号检查

`node bank/lab/cli.mjs journal-check --dir repos/e-2` 仅读取并核对旧流水的编号。仅有唯一原始主会话、毫秒时间和文本顺序全部一致、无关联引用、无后缀冲突时，才会列为可修复。报告只含数量、原因和索引摘要。模块中的写入入口另需原始备份与对应摘要，全部通过才允许切换，保留每条内容。日常摄入已给同毫秒的后续消息分配序号。

## 可选的 Rust 匹配器

在有 Rust 工具链和本地依赖缓存的环境执行。使用独立的构建输出目录。

```powershell
$env:CARGO_TARGET_DIR = Join-Path $env:TEMP 'memory-bank-postings'
cargo build --release --locked --offline --manifest-path bank/lab/rust/Cargo.toml
cargo test --release --locked --offline --manifest-path bank/lab/rust/Cargo.toml
$env:BANK_RUST = Join-Path $env:CARGO_TARGET_DIR 'release/bank-postings.exe'
node --test "bank/lab/test-*.mjs"
node bank/lab/cli.mjs check --dir repos/e-2 --rust $env:BANK_RUST
```

只传由本机可信源码构建的程序路径。Rust 通过标准输入输出接收数字编号和权重。Node 负责分词、授权有效性、评分、排序和联想。协议检查覆盖版本、请求序号、索引规模、行号顺序、分值和超时。serve 与 check 开启 JS 对照，匹配器出现错误时回退并冷却。性能测试关闭逐次候选双算，仍逐题核对完整返回值。发生回退的批次不能用来评估 Rust 用时。

文件替换通过文件标识、大小和纳秒时间检测。缓存只用于本机文件系统。无法提供可靠文件版本的共享盘不适用。索引被删除或损坏时拒绝旧结果。时间相关权限逐次判定。索引与辅助文件在异步等待期间改变会重试，持续变动时停止返回结果。

## 生成报告

原生 R 路径使用基础 R，另有 WebR 适配器。两种方式均只向 R 传入数字。指定的新目录必须位于源库之外，父目录须已存在。选择本地私有目录，分析时会暂存只读输入副本。正常结束或抛错后自动清理。进程若被强制终止，检查输出中的 .input-* 目录。报告包含匿名序号，复核表应留在本机。

```powershell
node bank/lab/cli.mjs report --dir repos/e-2 --out ../bank-report-new --rounds 3 --samples 12
```

可在命令尾添加 --rust 和程序路径，或者 --rscript 和 Rscript 的完整路径。当前机器用 WebR 0.6.1 实测。WebR 依赖放在独立目录，路径指向含 node_modules 的父目录。Windows 在启动时预载路径适配器。

```powershell
node --import ./tools/bank-webr.mjs bank/lab/cli.mjs report --dir repos/e-2 --out ../bank-report-web --webr ../bank-runtime
node bank/lab/cli.mjs review --dir repos/e-2 --map ../bank-report-web/review-map.json 1 2
```

review 的数字取自该批 health.html。该命令只输出还能在原库唯一匹配的有效条目位置和标题。内容已更改或撤回时，旧序号不能直接映射到当前索引。重新评测即可生成新表。

## 解读与回退

- 自动召回分为校准、既有验证、扩展三组。R 只接收数字，与 Node 逐项核对各通道计数。原句重复是复核提示，不能据此断定答案正确。阈值模拟仅覆盖主记忆强命中，不模拟上文扩展、弱提示和其他提醒。
- 引用检查区分别列出别名等元页、自引、无效、缺失及多义引用。共现网络排除已失效、归档、元页、重复编号及页首目录。两个方向的次数取较大值，至少两次才成边。共现群组、异常值和稀有词配对仅供人工查看。未写入任何关系。
- 关闭批量会话即可释放缓存。去掉 --rust 即为纯 JS 模式。普通 bank/cli.mjs 与原有桌面入口不依赖 R、Rust 或 npm 包。
- 主套件会模拟访问记录写入失败。应在独立测试副本上执行 bank/test.mjs。这里的 test-*.mjs 只使用自行创建的临时测试库。
