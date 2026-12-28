// 复用已测过的验证题，不能当作未见的盲测。
import { RELATED, IRRELATED } from '../eval-cases.mjs';

const validationRelated=[
'我上次给 DSH 换版本时处理过哪些插件',
'之前那个亮灯的悬浮窗清理干净了吗',
'上回记忆银行是怎么验证召回质量的',
'我们的长期记忆为什么没有在开场出现',
'之前提到的代理节点全超时怎么排查',
'以前你说过 DSH 只思考却没正文的情况吗',
'上次那个插件的跨年排序是怎么修的',
'我的 Python 练习喜欢哪种注释写法',
'之前做的 LangGraph 持久化笔记在哪里',
'上次 Postgres 镜像导入怎么弄的',
'星图里那些离得很近的星团怎么调整过',
'我们之前给记忆库的情绪加权定了什么限制'
];
const validationUnrelated=[
'请帮我写一首咏梅的七言绝句',
'说个关于小狗的笑话',
'长方形的周长怎么算',
'把我今天很开心翻译成日语',
'推荐一道用鸡蛋做的家常菜',
'什么是日全食',
'帮我生成几个咖啡店名字',
'水在标准大气压下多少度沸腾',
'用 Python 打印从一到十的数字',
'怎么在网页上设置一个红色的按钮',
'数据库有哪些常见的索引类型',
'写一段描写冬天初雪的文字'
];

export const questions = [
  [0, 1, RELATED], [0, 0, IRRELATED],
  [1, 1, validationRelated], [1, 0, validationUnrelated],
].flatMap(([split, label, list]) => list.map(query => ({ split, label, query })));
