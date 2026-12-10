/* 실행 워커: 학습자 프로그램 하나를 돌리고 끝낸다. 무한 루프면 메인 스레드가 terminate한다. */
importScripts('c-engine.js');

self.onmessage = async ({ data }) => {
  const { wasm, stdin, files, args, env } = data;
  let buf = '', bufFd = 1, last = 0;
  const flush = () => { if (buf) { postMessage({ type: 'out', fd: bufFd, text: buf }); buf = ''; } };
  try {
    const r = await CEngine.runProgram({
      wasm, stdin, files: files || {}, args: args || [], env: env || {},
      onOutput: (fd, text) => {
        if (fd !== bufFd) { flush(); bufFd = fd; }
        buf += text;
        const now = Date.now();
        if (now - last > 50 || buf.length > 4096) { flush(); last = now; }
      },
    });
    flush();
    postMessage({ type: 'exit', exitCode: r.exitCode, trap: r.trap || null, files: r.files || {} });
  } catch (e) {
    flush();
    postMessage({ type: 'exit', exitCode: null, trap: '실행 준비 실패: ' + (e && e.message || e) });
  }
};
