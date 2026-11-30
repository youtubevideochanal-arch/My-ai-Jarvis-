/* Pure helpers (no DOM) so they can be tested in Node. */
const FA = (function () {
  const T = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    T[n] = c >>> 0;
  }
  function crc32(b) {
    let c = -1;
    for (let i = 0; i < b.length; i++) c = T[(c ^ b[i]) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }

  // Store-only ZIP writer. files = { "path/name": "text content" }
  function makeZip(files) {
    const enc = new TextEncoder();
    const parts = [], cen = [];
    let off = 0, n = 0;
    for (const [name, content] of Object.entries(files)) {
      const nb = enc.encode(name), d = enc.encode(content), crc = crc32(d);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
      h.setUint16(8, 0, true); h.setUint16(10, 0, true); h.setUint16(12, 0x21, true);
      h.setUint32(14, crc, true); h.setUint32(18, d.length, true); h.setUint32(22, d.length, true);
      h.setUint16(26, nb.length, true); h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), nb, d);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true); ch.setUint16(12, 0, true);
      ch.setUint16(14, 0x21, true); ch.setUint32(16, crc, true); ch.setUint32(20, d.length, true);
      ch.setUint32(24, d.length, true); ch.setUint16(28, nb.length, true); ch.setUint32(42, off, true);
      cen.push(new Uint8Array(ch.buffer), nb);
      off += 30 + nb.length + d.length; n++;
    }
    const cenSize = cen.reduce((a, b) => a + b.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, n, true); e.setUint16(10, n, true);
    e.setUint32(12, cenSize, true); e.setUint32(16, off, true);
    return new Blob([...parts, ...cen, new Uint8Array(e.buffer)], { type: 'application/zip' });
  }

  const norm = p => String(p).trim().replace(/^[`'"]+|[`'"]+$/g, '').replace(/^\.?\//, '').replace(/^\/+/, '');

  function parseFiles(t) {
    const out = [];
    const re = /```file:([^\n]+)\n([\s\S]*?)\n```[ \t]*(?=\n|$)/g;
    let m;
    while ((m = re.exec(t))) {
      const name = norm(m[1]);
      if (!name || name.includes('..')) continue;
      out.push({ name, content: m[2] });
    }
    return out;
  }
  function parseRuns(t) {
    const out = [];
    const re = /```run[ \t]*\n([\s\S]*?)\n```[ \t]*(?=\n|$)/g;
    let m;
    while ((m = re.exec(t))) out.push(m[1]);
    return out;
  }
  const hasCheck = t => /^```check[ \t]*$/m.test(t);
  const getThink = t => ((t.match(/<think>([\s\S]*?)<\/think>/) || [])[1] || '').trim();

  function clean(t) {
    return t
      .replace(/<think>[\s\S]*?<\/think>/g, '')
      .replace(/```file:([^\n]+)\n[\s\S]*?\n```[ \t]*(?=\n|$)/g, (m, n) => '\n[[FILE:' + norm(n) + ']]\n')
      .replace(/```run[ \t]*\n[\s\S]*?\n```[ \t]*(?=\n|$)/g, '\n[[RUN]]\n')
      .replace(/^```check[ \t]*\n?```[ \t]*$/gm, '\n[[CHECK]]\n')
      .replace(/^```check[ \t]*$/gm, '\n[[CHECK]]\n')
      .trim();
  }

  function buildPage(files) {
    let h = files['index.html'];
    if (h == null) return null;
    h = h.replace(/<link[^>]+href=["']([^"']+\.css)["'][^>]*>/gi, (m, p) =>
      files[norm(p)] != null ? '<style>' + files[norm(p)] + '</style>' : m);
    h = h.replace(/<script([^>]*?)\ssrc=["']([^"']+\.js)["']([^>]*)><\/script>/gi, (m, a, p, b) =>
      files[norm(p)] != null ? '<script' + a + b + '>' + files[norm(p)].replace(/<\/script/gi, '<\\/script') + '<\/script>' : m);
    return h;
  }

  function pickModel(type, list) {
    const bad = /embed|whisper|tts|dall|image|moderation|audio|realtime|transcribe|rerank|guard|imagen|veo/i;
    const l = (list || []).filter(x => !bad.test(x));
    const pref = {
      anthropic: [/sonnet/i, /opus/i, /haiku/i],
      openai: [/gpt-5/i, /gpt-4\.1/i, /gpt-4o(?!-mini)/i, /gpt-4o/i, /gpt-4/i, /coder|qwen|llama|deepseek|mistral/i],
      gemini: [/2\.5-pro/, /2\.5-flash/, /flash/, /pro/]
    }[type] || [];
    for (const r of pref) { const m = l.find(x => r.test(x)); if (m) return m; }
    return l[0] || (list || [])[0] || null;
  }

  // Merge consecutive same-role messages; must start with user.
  function mergeMsgs(arr) {
    const out = [];
    for (const m of arr) {
      if (!m.content) continue;
      const last = out[out.length - 1];
      if (last && last.role === m.role) last.content += '\n\n' + m.content;
      else out.push({ role: m.role, content: m.content });
    }
    while (out.length && out[0].role !== 'user') out.shift();
    return out;
  }

  return { crc32, makeZip, parseFiles, parseRuns, hasCheck, getThink, clean, buildPage, pickModel, mergeMsgs, norm };
})();
if (typeof module !== 'undefined') module.exports = FA;
