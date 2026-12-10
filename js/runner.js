/* 메인 스레드용 C 실행 API: window.CRunner */
(function () {
  'use strict';
  const listeners = new Set();
  let state = { status: 'idle', ratio: 0, error: null }; // idle | loading | ready | error
  let worker = null, memfsModule = null, readyPromise = null, seq = 0;
  const pending = new Map();

  function emit(patch) { state = Object.assign({}, state, patch); listeners.forEach((f) => f(state)); }

  function init() {
    if (readyPromise) return readyPromise;
    emit({ status: 'loading', ratio: 0 });
    readyPromise = new Promise((resolve, reject) => {
      try { worker = new Worker('js/compile-worker.js'); }
      catch (e) { emit({ status: 'error', error: '웹 워커를 만들 수 없습니다. 파일을 직접 열었다면 로컬 서버(예: python3 -m http.server)로 열어 주세요.' }); return reject(e); }
      worker.onmessage = ({ data }) => {
        if (data.type === 'progress') emit({ ratio: data.ratio });
        else if (data.type === 'ready') { memfsModule = data.memfsModule; emit({ status: 'ready', ratio: 1 }); resolve(); }
        else if (data.type === 'built') { const p = pending.get(data.id); pending.delete(data.id); p && p.resolve(data); }
        else if (data.type === 'fatal') {
          if (data.id && pending.has(data.id)) { pending.get(data.id).reject(new Error(data.message)); pending.delete(data.id); }
          else { emit({ status: 'error', error: data.message }); reject(new Error(data.message)); }
        }
      };
      worker.onerror = (e) => { emit({ status: 'error', error: 'C 컴파일러를 불러오지 못했습니다: ' + (e.message || '알 수 없는 오류') }); reject(e); };
      worker.postMessage({ type: 'init' });
    });
    readyPromise.catch(() => { readyPromise = null; });
    return readyPromise;
  }

  async function build(code, sources) {
    await init();
    const id = ++seq;
    return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ type: 'build', id, code, sources: sources || {} }); });
  }

  // 반환: { exitCode, trap, timeout, stdout, stderr }
  function run(wasm, { stdin = '', timeoutMs = 3000, onOutput, files = {}, args = [], env = {} } = {}) {
    return new Promise((resolve) => {
      const w = new Worker('js/run-worker.js');
      let stdout = '', stderr = '', done = false;
      const finish = (r) => { if (done) return; done = true; clearTimeout(timer); w.terminate(); resolve(Object.assign({ stdout, stderr }, r)); };
      const timer = setTimeout(() => finish({ exitCode: null, timeout: true, trap: `${timeoutMs / 1000}초 안에 끝나지 않아 강제로 멈췄습니다. 무한 루프이거나 입력(stdin)을 기다리는 중일 수 있습니다.` }), timeoutMs);
      w.onmessage = ({ data }) => {
        if (data.type === 'out') { if (data.fd === 2) stderr += data.text; else stdout += data.text; onOutput && onOutput(data.fd, data.text); }
        else if (data.type === 'exit') finish({ exitCode: data.exitCode, trap: data.trap, timeout: false, files: data.files || {} });
      };
      w.onerror = (e) => finish({ exitCode: null, trap: '실행 워커 오류: ' + (e.message || '') });
      w.postMessage({ wasm, stdin, files, args, env });
    });
  }

  // 컴파일 + 실행. 반환: { built:{ok,diagnostics,items}, run?:{...} }
  async function compileAndRun(code, opts = {}) {
    const b = await build(code, opts.sources);
    const diag = CEngine.summarizeDiagnostics(b.diagnostics || '');
    const built = { ok: b.ok, stage: b.stage, diagnostics: diag.clean, items: diag.items };
    if (!b.ok) return { built };
    const r = await run(b.wasm, opts);
    return { built, run: r };
  }

  window.CRunner = {
    init, build, run, compileAndRun,
    get state() { return state; },
    subscribe(f) { listeners.add(f); f(state); return () => listeners.delete(f); },
  };
})();
