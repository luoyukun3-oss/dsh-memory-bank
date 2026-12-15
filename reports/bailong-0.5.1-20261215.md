# 白龙娘桌宠 v0.5.1 常驻性能评估

2026-12-15 · Windows x64 · 结论适用于本次发布的 WebM 版

**在这台 100% 缩放的电脑上，预计仅动画就需要约 1.08 GiB 的像素存储。** 这对 32 GiB 级别的机器通常有使用空间，但作为常驻小工具开销偏大。建议先按需打开。常玩游戏、同时跑模型或开多个开发环境时，退出桌宠更能释放内存。若追求低内存常驻，优先看后续版本有没有改为分段解码。

## 内存花在哪里

[Windows 发布页](https://github.com/jingh12312-rgb/bailong-desktop-pet/releases/tag/v0.5.1)标注的约 80% 降幅针对打包体积。该 ZIP 为 236,968,505 字节，约 226 MiB。里面的 35 个 WebM 解压后文件合计 153,885,547 字节，仍然是压缩视频。

[启动与缓存源码](https://github.com/jingh12312-rgb/bailong-desktop-pet/blob/main/app/pet.py#L135-L190)按所有显示器中最大的设备像素比决定缓存帧边长，范围为 256 到 512 像素。启动时程序通过 [FFmpeg 解码](https://github.com/jingh12312-rgb/bailong-desktop-pet/blob/main/app/video_frames.py)，逐帧转成 Qt 图片，再把整套动画放进 `pinned_frames`。另一个最多存两项的缓存无法释放这些图片。这样切换已经加载的动作时可以直接取帧，代价集中在启动和常驻内存。它属于有意保留的缓存，现有证据不足以判断有内存泄漏。

本机只读枚举到 1 块 1920 × 1080 屏幕，96 DPI，缩放 100%，可见物理内存约 31.92 GiB。未发现常见 Qt 缩放环境变量覆盖。按发布包清单和[自检脚本](https://github.com/jingh12312-rgb/bailong-desktop-pet/blob/main/app/selftest.py)的时长及帧率规则折算，35 段共 4,426 帧。这与[贡献者的帧包统计](https://github.com/a1513902980-design/bailong-desktop-pet/blob/memory-investigation/MEMORY_OPTIMIZATION.md)相符。

| 最大屏幕缩放 | 预计缓存帧尺寸 | 仅 RGBA 像素估算 |
|---|---|---|
| 100%（本机） | 256 × 256 | 1.08 GiB |
| 125% | 320 × 320 | 1.69 GiB |
| 150% | 384 × 384 | 2.43 GiB |
| 175% | 448 × 448 | 3.31 GiB |
| 200% 及以上 | 512 × 512 | 4.32 GiB |

本机每帧按 256 × 256 × 4 字节计算，4,426 帧合计 1,106.5 MiB。估算未包括 Python、Qt、图像对象、进程其他开销和临时解码缓冲，也无法直接换算为任务管理器的工作集。调整桌宠菜单里的大小只改变窗口尺寸。手动隐藏和全屏自动隐藏会停动画计时器，但缓存仍保留。[显示和隐藏逻辑](https://github.com/jingh12312-rgb/bailong-desktop-pet/blob/main/app/pet.py#L310-L345) · [桌宠大小设置](https://github.com/jingh12312-rgb/bailong-desktop-pet/blob/main/app/pet.py#L780-L810)

## CPU 和界面响应

- 普通待机时，动画计时器设为 16 毫秒，通常按帧索引变化请求刷新。16 毫秒是检查间隔，不能当成实测帧率。吸边时每次计时器触发都会请求重绘，即便滑入过渡已结束。Qt 可以合并重绘请求。[动画与绘制](https://github.com/jingh12312-rgb/bailong-desktop-pet/blob/main/app/pet.py#L500-L565)
- 隐藏后仍有后台工作。全屏状态检查间隔 500 毫秒，显示诊断文件每 2 秒写一次。默认开启的 Codex 同步每秒查询一次，关闭任务气泡只影响提醒显示。[程序主循环](https://github.com/jingh12312-rgb/bailong-desktop-pet/blob/main/app/pet.py#L940-L970) · [同步逻辑](https://github.com/jingh12312-rgb/bailong-desktop-pet/blob/main/app/desktop_task_sync.py)
- 同步在界面线程的 Qt 定时器中执行。查询范围是最近 24 小时内最多 40 个符合条件的会话，每个最多 3 轮，每轮最多 200 条符合类型的记录。内容指纹能跳过重复通知，但比较发生在查询之后。

### 本机模拟查询

Python 3.12.9，SQLite 3.45.3，使用内存数据库和模拟记录。按本机索引结构建测试所需索引，交替生成公开消息和成功的命令记录，各含 1,024 个 ASCII 字符的内容。没有拿真实聊天正文跑测试。使用源码中的三条 SELECT，先预热，再分两批各执行 21 次，逐次核对返回条数。

| 模拟会话数 | 每轮记录 | 一次轮询返回总量 | 首批中位耗时 | 复测中位耗时 |
|---|---|---|---|---|
| 1 | 20 | 60 | 0.41 ms | 0.44 ms |
| 5 | 50 | 750 | 4.24 ms | 4.33 ms |
| 10 | 100 | 3,000 | 16.86 ms | 16.86 ms |
| 40 | 200 | 24,000 | 131.12 ms | 131.54 ms |

只测了 SQLite 查询、JSON 提取及取回记录。没有计入重新打开文件、数据库竞争、历史保存、渲染或气泡显示。最高一档是构造出的上限负载，在界面线程上可能造成可感知的停顿，不能据此断言日常会卡，也没有据此推算 CPU 使用率。

## 哪些优化值得等

1. **限制帧缓存。** [PR #11](https://github.com/jingh12312-rgb/bailong-desktop-pet/pull/11) 只保留各动作首帧，后台预取当前动作，已读到的状态为 Open。贡献者记录的原版 Windows 包私有内存快照为 4.4346 GiB，优化分支在 2 倍缩放、Qt 离屏环境下，主进程和解码子进程合计采样最大值为 157.67 MiB。运行条件和统计口径不同。这些数字不能用于承诺新版实机占用或节省比例。持续解码还需测 CPU 和功耗。
2. **把同步查询移出界面线程。** 先查变化，再读取变化的记录。没有活跃任务时延长轮询间隔。
3. **收紧后台重绘和写盘。** 吸边过渡结束后按帧变更刷新，显示诊断改为按需开启或状态改变时写入。[PR #7](https://github.com/jingh12312-rgb/bailong-desktop-pet/pull/7) 另有减少重复缩放的尝试，侧重画面清晰度。

## 核对范围

- [作者附带的源码 ZIP](https://github.com/jingh12312-rgb/bailong-desktop-pet/releases/download/v0.5.1/bailong-desktop-pet-v0.5.1-source.zip) 在内存中校验通过，SHA-256 为 `e75e284d6d5e73a8c4d0844fb41c9973dd0bb6ffa7288fd27e79fe95cf8491ed`。其中 pet.py、video_frames.py、desktop_task_sync.py 的 SHA-256 与 [BUILD_INFO.json](https://github.com/jingh12312-rgb/bailong-desktop-pet/blob/main/BUILD_INFO.json) 一致。测试所用三条查询与源码 ZIP 中的语句摘要逐条相符。
- 对 [Windows ZIP](https://github.com/jingh12312-rgb/bailong-desktop-pet/releases/tag/v0.5.1) 只分段读取了末尾目录和清单所需字节，共 200,048 字节，清单通过 CRC32 校验。未对完整 Windows ZIP 做 SHA-256 校验，也没有解码实物视频或启动 EXE。
- [Issue #3](https://github.com/jingh12312-rgb/bailong-desktop-pet/issues/3) 中最初的待机卡顿反馈对应 v0.4.1，不能据此认定 v0.5.1 有相同问题。本机整包启动时间、实际常驻内存、CPU、GPU、功耗、可见窗口帧率均未实测。
