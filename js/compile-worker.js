/* 컴파일 워커: clang/lld를 한 번 로드해 두고 계속 재사용한다. */
importScripts('c-engine.js');

const BASE = '../vendor/wasm-clang/';
const CACHE = 'c-step-wasm-v1';
// 압축 전 크기(진행률 표시용 근사치)
const SIZES = { 'memfs.wasm': 345442, 'sysroot.tar': 9297920, 'clang.wasm': 31214472, 'lld.wasm': 19490094 };
const TOTAL = Object.values(SIZES).reduce((a, b) => a + b, 0);
const loaded = {};

function report(name, n) {
  loaded[name] = n;
  const sum = Object.values(loaded).reduce((a, b) => a + b, 0);
  postMessage({ type: 'progress', ratio: Math.min(1, sum / TOTAL), file: name });
}

async function fetchBytes(name) {
  const url = BASE + name;
  let cache = null;
  try { cache = await caches.open(CACHE); } catch (e) { /* 비보안 컨텍스트 등 */ }
  if (cache) {
    const hit = await cache.match(url);
    if (hit) { const buf = await hit.arrayBuffer(); report(name, SIZES[name] || buf.byteLength); return buf; }
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(name + ' 다운로드 실패 (HTTP ' + res.status + ')');
  const reader = res.body.getReader();
  const chunks = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length; report(name, Math.min(got, SIZES[name] || got));
  }
  const buf = new Uint8Array(got); let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length; }
  report(name, SIZES[name] || got);
  if (cache) { try { await cache.put(url, new Response(buf.slice(), { headers: { 'Content-Type': name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream' } })); } catch (e) {} }
  return buf.buffer;
}

let compiler = null;
let memfsModule = null;

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      compiler = new CEngine.Compiler({
        loadBuffer: fetchBytes,
        loadModule: async (n) => {
          const m = await WebAssembly.compile(await fetchBytes(n));
          if (n === 'memfs.wasm') memfsModule = m;
          return m;
        },
      });
      await compiler.ready;
      postMessage({ type: 'ready', memfsModule });
    } else if (data.type === 'build') {
      const r = await compiler.build(data.code, { sources: data.sources || {} });
      postMessage({ type: 'built', id: data.id, ok: r.ok, stage: r.stage, diagnostics: r.diagnostics, wasm: r.wasm }, r.wasm ? [r.wasm.buffer] : []);
    }
  } catch (e) {
    postMessage({ type: 'fatal', id: data.id, message: String(e && e.message || e) });
  }
};
