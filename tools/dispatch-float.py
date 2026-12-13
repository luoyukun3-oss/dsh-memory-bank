# -*- coding: utf-8 -*-
"""派单悬浮窗 —— 把 DSH 的「在跑 / 空闲」灯搬到界面外（2026-12-02）

## 它显示什么

  ● 在跑 · pwsh         别处 2        [tick] [待办] [收件箱]

- 圆点：绿 = 在跑（20 秒内有真干活事件），黄 = 空闲，灰 = DSH 没起来
- 文字：正在跑的工具名 / 空闲秒数
- 别处 N：其他活跃会话数（5 分钟内有活动）
- 按钮分两种（2026-12-03 起）：
    yes / 继续  -> `/send`   **真·唤醒**：调 sessionController.prompt()，空闲会话也会被叫起来干活
    tick / 待办 / 收件箱 -> `/dispatch` 只存 pending，等该会话下一次出步才注入（不烧 token）

## 数据从哪来

`dsh-dispatch-panel` 插件（Host 半边）：
  GET  <origin>/dsh-dispatch-panel/status
  POST <origin>/dsh-dispatch-panel/dispatch   {"text": "..."}    只排队
  POST <origin>/dsh-dispatch-panel/send       {"text": "...", "sid": "..."}   立刻发并唤醒

**端口不写死**：DSH 每次重启 GUI 端口都会变（实测 63549 → 50384 → 51402），
插件用 `ctx.webServer.getOrigin()` 把地址公告到
  E:\\2\\_dsh_memory\\state\\dispatch-origin.json
本程序每次轮询都重读这个文件，所以 DSH 重启后**不用重启悬浮窗**。

## 鉴权（2026-12-13 加）

DSH 0.3.0 起每个接口都要登录凭证，没带的一律 401（悬浮窗一直显示「离线」就是这个原因）。
DSH 自己的登录凭证外部程序拿不到，所以插件另配了一把本机密钥，存在
  E:\\2\\_dsh_memory\\state\\dispatch-key
本程序每次请求都把它放进请求头 `x-dsh-dispatch-key`。
⚠️ 这把密钥等于「能往会话里发指令」的权限：别打印、别外传。

## 操作

- 左键拖动：挪位置（位置记在 state/dispatch-float-pos.json）
- 右键：退出 / 立刻重读地址
- 无边框 + 置顶 + 92% 不透明

用法：python dispatch-float.py
"""
import json
import os
import threading
import time
import tkinter as tk
import urllib.error
import urllib.request

try:
    import ctypes   # 只用来给窗口裁圆角（SetWindowRgn），失败就退化成直角
except Exception:
    ctypes = None

ORIGIN_FILE = r"E:\2\_dsh_memory\state\dispatch-origin.json"
KEY_FILE = r"E:\2\_dsh_memory\state\dispatch-key"
POS_FILE = r"E:\2\_dsh_memory\state\dispatch-float-pos.json"
LOG_FILE = r"E:\2\_dsh_memory\state\dispatch-float.log"
KEY_HEADER = "x-dsh-dispatch-key"
# 轮询间隔：800ms。原来 1500ms，主人反馈"延迟好高"（2026-12-02）——
# 一次请求本地 HTTP 约 2~5ms，800ms 完全扛得住，视觉上就"跟手"了。
POLL_MS = 800

OFFLINE_TEXT = {
    # key 与 _fetch 里算出的原因一一对应：三种连不上的原因和处置完全不同，别混成一句
    "noaddr": "等待 DSH 公告地址…",
    "nokey": "DSH 已启动，但没有密钥文件",
    "unauthorized": "密钥与 DSH 不符，检查 dispatch-key",
    "offline": "DSH 离线 / 连不上",
}

BG = "#1e222a"
FG = "#e6e9ef"
DIM = "#7b8494"
GREEN = "#4ade80"
YELLOW = "#e3b341"
GRAY = "#6b7280"
BTN_BG = "#2a3038"

