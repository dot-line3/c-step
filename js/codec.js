/*
 * 정답 인코딩·진도 서명 (브라우저 + Node 공용)
 * 주의: 서버 없는 정적 사이트라 이것은 "난독화"다. 개발자 도구로 풀 수 있다.
 */
(function (root) {
  'use strict';
  // --- 작은 SHA-256 (file://·비보안 컨텍스트에서도 동작하도록 직접 구현) ---
  function sha256Hex(str) {
    const bytes = new TextEncoder().encode(str);
    const K = new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
    const H = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
    const l = bytes.length, nBlocks = ((l + 9 + 63) >> 6);
    const m = new Uint8Array(nBlocks * 64); m.set(bytes); m[l] = 0x80;
    const bits = l * 8; const dv = new DataView(m.buffer);
    dv.setUint32(m.length - 4, bits >>> 0); dv.setUint32(m.length - 8, Math.floor(bits / 0x100000000));
    const W = new Uint32Array(64);
    const r = (x, n) => (x >>> n) | (x << (32 - n));
    for (let b = 0; b < nBlocks; b++) {
      for (let i = 0; i < 16; i++) W[i] = dv.getUint32(b * 64 + i * 4);
      for (let i = 16; i < 64; i++) {
        const s0 = r(W[i-15],7) ^ r(W[i-15],18) ^ (W[i-15] >>> 3);
        const s1 = r(W[i-2],17) ^ r(W[i-2],19) ^ (W[i-2] >>> 10);
        W[i] = (W[i-16] + s0 + W[i-7] + s1) >>> 0;
      }
      let [a,b2,c,d,e,f,g,h] = H;
      for (let i = 0; i < 64; i++) {
        const S1 = r(e,6) ^ r(e,11) ^ r(e,25), ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
        const S0 = r(a,2) ^ r(a,13) ^ r(a,22), mj = (a & b2) ^ (a & c) ^ (b2 & c);
        const t2 = (S0 + mj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b2; b2 = a; a = (t1 + t2) >>> 0;
      }
      H[0]+=a; H[1]+=b2; H[2]+=c; H[3]+=d; H[4]+=e; H[5]+=f; H[6]+=g; H[7]+=h;
    }
    return Array.from(H, (x) => x.toString(16).padStart(8, '0')).join('');
  }

  const SALT = 'c-step/2026/난독화일뿐';

  function keyBytes(stepId) {
    const hex = sha256Hex(SALT + ':' + stepId);
    const k = new Uint8Array(32);
    for (let i = 0; i < 32; i++) k[i] = parseInt(hex.substr(i * 2, 2), 16);
    return k;
  }
  function b64enc(u8) {
    if (typeof Buffer !== 'undefined') return Buffer.from(u8).toString('base64');
    let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s);
  }
  function b64dec(s) {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(s, 'base64'));
    const bin = atob(s); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8;
  }
  function xor(u8, k, salt) {
    const out = new Uint8Array(u8.length);
    for (let i = 0; i < u8.length; i++) out[i] = u8[i] ^ k[(i + salt) % k.length] ^ ((i * 31 + salt) & 0xff);
    return out;
  }
  function encode(stepId, qIndex, obj) {
    return b64enc(xor(new TextEncoder().encode(JSON.stringify(obj)), keyBytes(stepId), qIndex * 7 + 3));
  }
  function decode(stepId, qIndex, str) {
    return JSON.parse(new TextDecoder().decode(xor(b64dec(str), keyBytes(stepId), qIndex * 7 + 3)));
  }

  // 키 순서를 고정한 JSON (서명용)
  function canonical(v) {
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
    return JSON.stringify(v);
  }
  function sign(data) { return sha256Hex(SALT + '|progress|' + canonical(data)); }
  function verify(data, sig) { return typeof sig === 'string' && sign(data) === sig; }

  const api = { sha256Hex, encode, decode, sign, verify, canonical };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Codec = api;
})(typeof self !== 'undefined' ? self : globalThis);
