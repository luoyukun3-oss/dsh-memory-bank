# -*- coding: utf-8 -*-
"""按 todos.md L211 的判据，检查星图 10 个星团是否已经拉开。
判据：两团圆心距 d >= (spread1 + spread2) * 1.15
注意：模板里 y 方向有 *0.82 压扁，算真实距离要还原。
出画判据：|x| < 700、|y| < 420。
"""
import math
import re
from pathlib import Path

SRC = Path(r'E:\2\_dsh_memory\tools\star-map.mjs')
s = SRC.read_text(encoding='utf-8')

rows = re.findall(
    r"\{ key: '([^']+)',\s*id: '([^']+)',\s*name: '([^']+)',\s*layer: (\d+),\s*"
    r"ax: (-?[\d.]+),\s*ar: (\d+),\s*spread: (\d+)", s)
clusters = [(k, i, n, int(l), float(ax), float(ar), float(sp)) for k, i, n, l, ax, ar, sp in rows]
print(f'解析到 {len(clusters)} 个星团\n')

SQUASH = 0.82
pts = {}
for k, i, n, l, ax, ar, sp in clusters:
    x = ar * math.cos(ax)
    y = ar * math.sin(ax) * SQUASH
    pts[k] = (n, x, y, sp)
    flag = '' if abs(x) < 700 and abs(y) < 420 else '  ← 出画!'
    print(f'  {n:<6} ax={ax:+.2f} ar={ar:>3.0f} spread={sp:>3.0f}  '
          f'x={x:>7.1f} y={y:>7.1f}{flag}')

print('\n=== 两两圆心距检查（判据 d >= (sp1+sp2)*1.15）===')
bad = []
worst = []
keys = list(pts)
for a in range(len(keys)):
    for b in range(a + 1, len(keys)):
        na, xa, ya, sa = pts[keys[a]]
        nb, xb, yb, sb = pts[keys[b]]
        # 还原压扁再算真实距离
        d = math.hypot(xa - xb, (ya - yb) / SQUASH)
        need = (sa + sb) * 1.15
        ratio = d / need
        worst.append((ratio, na, nb, d, need))
        if d < need:
            bad.append((na, nb, d, need))

worst.sort()
print('最紧的 6 对：')
for ratio, na, nb, d, need in worst[:6]:
    mark = '✗ 不达标' if d < need else '✓'
    print(f'  {na} ↔ {nb}: 实际 {d:.1f} ｜ 需要 {need:.1f} ｜ 比值 {ratio:.2f} {mark}')

print(f'\n结论：{"全部达标 ✓" if not bad else f"{len(bad)} 对不达标 ✗"}')
for na, nb, d, need in bad:
    print(f'  {na} ↔ {nb}: {d:.1f} < {need:.1f}（差 {need-d:.1f}）')