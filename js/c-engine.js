/*
 * C Step — 브라우저 안 C 컴파일·실행 엔진
 * Ben Smith(binji)의 wasm-clang(https://github.com/binji/wasm-clang, Apache-2.0) 설계를 바탕으로 다시 작성.
 * clang 8.0.1 → wasm32-wasi 오브젝트 → wasm-ld 링크 → WebAssembly 실행.
 * 이 파일은 Web Worker와 Node(검수 도구) 양쪽에서 쓴다.
 */
(function (root) {
  'use strict';

  class ProcExit extends Error {
    constructor(code) { super('exit ' + code); this.code = code; }
  }
  class NotImplemented extends Error {
    constructor(mod, fn) { super(mod + '.' + fn + ' not implemented'); }
  }

  function cstr(u8, off, len) {
    let end = len >= 0 ? off + len : u8.length;
    let i = off;
    while (i < end && u8[i] !== 0) i++;
    return u8.subarray(off, i);
  }
  const latin1 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return s; };

  class Mem {
    constructor(memory) { this.memory = memory; this.refresh(); }
    refresh() { this.buffer = this.memory.buffer; this.u8 = new Uint8Array(this.buffer); this.u32 = new Uint32Array(this.buffer); }
    check() { if (this.buffer.byteLength === 0 || this.buffer !== this.memory.buffer) this.refresh(); }
    read32(p) { return this.u32[p >> 2]; }
    write32(p, v) { this.u32[p >> 2] = v; }
    write64(p, lo, hi = 0) { this.write32(p, lo); this.write32(p + 4, hi); }
    write(p, data) {
      if (data instanceof ArrayBuffer) data = new Uint8Array(data);
      else if (typeof data === 'string') data = Uint8Array.from(data, (c) => c.charCodeAt(0));
      this.u8.set(data, p);
      return data.length;
    }
    writeStr(p, s) { const n = this.write(p, s); this.u8[p + n] = 0; return n + 1; }
  }

  // memfs.wasm: 메모리 파일시스템 + WASI fd 계층. stdout/stderr는 host_write로 나온다.
  class MemFS {
    constructor(module, opts) {
      this.onWrite = opts.onWrite;           // (fd, Uint8Array) => void
      this.stdin = new Uint8Array(0);
      this.stdinPos = 0;
      this.hostMem = null;
      const env = {
        abort: () => { throw new Error('memfs abort'); },
        host_write: (fd, iovs, iovsLen, nwrittenOut) => {
          const m = this.hostMem; m.check();
          let total = 0;
          for (let k = 0; k < iovsLen; k++) {
            const buf = m.read32(iovs); iovs += 4;
            const len = m.read32(iovs); iovs += 4;
            this.onWrite(fd, m.u8.slice(buf, buf + len));
            total += len;
          }
          m.write32(nwrittenOut, total);
          return 0;
        },
        host_read: (fd, iovs, iovsLen, nreadOut) => {
          const m = this.hostMem; m.check();
          let total = 0;
          for (let k = 0; k < iovsLen; k++) {
            const buf = m.read32(iovs); iovs += 4;
            const len = m.read32(iovs); iovs += 4;
            const n = Math.min(len, this.stdin.length - this.stdinPos);
            if (n === 0) break;
            m.u8.set(this.stdin.subarray(this.stdinPos, this.stdinPos + n), buf);
            total += n; this.stdinPos += n;
            if (n !== len) break;
          }
          m.write32(nreadOut, total);
          return 0;
        },
        memfs_log: (p, n) => { this.mem.check(); /* 내부 로그 무시 */ },
        copy_out: (hostPtr, memfsPtr, size) => {
          this.hostMem.check(); this.mem.check();
          new Uint8Array(this.hostMem.buffer, hostPtr, size).set(new Uint8Array(this.mem.buffer, memfsPtr, size));
        },
        copy_in: (memfsPtr, hostPtr, size) => {
          this.mem.check(); this.hostMem.check();
          new Uint8Array(this.mem.buffer, memfsPtr, size).set(new Uint8Array(this.hostMem.buffer, hostPtr, size));
        },
      };
      this.ready = WebAssembly.instantiate(module, { env }).then((inst) => {
        this.exports = inst.exports;
        this.mem = new Mem(this.exports.memory);
        this.exports.init();
      });
    }
    setStdin(bytes) { this.stdin = bytes; this.stdinPos = 0; }
    addDirectory(path) { this.mem.check(); this.mem.write(this.exports.GetPathBuf(), path); this.exports.AddDirectoryNode(path.length); }
    addFile(path, contents) {
      if (typeof contents === 'string') contents = new TextEncoder().encode(contents);
      const size = contents instanceof ArrayBuffer ? contents.byteLength : contents.length;
      this.mem.check(); this.mem.write(this.exports.GetPathBuf(), path);
      const node = this.exports.AddFileNode(path.length, size);
      const addr = this.exports.GetFileNodeAddress(node);
      this.mem.check(); this.mem.write(addr, contents);
    }
    getFileContents(path) {
      this.mem.check(); this.mem.write(this.exports.GetPathBuf(), path);
      const node = this.exports.FindNode(path.length);
      const addr = this.exports.GetFileNodeAddress(node);
      const size = this.exports.GetFileNodeSize(node);
      return new Uint8Array(this.mem.buffer, addr, size).slice();
    }
  }

  // WASI 프로그램 하나(clang, wasm-ld, 또는 학습자 프로그램)를 실행한다.
  class App {
    constructor(module, memfs, argv) {
      this.argv = argv;
      this.environ = { USER: 'student', LANG: 'C.UTF-8' };
      this.memfs = memfs;
      const wasi = {
        proc_exit: (code) => { throw new ProcExit(code); },
        environ_sizes_get: (countOut, sizeOut) => {
          this.mem.check();
          let size = 0; const names = Object.keys(this.environ);
          for (const k of names) size += k.length + this.environ[k].length + 2;
          this.mem.write64(countOut, names.length); this.mem.write64(sizeOut, size); return 0;
        },
        environ_get: (envOut, bufOut) => {
          this.mem.check();
          for (const k of Object.keys(this.environ)) {
            this.mem.write32(envOut, bufOut); envOut += 4;
            bufOut += this.mem.writeStr(bufOut, k + '=' + this.environ[k]);
          }
          this.mem.write32(envOut, 0); return 0;
        },
        args_sizes_get: (countOut, sizeOut) => {
          this.mem.check();
          let size = 0; for (const a of this.argv) size += a.length + 1;
          this.mem.write64(countOut, this.argv.length); this.mem.write64(sizeOut, size); return 0;
        },
        args_get: (argvOut, bufOut) => {
          this.mem.check();
          for (const a of this.argv) { this.mem.write32(argvOut, bufOut); argvOut += 4; bufOut += this.mem.writeStr(bufOut, a); }
          this.mem.write32(argvOut, 0); return 0;
        },
        random_get: (p, n) => { this.mem.check(); for (let k = 0; k < n; k++) this.mem.u8[p + k] = (Math.random() * 256) | 0; return 0; },
        clock_time_get: (clockId, precision /* i64 → BigInt */, timeOut) => {
          // time()/clock() 지원: 나노초 단위 64비트
          this.mem.check();
          const ns = BigInt(Math.round((typeof performance !== 'undefined' && clockId !== 0 ? performance.now() : Date.now()) * 1e6));
          new DataView(this.mem.buffer).setBigUint64(timeOut, ns, true);
          return 0;
        },
        poll_oneoff: () => { throw new NotImplemented('wasi_unstable', 'poll_oneoff'); },
      };
      Object.assign(wasi, memfs.exports);
      this.ready = WebAssembly.instantiate(module, { wasi_unstable: wasi }).then((inst) => {
        this.instance = inst;
        this.exports = inst.exports;
        this.mem = new Mem(this.exports.memory);
        this.memfs.hostMem = this.mem;
      });
    }
    // 반환: 종료 코드
    async run() {
      await this.ready;
      try { this.exports._start(); return 0; }
      catch (e) { if (e instanceof ProcExit) return e.code; throw e; }
    }
  }

  function untar(memfs, buffer) {
    const u8 = new Uint8Array(buffer);
    let off = 0;
    const str = (n) => { const s = latin1(cstr(u8, off, n)); off += n; return s; };
    const oct = (n) => parseInt(str(n), 8);
    const align = () => { off = (off + 511) & ~511; };
    while (off + 512 <= u8.length) {
      const name = str(100); off += 24; const size = oct(12); off += 20; const type = str(1); off += 100;
      if (str(8) !== 'ustar  ') break;
      off += 32 + 32 + 8 + 8 + 155; align();
      if (type === '0') { memfs.addFile(name, u8.subarray(off, off + size)); off += size; align(); }
      else if (type === '5') memfs.addDirectory(name);
    }
  }

  const WORKDIR = '__cstep__';
  const CLANG_BASE = [
    '-disable-free', '-isysroot', '/',
    '-internal-isystem', '/include',
    '-internal-isystem', '/lib/clang/8.0.1/include',
    '-ferror-limit', '19', '-fmessage-length', '0',
    '-x', 'c', '-std=c11', '-O0', '-mthread-model', 'single',
  ];
  // 학습자 코드와 함께 링크되는 보조 번역 단위.
  // 1) stdout 버퍼링 끄기  2) wasi-libc에 없는 signal/raise 간이 구현
  const PRELUDE = String.raw`#include <stdio.h>
#include <stdlib.h>
#include <signal.h>
#include <math.h>
__attribute__((constructor)) static void cstep_unbuffer(void) { setvbuf(stdout, 0, _IONBF, 0); }

/* signal/raise: 이 앱 전용 간이 구현 (운영체제 신호는 오지 않고 raise로만 발생) */
typedef void (*cstep_handler)(int);
void __cstep_sig_err(int s) { (void)s; }
void __cstep_sig_ign(int s) { (void)s; }
#ifndef SIGKILL
#define SIGKILL 9
#define SIGSTOP 19
#endif
static cstep_handler cstep_handlers[65];
cstep_handler signal(int sig, cstep_handler h) {
    if (sig <= 0 || sig > 64 || sig == SIGKILL || sig == SIGSTOP) return SIG_ERR;
    cstep_handler old = cstep_handlers[sig] ? cstep_handlers[sig] : SIG_DFL;
    cstep_handlers[sig] = h;
    return old;
}
int raise(int sig) {
    if (sig <= 0 || sig > 64) return -1;
    cstep_handler h = cstep_handlers[sig] ? cstep_handlers[sig] : SIG_DFL;
    if (h == SIG_IGN) return 0;
    if (h == SIG_DFL) {
        fprintf(stderr, "[신호 %d의 기본 동작: 프로그램 종료]\n", sig);
        _Exit(128 + sig);
    }
    cstep_handlers[sig] = SIG_DFL; /* 전통적 signal() 의미: 한 번 처리하면 기본값으로 되돌아감 */
    h(sig);
    return 0;
}

`;
  // clang 8 sysroot에 빠진 stdatomic.h: clang 내장 __c11_atomic_* 위에 얇게 구현 (단일 스레드 환경)
  const STDATOMIC_H = String.raw`#ifndef CSTEP_STDATOMIC_H
#define CSTEP_STDATOMIC_H
#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>
typedef enum memory_order { memory_order_relaxed = __ATOMIC_RELAXED, memory_order_consume = __ATOMIC_CONSUME, memory_order_acquire = __ATOMIC_ACQUIRE, memory_order_release = __ATOMIC_RELEASE, memory_order_acq_rel = __ATOMIC_ACQ_REL, memory_order_seq_cst = __ATOMIC_SEQ_CST } memory_order;
#define ATOMIC_VAR_INIT(v) (v)
#define atomic_init __c11_atomic_init
#define kill_dependency(y) (y)
#define atomic_thread_fence(o) __c11_atomic_thread_fence(o)
#define atomic_signal_fence(o) __c11_atomic_signal_fence(o)
#define atomic_is_lock_free(obj) __c11_atomic_is_lock_free(sizeof(*(obj)))
#define ATOMIC_BOOL_LOCK_FREE __CLANG_ATOMIC_BOOL_LOCK_FREE
#define ATOMIC_CHAR_LOCK_FREE __CLANG_ATOMIC_CHAR_LOCK_FREE
#define ATOMIC_SHORT_LOCK_FREE __CLANG_ATOMIC_SHORT_LOCK_FREE
#define ATOMIC_INT_LOCK_FREE __CLANG_ATOMIC_INT_LOCK_FREE
#define ATOMIC_LONG_LOCK_FREE __CLANG_ATOMIC_LONG_LOCK_FREE
#define ATOMIC_LLONG_LOCK_FREE __CLANG_ATOMIC_LLONG_LOCK_FREE
#define ATOMIC_POINTER_LOCK_FREE __CLANG_ATOMIC_POINTER_LOCK_FREE
typedef _Atomic(bool) atomic_bool; typedef _Atomic(char) atomic_char; typedef _Atomic(signed char) atomic_schar; typedef _Atomic(unsigned char) atomic_uchar;
typedef _Atomic(short) atomic_short; typedef _Atomic(unsigned short) atomic_ushort; typedef _Atomic(int) atomic_int; typedef _Atomic(unsigned int) atomic_uint;
typedef _Atomic(long) atomic_long; typedef _Atomic(unsigned long) atomic_ulong; typedef _Atomic(long long) atomic_llong; typedef _Atomic(unsigned long long) atomic_ullong;
typedef _Atomic(size_t) atomic_size_t; typedef _Atomic(intptr_t) atomic_intptr_t; typedef _Atomic(uintptr_t) atomic_uintptr_t;
#define atomic_store(o, d) __c11_atomic_store(o, d, __ATOMIC_SEQ_CST)
#define atomic_store_explicit __c11_atomic_store
#define atomic_load(o) __c11_atomic_load(o, __ATOMIC_SEQ_CST)
#define atomic_load_explicit __c11_atomic_load
#define atomic_exchange(o, d) __c11_atomic_exchange(o, d, __ATOMIC_SEQ_CST)
#define atomic_exchange_explicit __c11_atomic_exchange
#define atomic_compare_exchange_strong(o, e, d) __c11_atomic_compare_exchange_strong(o, e, d, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)
#define atomic_compare_exchange_strong_explicit __c11_atomic_compare_exchange_strong
#define atomic_compare_exchange_weak(o, e, d) __c11_atomic_compare_exchange_weak(o, e, d, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)
#define atomic_compare_exchange_weak_explicit __c11_atomic_compare_exchange_weak
#define atomic_fetch_add(o, v) __c11_atomic_fetch_add(o, v, __ATOMIC_SEQ_CST)
#define atomic_fetch_add_explicit __c11_atomic_fetch_add
#define atomic_fetch_sub(o, v) __c11_atomic_fetch_sub(o, v, __ATOMIC_SEQ_CST)
#define atomic_fetch_sub_explicit __c11_atomic_fetch_sub
#define atomic_fetch_or(o, v) __c11_atomic_fetch_or(o, v, __ATOMIC_SEQ_CST)
#define atomic_fetch_or_explicit __c11_atomic_fetch_or
#define atomic_fetch_xor(o, v) __c11_atomic_fetch_xor(o, v, __ATOMIC_SEQ_CST)
#define atomic_fetch_xor_explicit __c11_atomic_fetch_xor
#define atomic_fetch_and(o, v) __c11_atomic_fetch_and(o, v, __ATOMIC_SEQ_CST)
#define atomic_fetch_and_explicit __c11_atomic_fetch_and
typedef struct atomic_flag { atomic_bool _Value; } atomic_flag;
#define ATOMIC_FLAG_INIT { 0 }
#define atomic_flag_test_and_set(o) __c11_atomic_exchange(&(o)->_Value, 1, __ATOMIC_SEQ_CST)
#define atomic_flag_test_and_set_explicit(o, m) __c11_atomic_exchange(&(o)->_Value, 1, m)
#define atomic_flag_clear(o) __c11_atomic_store(&(o)->_Value, 0, __ATOMIC_SEQ_CST)
#define atomic_flag_clear_explicit(o, m) __c11_atomic_store(&(o)->_Value, 0, m)
#endif
`;
  const CLANG_ARGS = [
    ...CLANG_BASE,
    '-Wall', '-Wextra', '-Wno-unused-parameter',
    // 정의되지 않은 동작을 실행 중에 잡는다(런타임 라이브러리 없이 trap)
    '-fsanitize=null,array-bounds,signed-integer-overflow,shift-base,shift-exponent,integer-divide-by-zero,return,vla-bound',
    '-fsanitize-trap=null,array-bounds,signed-integer-overflow,shift-base,shift-exponent,integer-divide-by-zero,return,vla-bound',
  ];

  /**
   * 컴파일러: clang.wasm + lld.wasm + sysroot.tar (한 번 로드 후 재사용)
   * opts.load(name) => Promise<{module?:WebAssembly.Module, buffer?:ArrayBuffer}>
   */
  class Compiler {
    constructor(opts) {
      this.loadModule = opts.loadModule;   // name => Promise<WebAssembly.Module>
      this.loadBuffer = opts.loadBuffer;   // name => Promise<ArrayBuffer>
      this.onProgress = opts.onProgress || (() => {});
      this.diag = [];
      this.ready = (async () => {
        this.onProgress('memfs');
        this.memfsMod = await this.loadModule('memfs.wasm');
        this.onProgress('sysroot');
        this.sysroot = await this.loadBuffer('sysroot.tar');
        this.onProgress('clang');
        this.clang = await this.loadModule('clang.wasm');
        this.onProgress('lld');
        this.lld = await this.loadModule('lld.wasm');
        await this.setupFs();
        this.onProgress('ready');
      })();
      this.counter = 0;
    }
    // memfs는 덮어쓴 파일의 메모리를 돌려주지 않아 빌드가 쌓이면 바닥난다 → 주기적으로 새로 만든다
    async setupFs() {
      this.memfs = new MemFS(this.memfsMod, { onWrite: (fd, bytes) => this.diag.push(bytes) });
      await this.memfs.ready;
      untar(this.memfs, this.sysroot);
      this.memfs.addDirectory(WORKDIR);
      this.lastNames = [];
      this.buildsSinceReset = 0;
      this.memfs.addFile('include/stdatomic.h', STDATOMIC_H);
      // wasi signal.h는 signal()과 SIG_DFL 등을 숨겨 둔다 → 이 앱의 간이 구현에 맞게 다시 드러낸다
      const sigh = new TextDecoder().decode(this.memfs.getFileContents('include/signal.h'));
      this.memfs.addFile('include/signal.h', sigh.replace('int raise(int);',
        // wasm의 함수 포인터는 테이블 번호라 (void(*)(int))1 같은 값이 실제 함수와 겹친다 → 전용 더미 함수 주소를 쓴다
        '#undef SIG_ERR\n#undef SIG_IGN\n#undef SIG_DFL\nvoid __cstep_sig_err(int);\nvoid __cstep_sig_ign(int);\n#define SIG_ERR (__cstep_sig_err)\n#define SIG_IGN (__cstep_sig_ign)\n#define SIG_DFL ((void (*)(int)) 0)\nvoid (*signal(int, void (*)(int)))(int);\nint raise(int);'));
      if (!this.preludeObj) {
        // 학습자 코드와 별도의 번역 단위 (stdout 버퍼링 끄기, signal 간이 구현). 한 번만 컴파일해 결과를 보관한다
        this.memfs.addFile('cstep_prelude.c', PRELUDE);
        const pe = await new App(this.clang, this.memfs, ['clang', '-cc1', '-emit-obj', ...CLANG_BASE, '-o', 'cstep_prelude.o', 'cstep_prelude.c']).run();
        const pd = this.takeDiag();
        if (pe !== 0) throw new Error('prelude 컴파일 실패: ' + pd);
        this.preludeObj = this.memfs.getFileContents('cstep_prelude.o');
      } else {
        this.memfs.addFile('cstep_prelude.o', this.preludeObj);
      }
    }
    async build(code, opts = {}) {
      await this.ready;
      if (this.buildsSinceReset >= 60) await this.setupFs();
      this.buildsSinceReset++;
      const r = await this.buildOnce(code, opts);
      if (!r.internalError) return r;
      // 내부 오류(대개 memfs 메모리 부족)면 파일시스템을 새로 만들고 한 번 더 시도
      await this.setupFs();
      this.buildsSinceReset++;
      const r2 = await this.buildOnce(code, opts);
      delete r2.internalError;
      return r2;
    }
    takeDiag() {
      const parts = this.diag; this.diag = [];
      let n = 0; for (const p of parts) n += p.length;
      const all = new Uint8Array(n); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
      return new TextDecoder().decode(all);
    }
    // 반환: { ok, wasm?: Uint8Array, diagnostics: string, stage }
    /**
     * code: main.c 내용. opts.sources: { "util.c": "...", "util.h": "..." } 함께 컴파일할 파일들(다중 파일 프로젝트)
     * 각 빌드는 자기 디렉터리(progN/)를 써서 이전 빌드의 헤더가 섞이지 않게 한다.
     */
    async buildOnce(code, opts = {}) {
      const id = WORKDIR;
      const dir = id + '/';
      const sources = Object.assign({}, opts.sources || {}, { 'main.c': code });
      for (const name of Object.keys(sources)) {
        if (!/^[A-Za-z0-9_.-]+$/.test(name)) return { ok: false, stage: 'compile', diagnostics: `잘못된 파일 이름: ${name}` };
      }
      // memfs는 파일을 지울 수 없다 → 이전 빌드에만 있던 파일은 '없는 파일' 오류를 내는 내용으로 덮는다
      for (const old of this.lastNames || []) {
        if (!(old in sources)) this.memfs.addFile(dir + old, `#error "'${old}' file not found"\n`);
      }
      this.lastNames = Object.keys(sources);
      for (const [name, text] of Object.entries(sources)) this.memfs.addFile(dir + name, text);
      const cfiles = Object.keys(sources).filter((n) => n.endsWith('.c'));
      // main.c를 먼저 컴파일해 그 진단이 맨 앞에 오게 한다
      cfiles.sort((a, b) => (a === 'main.c' ? -1 : b === 'main.c' ? 1 : a.localeCompare(b)));
      const strip = (t) => t.split(dir).join('');
      this.takeDiag();
      let diag = '';
      const objs = [];
      for (const cf of cfiles) {
        const obj = dir + cf.replace(/\.c$/, '.o');
        let exit;
        try {
          exit = await new App(this.clang, this.memfs, ['clang', '-cc1', '-emit-obj', ...CLANG_ARGS, '-I', id, '-o', obj, dir + cf]).run();
        } catch (e) {
          return { ok: false, internalError: true, stage: 'compile', diagnostics: strip(diag + this.takeDiag()) + '\n[컴파일러 내부 오류] ' + e.message };
        }
        diag += this.takeDiag();
        if (exit !== 0) return { ok: false, stage: 'compile', diagnostics: strip(diag) };
        objs.push(obj);
      }
      const out = dir + 'a.wasm';
      let exit;
      try {
        exit = await new App(this.lld, this.memfs, ['wasm-ld', '--no-threads', '-z', 'stack-size=1048576',
          '-Llib/wasm32-wasi', 'lib/wasm32-wasi/crt1.o', 'cstep_prelude.o', ...objs, '-lc-printscan-long-double', '-lc', 'lib/clang/8.0.1/lib/wasi/libclang_rt.builtins-wasm32.a', '-o', out]).run();
      } catch (e) {
        return { ok: false, internalError: true, stage: 'link', diagnostics: strip(diag + this.takeDiag()) + '\n[링커 내부 오류] ' + e.message };
      }
      const ldiag = this.takeDiag();
      if (exit !== 0) return { ok: false, stage: 'link', diagnostics: strip(diag + ldiag) };
      return { ok: true, stage: 'done', wasm: this.memfs.getFileContents(out), diagnostics: strip(diag + ldiag) };
    }
  }

  /**
   * 학습자 프로그램 실행 (별도 워커에서 호출해 무한 루프 시 terminate 가능)
   * onOutput(fd, text)는 UTF-8로 디코딩된 조각을 받는다.
   */
  /**
   * 학습자 프로그램 실행: JS로 구현한 WASI(wasi_unstable) — stdin/stdout/stderr + 메모리 파일시스템.
   * (memfs.wasm은 프로그램이 만든 파일 크기를 잘못 보고해서 학습자 프로그램에는 쓰지 않는다)
   * opts.files: { "이름": "내용" } 실행 전 미리 만들어 둘 파일
   * 반환: { exitCode, trap?, files: { 이름: Uint8Array } }
   */
  const E = { SUCCESS: 0, ACCES: 2, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54, SPIPE: 70 };
  const RIGHT_READ = 1n << 1n, RIGHT_WRITE = 1n << 6n;
  async function runProgram({ wasm, stdin = '', onOutput, maxOutput = 200000, files = {}, args = [], env = {} }) {
    const enc = new TextEncoder();
    const decoders = { 1: new TextDecoder(), 2: new TextDecoder() };
    let written = 0, truncated = false;
    const stdinBytes = enc.encode(stdin); let stdinPos = 0;
    const fsFiles = new Map();          // 이름 → { data: Uint8Array, size }
    for (const [k, v] of Object.entries(files)) { const d = typeof v === 'string' ? enc.encode(v) : new Uint8Array(v); fsFiles.set(norm(k), { data: d.slice(), size: d.length }); }
    const fds = new Map();              // fd → { kind, node?, pos, read, write, append, name }
    fds.set(0, { kind: 'stdin' }); fds.set(1, { kind: 'out' }); fds.set(2, { kind: 'out' }); fds.set(3, { kind: 'dir' });
    let nextFd = 4;
    function norm(p) { return String(p).replace(/^(\.\/|\/)+/, '').replace(/\/+/g, '/'); }
    let mem;
    const M = () => { if (!mem.u8 || mem.u8.buffer !== mem.memory.buffer) { mem.u8 = new Uint8Array(mem.memory.buffer); mem.dv = new DataView(mem.memory.buffer); } return mem; };
    const str = (p, n) => new TextDecoder().decode(M().u8.subarray(p, p + n));
    function ensure(node, cap) {
      if (cap <= node.data.length) return;
      const nd = new Uint8Array(Math.max(cap, node.data.length * 2, 64)); nd.set(node.data.subarray(0, node.size)); node.data = nd;
    }
    function emit(fd, bytes) {
      if (truncated) return;
      written += bytes.length;
      if (written > maxOutput) { truncated = true; onOutput(2, '\n[출력이 너무 많아 잘랐습니다]\n'); throw new ProcExit(124); }
      const text = decoders[fd].decode(bytes, { stream: true }).replace(new RegExp(WORKDIR + '/', 'g'), '');
      if (fd === 2) errTail = (errTail + text).slice(-400);
      onOutput(fd, text);
    }
    const environ = Object.assign({ USER: 'student', LANG: 'C.UTF-8' }, env);
    const argv = ['main', ...args.map(String)];
    let errTail = '';
    const wasi = {
      proc_exit: (code) => { throw new ProcExit(code); },
      args_sizes_get: (c, s) => { const m = M(); m.dv.setUint32(c, argv.length, true); m.dv.setUint32(s, argv.reduce((a, x) => a + enc.encode(x).length + 1, 0), true); return 0; },
      args_get: (pp, bp) => { const m = M(); for (const a of argv) { m.dv.setUint32(pp, bp, true); pp += 4; const b = enc.encode(a); m.u8.set(b, bp); m.u8[bp + b.length] = 0; bp += b.length + 1; } return 0; },
      environ_sizes_get: (c, s) => { const m = M(); const ks = Object.keys(environ); m.dv.setUint32(c, ks.length, true); m.dv.setUint32(s, ks.reduce((a, k) => a + enc.encode(k + '=' + environ[k]).length + 1, 0), true); return 0; },
      environ_get: (pp, bp) => { const m = M(); for (const k of Object.keys(environ)) { m.dv.setUint32(pp, bp, true); pp += 4; const b = enc.encode(k + '=' + environ[k]); m.u8.set(b, bp); m.u8[bp + b.length] = 0; bp += b.length + 1; } return 0; },
      clock_time_get: (id, prec, out) => { M().dv.setBigUint64(out, BigInt(Math.round((id !== 0 && typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1e6)), true); return 0; },
      random_get: (p, n) => { const m = M(); for (let i = 0; i < n; i++) m.u8[p + i] = (Math.random() * 256) | 0; return 0; },
      fd_prestat_get: (fd, buf) => { if (fd !== 3) return E.BADF; const m = M(); m.u8[buf] = 0; m.dv.setUint32(buf + 4, 1, true); return 0; },
      fd_prestat_dir_name: (fd, p, n) => { if (fd !== 3) return E.BADF; M().u8[p] = 46; /* "." */ return 0; },
      fd_fdstat_get: (fd, buf) => {
        const f = fds.get(fd); if (!f) return E.BADF;
        const m = M(); m.u8[buf] = f.kind === 'dir' ? 3 : f.kind === 'file' ? 4 : 2; m.dv.setUint16(buf + 2, f.append ? 1 : 0, true);
        m.dv.setBigUint64(buf + 8, 0xffffffffffffffffn, true); m.dv.setBigUint64(buf + 16, 0xffffffffffffffffn, true); return 0;
      },
      fd_fdstat_set_flags: (fd) => (fds.has(fd) ? 0 : E.BADF),
      fd_filestat_get: (fd, buf) => {
        const f = fds.get(fd); if (!f) return E.BADF;
        const m = M(); for (let i = 0; i < 56; i++) m.u8[buf + i] = 0;
        m.u8[buf + 16] = f.kind === 'dir' ? 3 : f.kind === 'file' ? 4 : 2;
        m.dv.setBigUint64(buf + 32, BigInt(f.node ? f.node.size : 0), true); return 0;
      },
      path_open: (dirfd, dirflags, pp, plen, oflags, rbase, rinh, fdflags, outFd) => {
        if (!fds.has(dirfd)) return E.BADF;
        const name = norm(str(pp, plen));
        if (name === '' || name === '.') { if (oflags & 2) { const fd = nextFd++; fds.set(fd, { kind: 'dir' }); M().dv.setUint32(outFd, fd, true); return 0; } return E.ISDIR; }
        if (oflags & 2) return E.NOTDIR;
        let node = fsFiles.get(name);
        if (!node) { if (!(oflags & 1)) return E.NOENT; node = { data: new Uint8Array(64), size: 0 }; fsFiles.set(name, node); }
        else if (oflags & 4) return E.EXIST;
        const rb = BigInt.asUintN(64, BigInt(rbase));
        const f = { kind: 'file', node, pos: 0, name, read: (rb & RIGHT_READ) !== 0n, write: (rb & RIGHT_WRITE) !== 0n, append: !!(fdflags & 1) };
        if (oflags & 8) node.size = 0;
        const fd = nextFd++; fds.set(fd, f); M().dv.setUint32(outFd, fd, true); return 0;
      },
      fd_close: (fd) => { if (!fds.has(fd)) return E.BADF; if (fd > 3) fds.delete(fd); return 0; },
      fd_read: (fd, iovs, n, outN) => {
        const f = fds.get(fd); if (!f) return E.BADF;
        const m = M(); let total = 0;
        for (let i = 0; i < n; i++) {
          const buf = m.dv.getUint32(iovs + i * 8, true), len = m.dv.getUint32(iovs + i * 8 + 4, true);
          let k = 0;
          if (f.kind === 'stdin') { k = Math.min(len, stdinBytes.length - stdinPos); m.u8.set(stdinBytes.subarray(stdinPos, stdinPos + k), buf); stdinPos += k; }
          else if (f.kind === 'file') { k = Math.max(0, Math.min(len, f.node.size - f.pos)); m.u8.set(f.node.data.subarray(f.pos, f.pos + k), buf); f.pos += k; }
          else return E.BADF;
          total += k; if (k < len) break;
        }
        m.dv.setUint32(outN, total, true); return 0;
      },
      fd_write: (fd, iovs, n, outN) => {
        const f = fds.get(fd); if (!f) return E.BADF;
        const m = M(); let total = 0;
        for (let i = 0; i < n; i++) {
          const buf = m.dv.getUint32(iovs + i * 8, true), len = m.dv.getUint32(iovs + i * 8 + 4, true);
          const bytes = m.u8.slice(buf, buf + len);
          if (f.kind === 'out') emit(fd, bytes);
          else if (f.kind === 'file') {
            if (f.append) f.pos = f.node.size;
            ensure(f.node, f.pos + len); f.node.data.set(bytes, f.pos); f.pos += len; if (f.pos > f.node.size) f.node.size = f.pos;
          } else return E.BADF;
          total += len;
        }
        M().dv.setUint32(outN, total, true); return 0;
      },
      fd_seek: (fd, off, whence, out) => {
        const f = fds.get(fd); if (!f) return E.BADF; if (f.kind !== 'file') return E.SPIPE;
        off = Number(off);
        // wasi_unstable(snapshot 0): CUR=0, END=1, SET=2
        const base = whence === 0 ? f.pos : whence === 1 ? f.node.size : whence === 2 ? 0 : NaN;
        if (Number.isNaN(base) || base + off < 0) return E.INVAL;
        f.pos = base + off; M().dv.setBigUint64(out, BigInt(f.pos), true); return 0;
      },
      fd_tell: (fd, out) => { const f = fds.get(fd); if (!f || f.kind !== 'file') return E.BADF; M().dv.setBigUint64(out, BigInt(f.pos), true); return 0; },
      path_unlink_file: (dirfd, pp, plen) => (fsFiles.delete(norm(str(pp, plen))) ? 0 : E.NOENT),
      path_rename: (fd1, p1, l1, fd2, p2, l2) => { const a = norm(str(p1, l1)), b = norm(str(p2, l2)); const n = fsFiles.get(a); if (!n) return E.NOENT; fsFiles.delete(a); fsFiles.set(b, n); return 0; },
      path_remove_directory: () => E.NOENT,
      path_create_directory: () => E.NOSYS,
      path_filestat_get: (dirfd, flags, pp, plen, buf) => {
        const node = fsFiles.get(norm(str(pp, plen))); if (!node) return E.NOENT;
        const m = M(); for (let i = 0; i < 56; i++) m.u8[buf + i] = 0; m.u8[buf + 16] = 4; m.dv.setBigUint64(buf + 32, BigInt(node.size), true); return 0;
      },
      poll_oneoff: () => E.NOSYS,
      sched_yield: () => 0,
    };
    let module;
    try { module = await WebAssembly.compile(wasm); }
    catch (e) {
      const m = String(e && e.message || e);
      const trap = /_start/.test(m)
        ? 'main 함수 모양을 이 앱이 지원하지 않습니다. int main(void) 또는 int main(int argc, char *argv[])를 쓰세요. (세 번째 매개변수 char *envp[]는 표준이 아니라서 지원하지 않습니다)'
        : /not enough arguments|type mismatch|signature/.test(m)
          ? '실행 파일을 만들 수 없습니다: 어떤 함수의 선언(프로토타입)과 실제 정의의 모양(매개변수·반환 타입)이 서로 다를 가능성이 큽니다. 정의가 있는 .c 파일에서도 그 헤더를 include해서 컴파일러가 확인하게 하세요.'
          : '실행 파일을 불러오지 못했습니다: ' + m;
      return { exitCode: null, trap, files: {} };
    }
    const imports = { wasi_unstable: {} };
    for (const imp of WebAssembly.Module.imports(module)) {
      if (imp.module !== 'wasi_unstable') continue;
      imports.wasi_unstable[imp.name] = wasi[imp.name] || (() => E.NOSYS);
    }
    const snapshot = () => { const out = {}; for (const [k, n] of fsFiles) out[k] = n.data.slice(0, n.size); return out; };
    try {
      const inst = await WebAssembly.instantiate(module, imports);
      mem = { memory: inst.exports.memory };
      try { inst.exports._start(); return { exitCode: 0, files: snapshot() }; }
      catch (e) { if (e instanceof ProcExit) return { exitCode: e.code, files: snapshot() }; throw e; }
    } catch (e) {
      return { exitCode: null, trap: translateTrap(e, errTail), files: snapshot() };
    } finally {
      for (const fd of [1, 2]) { const rest = decoders[fd].decode(); if (rest) onOutput(fd, rest); }
    }
  }

  function translateTrap(e, errTail = '') {
    const msg = String(e && e.message || e);
    if (/unreachable/i.test(msg) && /Assertion failed/.test(errTail)) return 'assert 실패: 조건이 거짓이라 abort()로 프로그램을 멈췄습니다. 위의 Assertion failed 줄에 실패한 조건과 위치가 나옵니다.';
    if (/out of bounds/i.test(msg)) return '메모리 접근 오류: 허용된 범위 밖의 메모리를 읽거나 썼습니다. (실제 PC라면 Segmentation fault로 죽는 상황)';
    if (/call stack|stack overflow|Maximum call stack/i.test(msg)) return '스택 오버플로: 함수가 끝없이 자기 자신을 부르고 있을 가능성이 큽니다.';
    if (/unreachable/i.test(msg)) return '정의되지 않은 동작(UB) 감지로 프로그램을 멈췄습니다: NULL 포인터 역참조, 배열 범위 밖 접근, int 오버플로, 0으로 나누기, abort() 호출 중 하나일 가능성이 큽니다.';
    if (/null function|signature mismatch|indirect call/i.test(msg)) return '잘못된 함수 포인터 호출: NULL 함수 포인터를 불렀거나, 실제 함수와 다른 모양(매개변수·반환 타입)으로 형변환해서 불렀습니다.';
    if (/divide by zero|integer divide/i.test(msg)) return '0으로 나누기: 정수를 0으로 나눴습니다. (실제 PC라면 Floating point exception)';
    if (/integer overflow/i.test(msg)) return '정수 오버플로로 프로그램이 멈췄습니다.';
    return '실행 중 오류: ' + msg;
  }

  // clang 진단 메시지를 학습자용으로 다듬는다 (원문은 유지 + 한 줄 요약 추가)
  function summarizeDiagnostics(text) {
    const lines = text.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
    const items = [];
    for (const ln of lines) {
      const m = ln.match(/^([A-Za-z0-9_.-]+\.[ch]):(\d+):(\d+):\s+(fatal error|error|warning|note):\s+(.*)$/);
      const stale = m && m[5].match(/^"'(.+)' file not found"$/);
      if (stale) items.push({ file: '', line: 0, col: 0, kind: 'error', msg: `'${stale[1]}' 파일을 찾을 수 없습니다` });
      else if (m) items.push({ file: m[1], line: +m[2], col: +m[3], kind: m[4] === 'fatal error' ? 'error' : m[4], msg: m[5] });
      else if (/^wasm-ld: error:/.test(ln)) items.push({ file: '', line: 0, col: 0, kind: 'error', msg: ln.replace(/^wasm-ld: error:\s*/, '링크 오류: ').split(WORKDIR + '/').join('') });
    }
    return { clean: lines.join('\n').trim(), items };
  }

  const api = { Compiler, runProgram, summarizeDiagnostics, translateTrap, ProcExit };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CEngine = api;
})(typeof self !== 'undefined' ? self : globalThis);