QUICK = [
    # 2026-12-03 主人要求：「这两个（yes / 继续）要直接输入对话框，至少能直接唤醒你」。
    #
    # 所以按钮分两种语义，走**两个不同端点**：
    #   send     -> /dsh-dispatch-panel/send，调 sessionController.prompt()，
    #               会**显式恢复会话并新起一轮** ⇒ 空闲时也能把模型叫醒。
    #   dispatch -> /dsh-dispatch-panel/dispatch，只把文本存进 pending，
    #               等该会话**下一次出步**才注入 ⇒ 会话空闲时等于没反应（所以只用于干活指令）。
    ("yes", "yes", "send"),
    ("继续", "继续", "send"),
    ("tick", "跑一下 tick：node E:\\2\\_dsh_memory\\bank\\cli.mjs tick", "dispatch"),
    ("待办", "看一下 todos.md 里有什么能做的，挑一件做完。", "dispatch"),
    ("收件箱", "审一下联想收件箱：node E:\\2\\_dsh_memory\\bank\\cli.mjs dream-inbox list", "dispatch"),
]


def read_origin():
    """每次轮询都重读 —— DSH 重启换了端口，这里自动跟上。"""
    try:
        with open(ORIGIN_FILE, "r", encoding="utf-8") as f:
            return str(json.load(f).get("origin") or "")
    except Exception:
        return ""


def read_key():
    """读本机密钥（同理每次重读：密钥重新生成后不用重启悬浮窗）。读不到回空串。"""
    try:
        with open(KEY_FILE, "r", encoding="utf-8") as f:
            return f.read().strip()
    except Exception:
        return ""


def log(msg):
    """写一行日志（排查「窗口到底建出来没有」用；pythonw 下没有控制台，只能落盘）。"""
    try:
        os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write("%s %s\n" % (time.strftime("%H:%M:%S"), msg))
    except Exception:
        pass


