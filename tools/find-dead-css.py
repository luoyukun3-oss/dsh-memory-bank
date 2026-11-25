# -*- coding: utf-8 -*-
"""核查聊天面板 CSS 是否为死代码：统计各选择器在 非样式区（HTML/JS）的引用次数。
只读，不修改。
"""
import re
from pathlib import Path

F = Path(r'E:\2\_dsh_memory\tools\star-map-template.html')
s = F.read_text(encoding='utf-8')

# 切出 <style> 区，其余算"使用区"
styles = re.findall(r'<style[^>]*>[\s\S]*?</style>', s)
style_text = '\n'.join(styles)
use_text = s
for st in styles:
    use_text = use_text.replace(st, '', 1)

sel = ['#chatWrap', '#chat', '#chatToggle', '#orbit', '.ch-head', '.ch-body',
       '.msg', '.src', '.chipx', '.cardx', '.quick', '.ch-foot', '.ok', '.no']

print(f'文件 {len(s)} 字符｜<style> 块 {len(styles)} 个｜样式区 {len(style_text)} 字符｜使用区 {len(use_text)} 字符')
print(f'\n{"选择器":<12} {"样式区":>6} {"使用区":>6}   判定')
print('-' * 52)
for x in sel:
    in_style = len(re.findall(re.escape(x), style_text))
    in_use = len(re.findall(re.escape(x), use_text))
    verdict = '死代码（可删）' if in_use == 0 else f'⚠ 仍在用 {in_use} 处'
    print(f'{x:<12} {in_style:>6} {in_use:>6}   {verdict}')

print('\n=== 使用区里出现的位置（仅列出仍在用的）===')
for x in sel:
    if re.search(re.escape(x), use_text):
        for m in re.finditer(re.escape(x), use_text):
            pos = m.start()
            line = s.count('\n', 0, s.find(styles[-1]) + len(styles[-1]) + pos) + 1 if False else '?'
            ctx = use_text[max(0, pos - 60):pos + 60].replace('\n', ' ⏎ ')
            print(f'  {x}: ...{ctx}...')
            break