#!/usr/bin/env node
/**
 * ccs-dsh-bridge.js —— 让 CC Switch 的 /v1/models 兼容 DSH
 *
 * 问题：CC Switch 返回 {"cc_switch_official_speed_tiers":false,"models":[...]}
 *       models 是「数组」、且没有 data 字段。
 *       DSH 只认 data:[]（数组）或 models:{}（对象）
 *       ⇒ 报 neither a "data" array nor a "models" object，只能手工录入
 *
 * 做法：监听 127.0.0.1:15722
 *       · GET /v1/models  → 转成 {"object":"list","data":[...]} 后返回
 *       · 其余所有请求     → 原样透传给 127.0.0.1:15721（CC Switch 代理）
 *       不改 CC Switch 本体、不改 DSH，两者都不用重启。
 *
 * 用法：
 *   node ccs-dsh-bridge.js           前台运行
 *   开机自启见同目录 start-bridge.vbs
 */
'use strict';

const http = require('node:http');

const UPSTREAM_HOST = '127.0.0.1';
const UPSTREAM_PORT = 15721;   // CC Switch 的代理端口
const LISTEN_PORT = 15722;     // DSH 要连的新端口

const isModelsPath = (p) => /^\/v1?\/models\/?$/.test(p);

/** 把 CC Switch 的 models[] 转成 DSH 认的 data[] */
function toDshFormat(raw) {
  let src = [];
  if (Array.isArray(raw?.models)) src = raw.models;
  else if (Array.isArray(raw?.data)) src = raw.data;
  else if (raw && typeof raw === 'object') {
    const m = raw.models;
    if (m && typeof m === 'object') {
      src = Object.entries(m).map(([id, v]) =>
        typeof v === 'object' ? { id, ...v } : { id, name: String(v) });
    }
  }

  const data = src
    .map((m) => {
      if (typeof m === 'string') return { id: m, object: 'model' };
      const id = m.slug ?? m.id ?? m.model ?? m.name;
      const out = {
        id,
        object: 'model',
        created: m.created ?? Math.floor(Date.now() / 1000),
        owned_by: m.owned_by ?? m.ownedBy ?? 'cc-switch',
      };
      const dn = m.display_name ?? m.displayName;
      if (dn) out.display_name = dn;
      const cw = m.context_window ?? m.contextWindow;
      if (cw) out.context_window = cw;
      return out;
    })
    .filter((m) => m.id);

  return { object: 'list', data };
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const headers = { ...req.headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` };

    // ---- /v1/models：转换格式 ----
    if (req.method === 'GET' && isModelsPath(req.url.split('?')[0])) {
      const up = http.request(
        { host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: 'GET', path: req.url, headers },
        (r) => {
          const bufs = [];
          r.on('data', (c) => bufs.push(c));
          r.on('end', () => {
            const text = Buffer.concat(bufs).toString('utf8');
            let out;
            try {
              out = JSON.stringify(toDshFormat(JSON.parse(text)));
            } catch {
              // 上游不是 JSON：原样透传，别假装成功
              res.writeHead(r.statusCode || 502, {
                'content-type': r.headers['content-type'] || 'application/json',
              });
              return res.end(text);
            }
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(out);
          });
        },
      );
      up.on('error', (e) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'bridge upstream error: ' + e.message } }));
        }
      });
      up.end();
      return;
    }

    // ---- 其余请求：原样透传（含流式） ----
    const up = http.request(
      { host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: req.method, path: req.url, headers },
      (r) => {
        res.writeHead(r.statusCode || 502, r.headers);
        r.pipe(res);
      },
    );
    up.on('error', (e) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bridge upstream error: ' + e.message } }));
      } else res.end();
    });
    if (body.length) up.write(body);
    up.end();
  });
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[bridge] 端口 ${LISTEN_PORT} 已被占用，可能已经在跑了。`);
    process.exit(1);
  }
  throw e;
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  console.log(`[bridge] http://127.0.0.1:${LISTEN_PORT}  ->  ${UPSTREAM_HOST}:${UPSTREAM_PORT}`);
});
