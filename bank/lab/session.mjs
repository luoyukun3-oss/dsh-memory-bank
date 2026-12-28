// 可复用的只读入口。每个实例只绑定一个真实目录，写入与进程生命周期由调用方管理。
import fs from 'node:fs';
import path from 'node:path';
import { fileRevision } from '../core.mjs';
import { prepareSearch, finishSearch } from '../search.mjs';
import { finishRecall } from '../search-recall.mjs';
import { invertedContext } from './inverted.mjs';

const mutable = ['access.json', 'cooccur.json', 'mood.json', 'mood-config.json',
  'synonyms.json', 'pages/aliases.md'];
function revision(file) {
  try { return fileRevision(file); }
  catch (err) { if (err.code === 'ENOENT') return '-'; throw err; }
}
function current(dir) {
  return mutable.map(name => revision(path.join(dir, name))).join('|');
}

export function openSession(directory, { backend = null } = {}) {
  const dir = fs.realpathSync(directory);
  const file = path.join(dir, 'index.json');
  const counts = { loads: 0, requests: 0, js: 0, rust: 0, fallbacks: 0, retries: 0, fault: null };
  let snapshot, closed = false, tail = Promise.resolve();

  async function invalidate() {
    snapshot = null;
    await backend?.reset();
  }

  async function load(readIndex) {
    const rev = revision(file);
    if (!snapshot || snapshot.rev !== rev) {
      await invalidate();
      if (rev === '-') throw new Error('索引不存在，已清空缓存');
      // 预热时允许调用方在一次解析中同时生成词表。普通检索仍只读磁盘。
      const { docs } = readIndex ? readIndex(file, rev) : JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(docs)) throw new Error('索引格式无效');
      snapshot = { rev, ctx: invertedContext(docs) };
      counts.loads++;
    }
    return rev;
  }

  async function execute(query, opts) {
    if (typeof query !== 'string') throw new TypeError('需要字符串查询');
    if (opts.touch || opts.withGlobal) throw new Error('只读单库模式禁止写访问记录或加载全局偏好');
    const { k = 5 } = opts;
    counts.requests++;
    for (let attempt = 0; attempt < 3; attempt++) {
      const rev = await load();
      const before = current(dir);
      const plan = prepareSearch(dir, query, snapshot.ctx);
      let rows;
      if (plan && backend) {
        try {
          rows = await backend.lookup(plan);
          counts.rust++;
        } catch (error) {
          await backend.reset();
          counts.fallbacks++;
          counts.fault = error.code || 'WORKER_ERROR';
        }
      }
      if (plan && !rows) {
        rows = plan.table.lookup(plan);
        counts.js++;
      }
      const hits = plan ? finishSearch(plan, k * 3, rows) : [];
      const result = finishRecall(dir, query, hits, { ...opts, touch: false, withGlobal: false });
      // 异步候选等待期间，新文件可能已经替换旧索引或更新权限、权重、词表。
      if (revision(file) === rev && current(dir) === before) return structuredClone(result);
      counts.retries++;
    }
    await invalidate();
    throw new Error('输入持续变动，已放弃本次结果');
  }

  return {
    recall(query, options = {}) {
      if (closed) return Promise.reject(new Error('会话已关闭'));
      const opts = { ...options };
      const pending = tail.then(() => execute(query, opts));
      tail = pending.catch(() => {});
      return pending;
    },
    // 沿用宿主的收尾事件，只刷新当前仓库。
    prime(readIndex) {
      if (closed) return Promise.reject(new Error('会话已关闭'));
      const pending = tail.then(async () => {
        const rev = await load(readIndex);
        const table = snapshot.ctx.plain;
        table.warm();
        table.activeView(Date.now());
        if (revision(file) !== rev) {
          await invalidate();
          throw new Error('预热中索引被替换');
        }
      });
      tail = pending.catch(() => {});
      return pending;
    },
    stats: () => ({ ...counts }),
    async close() {
      closed = true;
      await tail;
      await invalidate();
    },
  };
}
