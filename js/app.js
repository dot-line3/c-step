/* C Step — 화면·진도·퀴즈 */
(function () {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const app = $('#app');
  const STEPS = window.COURSE.steps;
  const STORE_KEY = 'c-step-progress-v1';
  const TYPE_NAMES = { concept: '작동 원리', predict: '결과 예상', blank: '빈칸 채우기', write: '코드 작성', bug: '버그 찾기', order: '순서 맞히기' };
  const TYPE_PILL = { concept: 'blue', predict: 'purple', blank: 'green', write: 'orange', bug: '', order: 'blue' };
  const KEYS = 'ABCDEF';
  const isLocal = location.protocol === 'file:' || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const PREVIEW = isLocal && new URLSearchParams(location.search).has('preview');

  // ---------------- 유틸 ----------------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // 아주 작은 마크다운: `코드`, **굵게**, 줄바꿈
  function md(s) {
    return String(s == null ? '' : s).split(/```\n?([\s\S]*?)```\n?/).map((part, i, arr) => (i % 2
      ? `<pre class="qpre">${esc(part.replace(/\n$/, ''))}</pre>`
      : esc(part.replace(/\n+$/, (m) => (i + 1 < arr.length ? '' : m)))
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/\n/g, '<br>'))).join('');
  }
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('on');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('on'), 2200);
  }
  const stampsFor = (score) => (score >= 80 ? 3 : score >= 50 ? 2 : score >= 30 ? 1 : 0);
  const stampHtml = (n) => '<span class="stamps">' + [0, 1, 2].map((i) => `<span class="${i < n ? '' : 'off'}">⭐</span>`).join('') + '</span>';
  const scoreFor = (attempts) => (attempts <= 1 ? 100 : attempts === 2 ? 60 : 20);
  const normOut = (s) => String(s).replace(/\r/g, '').split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n').replace(/\n+$/, '');
  const normBlank = (s) => String(s).trim().replace(/\s+/g, ' ').replace(/\s*([(){}\[\];,*&=+\-<>])\s*/g, '$1');

  // ---------------- 진도 저장 ----------------
  function emptyProgress() { return { v: 1, steps: {}, wrong: [], types: {}, current: null }; }
  let P = load();
  function load() {
    try { const d = JSON.parse(localStorage.getItem(STORE_KEY)); if (d && d.v === 1) return Object.assign(emptyProgress(), d); } catch (e) {}
    return emptyProgress();
  }
  function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(P)); } catch (e) { toast('저장 공간에 쓸 수 없습니다'); } }
  const isDone = (id, p = P) => !!(p.steps[id] && p.steps[id].done);
  function lockInfo(idx, p = P) {
    if (idx === 0 || PREVIEW) return null;
    const prev = STEPS[idx - 1];
    if (!isDone(prev.id, p)) return `Step ${idx}「${prev.title}」을 끝내야 열립니다.`;
    return null;
  }

  // ---------------- 챕터 로딩 ----------------
  window.CHAPTERS = window.CHAPTERS || {};
  const chapterPromises = {};
  function loadChapter(id) {
    if (window.CHAPTERS[id]) return Promise.resolve(window.CHAPTERS[id]);
    if (!chapterPromises[id]) {
      chapterPromises[id] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = `data/chapters/${id}.js`;
        s.onload = () => (window.CHAPTERS[id] ? resolve(window.CHAPTERS[id]) : reject(new Error('empty')));
        s.onerror = () => { delete chapterPromises[id]; reject(new Error('missing')); };
        document.head.appendChild(s);
      });
    }
    return chapterPromises[id];
  }
  const available = new Set();
  async function probeAvailable() {
    (window.CHAPTER_IDS || []).forEach((id) => available.add(id));
  }

  // ---------------- 엔진 상태 칩 ----------------
  function bindEngineChip() {
    const chip = $('#engineChip');
    CRunner.subscribe((st) => {
      chip.className = 'engine-chip ' + st.status;
      if (st.status === 'idle') chip.innerHTML = '<span class="dot"></span>C 컴파일러: 대기';
      else if (st.status === 'loading') chip.innerHTML = `<span class="dot"></span>C 컴파일러 내려받는 중 <span class="bar"><i style="width:${Math.round(st.ratio * 100)}%"></i></span> ${Math.round(st.ratio * 100)}%`;
      else if (st.status === 'ready') chip.innerHTML = '<span class="dot"></span>C 컴파일러 준비됨 (clang 8)';
      else chip.innerHTML = `<span class="dot"></span><span title="${esc(st.error)}">컴파일러 오류</span>`;
    });
  }

  // ---------------- CodeMirror 헬퍼 ----------------
  function cm(el, value, opts = {}) {
    return CodeMirror(el, Object.assign({
      value, mode: 'text/x-csrc', lineNumbers: true, indentUnit: 4, tabSize: 4, indentWithTabs: false,
      matchBrackets: true, autoCloseBrackets: true, styleActiveLine: !opts.readOnly, viewportMargin: Infinity,
      extraKeys: { Tab: (c) => c.replaceSelection('    ') },
    }, opts));
  }

  // 콘솔 출력 그리기
  function consoleWriter(el) {
    el.innerHTML = '';
    return {
      sys(t) { el.insertAdjacentHTML('beforeend', `<div class="sys">${esc(t)}</div>`); },
      ok(t) { el.insertAdjacentHTML('beforeend', `<div class="ok">${esc(t)}</div>`); },
      out(fd, t) { const span = document.createElement('span'); if (fd === 2) span.className = 'stderr'; span.textContent = t; el.appendChild(span); el.scrollTop = el.scrollHeight; },
      diag(items, raw) {
        for (const it of items) {
          if (it.kind === 'note') continue;
          const where = !it.line ? '' : (it.file && it.file !== 'main.c' ? `${it.file} ${it.line}번째 줄: ` : `${it.line}번째 줄: `);
          el.insertAdjacentHTML('beforeend', `<div class="${it.kind === 'error' ? 'err' : 'warn'}">${it.kind === 'error' ? '❌ 오류' : '⚠️ 경고'} ${where}${esc(it.msg)}</div>`);
        }
        if (!items.length && raw) el.insertAdjacentHTML('beforeend', `<div class="err">${esc(raw)}</div>`);
      },
      clear() { el.innerHTML = ''; },
    };
  }

  // 셸처럼 공백으로 나누되 따옴표 묶음은 한 인자로
  function parseArgs(str) {
    const out = []; const re = /"([^"]*)"|'([^']*)'|(\S+)/g; let m;
    while ((m = re.exec(str || ''))) out.push(m[1] != null ? m[1] : m[2] != null ? m[2] : m[3]);
    return out;
  }
  // 함께 컴파일되는 다른 소스 파일·명령행 인자·환경 변수 표시
  function extraHtml(o) {
    let h = '';
    for (const [n, t] of Object.entries(o.sources || {})) h += `<div class="file src"><div class="fname">📄 ${esc(n)} <span class="muted">(main.c와 함께 컴파일되는 파일)</span></div><pre>${esc(t)}</pre></div>`;
    if (o.args && o.args.length) h += `<div class="cmdline">$ ./main ${esc(o.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '))}</div>`;
    if (o.env && Object.keys(o.env).length) h += `<div class="cmdline">환경 변수: ${esc(Object.entries(o.env).map(([k, v]) => `${k}=${v}`).join(' '))}</div>`;
    return h ? `<div class="preset-files">${h}</div>` : '';
  }
  function fileText(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let txt = null;
    try { txt = new TextDecoder('utf-8', { fatal: true }).decode(u8); } catch (e) {}
    if (txt !== null && !/[\x00-\x08\x0e-\x1f]/.test(txt)) return { text: txt, binary: false };
    return { text: Array.from(u8.slice(0, 96), (b) => b.toString(16).padStart(2, '0')).join(' ') + (u8.length > 96 ? ' …' : ''), binary: true };
  }
  function filesHtml(files, initial) {
    const names = Object.keys(files || {});
    if (!names.length) return '';
    return '<div class="files-out">' + names.map((n) => {
      const f = fileText(files[n]);
      const tag = !(n in (initial || {})) ? '새 파일' : '';
      return `<div class="file"><div class="fname">📄 ${esc(n)} <span class="muted">${files[n].length}바이트${f.binary ? ' · 바이너리(16진수)' : ''}${tag ? ' · ' + tag : ''}</span></div><pre>${esc(f.text.length > 4000 ? f.text.slice(0, 4000) + '\n…' : f.text) || '<span class="muted">(빈 파일)</span>'}</pre></div>`;
    }).join('') + '</div>';
  }
  // opts: { files, sources, args, env }
  async function runInto(code, consoleEl, stdin, editor, opts = {}) {
    const files = opts.files || {};
    const w = consoleWriter(consoleEl);
    if (CRunner.state.status !== 'ready') w.sys('C 컴파일러를 불러오는 중입니다… (처음 한 번만 약 19MB, 이후는 캐시)');
    try {
      await CRunner.init();
    } catch (e) { w.clear(); w.diag([], CRunner.state.error || String(e)); return null; }
    w.clear(); w.sys('컴파일 중…');
    const t0 = performance.now();
    let first = true;
    const res = await CRunner.compileAndRun(code, { stdin, files, sources: opts.sources || {}, args: opts.args || [], env: opts.env || {}, onOutput: (fd, t) => { if (first) { w.clear(); first = false; } w.out(fd, t); } });
    if (editor) markErrors(editor, res.built.items);
    if (!res.built.ok) { w.clear(); w.sys('컴파일 실패 — 프로그램이 만들어지지 않았습니다.'); w.diag(res.built.items, res.built.diagnostics); return res; }
    if (first) w.clear();
    const warns = res.built.items.filter((i) => i.kind === 'warning');
    if (warns.length) { consoleEl.insertAdjacentHTML('afterbegin', '<div class="sys">컴파일 경고가 있습니다(실행은 됨):</div>'); const tmp = document.createElement('div'); consoleWriter(tmp).diag(warns); consoleEl.insertBefore(tmp, consoleEl.children[1] || null); }
    const r = res.run;
    if (r.trap) consoleEl.insertAdjacentHTML('beforeend', `\n<div class="err">⛔ ${esc(r.trap)}</div>`);
    else consoleEl.insertAdjacentHTML('beforeend', `<div class="ok">\n✓ 종료 코드 ${r.exitCode} · ${Math.round(performance.now() - t0)}ms</div>`);
    if (!r.stdout && !r.stderr && !r.trap) consoleEl.insertAdjacentHTML('afterbegin', '<div class="placeholder">(출력 없음)</div>');
    consoleEl.insertAdjacentHTML('beforeend', filesHtml(r.files, files));
    return res;
  }
  function markErrors(editor, items) {
    for (let i = 0; i < editor.lineCount(); i++) editor.removeLineClass(i, 'background', 'err-line');
    for (const it of items || []) if (it.kind === 'error' && it.line && (!it.file || it.file === 'main.c')) editor.addLineClass(it.line - 1, 'background', 'err-line');
  }

  // ---------------- 라우팅 ----------------
  let cleanup = null;
  function route() {
    if (cleanup) { cleanup(); cleanup = null; }
    window.onkeydown = null;
    const h = location.hash.replace(/^#\/?/, '');
    const parts = h.split('/').filter(Boolean);
    $$('.topnav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === (parts[0] || 'home') || (parts[0] === 'step' && a.dataset.nav === 'home')));
    window.scrollTo(0, 0);
    if (!parts.length) return renderHome();
    if (parts[0] === 'step') return renderStep(parts[1], parts[2] === 'quiz' ? 'quiz' : 'concept');
    if (parts[0] === 'notes') return renderNotes();
    if (parts[0] === 'progress') return renderProgress();
    if (parts[0] === 'about') return renderAbout();
    renderHome();
  }

  // ---------------- 홈 ----------------
  function overall(p = P) {
    const done = STEPS.filter((s) => isDone(s.id, p)).length;
    const scores = STEPS.filter((s) => isDone(s.id, p)).map((s) => p.steps[s.id].score);
    const avg = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : 0;
    const stamps = STEPS.reduce((a, s) => a + (isDone(s.id, p) ? p.steps[s.id].stamps : 0), 0);
    return { done, avg, stamps };
  }
  function partSections(p, readOnly) {
    const parts = window.COURSE.parts || { 1: '학습 지도' };
    return Object.keys(parts).map((k) => {
      const idxs = STEPS.map((s, i) => i).filter((i) => (STEPS[i].part || 1) === +k);
      if (!idxs.length) return '';
      const done = idxs.filter((i) => isDone(STEPS[i].id, p)).length;
      return `<section class="part"><div class="part-head"><h2>${esc(parts[k])}</h2><span class="muted">${done} / ${idxs.length} 완료</span></div>
        <div class="steps-grid">${stepCards(p, readOnly, idxs)}</div></section>`;
    }).join('');
  }
  function stepCards(p, readOnly, only) {
    return STEPS.map((s, i) => {
      if (only && !only.includes(i)) return '';
      const st = p.steps[s.id];
      const lock = lockInfo(i, p);
      const has = available.has(s.id);
      const status = isDone(s.id, p) ? `<span>${stampHtml(st.stamps)}</span><span class="pill green">완료 · ${st.score}점</span>`
        : (p.current && p.current.step === s.id) ? '<span class="pill orange">푸는 중</span><span></span>'
        : '<span></span><span class="pill">' + (has ? '시작 전' : '준비 중') + '</span>';
      const inner = `<div class="num">STEP ${String(i + 1).padStart(2, '0')} · 원문 ${s.ch}장</div>
        <div class="title">${esc(s.title)}</div><div class="desc">${esc(s.desc)}</div>
        ${lock && !readOnly ? `<div class="lock-reason">🔒 ${esc(lock)}</div>` : ''}
        ${!has && !lock && !readOnly ? '<div class="lock-reason">✍️ 아직 문제를 만드는 중인 Step입니다.</div>' : ''}
        <div class="meta">${status}</div>`;
      if (readOnly || lock || !has) return `<div class="card step-card ${lock && !readOnly ? 'locked' : ''} ${!has ? 'soon' : ''}">${inner}</div>`;
      return `<a class="card step-card" href="#/step/${s.id}">${inner}</a>`;
    }).join('');
  }
  function renderHome() {
    const o = overall();
    const next = STEPS.find((s, i) => !isDone(s.id) && !lockInfo(i) && available.has(s.id));
    app.innerHTML = `
      ${PREVIEW ? '<div class="practice-banner">🔍 검수용 미리보기 모드(?preview): 잠금이 풀려 있습니다. 로컬에서만 동작합니다.</div>' : ''}
      <section class="hero">
        <div class="card hero-main">
          <span class="pill blue">Beej's Guide to C 튜토리얼 2~41장 기반</span>
          <h1 style="margin-top:14px">C 언어, 한 걸음씩.</h1>
          <p>개념을 읽고, 브라우저 안에서 진짜 C 컴파일러(clang)로 코드를 돌려 보고, 문제로 확인합니다.<br>포인터와 메모리를 <b>보안 관점</b>까지 짚고 넘어갑니다.</p>
          ${next ? `<a class="btn primary" href="#/step/${next.id}">${P.current && P.current.step === next.id ? '이어서 풀기' : `Step ${STEPS.indexOf(next) + 1} 시작하기`} →</a>` : (o.done === STEPS.length ? '<span class="pill green">모든 Step 완료!</span>' : '')}
        </div>
        <div class="card hero-side">
          <div class="muted" style="font-size:14px;font-weight:700">전체 진도</div>
          <div class="big-num">${o.done}<span class="muted" style="font-size:20px"> / ${STEPS.length} Step</span></div>
          <div class="progress"><i style="width:${(o.done / STEPS.length) * 100}%"></i></div>
          <div style="display:flex;justify-content:space-between;font-size:14px"><span class="muted">평균 성취도</span><b>${o.done ? o.avg + '점' : '-'}</b></div>
          <div style="display:flex;justify-content:space-between;font-size:14px"><span class="muted">칭찬 도장</span><b>⭐ ${o.stamps}개</b></div>
        </div>
      </section>
      ${partSections(P, false)}`;
  }

  // ---------------- Step: 개념 ----------------
  async function renderStep(id, mode) {
    const idx = STEPS.findIndex((s) => s.id === id);
    if (idx < 0) return renderHome();
    const meta = STEPS[idx];
    const lock = lockInfo(idx);
    if (lock) {
      app.innerHTML = `<div class="card panel" style="max-width:560px;margin:60px auto;text-align:center"><div style="font-size:40px">🔒</div><h2 style="margin-top:8px">아직 잠겨 있어요</h2><p class="muted">${esc(lock)}</p><a class="btn primary" href="#/step/${STEPS[idx - 1].id}">이전 Step으로</a></div>`;
      return;
    }
    let ch;
    try { ch = await loadChapter(id); } catch (e) {
      app.innerHTML = `<div class="card panel" style="max-width:560px;margin:60px auto;text-align:center"><h2>아직 준비 중인 Step입니다</h2><p class="muted">「${esc(meta.title)}」 문제를 만드는 중입니다.</p><a class="btn" href="#/">학습 지도로</a></div>`;
      return;
    }
    CRunner.init().catch(() => {}); // 백그라운드로 컴파일러 준비
    if (mode === 'quiz') return renderQuiz(idx, ch);

    const head = stepHead(idx, ch, 'concept');
    app.innerHTML = `${head}
      <div class="concept-layout">
        <article class="card concept" id="concept">
          <div class="src-link"><span class="src-label">📖 원문</span><a href="${meta.url}" target="_blank" rel="noopener">Beej's Guide to C · ${String(meta.ch).split('·')[0]}장 ${esc(ch.sourceTitle || '')} ↗</a>${meta.url2 ? `<a href="${meta.url2}" target="_blank" rel="noopener">${String(meta.ch).split('·')[1] || ''}장 ↗</a>` : ''}</div>
          ${ch.concept.map(renderBlock).join('')}
          <div class="start-quiz"><div><b>개념을 다 읽었다면 문제로 확인해 볼까요?</b><div class="muted" style="font-size:14px">${ch.quiz.length}문제 · 1번에 맞히면 100점, 2번 60점, 3번 이상 20점</div></div>
          <a class="btn primary" href="#/step/${id}/quiz">${P.current && P.current.step === id ? '이어서 풀기' : isDone(id) ? '다시 풀기(연습)' : '문제 풀기'} →</a></div>
        </article>
        <aside class="card playground">
          <div class="pg-head"><span>🧪 실습 에디터</span><span class="muted" style="font-size:12.5px;font-weight:500"><kbd>Ctrl</kbd>+<kbd>Enter</kbd> 실행</span></div>
          <div class="pg-editor" id="pgEditor"></div>
          <details class="pg-stdin"><summary>표준 입력(stdin)·명령행 인자 넣기</summary><textarea id="pgStdin" placeholder="scanf로 읽을 값을 미리 적어 두세요. 예: 3 4"></textarea>
          <label class="pg-args">명령행 인자 <code>./main</code><input id="pgArgs" placeholder="예: 철수 3 (띄어쓰기로 구분, 따옴표로 묶기 가능)"></label></details>
          <div class="pg-actions"><button class="btn primary small" id="pgRun">▶ 실행</button><button class="btn ghost small" id="pgReset">처음 코드로</button></div>
          <div class="console" id="pgConsole"><span class="placeholder">실행 결과가 여기에 나옵니다.</span></div>
        </aside>
      </div>`;
    bindTabs(id);
    const pgKey = 'c-step-pg-' + id;
    const editor = cm($('#pgEditor'), localStorage.getItem(pgKey) || ch.playground, { lineWrapping: true });
    editor.on('change', () => { try { localStorage.setItem(pgKey, editor.getValue()); } catch (e) {} });
    const run = () => runInto(editor.getValue(), $('#pgConsole'), $('#pgStdin').value, editor, { args: parseArgs($('#pgArgs').value) });
    $('#pgRun').onclick = run;
    $('#pgReset').onclick = () => { editor.setValue(ch.playground); };
    editor.setOption('extraKeys', Object.assign({}, editor.getOption('extraKeys'), { 'Ctrl-Enter': run, 'Cmd-Enter': run }));
    // 개념 속 코드 블록
    $$('.codeblock', $('#concept')).forEach((el) => {
      const code = el.dataset.code;
      cm(el.querySelector('.cb-cm'), code, { readOnly: true, lineNumbers: false, cursorBlinkRate: -1, mode: el.querySelector('[data-act=run]') ? 'text/x-csrc' : 'text/plain' });
      const toPg = el.querySelector('[data-act=pg]');
      if (toPg) toPg.onclick = () => { editor.setValue(code); editor.focus(); toast('실습 에디터로 옮겼습니다'); };
      const runBtn = el.querySelector('[data-act=run]');
      if (runBtn) runBtn.onclick = async () => {
        let out = el.querySelector('.cb-out'); if (!out) { out = document.createElement('div'); out.className = 'cb-out console'; el.appendChild(out); }
        out.style.minHeight = '0'; await runInto(code, out, el.dataset.stdin || '', null, JSON.parse(el.dataset.opts || '{}'));
      };
    });
  }
  function stepHead(idx, ch, mode) {
    const meta = STEPS[idx];
    const st = P.steps[meta.id];
    return `<div class="step-head"><div>
      <div class="crumbs"><a href="#/">학습 지도</a> › STEP ${String(idx + 1).padStart(2, '0')}</div>
      <h1>${esc(meta.title)}</h1>
      <div style="display:flex;gap:8px;align-items:center">${st && st.done ? `${stampHtml(st.stamps)}<span class="pill green">첫 기록 ${st.score}점</span>` : `<span class="pill">약 ${ch.minutes || 30}분</span>`}</div>
    </div>
    <div class="tabs ${mode === 'focus' ? 'tabs-hidden' : ''}" id="tabs"><button data-tab="concept" class="${mode === 'concept' ? 'on' : ''}">개념·실습</button><button data-tab="quiz" class="${mode !== 'concept' ? 'on' : ''}">문제 (${ch.quiz.length})</button></div></div>`;
  }
  function bindTabs(id) {
    $$('#tabs button').forEach((b) => (b.onclick = () => { location.hash = b.dataset.tab === 'quiz' ? `#/step/${id}/quiz` : `#/step/${id}`; }));
  }
  function renderBlock(b) {
    switch (b.t) {
      case 'h': return `<h2>${md(b.text)}</h2>`;
      case 'h3': return `<h3>${md(b.text)}</h3>`;
      case 'p': return `<p>${md(b.text)}</p>`;
      case 'list': return `<ul>${b.items.map((i) => `<li>${md(i)}</li>`).join('')}</ul>`;
      case 'term': return `<div class="term"><b>📘 ${esc(b.term)}</b> — ${md(b.desc)}${b.analogy ? `<div class="analogy">💡 비유: ${md(b.analogy)}</div>` : ''}</div>`;
      case 'security': return `<div class="box security"><div class="box-title">🛡️ 보안 관점${b.title ? ' — ' + esc(b.title) : ''}</div>${md(b.text)}</div>`;
      case 'note': return `<div class="box note"><div class="box-title">⚠️ ${esc(b.title || '주의')}</div>${md(b.text)}</div>`;
      case 'engine': return `<div class="box engine"><div class="box-title">🖥️ 이 앱의 실행 환경</div>${md(b.text)}</div>`;
      case 'code': return `<div class="codeblock" data-code="${esc(b.code)}" data-stdin="${esc(b.stdin || '')}" data-opts="${esc(JSON.stringify({ files: b.files || {}, sources: b.sources || {}, args: b.args || [], env: b.env || {} }))}">
          ${extraHtml(b)}
          ${b.files ? `<div class="preset-files">${Object.keys(b.files).map((n) => `<div class="file"><div class="fname">📄 ${esc(n)} <span class="muted">(실행 전에 미리 있는 파일)</span></div><pre>${esc(b.files[n])}</pre></div>`).join('')}</div>` : ''}
          <div class="cb-bar"><span>${b.run === false ? '터미널' : 'C'}</span><span class="cb-actions">${b.run === false ? '' : '<button class="btn small" data-act="run">▶ 실행</button><button class="btn small ghost" data-act="pg">에디터로 옮기기</button>'}</span></div>
          <div class="cb-cm"></div>${b.output != null ? `<div class="cb-out">${esc(b.output)}</div>` : ''}</div>`;
      default: return '';
    }
  }

  // ---------------- Step: 퀴즈 ----------------
  function renderQuiz(idx, ch) {
    const id = STEPS[idx].id;
    const practice = isDone(id);
    // 진행 상태: P.current = { step, i, results:[{attempts, score, resolved}], practice }
    if (!P.current || P.current.step !== id || P.current.n !== ch.quiz.length) {
      P.current = { step: id, n: ch.quiz.length, i: 0, results: [], practice };
      save();
    }
    const cur = P.current;
    if (cur.i >= ch.quiz.length) return renderFinish(idx, ch);
    const qi = cur.i;
    const q = ch.quiz[qi];
    const res = cur.results[qi] || (cur.results[qi] = { attempts: 0, score: 0, resolved: false });
    let secret = null;
    const getSecret = () => secret || (secret = Codec.decode(id, qi, q.enc));
    const focus = !res.resolved;

    const dots = ch.quiz.map((_, i) => {
      const r = cur.results[i];
      return `<i class="${i === qi ? 'cur' : r && r.resolved ? 's' + r.score : ''}"></i>`;
    }).join('');
    app.innerHTML = `${stepHead(idx, ch, focus ? 'focus' : 'quiz')}
      <div class="quiz-wrap">
        ${cur.practice ? '<div class="practice-banner">🔁 연습 모드 — 이미 끝낸 Step입니다. 점수는 연습용이며 첫 기록은 그대로 유지됩니다.</div>' : ''}
        <div class="quiz-top"><div class="qdots">${dots}</div><div class="muted" style="font-size:14px;font-weight:700">${qi + 1} / ${ch.quiz.length}</div></div>
        <div class="card qcard" id="qcard">
          <div class="qtype"><span class="pill ${TYPE_PILL[q.type]}">${TYPE_NAMES[q.type]}</span>${focus && q.type !== 'write' ? '<span class="muted" style="font-size:13px">🎯 집중 모드: 답을 낼 때까지 개념·실행 도구가 숨겨집니다</span>' : ''}</div>
          <p class="qtext">${md(q.q)}</p>
          <div id="qbody"></div>
          <div class="q-actions" id="qactions"></div>
          <div id="qresult"></div>
        </div>
      </div>`;
    if (!focus) bindTabs(id);

    const body = $('#qbody'), actions = $('#qactions'), resultEl = $('#qresult');
    let getAnswer = null, showMarks = () => {}, lockInputs = () => {};

    body.insertAdjacentHTML('beforeend', extraHtml(q));
    if (q.files) body.insertAdjacentHTML('beforeend', `<div class="preset-files">${Object.keys(q.files).map((n) => `<div class="file"><div class="fname">📄 ${esc(n)} <span class="muted">(프로그램 실행 전에 있는 파일)</span></div><pre>${esc(q.files[n])}</pre></div>`).join('')}</div>`);
    // 코드 표시
    if (q.code && q.type !== 'blank') {
      const box = document.createElement('div'); box.className = 'qcode'; body.appendChild(box);
      cm(box, q.code, { readOnly: 'nocursor', lineNumbers: true });
    }
    if (q.choices) {
      const wrap = document.createElement('div'); wrap.className = 'choices'; body.appendChild(wrap);
      let sel = null;
      q.choices.forEach((c, i) => {
        const b = document.createElement('button'); b.className = 'choice'; b.dataset.i = i;
        const isCode = /\n/.test(c) || q.choiceCode;
        b.innerHTML = `<span class="key">${KEYS[i]}</span><span>${isCode ? `<pre>${esc(c)}</pre>` : md(c)}</span>`;
        b.onclick = () => { if (res.resolved) return; sel = i; $$('.choice', wrap).forEach((x) => x.classList.toggle('sel', +x.dataset.i === i)); };
        wrap.appendChild(b);
      });
      getAnswer = () => sel;
      showMarks = (s, correct) => { $$('.choice', wrap).forEach((x) => { const i = +x.dataset.i; x.classList.toggle('right', correct && i === s.answer || res.resolved && i === s.answer); x.classList.toggle('wrong', !correct && i === sel); }); };
      lockInputs = () => $$('.choice', wrap).forEach((x) => (x.disabled = true));
      window.onkeydown = (e) => {
        if (e.target.closest && e.target.closest('textarea,input,.CodeMirror')) return;
        const k = e.key.toUpperCase();
        let n = /^[1-6]$/.test(k) ? +k - 1 : KEYS.indexOf(k);
        if (k.length === 1 && n >= 0 && n < q.choices.length && !res.resolved) { e.preventDefault(); $$('.choice', wrap)[n].click(); }
        else if (e.key === 'Enter') { e.preventDefault(); res.resolved ? next() : submit(); }
      };
    } else if (q.type === 'predict') {
      body.insertAdjacentHTML('beforeend', '<textarea class="text-answer" id="ta" placeholder="화면에 찍힐 출력을 그대로 적으세요 (줄바꿈 포함)"></textarea><div class="muted" style="font-size:13px;margin-top:6px">줄 끝 공백과 마지막 빈 줄은 무시합니다. 제출: <kbd>Ctrl</kbd>+<kbd>Enter</kbd></div>');
      getAnswer = () => $('#ta').value;
      lockInputs = () => ($('#ta').readOnly = true);
      $('#ta').onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } };
      window.onkeydown = (e) => { if (e.key === 'Enter' && res.resolved && e.target.id !== 'ta') { e.preventDefault(); next(); } };
    } else if (q.type === 'blank') {
      let k = 0;
      const html = esc(q.code).replace(/___/g, () => `<input class="blank-input" data-k="${k++}" size="6" autocomplete="off" spellcheck="false">`);
      body.insertAdjacentHTML('beforeend', `<div class="blank-code">${html}</div>`);
      const inputs = $$('.blank-input', body);
      inputs.forEach((inp) => { inp.oninput = () => (inp.size = Math.max(6, inp.value.length + 1)); });
      getAnswer = () => inputs.map((x) => x.value);
      showMarks = (s) => inputs.forEach((x, i) => { const ok = s.answer[i].some((a) => normBlank(a) === normBlank(x.value)); x.classList.toggle('right', ok); x.classList.toggle('wrong', !ok); });
      lockInputs = () => inputs.forEach((x) => (x.readOnly = true));
      inputs[0] && setTimeout(() => inputs[0].focus(), 50);
      window.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); res.resolved ? next() : submit(); } };
    } else if (q.type === 'order') {
      body.insertAdjacentHTML('beforeend', '<div class="order-seq" id="seq"></div><div class="muted" style="font-size:13px;margin-bottom:8px">남은 항목 (눌러서 위로 올리기 · 위에서 누르면 되돌리기)</div><div class="order-pool" id="pool"></div>');
      const seq = [];
      const draw = () => {
        $('#seq').innerHTML = seq.map((i, n) => `<button class="order-item" data-i="${i}"><span class="n">${n + 1}</span><span>${md(q.items[i])}</span></button>`).join('');
        $('#pool').innerHTML = q.items.map((t, i) => (seq.includes(i) ? '' : `<button class="order-item" data-i="${i}"><span class="n" style="background:#c9cdd2">·</span><span>${md(t)}</span></button>`)).join('');
        $$('#seq .order-item').forEach((b) => (b.onclick = () => { if (res.resolved) return; seq.splice(seq.indexOf(+b.dataset.i), 1); draw(); }));
        $$('#pool .order-item').forEach((b) => (b.onclick = () => { if (res.resolved) return; seq.push(+b.dataset.i); draw(); }));
      };
      draw();
      getAnswer = () => (seq.length === q.items.length ? seq.slice() : null);
      window.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); res.resolved ? next() : submit(); } };
    } else if (q.type === 'write') {
      const key = `c-step-w-${id}-${qi}`;
      body.insertAdjacentHTML('beforeend', `<div class="write-editor" id="wEd"></div>
        <div class="write-console"><div class="console" id="wCon"><span class="placeholder">▶ 실행으로 직접 확인해 보고, 준비되면 채점을 누르세요.</span></div></div>
        ${q.testsShown ? `<div class="muted" style="font-size:14px">채점 기준: ${md(q.testsShown)}</div>` : ''}<div class="tests" id="wTests"></div>`);
      const ed = cm($('#wEd'), localStorage.getItem(key) || q.starter || '');
      ed.on('change', () => { try { localStorage.setItem(key, ed.getValue()); } catch (e) {} });
      body._ed = ed;
      getAnswer = () => ed.getValue();
      const runBtn = document.createElement('button'); runBtn.className = 'btn small'; runBtn.textContent = '▶ 실행';
      runBtn.onclick = () => runInto(ed.getValue(), $('#wCon'), q.stdin || '', ed, { files: q.files, sources: q.sources, args: q.args, env: q.env });
      actions.appendChild(runBtn);
      ed.setOption('extraKeys', Object.assign({}, ed.getOption('extraKeys'), { 'Ctrl-Enter': () => runBtn.click() }));
      lockInputs = () => ed.setOption('readOnly', true);
      window.onkeydown = (e) => { if (e.key === 'Enter' && res.resolved && !(e.target.closest && e.target.closest('.CodeMirror'))) { e.preventDefault(); next(); } };
    }

    const submitBtn = document.createElement('button');
    submitBtn.className = 'btn primary'; submitBtn.textContent = q.type === 'write' ? '채점하기' : '제출';
    submitBtn.onclick = () => submit();
    actions.prepend(submitBtn);
    actions.insertAdjacentHTML('beforeend', `<span class="hint-key">${q.choices ? '<kbd>1</kbd>~<kbd>' + q.choices.length + '</kbd> 선택 · ' : ''}${q.type === 'predict' || q.type === 'write' ? '' : '<kbd>Enter</kbd> 제출'}</span>`);

    async function check(ans, s) {
      if (q.choices) return ans === s.answer;
      if (q.type === 'predict') return normOut(ans) === normOut(s.answer);
      if (q.type === 'blank') return ans.every((v, i) => s.answer[i].some((a) => normBlank(a) === normBlank(v)));
      if (q.type === 'order') return ans.every((v, i) => v === s.answer[i]);
      if (q.type === 'write') return checkWrite(ans, s);
      return false;
    }
    async function checkWrite(code, s) {
      const box = $('#wTests'); box.innerHTML = '<div class="t">채점 중…</div>';
      try { await CRunner.init(); } catch (e) { box.innerHTML = `<div class="t fail">컴파일러를 불러오지 못했습니다: ${esc(CRunner.state.error || e)}</div>`; return null; }
      for (const r of s.require || []) {
        if (!new RegExp(r.re, 'm').test(code)) { box.innerHTML = `<div class="t fail">✗ 조건 미충족: ${esc(r.msg)}</div>`; return false; }
      }
      for (const r of s.forbid || []) {
        if (new RegExp(r.re, 'm').test(code)) { box.innerHTML = `<div class="t fail">✗ 사용 금지: ${esc(r.msg)}</div>`; return false; }
      }
      const b = await CRunner.build(code, q.sources);
      const d = CEngine.summarizeDiagnostics(b.diagnostics || '');
      markErrors(body._ed, d.items);
      if (!b.ok) { box.innerHTML = '<div class="t fail">✗ 컴파일 실패</div>'; consoleWriter($('#wCon')).diag(d.items, d.clean); return false; }
      let html = '', all = true;
      for (let k = 0; k < s.tests.length; k++) {
        const t = s.tests[k];
        const r = await CRunner.run(b.wasm.slice ? b.wasm.slice() : b.wasm, { stdin: t.stdin || '', files: t.files || q.files || {}, args: t.args || q.args || [], env: t.env || q.env || {} });
        let fileMsg = '';
        const filesOk = Object.entries(t.expectFiles || {}).every(([n, want]) => {
          const got = r.files && r.files[n] ? new TextDecoder().decode(r.files[n]) : null;
          const ok = got !== null && normOut(got) === normOut(want);
          if (!ok) fileMsg += got === null ? `파일 ${n}이(가) 만들어지지 않았습니다.\n` : `파일 ${n}의 내용이 다릅니다:\n${got}\n`;
          return ok;
        });
        const pass = !r.trap && (t.expect == null || normOut(r.stdout) === normOut(t.expect)) && filesOk;
        all = all && pass;
        html += `<div class="t ${pass ? 'pass' : 'fail'}">${pass ? '✓' : '✗'} 테스트 ${k + 1}${t.stdin ? ` (입력: <code>${esc(t.stdin.trim())}</code>)` : ''}${t.args ? ` (인자: <code>${esc(t.args.join(' '))}</code>)` : ''}${pass ? '' : `<pre>${r.trap ? esc(r.trap) : esc(fileMsg) + '내 출력:\n' + esc(r.stdout || '(없음)')}</pre>`}</div>`;
        if (!pass) break; // 첫 실패에서 멈춰 기대 출력 노출을 줄인다
      }
      box.innerHTML = html;
      return all;
    }

    async function submit() {
      if (res.resolved) return;
      const ans = getAnswer();
      if (ans === null || ans === undefined || (q.type === 'predict' && !String(ans).trim()) || (q.type === 'blank' && ans.some((v) => !v.trim()))) {
        toast(q.type === 'order' ? '모든 항목을 순서대로 쌓아 주세요' : '답을 먼저 입력(선택)해 주세요'); return;
      }
      submitBtn.disabled = true;
      const s = getSecret();
      const ok = await check(ans, s);
      submitBtn.disabled = false;
      if (ok === null) return; // 채점 불가(엔진 오류)는 시도로 치지 않음
      res.attempts++;
      showMarks(s, ok);
      recordType(q.type, res.attempts === 1 ? ok : null);
      if (ok) {
        res.resolved = true; res.score = scoreFor(res.attempts);
        finishQ(true, s);
      } else if (res.attempts >= 2) {
        res.resolved = true; res.score = 20;
        addWrong(id, qi, q);
        finishQ(false, s);
      } else {
        resultEl.innerHTML = `<div class="result retry"><div class="r-title">🤔 아쉬워요, 한 번 더!</div>${q.hint ? `<div class="explain">💡 힌트: ${md(q.hint)}</div>` : ''}</div>`;
        resultEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      save();
    }
    function answerText(s) { return rawAnswer(s).replace(q.type === 'write' || q.type === 'predict' || q.choiceCode ? /(?!)/ : /`/g, ''); }
    function rawAnswer(s) {
      if (q.choices) return `${KEYS[s.answer]}. ${q.choices[s.answer]}`;
      if (q.type === 'predict') return s.answer;
      if (q.type === 'blank') return s.answer.map((a, i) => `빈칸 ${i + 1}: ${a[0]}`).join('\n');
      if (q.type === 'order') return s.answer.map((i, n) => `${n + 1}. ${q.items[i]}`).join('\n');
      if (q.type === 'write') return s.sample;
      return '';
    }
    function finishQ(correct, s) {
      lockInputs();
      submitBtn.remove();
      const isLast = qi === ch.quiz.length - 1;
      const showAnswer = !correct || q.type === 'write' || q.type === 'blank';
      resultEl.innerHTML = `<div class="result ${correct ? 'good' : 'reveal'}">
        <div class="r-title">${correct ? `🎉 정답! +${res.score}점` : '📖 두 번 틀려서 해설을 공개합니다 (+20점)'}</div>
        ${showAnswer ? `<div class="answer-box"><b>${q.type === 'write' ? '예시 답안' : '정답'}</b><pre>${esc(answerText(s))}</pre></div>` : ''}
        <div class="explain">${md(s.explain)}</div>
        <div class="r-actions"><button class="btn primary" id="nextBtn">${isLast ? '결과 보기' : '다음 문제'} →</button>
        <button class="btn ghost small" id="seeConcept">개념 다시 보기</button><span class="hint-key"><kbd>Enter</kbd></span></div></div>`;
      $('#nextBtn').onclick = next;
      $('#seeConcept').onclick = () => (location.hash = `#/step/${id}`);
      $('#tabs').classList.remove('tabs-hidden'); bindTabs(id);
      $('.qtype .muted') && $('.qtype .muted').remove();
      resultEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      if (!correct || q.type === 'write') $('#nextBtn').focus({ preventScroll: true });
    }
    function next() { cur.i = qi + 1; save(); renderQuiz(idx, ch); window.scrollTo({ top: 0 }); }
  }

  function recordType(type, firstOk) {
    if (firstOk === null) return;
    const t = P.types[type] || (P.types[type] = { n: 0, first: 0 });
    t.n++; if (firstOk) t.first++;
  }
  function addWrong(stepId, qi, q) {
    P.wrong = P.wrong.filter((w) => !(w.step === stepId && w.qi === qi));
    P.wrong.unshift({ step: stepId, qi, type: q.type, q: q.q.slice(0, 160), at: new Date().toISOString().slice(0, 10) });
    if (P.wrong.length > 200) P.wrong.length = 200;
  }

  function renderFinish(idx, ch) {
    const id = STEPS[idx].id;
    const cur = P.current;
    const score = Math.round(cur.results.reduce((a, r) => a + r.score, 0) / ch.quiz.length);
    const stamps = stampsFor(score);
    if (!cur.practice && !isDone(id)) {
      P.steps[id] = { done: true, score, stamps, scores: cur.results.map((r) => r.score), at: new Date().toISOString().slice(0, 10) };
    }
    const wasPractice = cur.practice;
    P.current = null; save();
    const nextStep = STEPS[idx + 1];
    const wrongs = cur.results.map((r, i) => ({ r, i })).filter((x) => x.r.score < 100);
    app.innerHTML = `${stepHead(idx, ch, 'quiz')}
      <div class="quiz-wrap"><div class="card finish">
        <div class="muted" style="font-weight:700">${wasPractice ? '연습 결과' : 'Step 완료!'}</div>
        <div class="score">${score}<span style="font-size:24px">점</span></div>
        ${stampHtml(stamps).replace('class="stamps"', 'class="stamps" style="font-size:44px"')}
        <p class="muted">${stamps === 3 ? '완벽에 가까워요! 칭찬 도장 3개 🎉' : stamps === 2 ? '잘했어요! 틀린 문제만 다시 보면 충분합니다.' : stamps === 1 ? '개념을 한 번 더 읽고 연습 모드로 다시 풀어 보세요.' : '어려웠죠? 개념부터 차근차근 다시 봐요.'}${wasPractice ? '<br>(연습 모드라 첫 기록은 바뀌지 않았습니다)' : ''}</p>
        ${wrongs.length ? `<ul class="finish-list">${wrongs.map((x) => `<li><span class="pill ${TYPE_PILL[ch.quiz[x.i].type]}">${TYPE_NAMES[ch.quiz[x.i].type]}</span> ${x.i + 1}번 — ${x.r.score}점</li>`).join('')}</ul>` : ''}
        <div style="display:flex;gap:10px;justify-content:center;margin-top:28px">
          <a class="btn" href="#/step/${id}">개념 다시 보기</a>
          ${nextStep && available.has(nextStep.id) ? `<a class="btn primary" href="#/step/${nextStep.id}">다음 Step: ${esc(nextStep.title)} →</a>` : '<a class="btn primary" href="#/">학습 지도로</a>'}
        </div></div></div>`;
  }

  // ---------------- 오답 노트 ----------------
  function typeStatsHtml(p) {
    const rows = Object.keys(TYPE_NAMES).map((t) => ({ t, s: p.types[t] })).filter((x) => x.s && x.s.n);
    if (!rows.length) return '<div class="empty">아직 데이터가 없습니다. 문제를 풀면 유형별 첫 시도 정답률이 쌓입니다.</div>';
    const withRate = rows.map((x) => Object.assign(x, { rate: Math.round((x.s.first / x.s.n) * 100) }));
    const min = Math.min(...withRate.filter((x) => x.s.n >= 3).map((x) => x.rate));
    return withRate.map((x) => `<div class="typebar ${x.rate === min && x.rate < 70 ? 'weak' : ''}"><b>${TYPE_NAMES[x.t]}</b><div class="progress"><i style="width:${x.rate}%;background:${x.rate >= 70 ? 'var(--green)' : x.rate >= 40 ? 'var(--orange)' : 'var(--red)'}"></i></div><span>${x.rate}% <span class="muted" style="font-size:12px">(${x.s.n})</span></span></div>`).join('') +
      (isFinite(min) && min < 70 ? `<p class="muted" style="font-size:14px">가장 약한 유형: <b style="color:var(--red)">${TYPE_NAMES[withRate.find((x) => x.rate === min).t]}</b>. 이 유형이 나오면 코드를 한 줄씩 손으로 따라가 보세요.</p>` : '');
  }
  function wrongListHtml(p, readOnly) {
    if (!p.wrong.length) return '<div class="empty">오답이 없습니다 👏</div>';
    return p.wrong.map((w) => {
      const s = STEPS.find((x) => x.id === w.step);
      return `<div class="note-item"><div><span class="pill ${TYPE_PILL[w.type]}">${TYPE_NAMES[w.type]}</span> <span class="muted" style="font-size:13px">STEP ${STEPS.indexOf(s) + 1} ${esc(s ? s.title : w.step)} · ${w.qi + 1}번 문제 · ${w.at}</span></div>
        <div class="q">${md(w.q)}</div>${readOnly ? '' : `<a href="#/step/${w.step}" style="font-size:14px">개념 다시 보기 →</a>`}</div>`;
    }).join('');
  }
  function renderNotes() {
    app.innerHTML = `<h1>오답 노트</h1><p class="muted">두 번 틀려 해설을 본 문제가 모입니다. 완료한 Step은 연습 모드로 다시 풀 수 있어요.</p>
      <div class="two-col" style="margin-top:24px"><div class="card panel"><h3>틀린 문제 (${P.wrong.length})</h3>${wrongListHtml(P)}</div>
      <div class="card panel"><h3>유형별 첫 시도 정답률</h3>${typeStatsHtml(P)}</div></div>`;
  }

  // ---------------- 진도 관리 (내보내기·불러오기·친구 진도) ----------------
  function exportData() {
    const nick = ($('#nick') && $('#nick').value.trim()) || '';
    const data = { app: 'c-step', v: 1, nick, exportedAt: new Date().toISOString(), steps: P.steps, wrong: P.wrong, types: P.types };
    const file = { data, sig: Codec.sign(data) };
    const blob = new Blob([JSON.stringify(file, null, 1)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = `c-step-progress-${new Date().toISOString().slice(0, 10)}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('진도 파일을 내려받았습니다');
  }
  function readJsonFile(input) {
    return new Promise((resolve, reject) => {
      const f = input.files[0]; if (!f) return reject(new Error('파일 없음'));
      const r = new FileReader(); r.onload = () => { try { resolve(JSON.parse(r.result)); } catch (e) { reject(new Error('JSON 형식이 아닙니다')); } }; r.onerror = reject; r.readAsText(f);
    });
  }
  function renderProgress() {
    app.innerHTML = `<h1>진도 관리</h1><p class="muted">진도는 이 브라우저(localStorage)에만 저장됩니다. 다른 기기로 옮기거나 친구에게 보여 주려면 파일로 내보내세요.</p>
      <div class="two-col" style="margin-top:24px">
        <div class="card panel"><h3>📤 내 진도 내보내기</h3>
          <label class="field">표시할 별명 (선택, 파일에만 들어감)<input id="nick" maxlength="20" placeholder="예: 철수"></label>
          <button class="btn primary" id="exp">JSON 파일로 내려받기</button>
          <h3 style="margin-top:28px">📥 내 진도 불러오기</h3>
          <p class="muted" style="font-size:14px">현재 진도를 파일 내용으로 <b>덮어씁니다</b>.</p>
          <input type="file" id="imp" accept="application/json,.json"></div>
        <div class="card panel"><h3>👀 친구 진도 보기</h3><p class="muted" style="font-size:14px">친구가 내보낸 JSON을 읽기 전용으로 엽니다. 내 진도는 바뀌지 않습니다.</p>
          <input type="file" id="friend" accept="application/json,.json"></div>
      </div>
      <div class="box note" style="margin-top:20px"><div class="box-title">⚠️ 서명에 대해 솔직하게</div>파일에 붙는 서명은 "앱 밖에서 손으로 고친 흔적"을 잡아내는 정도의 장치입니다. 서버 없이 동작하는 앱이라 서명 키도 브라우저 코드 안에 있어서, 마음먹고 조작하면 막을 수 없습니다. 정답 인코딩도 같은 이유로 난독화 수준입니다.</div>
      <div id="friendView"></div>`;
    $('#exp').onclick = exportData;
    $('#imp').onchange = async (e) => {
      try {
        const f = await readJsonFile(e.target);
        if (!f.data || f.data.app !== 'c-step') throw new Error('C Step 진도 파일이 아닙니다');
        const ok = Codec.verify(f.data, f.sig);
        if (!ok && !confirm('서명이 맞지 않습니다(파일이 수정되었을 수 있음). 그래도 불러올까요?')) return;
        P = Object.assign(emptyProgress(), { steps: f.data.steps || {}, wrong: f.data.wrong || [], types: f.data.types || {} });
        save(); toast('진도를 불러왔습니다');
      } catch (err) { toast('불러오기 실패: ' + err.message); }
      e.target.value = '';
    };
    $('#friend').onchange = async (e) => {
      try {
        const f = await readJsonFile(e.target);
        if (!f.data || f.data.app !== 'c-step') throw new Error('C Step 진도 파일이 아닙니다');
        renderFriend(f);
      } catch (err) { toast('열기 실패: ' + err.message); }
      e.target.value = '';
    };
  }
  function renderFriend(f) {
    const d = f.data;
    const p = Object.assign(emptyProgress(), { steps: d.steps || {}, wrong: d.wrong || [], types: d.types || {} });
    const ok = Codec.verify(d, f.sig);
    const o = overall(p);
    $('#friendView').innerHTML = `<h2>${d.nick ? esc(d.nick) + '의 진도' : '친구 진도'} <span class="pill">읽기 전용</span></h2>
      <div class="friend-banner"><span class="sig ${ok ? 'ok' : 'bad'}">${ok ? '✓ 서명 일치' : '✗ 서명 불일치 — 수정된 파일일 수 있음'}</span>
        <span>완료 <b>${o.done}/${STEPS.length}</b></span><span>평균 <b>${o.done ? o.avg + '점' : '-'}</b></span><span>도장 <b>⭐ ${o.stamps}</b></span>
        <span class="muted" style="margin-left:auto;font-size:13px">내보낸 시각 ${esc((d.exportedAt || '').replace('T', ' ').slice(0, 16))}</span></div>
      <table class="simple card" style="overflow:hidden"><thead><tr><th>Step</th><th>상태</th><th>점수</th><th>도장</th><th>완료일</th></tr></thead><tbody>
      ${STEPS.map((s, i) => { const st = p.steps[s.id]; return `<tr><td>${i + 1}. ${esc(s.title)}</td><td>${st && st.done ? '<span class="pill green">완료</span>' : '<span class="pill">-</span>'}</td><td>${st && st.done ? st.score : ''}</td><td>${st && st.done ? stampHtml(st.stamps) : ''}</td><td class="muted">${st && st.at || ''}</td></tr>`; }).join('')}
      </tbody></table>
      <div class="two-col" style="margin-top:20px"><div class="card panel"><h3>틀린 문제 (${p.wrong.length})</h3>${wrongListHtml(p, true)}</div><div class="card panel"><h3>약한 유형</h3>${typeStatsHtml(p)}</div></div>`;
    $('#friendView').scrollIntoView({ behavior: 'smooth' });
  }

  // ---------------- 출처·안내 ----------------
  function renderAbout() {
    const c = window.COURSE.source;
    app.innerHTML = `<h1>출처·안내</h1>
      <div class="card panel" style="margin-top:20px">
        <h3>원문</h3><p><a href="${c.url}" target="_blank" rel="noopener">${esc(c.name)}</a> — ${esc(c.author)}. 원문은 CC BY-NC-ND 3.0이며, 원문 안의 C 예제 코드는 저자가 퍼블릭 도메인으로 공개했습니다.</p>
        <p>이 앱은 원문 튜토리얼 2~41장의 <b>주제 순서</b>를 따라가지만, 해설과 문제는 번역·요약이 아니라 이 앱이 새로 쓴 것입니다. 정확하고 자세한 내용은 각 Step의 원문 링크를 함께 읽어 주세요.</p>
        <h3>브라우저 안 C 컴파일러</h3>
        <ul><li><a href="https://github.com/binji/wasm-clang" target="_blank" rel="noopener">wasm-clang</a> (Ben Smith, Apache-2.0)의 clang 8.0.1 · wasm-ld · WASI libc를 사용합니다. 처음 한 번 약 19MB(압축 기준)를 내려받고, 이후는 브라우저 캐시를 씁니다.</li>
        <li>컴파일 옵션: <code>-std=c11 -O0 -Wall -Wextra</code> + 정의되지 않은 동작 감지(UBSan trap 모드).</li>
        <li><b>실제 PC와 다른 점</b>: 32비트 WebAssembly 환경이라 <code>sizeof(long)</code>과 <code>sizeof(void*)</code>가 4입니다(일반 64비트 PC는 8). 메모리 보호가 운영체제와 달라서, 일부 잘못된 메모리 접근은 바로 죽지 않을 수 있습니다. 대화형 입력은 안 되고, 표준 입력은 실행 전에 미리 적어 둔 값만 읽습니다.</li>
        <li><b>이 앱이 채워 넣은 것</b>: 파일 입출력용 메모리 파일시스템(실행마다 새로 시작), 명령행 인자·환경 변수, 여러 파일 함께 컴파일, <code>signal</code>/<code>raise</code> 간이 구현(운영체제 신호 없음), <code>&lt;stdatomic.h&gt;</code>(단일 스레드).</li>
        <li><b>실행할 수 없는 것</b>: 스레드(<code>&lt;threads.h&gt;</code>, pthread), <code>setjmp</code>/<code>longjmp</code>. 해당 Step은 개념 문제로만 다룹니다.</li>
        <li>해제 후 사용·이중 해제 같은 힙 오류는 잡지 못합니다(AddressSanitizer 없음). 내 PC에서는 <code>gcc -fsanitize=address,undefined -g</code>로 확인해 보세요.</li></ul>
        <h3>사용한 오픈소스</h3>
        <ul><li>CodeMirror 5 (MIT) · Pretendard (SIL OFL 1.1)</li></ul>
      </div>`;
  }

  // ---------------- 시작 ----------------
  bindEngineChip();
  window.addEventListener('hashchange', route);
  probeAvailable().then(route);
})();
