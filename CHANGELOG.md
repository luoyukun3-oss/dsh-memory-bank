# 变更记录（CHANGELOG）

> 本仓库是「零依赖的 Agent 长期记忆系统」的**实现**，不是某个人记忆内容的备份。
> 个人内容（`repos/`、`sessions/`、`digest/`、`MEMORY.md` 等）由 `.gitignore` 整体排除，首次运行自动生成。
> 简版见 [CHANGELOG-SIMPLE.md](./CHANGELOG-SIMPLE.md)。

最新在上。

---

## 2026-12-28 · 按需检索、连续查询与自动召回

- **单次提问**只匹配本次需要的词项。在 4,650 条记录的快照上，20 组对照的脚本中位耗时从 648.88 ms 降至 495.51 ms。手动 `recall` 保留原有扫描和访问记录。
- **连续提问**可通过兼容的 DSH 插件复用索引。同批首次请求为 722.66 ms，随后 19 次请求的中位耗时为 50.22 ms。启动宿主前设置 `MEM_BANK_SINGLE_SHOT=1` 可停用复用。
- **自动召回**跳过意图明确的通用短问题。测试中，54 道相关问题仍有 48 道触发主记忆，44 道通用问题的主记忆误触发从 9 道降至 0 道，另有 2 道仍触发独立联想。
- **检查与评测**新增只读连续查询、检索结果比对和历史流水编号检查。可选用 Rust 对照候选匹配，用 R 或 WebR 生成离线统计。日常路径仍只需 Node.js。

[完整更新说明与示例](./reports/memory-bank-update-20261228.md) · [评测工具用法](./bank/lab/README.md)

---

## 2026-12-28 · 11-09 以来的其他更新（轮中注入、交接画像、神经网络）

**规模**：65 个提交（2026-11-09 → 2026-12-28）· 142 个文件修改（+12715 / −1474）· 116 个在 `bank/`
**验证**：`node bank/test.mjs` 全绿（4 段结果分别 36 / 16 / 64 / **1016 通过 / 0 失败**，退出码 0）· `cli preview` 正常（7814 字 ≤ 8000 预算）
**当前体量**：`bank/`（不含 `lab/`）195 个 .mjs 文件 / 24293 行 · `tools/` 40 个文件 / 5759 行 · `cli.mjs` 29 个顶层 case

### 一句话

把轮中注入做成可回归的通道（词表 v4 + 引号抑制 + 24 例回归），交接补上双画像与思考标签剥离，星图完成「神经网络」改名与交互改造，并落地记忆银行的批量检索与 R/Rust 离线对照（第二阶段见上节与 `reports/memory-bank-update-20261228.md`）。

### 轮中注入与提示

| 能力 | 入口 / 模块 | 说明 |
|---|---|---|
| 词表 v4 | `bank/cue-frequency.mjs` | 工具/往事词表 v4 + 快判据同步路径 |
| 引号抑制 | `bank/hooks/prompt-*.mjs` | 引用不等于使用 |
| pull-media 条目 | `bank/cue.mjs` | 轮中注入新增「链接 → 音频/视频」条目，补 B站/视频链接/bilibili 触发词与拉取动作正则 |
| 标签泄漏提示 | — | 改为给正确形态，不再复述标签字面、不诱导道歉 |
| 轮内注入回归 | — | 新增 24 例；词表补漏报 / 否定排除 |
| self-state 兜底 | `bank/hooks/self-state.mjs` | 0 上下文不再是事实：按会话缓存兜底 + 滞后标记 |
| 注入测试预算 | `bank/test.mjs` | 对齐 8000 真实预算，故障段断言改成不变量 |

### 交接与画像

