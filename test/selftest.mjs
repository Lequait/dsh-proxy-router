// selftest.mjs — 用真实传输验证：直连失败 -> 代理兜底 -> 学习后代理优先
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRouter, createSmartFetch, directFetch, proxyFetch } from '../lib/core.mjs';

const RUN = path.join(process.env.DSH_HOME || os.tmpdir(), 'proxy-router-selftest');
fs.rmSync(path.join(RUN, 'state.json'), { force: true });   // 测试必须自隔离
const results = [];
const check = (name, ok, detail) => { results.push((ok ? 'PASS  ' : 'FAIL  ') + name + '  ' + detail); return ok; };

// 本地测试服务器：域名 proxy-only.test 只有经代理（mihomo hosts 映射）才解析得到
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('router-ok'); });
await new Promise((r) => server.listen(18999, '127.0.0.1', r));

// 中转代理：节点用 type: direct（真实可用的出站），配合 hosts 把 proxy-only.test 指到本机。
// 之前这里用 socks5://127.0.0.1:1 这种死节点，会让 mihomo 对所有请求回 502，测试必然假绿/假红。
const proxyCore = await startRouter({
  coreExe: process.env.DSH_PROXY_CORE || undefined, dir: RUN + '/proxycore', mixedPort: 19093, controllerPort: 19091, secret: 'testcore',
  inlineNodesText: '  - {name: LOCALDIRECT, type: direct}',
  extraYaml: 'hosts:\n  proxy-only.test: 127.0.0.1\n',
});
const PROXY = proxyCore.proxyUrl;
console.log('proxy core up:', proxyCore.version, PROXY, 'pid', proxyCore.pid);

// 1) 直连随机域名：应失败（DNS 解析不到）
let directErr = null;
try { await directFetch('http://proxy-only.test:18999/', { timeoutMs: 4000 }); } catch (e) { directErr = e.code || e.message; }
check('direct to fake host fails', !!directErr, 'error=' + directErr);

// 2) 同一个 URL 经代理：应成功
const viaProxy = await proxyFetch('http://proxy-only.test:18999/', PROXY, { timeoutMs: 8000 }).catch((e) => ({ error: e.code || e.message }));
check('same URL via proxy succeeds', viaProxy.status === 200, JSON.stringify(viaProxy));

// 3) smartFetch：直连失败自动切代理
const sf = createSmartFetch({ proxy: PROXY, stateFile: RUN + '/state.json', directTimeoutMs: 4000, proxyTimeoutMs: 8000 });
const r1 = await sf.fetch('http://proxy-only.test:18999/');
check('smartFetch falls back to proxy', r1.ok && r1.route === 'proxy' && r1.tried.length === 2, JSON.stringify({ ok: r1.ok, route: r1.route, tried: r1.tried, ms: r1.ms }));

// 4) 第二次：学到该主机需要代理，直接走代理
const r2 = await sf.fetch('http://proxy-only.test:18999/');
check('smartFetch learns proxy-first', r2.ok && r2.tried.length === 1 && r2.tried[0] === 'proxy', JSON.stringify({ route: r2.route, tried: r2.tried, learnedFrom: r2.learnedFrom }));

// 5) 正常站点仍走直连，不浪费代理
const r3 = await sf.fetch('http://cp.cloudflare.com/generate_204');
check('reachable host stays direct', r3.ok && r3.route === 'direct', JSON.stringify({ route: r3.route, status: r3.status, ms: r3.ms }));

// 6) 状态文件持久化
const st = JSON.parse(fs.readFileSync(RUN + '/state.json', 'utf8'));
check('state persisted', st['proxy-only.test'] && st['proxy-only.test'].mode === 'proxy', JSON.stringify(st));

// 7) 回归：代理回 502 必须算失败，且不得写进路由记忆（v0.2.1 的真实缺陷）
const badProxy = http.createServer((req, res) => { res.writeHead(502, { 'content-type': 'text/html' }); res.end('<html>502 Bad Gateway</html>'); });
await new Promise((r) => badProxy.listen(0, '127.0.0.1', r));
const sf2 = createSmartFetch({ proxy: 'http://127.0.0.1:' + badProxy.address().port, stateFile: RUN + '/state502.json', directTimeoutMs: 3000, proxyTimeoutMs: 6000 });
const deadHost = 'dead-' + Date.now() + '.invalid';
const r4 = await sf2.fetch('http://' + deadHost + '/');
check('proxy 502 is NOT a success', r4.ok === false && /HTTP 502/.test(String(r4.error)), JSON.stringify({ ok: r4.ok, status: r4.status, error: r4.error }));
check('proxy 502 not written to route memory', !sf2.state()[deadHost], JSON.stringify(sf2.state()));

// 8) forget 必须连内存一起清，且清完后不会被下一次取回写回
const before = Object.keys(sf.state()).length;
const cleared = sf.clear();
const emptyRightAfter = Object.keys(sf.state()).length === 0 && !fs.existsSync(RUN + '/state.json');
const afterFetch = await sf.fetch('http://cp.cloudflare.com/generate_204');
const disk = fs.existsSync(RUN + '/state.json') ? JSON.parse(fs.readFileSync(RUN + '/state.json', 'utf8')) : {};
check('clear() empties memory and disk', before > 0 && cleared === before && emptyRightAfter, JSON.stringify({ before, cleared, emptyRightAfter }));
check('cleared host never comes back after a later fetch', !disk['proxy-only.test'], JSON.stringify(disk));
check('fetch after clear still works', afterFetch.ok === true, JSON.stringify({ route: afterFetch.route, status: afterFetch.status }));

badProxy.close();
server.close(); proxyCore.stop();
console.log('\n=== SELFTEST ===\n' + results.join('\n'));
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log('summary: ' + results.filter((r) => r.startsWith('PASS')).length + ' pass / ' + failed + ' fail');
if (failed > 0) process.exitCode = 1;   // 失败必须让 npm test 以非 0 退出