def http_json(url, body=None, timeout=2.0):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"content-type": "application/json"}
    key = read_key()
    if key:
        headers[KEY_HEADER] = key   # ⚠️ 只放进请求头，绝不写日志
    req = urllib.request.Request(
        url, data=data, headers=headers
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


class FloatBar:
    def __init__(self):
        self.root = tk.Tk()
        self.root.overrideredirect(True)          # 无边框
        self.root.attributes("-topmost", True)    # 置顶
        try:
            self.root.attributes("-alpha", 0.92)  # 半透明
        except Exception:
            pass
        self.root.configure(bg=BG)

        self.snap = None
        self.offline = True
        # 投递目标：**只认 host 报的 focus**（= 主人在前端正看着的会话）。
        # ⚠️ 2026-12-03 翻车教训：原来这里记的是 status 里 `self.sid`，
        #    而不带 sid 请求时 host 回退到「最后有事件的会话」——
        #    主人正看着的会话若空闲，拿到的就是**另一个**会话 ⇒ 点 yes 投错了人。
        #    现在 host 会明确回 `focus` 字段（由前端面板的 sessionId 报上来），优先用它。
        self.sid = ""
        self.focus = ""
        self._drag = (0, 0)

        # ⚠️ 2026-12-02 修「窗口一会闪一下」：宽度必须**固定**。
        #    原来窗口宽度跟着文字长度走（"在跑 · pwsh" ↔ "空闲 · 12s" 长度不同），
        #    每次变宽变窄都会重设圆角区域（SetWindowRgn）⇒ 看起来在闪。
        #    现在钉死 W，文字超长自己截断。
        W, H = 330, 31
        self.root.geometry("%dx%d" % (W, H))
        wrap = tk.Frame(self.root, bg=BG, padx=8, pady=4, width=W, height=H)
        wrap.pack_propagate(False)
        wrap.pack(fill="both", expand=True)

        self.dot = tk.Canvas(wrap, width=10, height=10, bg=BG, highlightthickness=0)
        self.dot.pack(side="left", padx=(0, 6))
        self.dot_id = self.dot.create_oval(1, 1, 9, 9, fill=GRAY, outline="")

        self.text = tk.Label(wrap, text="连接中…", bg=BG, fg=FG, font=("Microsoft YaHei UI", 9))
        self.text.pack(side="left")

        self.others = tk.Label(wrap, text="", bg=BG, fg=DIM, font=("Microsoft YaHei UI", 8))
        self.others.pack(side="left", padx=(8, 8))

        self.btns = []
        for label, cmd, kind in QUICK:
            b = tk.Label(
                wrap, text=label, bg=BTN_BG, fg=FG,
                font=("Microsoft YaHei UI", 8), padx=6, pady=1, cursor="hand2",
            )
            b.pack(side="left", padx=(0, 4))
            b.bind("<Button-1>", lambda e, c=cmd, k=kind: self.dispatch(c, k))
            b.bind("<Enter>", lambda e, w=b: w.configure(bg="#39414d"))
            b.bind("<Leave>", lambda e, w=b: w.configure(bg=BTN_BG))
            self.btns.append(b)

        # 拖动 + 右键菜单（绑在整条上，按钮区域除外由按钮自己拦）
        for w in (wrap, self.text, self.others, self.dot):
            w.bind("<Button-1>", self._press)
            w.bind("<B1-Motion>", self._move)
            w.bind("<Button-3>", self._menu)

        self._place_from_file()
        self.menu = tk.Menu(self.root, tearoff=0)
        self.menu.add_command(label="立刻重读地址", command=lambda: self.poll_once())
        self.menu.add_separator()
        self.menu.add_command(label="退出", command=self.root.destroy)

        # 启动自检：窗口到底建出来没有、建在哪 —— pythonw 下没控制台，只能靠这行日志
        self.root.update_idletasks()
        log("窗口已创建 geometry=%s size=%dx%d" % (
            self.root.geometry(), self.root.winfo_width(), self.root.winfo_height()))
        self._last_size = (0, 0)
        self._apply_round()
        self.root.after(50, self.poll_once)

    # ---------------------------------------------------------------- 圆角
    def _apply_round(self, radius=12):
        """把窗口裁成圆角（Windows SetWindowRgn）。

        为什么用 SetWindowRgn 而不是画圆角矩形：tkinter 没有原生圆角，
        用 Canvas 画要配合 -transparentcolor（边缘会有一圈底色残留）；
        SetWindowRgn 是**系统级裁剪**，直角边直接不显示，最干净。
        ⚠️ 裁剪区域是矩形减去四角，**没有抗锯齿**（边缘略硬）—— 无边框小条够用。
        ⚠️ 窗口尺寸变了必须重设，否则圆角会停在旧尺寸上（所以下面记 _last_size）。
        """
        if ctypes is None:
            return
        try:
            self.root.update_idletasks()
            w, h = self.root.winfo_width(), self.root.winfo_height()
            if w <= 1 or h <= 1:
                return
            if (w, h) == getattr(self, "_last_size", None):
                return
            self._last_size = (w, h)
            hwnd = ctypes.windll.user32.GetParent(self.root.winfo_id()) or self.root.winfo_id()
            rgn = ctypes.windll.gdi32.CreateRoundRectRgn(0, 0, w + 1, h + 1, radius, radius)
            ctypes.windll.user32.SetWindowRgn(hwnd, rgn, True)
        except Exception as e:
            log("圆角设置失败（退化成直角）: %s" % e)

    # ---------------------------------------------------------------- 位置
    def _place_from_file(self):
        x, y = 60, 60
        try:
            with open(POS_FILE, "r", encoding="utf-8") as f:
                p = json.load(f)
                x, y = int(p.get("x", x)), int(p.get("y", y))
        except Exception:
            pass
        self.root.geometry(f"+{x}+{y}")

    def _save_pos(self):
        try:
            os.makedirs(os.path.dirname(POS_FILE), exist_ok=True)
            with open(POS_FILE, "w", encoding="utf-8") as f:
                json.dump({"x": self.root.winfo_x(), "y": self.root.winfo_y()}, f)
        except Exception:
            pass

    def _press(self, e):
        self._drag = (e.x_root - self.root.winfo_x(), e.y_root - self.root.winfo_y())

    def _move(self, e):
        self.root.geometry(f"+{e.x_root - self._drag[0]}+{e.y_root - self._drag[1]}")

    def _menu(self, e):
        try:
            self.menu.tk_popup(e.x_root, e.y_root)
        finally:
            self.menu.grab_release()

    # ---------------------------------------------------------------- 数据
    def poll_once(self):
        """在后台线程里取数据，取到再回主线程刷新（别让网络卡住 UI）。"""
        threading.Thread(target=self._fetch, daemon=True).start()

    def _fetch(self):
        origin = read_origin()
        snap = None
        why = "noaddr" if not origin else "offline"
        if origin:
            try:
                snap = http_json(origin + "/dsh-dispatch-panel/status", timeout=1.5)
            except urllib.error.HTTPError as e:
                snap = None
                if e.code == 401:
                    why = "nokey" if not read_key() else "unauthorized"
            except (urllib.error.URLError, OSError, ValueError):
                snap = None
        self.root.after(0, lambda: self._render(snap, why))

    def _render(self, snap, why="offline"):
        was_offline = self.offline
        self.snap = snap
        self.offline = snap is None
        if snap is not None and was_offline:
            # 从离线变在线时记一笔：pythonw 下没控制台，这是「到底连上没有」唯一的落盘证据
            log("已连上 DSH %s" % read_origin())
        if snap is None:
            self.dot.itemconfig(self.dot_id, fill=GRAY)
            self.text.configure(text=OFFLINE_TEXT.get(why, OFFLINE_TEXT["offline"]), fg=DIM)
            self.others.configure(text="")
        else:
            s = snap.get("self") or {}
            # 优先 focus（主人在看的），其次 self.sid（host 回退结果）
            f = str(snap.get("focus") or "")
            if f:
                self.focus = f
                self.sid = f
            elif s.get("sid"):
                self.sid = str(s["sid"])
            active = bool(s.get("active"))
            idle = s.get("idleSec")
            if active:
                txt = "在跑" + (" · " + s["tool"] if s.get("tool") else "")
            elif idle is None:
                txt = "空闲（无活动）"
            else:
                txt = "空闲 · %ss" % idle
            if len(txt) > 14:                      # 固定宽度下截断，别把按钮挤出去
                txt = txt[:13] + "…"
            self.dot.itemconfig(self.dot_id, fill=GREEN if active else YELLOW)
            self.text.configure(text=txt, fg=FG)
            n = len(snap.get("others") or [])
            self.others.configure(text=("别处 %d" % n) if n else "")
        self._apply_round()   # 文字长度变了 ⇒ 窗口宽度变了 ⇒ 圆角要重裁
        self.root.after(POLL_MS, self.poll_once)

    # ---------------------------------------------------------------- 派单 / 唤醒
    def dispatch(self, cmd, kind="dispatch"):
        """kind='send' 走真·唤醒（sessionController.prompt），'dispatch' 走 pending 注入。

        ⚠️ 2026-12-03：send 放到**后台线程**里发。
        冷会话要 resume，耗时可能几百毫秒到几秒；在主线程同步发会把 UI 卡住
        （tkinter 单线程，主线程阻塞时整条窗拖不动、也不刷新）。
        """
        origin = read_origin()
        if not origin:
            self.text.configure(text="没有地址，无法发送", fg=DIM)
            return
        body = {"text": cmd}
        if self.sid:
            body["sid"] = self.sid   # 带上会话 id：不依赖 host 的回退逻辑，也不怕多会话
        if kind == "send":
            self.text.configure(text="发送中…", fg=FG)
        threading.Thread(target=self._post, args=(origin, body, kind), daemon=True).start()

    def _post(self, origin, body, kind):
        """真的发请求（在后台线程里跑），结果回主线程刷 UI。"""
        path = "/dsh-dispatch-panel/send" if kind == "send" else "/dsh-dispatch-panel/dispatch"
        timeout = 20.0 if kind == "send" else 2.0
        try:
            r = http_json(origin + path, body, timeout=timeout)
        except urllib.error.HTTPError as e:
            # 401 = 密钥不对或没有：单独提示，别混在「连不上」里
            what = "唤醒失败" if kind == "send" else "派单失败"
            msg = "未授权（" + ("没有密钥文件" if not read_key() else "密钥不对") + "），" + what
            log("POST %s 失败: HTTP %s" % (path, e.code))
            self.root.after(0, lambda: self.text.configure(text=msg, fg=DIM))
            self.root.after(2500, self.poll_once)
            return
        except (urllib.error.URLError, OSError, ValueError) as e:
            msg = "连不上 DSH" if kind == "send" else "派单失败：连不上 DSH"
            log("POST %s 失败: %s" % (path, e))
            self.root.after(0, lambda: self.text.configure(text=msg, fg=DIM))
            self.root.after(2500, self.poll_once)
            return
        ok = bool(r.get("ok"))
        err = str(r.get("error") or "")[:28]
        # 回显真正投给了哪个会话（只看末 6 位，够区分且不占宽度）——
        # 投错会话时主人一眼能看出来，不用再去翻日志。
        got = str(r.get("sid") or body.get("sid") or "")
        tag = ("→" + got[-6:]) if got else ""
        if kind == "send":
            msg = ("已唤醒" + tag) if ok else ("唤醒失败：" + err)
        else:
            msg = ("已派单" + tag) if ok else ("派单失败：" + err)
        log("POST %s ok=%s target=%s %s" % (path, ok, got, err))
        self.root.after(0, lambda: self.text.configure(text=msg, fg=GREEN if ok else DIM))
        self.root.after(2500, self.poll_once)

    def run(self):
        log("进入 mainloop")
        self.root.mainloop()
        log("mainloop 退出")


if __name__ == "__main__":
    FloatBar().run()