- **双画像**（`bank/profile.mjs` + `bank/commands/profile.mjs`）：主画像 `owner-profile.json`（仓库根，不进召回）+ 副画像 `profile-ref.json`；写权限在代码层强制（`promoteRef` 只接受 `--source review`）；`cli profile [show|ref|promote]`；开场注入新增【主人画像】段（130 字配额，排在气氛之前）。
- **handoff**：剥掉正文里漏进来的思考标签（整块 / 孤立 / 半截三种形态）；补 thought 标签；修 `--force` 不生效。
- 备份规则改 Git 优先。

### 星图 → 神经网络

| 变化 | 说明 |
|---|---|
| 改名 + 「问问你」 | 记忆星图改名「神经网络」，新增「问问你」按钮（自动投递 + 剪贴板兜底）、标签精简 / 全部开关 |
| 删海拉 | 删除「海拉」聊天面板、设置面板里的模型 API 配置块、残留 CSS 50 处 |
| 详情 | 点击节点弹出「详情」大窗；思维聚焦里也能看完整详情 |
| 修复 | 星团间距拉开；时间轴点日期无效（补 date 字段）；只显示星空背景（补回 updateDrift 定义等）；mind 模式三处可用性；`m is not defined` + 视图粘鼠标；`$` 特殊序列破坏模板（记忆页白屏根因） |

### 运行与存储

- `tick` 接入 git 自动提交（⑪ 段），替代手工 `.bak-` 备份；`safe-write` 加文件锁；`tick` 按域拆分；TOC 测试不再杀掉整个进程。
- dispatch-float：yes/继续 改走 `/send` 真唤醒、发送放后台线程防卡 UI；只认 host 的 focus 目标并回显投给谁；请求带本机密钥适配 DSH 0.3.0 登录校验。
- 删除 `tools/ccs-dsh-bridge.js` + `.vbs`。
- 12-20 升级验收：隔离环境主测试 976 项通过，已安装插件的 33 项模拟事件测试全过；恢复 3 个会话中遗漏的 11 条文字请求（详见 `reports/memory-bank-update-20261220.md`）。
- 新增 `bank/lab/`（README、benchmark、cases、cli）用于离线对照。

### 注意

- 桌面插件代码已更新，未改配置、未重启应用；需在 DSH 自然启动后确认实际加载。
- R/Rust 仅作离线对照，运行时配置与检索阈值未改（主分数门槛 1.25 未变）。
- 本轮 65 个提交已推送：`7bdb1dd..48a07d3`（origin/master）。

## 2026-11-09 · 按域拆分 + LLM 抽取通道 + 预算策略修正

**规模**：29 个文件修改（+936 / −1702 行，净 −766）· 69 个新文件 = **42 个域模块** + 24 个测试 + 3 个工具
**验证**：38 个测试文件 / **719 条断言全绿**（`node bank/test.mjs`，退出码 0）
**当前体量**：`bank/` 19381 行（120 个模块）· `tools/` 4439 行 · CLI **31 个命令**

### 一句话

几个「什么都装」的大文件按职责拆成 42 个小模块；同时补上 LLM 抽取通道、索引治理、并发安全写等能力；并把行数预算从「目标值」正名为「可读性护栏」。

### 新增能力

| 能力 | 入口 / 模块 | 说明 |
|---|---|---|
| LLM 抽取通道 | `bank/extract.mjs` + `extract-config/prompt/parse/store` | 把对话喂给模型、抽成结构化候选再落盘；带游标 + 分批，失败可从最后成功的批复跑 |
| 关系编辑 | `cli rel`（`commands/rel.mjs`，371 行） | 手工增删条目间关系；`rel` / `rel2` / `cooccur` / `tag` 四类来源可分辨 |
| 备份轮转 | `cli rotate` + `bank/bak-rotate.mjs` | 备份按数量 / 体积轮转，可挂进 tick |
| 索引治理三件套 | `index-schema.mjs` / `index-guard.mjs` / `index-rebuild.mjs` | 结构版本自描述 + 写后自检 + 批量重建的「失败率门」（超阈值不切换） |
| 召回诊断 | `cli explain` + `explain-basis.mjs` | 逐条给出 `match_basis`，判不出来的**拒绝硬凑** |
| 短查询扩展 | `bank/hooks/query-expand.mjs` | 「接续性提问」自动拼接上一轮用户话，四道门 |
| 配置值域 | `bank/config-clamp.mjs` | 配置键声明值域 + 写入时夹紧，越界不留脏值 |
| 并发安全写 | `bank/safe-write.mjs` | 读-改-写原子化，防两个进程同时改同一页 |
| 碎片复读检测 | `bank/frag-metrics.mjs` | 单条思考的碎片指标 + 自动判据 |
| tick 断点日志 | `bank/tick-log.mjs` + `commands/tick-maintain.mjs` | 每段落盘，崩了磁盘正好停在最后一个跑完的段 |
| 图谱连边 | `tools/graph-edit-lib.mjs` + `graph-edit-domstub.mjs` | 「点两个节点 → 生成连边」的唯一实现，可在 Node 里真执行 |

> `tools/graph-render.mjs` **逆势增行 382 → 595**：它不是拆分产物，是把星图生成器补全（LINKS / DAYS / body + `clusterById` 的 TDZ 修复）。

### 按域拆分对照（变化最大的 10 个）

| 文件 | 拆分前 | 拆分后 | 拆出的域 |
|---|---:|---:|---|
| `bank/core.mjs` | 489 | 321 | `core-text` / `core-transcript` |
| `bank/mood.mjs` | 349 | 221 | `mood-weight` / `mood-render` |
| `bank/evstore.mjs` | 294 | 168 | `evstore-schema` / `evstore-parse` |
| `bank/dream-inbox.mjs` | 260 | 170 | `dream-inbox-store` / `dream-report` |
| `bank/degenerate-audit.mjs` | 239 | 139 | `degenerate-audit-report` |
| `bank/test.mjs` | 439 | 374 | 24 个独立测试文件 |
| `tools/page-toc.mjs` | 221 | 105 | `page-toc-kinds` |
| `bank/reflect.mjs` | 207 | 152 | `reflect-cand` / `reflect-clues` |
| `bank/index.mjs` | 160 | 69 | `index-schema` / `index-guard` / `index-rebuild` / `index-status` |
| `bank/hooks/pre-tool.mjs` | 146 | 67 | `pre-tool-rules` |

其余同步拆分的：`search.mjs` → `search-context` + `search-recall` + `recall-assemble`；`assoc.mjs` → `assoc-edges`；`hooks/user-prompt.mjs` → `prompt-hard` + `prompt-recall`。

### 策略与规范变更

**行数预算从「目标值」改成「可读性护栏」（`bank/budgets.json`）**

- 旧：`预算 = 实测 × 1.1`（紧了就拆、拆完再收紧）
- 新：`预算 = max( 实测 × 1.2 向上取整到十位, 200, 原预算 )` —— **只放宽、不收紧**
- 理由：预算的意义是「别一个文件几千行、谁都不敢改」，**不是**「到了就出 bug 的物理红线」。收紧会让每个文件贴着 90% 运行，改一行又得拆，把预防变成高频劳动。
- 唯一一次例外：`bank/bank.mjs` 从 1960 收到 **560**（实测 464 行，原值只占 24%，等于一层从未生效过的护栏）。
- 预算表现在覆盖 **161 个文件**，由测试守护（红了即失败）。

### 清理

- 注释与用法里的**硬编码本机路径**已泛化（`E:\2\...` → 相对路径 / 占位符），沿用 `65c6b8d` 的口径。
- `.gitignore` 保持「只让代码和模板进仓库」：个人知识页、会话日志、摘要、快照、备份、凭证路径工具一律排除。

### 已知限制

- 个人内容不在仓库里：clone 下来拿到的是**系统实现**，知识页在首次运行时自建。
- 零外部依赖（纯 Node 标准库），但会话日志解压需要 **Node 22.15+**（内置 `zstd`）。
