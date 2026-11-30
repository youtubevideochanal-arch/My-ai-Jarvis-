'use strict';
/* Dev Agent: all UI text is English. */
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const F = '`'.repeat(3);

const LS = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { toast('Storage is full'); } }
};

/* ---------- state ---------- */
let S = Object.assign({ providers: [], active: null, system: '', maxSteps: 8, learn: true }, LS.get('da_settings', {}));
let chats = LS.get('da_chats', []);
let memory = LS.get('da_memory', []);
let curId = null, busy = false, ctl = null, runSteps = [], attach = [], deferredInstall = null;

const saveS = () => LS.set('da_settings', S);
const saveC = () => LS.set('da_chats', chats);
const saveM = () => LS.set('da_memory', memory);
const curChat = () => chats.find(c => c.id === curId) || null;
const activeP = () => S.providers.find(p => p.id === S.active) || S.providers[0] || null;

function toast(t) {
  const el = $('#toast'); el.textContent = t; el.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => el.hidden = true, 2600);
}
const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
let _FS, _SH;
async function nativeSave(blob, name) {
  try {
    const b64 = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });
    _FS = _FS || window.Capacitor.registerPlugin('Filesystem'); _SH = _SH || window.Capacitor.registerPlugin('Share');
    const w = await _FS.writeFile({ path: name, data: b64, directory: 'CACHE' });
    await _SH.share({ title: name, url: w.uri, dialogTitle: 'Save or share ' + name });
  } catch (e) { toast('Could not save file: ' + (e && e.message || e)); }
}
function download(blob, name) {
  if (isNative()) { nativeSave(blob, name); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* ---------- API layer ---------- */
const DEF = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta'
};
const DEF_MODELS = {
  anthropic: ['claude-sonnet-4-5', 'claude-3-5-sonnet-latest', 'claude-3-5-haiku-latest'],
  openai: ['gpt-4o-mini', 'gpt-4o', 'gpt-3.5-turbo', 'default'],
  gemini: ['gemini-2.5-flash', 'gemini-1.5-flash']
};

async function http(url, opt, signal) {
  let r;
  try { r = await fetch(url, Object.assign({}, opt, { signal })); }
  catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error('Network or CORS error. This API may block direct browser calls (a proxy may be needed). Details: ' + e.message);
  }
  const t = await r.text();
  if (!r.ok) { const err = new Error('HTTP ' + r.status + ': ' + t.slice(0, 300)); err.status = r.status; throw err; }
  try { return JSON.parse(t); } catch { throw new Error('Invalid JSON response: ' + t.slice(0, 200)); }
}
const aHead = key => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true', 'content-type': 'application/json' });
const cleanBase = b => (b || '').trim().replace(/\/+$/, '');
function candidates(p, t) {
  if (p.verified && p.type === t && p.eff) return [p.eff];
  const b = cleanBase(p.base) || DEF[t];
  if (t === 'anthropic') return [b.replace(/\/v1$/, '')];
  if (t === 'openai') return /\/v\d+(beta)?$/.test(b) ? [b] : [b, b + '/v1'];
  return [b];
}
function typeOrder(p) {
  if (p.type && p.type !== 'auto') return [p.type];
  const k = p.key || '';
  if (/^sk-ant-/.test(k)) return ['anthropic', 'openai', 'gemini'];
  if (/^AIza/.test(k)) return ['gemini', 'openai', 'anthropic'];
  if (/^sk-/.test(k) && !p.base) return ['openai', 'anthropic', 'gemini'];
  return ['anthropic', 'openai', 'gemini'];
}

async function listModels(p, t, base, signal) {
  const key = p.key;
  if (t === 'gemini') {
    const j = await http(`${base}/models?key=${encodeURIComponent(key)}&pageSize=200`, {}, signal);
    return (j.models || []).filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')).map(m => m.name.replace(/^models\//, ''));
  }
  if (t === 'anthropic') {
    const j = await http(base + '/v1/models?limit=100', { headers: aHead(key) }, signal);
    return (j.data || []).map(m => m.id);
  }
  const j = await http(base + '/models', { headers: { Authorization: 'Bearer ' + key } }, signal);
  return (j.data || j.models || []).map(m => m.id || m.name).filter(Boolean);
}

// Detects API format and model from the key alone. Never throws.
async function ensureReady(p, signal) {
  if (p.verified || p.tried) return;
  p.tried = true;
  for (const t of typeOrder(p)) {
    for (const b of candidates(p, t)) {
      try {
        const models = await listModels(p, t, b, signal);
        if (!models.length) continue;
        p.type = t; p.eff = b; p.models = models;
        p.model = p.model && models.includes(p.model) ? p.model : (p.model || FA.pickModel(t, models));
        p.verified = true; saveS(); return;
      } catch (e) { if (e.name === 'AbortError') throw e; }
    }
  }
  saveS(); // detection failed; ask() will try format/model combinations directly
}

async function rawChat(p, t, base, model, sys, msgs, signal) {
  if (t === 'anthropic') {
    const j = await http(base + '/v1/messages', { method: 'POST', headers: aHead(p.key), body: JSON.stringify({ model, max_tokens: 8192, system: sys, messages: msgs }) }, signal);
    const out = (j.content || []).filter(x => x.type === 'text').map(x => x.text).join('');
    if (!out) throw new Error('Empty response');
    return out;
  }
  if (t === 'gemini') {
    const body = { systemInstruction: { parts: [{ text: sys }] }, contents: msgs.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })) };
    const j = await http(`${base}/models/${model}:generateContent?key=${encodeURIComponent(p.key)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, signal);
    const out = ((j.candidates || [])[0]?.content?.parts || []).map(x => x.text || '').join('');
    if (!out) throw new Error('Empty response');
    return out;
  }
  const j = await http(base + '/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + p.key, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'system', content: sys }, ...msgs] }) }, signal);
  let c = j.choices?.[0]?.message?.content;
  if (Array.isArray(c)) c = c.map(x => x.text || '').join('');
  if (!c) throw new Error('Empty response');
  return c;
}

async function ask(p, sys, msgs, signal) {
  await ensureReady(p, signal);
  if (p.verified) {
    try { return await rawChat(p, p.type, p.eff, p.model, sys, msgs, signal); }
    catch (e) {
      if (e.name === 'AbortError') throw e;
      if (e.status === 404 || (e.status === 400 && /model/i.test(e.message))) {
        try {
          const all = await listModels(p, p.type, p.eff, signal);
          const m = FA.pickModel(p.type, all.filter(x => x !== p.model));
          if (m) { p.model = m; saveS(); return await rawChat(p, p.type, p.eff, m, sys, msgs, signal); }
        } catch (e2) { if (e2.name === 'AbortError') throw e2; }
      }
      throw e;
    }
  }
  // Detection failed: try formats and models directly (works even if the model is unknown).
  let last = null;
  for (const t of typeOrder(p)) {
    let authFail = false;
    for (const b of candidates(p, t)) {
      const ms = [p.model, ...DEF_MODELS[t]].filter(Boolean);
      for (const m of ms) {
        try {
          const r = await rawChat(p, t, b, m, sys, msgs, signal);
          Object.assign(p, { type: t, eff: b, model: m, verified: true }); saveS(); return r;
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          last = e;
          if (e.status === 401 || e.status === 403) { authFail = true; break; }
        }
      }
      if (authFail) break;
    }
  }
  throw new Error('Could not reach the model with any known format. Last error: ' + (last ? last.message : 'unknown'));
}

/* ---------- sandbox ---------- */
function capScript(id, delay) {
  return '<script>(function(){var L=[];function f(a){return Array.prototype.map.call(a,function(x){try{return typeof x==="string"?x:JSON.stringify(x)}catch(e){return String(x)}}).join(" ")}' +
    '["log","info","warn","error"].forEach(function(k){console[k]=function(){L.push((k==="log"||k==="info"?"":k+": ")+f(arguments))}});' +
    'window.alert=window.confirm=window.prompt=function(){};' +
    'addEventListener("error",function(e){L.push("error: "+e.message+(e.lineno?" (line "+e.lineno+")":""))});' +
    'addEventListener("unhandledrejection",function(e){L.push("error: "+(e.reason&&e.reason.message||e.reason))});' +
    'window.__done=function(x){parent.postMessage({fa:"' + id + '",out:(L.join("\\n")||"(no console output)")+(x||"")},"*")};' +
    'window.__delay=' + delay + ';})();<\/script>';
}
function sandbox(html, id, ms) {
  return new Promise(res => {
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-scripts');
    f.style.cssText = 'position:fixed;left:-9999px;top:0;width:360px;height:640px;border:0';
    const done = o => { removeEventListener('message', h); clearTimeout(t); f.remove(); res(o); };
    const h = e => { if (e.data && e.data.fa === id) done(e.data.out); };
    addEventListener('message', h);
    const t = setTimeout(() => done('error: timeout after ' + ms / 1000 + 's (possible infinite loop)'), ms);
    f.srcdoc = html; document.body.appendChild(f);
  });
}
function runJS(code) {
  const id = uid();
  const html = '<!doctype html><html><head>' + capScript(id, 0) + '</head><body><script>(async function(){try{var AF=Object.getPrototypeOf(async function(){}).constructor;await new AF(' +
    JSON.stringify(code).replace(/</g, '\\u003c') + ')()}catch(e){console.error(e&&e.message||e)}setTimeout(function(){__done()},400)})()<\/script></body></html>';
  return sandbox(html, id, 10000);
}
function checkProject(files) {
  const page = FA.buildPage(files);
  if (page == null) return Promise.resolve('error: project has no index.html');
  const id = uid();
  const tail = '<script>addEventListener("load",function(){setTimeout(function(){var t=(document.body&&document.body.innerText||"").trim().slice(0,300);__done("\\n[page text] "+t+"\\n[elements] "+document.querySelectorAll("*").length)},__delay)})<\/script>';
  let html = /<head[^>]*>/i.test(page) ? page.replace(/<head[^>]*>/i, m => m + capScript(id, 1200)) : capScript(id, 1200) + page;
  html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => tail + '</body>') : html + tail;
  return sandbox(html, id, 12000);
}

/* ---------- prompts ---------- */
const BASE = `You are Dev Agent, an autonomous coding agent inside a mobile app. You build apps, websites and scripts for the user, test them yourself, and fix bugs until they work.
Reply in the language the user writes in.

PROTOCOL (the app parses these exactly):
1. Begin every turn with <think>one or two short lines: your plan</think>.
2. To create or fully replace a file, output a fenced block whose info string is file:PATH, for example:
${F}file:index.html
...complete file content...
${F}
Always give the complete file, never partial snippets. Use relative paths. Web projects use index.html + style.css + app.js.
3. To run JavaScript in a sandbox and read its console output:
${F}run
console.log(1 + 1)
${F}
4. To test the web project (index.html with its css/js inlined, loaded in a hidden sandbox; you get console errors and the page text back), write a block containing nothing:
${F}check
${F}
5. After file/run/check blocks, STOP. The app replies with "[Tool results]". Read them, fix any errors, and repeat.
6. When everything works, give a short final summary (what you built, how to use it) with NO run/check blocks.
Never invent tool results. Never put API keys in code. Only JavaScript can be executed here; for other languages write the files and review them carefully.`;

function buildSystem(chat) {
  let s = BASE;
  if (S.system.trim()) s += '\n\nUSER INSTRUCTIONS:\n' + S.system.trim();
  if (S.learn && memory.length) s += '\n\nLESSONS LEARNED FROM PAST WORK (apply them):\n' + memory.slice(-15).map(m => '- ' + m.lesson).join('\n');
  const names = Object.keys(chat.files || {});
  if (names.length) {
    let budget = 30000;
    s += '\n\nCURRENT PROJECT FILES:';
    for (const n of names) {
      const c = chat.files[n]; const part = c.length > budget ? c.slice(0, Math.max(budget, 0)) + '\n...[truncated]' : c;
      budget -= part.length;
      s += `\n--- ${n} ---\n${part}`;
    }
  }
  return s;
}
function toApi(chat) {
  return FA.mergeMsgs(chat.messages.map(m => ({
    role: m.kind === 'assistant' ? 'assistant' : 'user',
    content: m.kind === 'tool' ? '[Tool results]\n' + m.content : m.content
  })));
}

/* ---------- agent loop ---------- */
async function runAgent(chat, p) {
  busy = true; ctl = new AbortController(); runSteps = []; updateSend(); $('#statusRow').hidden = false;
  const log = (s, cls) => { runSteps.push({ t: s, c: cls || '' }); $('#statusTxt').textContent = s; };
  let hadError = false, lastAssistant = null;
  try {
    const max = Math.max(1, Math.min(20, +S.maxSteps || 8));
    for (let i = 0; i < max; i++) {
      log(i ? 'Reading results and planning the next step…' : 'Thinking…');
      const raw = await ask(p, buildSystem(chat), toApi(chat), ctl.signal);
      const th = FA.getThink(raw);
      if (th) log('Plan: ' + th.split('\n')[0].slice(0, 140));
      const files = FA.parseFiles(raw), runs = FA.parseRuns(raw), check = FA.hasCheck(raw);
      lastAssistant = { id: uid(), kind: 'assistant', content: raw };
      chat.messages.push(lastAssistant);
      if (files.length) {
        chat.files = chat.files || {};
        files.forEach(f => chat.files[f.name] = f.content);
        log('Wrote files: ' + files.map(f => f.name).join(', '));
      }
      chat.updated = Date.now(); saveC(); render();
      if (!runs.length && !check) { log('Done', 'g'); break; }
      let report = '', err = false;
      for (let k = 0; k < runs.length; k++) {
        log('Running code…');
        const out = await runJS(runs[k]);
        report += `run #${k + 1} output:\n${out}\n\n`;
        if (/(^|\n)error:/i.test(out)) err = true;
      }
      if (check) {
        log('Testing the project in a sandbox…');
        const out = await checkProject(chat.files || {});
        report += `project check:\n${out}\n`;
        if (/(^|\n)error:/i.test(out)) err = true;
      }
      if (err) { hadError = true; log('Found an error, fixing it…', 'e'); } else log('Check passed', 'g');
      chat.messages.push({ id: uid(), kind: 'tool', content: report.trim() });
      chat.updated = Date.now(); saveC(); render();
      if (i === max - 1) log('Reached the step limit. Send a message to continue.', 'e');
    }
    if (lastAssistant) lastAssistant.steps = runSteps.slice();
    if (S.learn && hadError) { log('Saving what I learned…'); await reflect(chat, p); }
  } catch (e) {
    if (e.name === 'AbortError') log('Stopped', 'e');
    else { log('Error: ' + e.message, 'e'); chat.messages.push({ id: uid(), kind: 'assistant', content: '⚠️ ' + e.message }); }
    if (lastAssistant) lastAssistant.steps = runSteps.slice();
  } finally {
    busy = false; ctl = null; chat.lastSteps = runSteps.slice(); chat.updated = Date.now();
    saveC(); $('#statusRow').hidden = true; updateSend(); render(); renderChatList();
  }
}

async function reflect(chat, p) {
  try {
    const msgs = toApi(chat);
    msgs.push({ role: 'user', content: 'In 1-2 short sentences, write one reusable lesson from the mistakes you just fixed, to avoid repeating them in future coding tasks. Output only the lesson.' });
    const r = await ask(p, 'You write concise engineering lessons.', msgs, undefined);
    const lesson = r.replace(/<think>[\s\S]*?<\/think>/g, '').trim().slice(0, 400);
    if (lesson) { memory.push({ id: uid(), lesson, ts: Date.now() }); if (memory.length > 200) memory.shift(); saveM(); }
  } catch { /* learning is best-effort */ }
}

/* ---------- rendering ---------- */
function md(t) {
  return t.split('```').map((p, i) => i % 2
    ? `<pre><code>${esc(p.replace(/^[^\n]*\n/, ''))}</code></pre>`
    : esc(p).replace(/\s*(\[\[(?:FILE:[^\]]+|RUN|CHECK)\]\])\s*/g, ' $1 ').replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/\[\[FILE:([^\]]+)\]\]/g, '<span class="chip">📄 $1</span>')
      .replace(/\[\[RUN\]\]/g, '<span class="chip">▶ Ran code</span>')
      .replace(/\[\[CHECK\]\]/g, '<span class="chip">✔ Tested project</span>')
      .replace(/\n/g, '<br>')).join('');
}

function render() {
  const box = $('#msgs'), c = curChat();
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  box.innerHTML = '';
  $('#title').textContent = c ? c.title : 'New chat';
  const p = activeP();
  $('#modelChip').textContent = p ? `${p.name} · ${p.model || 'auto-detect'}` : 'No API connected. Tap to add one.';
  if (!c || !c.messages.length) {
    box.innerHTML = '<div class="welcome"><h1>What shall we build?</h1><p>I write the code, run it, test it and fix the bugs myself.</p></div>';
    return;
  }
  c.messages.forEach((m, idx) => {
    const d = document.createElement('div');
    if (m.kind === 'user') { d.className = 'm user'; d.innerHTML = md(m.shown || m.content); }
    else if (m.kind === 'tool') { d.className = 'm tool'; d.innerHTML = `<details><summary>Tool results</summary><pre>${esc(m.content)}</pre></details>`; }
    else {
      d.className = 'm bot';
      let h = '';
      if (m.steps && m.steps.length) h += `<button class="stepchip" data-steps="${idx}">● Thought · ${m.steps.length} steps ›</button>`;
      d.innerHTML = h + md(FA.clean(m.content));
    }
    box.appendChild(d);
  });
  if (atBottom || busy) box.scrollTop = box.scrollHeight;
}

function renderChatList() {
  const l = $('#chatList');
  if (!chats.length) { l.innerHTML = '<div class="empty">No chats yet.</div>'; return; }
  l.innerHTML = [...chats].sort((a, b) => (b.updated || 0) - (a.updated || 0)).map(c =>
    `<div class="ci ${c.id === curId ? 'on' : ''}"><button class="t" data-open="${c.id}">${esc(c.title)}</button><button class="del" data-del="${c.id}" aria-label="Delete chat">🗑</button></div>`).join('');
}

function updateSend() {
  const b = $('#sendBtn');
  if (busy) {
    b.className = 'rb solid'; b.setAttribute('aria-label', 'Stop');
    b.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="3"/></svg>';
  } else {
    const has = $('#input').value.trim() || attach.length;
    b.className = 'rb solid' + (has ? ' go' : ''); b.setAttribute('aria-label', 'Send');
    b.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
  }
}

function renderAttach() {
  const r = $('#attachRow');
  r.hidden = !attach.length;
  r.innerHTML = attach.map((a, i) => `<span class="chip">📎 ${esc(a.name)} <button data-rm="${i}" aria-label="Remove">✕</button></span>`).join('');
  updateSend();
}

/* ---------- sheets ---------- */
function openSheet(title, html, mount) {
  $('#shTitle').textContent = title; $('#shBody').innerHTML = html; $('#sheet').hidden = false;
  $('#shBody').scrollTop = 0; if (mount) mount($('#shBody'));
}
const closeSheet = () => { $('#sheet').hidden = true; $('#shBody').onclick = null; $('#shBody').onchange = null; };

function openSummary() {
  const c = curChat();
  const steps = busy ? runSteps : (c && c.lastSteps) || [];
  openSheet('Summary', steps.length ? '<div class="tl">' + steps.map(s => `<div class="${s.c}">${esc(s.t)}</div>`).join('') + '</div>' : '<p class="sub">Nothing yet.</p>');
}
function openSteps(idx) {
  const c = curChat(); const m = c && c.messages[idx];
  if (!m || !m.steps) return;
  openSheet('Summary', '<div class="tl">' + m.steps.map(s => `<div class="${s.c}">${esc(s.t)}</div>`).join('') + '</div>');
}

/* API sheet */
const PRESETS = [
  { id: 'auto', name: 'Auto-detect', type: 'auto', base: '', hint: 'Paste only the key; the app finds the format and model.' },
  { id: 'chatgpt', name: 'ChatGPT', type: 'openai', base: 'https://api.openai.com/v1', hint: 'OpenAI API key (sk-…).' },
  { id: 'gemini', name: 'Gemini', type: 'gemini', base: '', hint: 'Google AI Studio key (AIza…).' },
  { id: 'claude', name: 'Claude', type: 'anthropic', base: 'https://api.anthropic.com', hint: 'Anthropic key (sk-ant-…).' },
  { id: 'oss', name: 'Open-source', type: 'openai', base: '', hint: 'Any OpenAI-compatible endpoint (OpenRouter, Groq, Together, Ollama…). Enter its base URL. The model is optional.' },
  { id: 'freemodel', name: 'FreeModel', type: 'anthropic', base: 'https://cc.freemodel.dev', hint: 'Anthropic-format route from your dashboard screenshot.' },
  { id: 'local', name: 'Offline (GGUF)', type: 'openai', base: 'http://127.0.0.1:8080/v1', hint: 'Local llama.cpp server or Ollama running a GGUF model. Key can be any text.' }
];
let formPreset = PRESETS[0];

function openApi() {
  const list = S.providers.length ? S.providers.map(p => `
    <div class="card"><div class="row">
      <div class="grow"><b>${esc(p.name)}</b> ${S.active === p.id || (!S.active && p === S.providers[0]) ? '<span class="chip">Active</span>' : ''}
      <div class="sub">${esc(p.type === 'auto' ? 'format: detecting' : p.type)} · ${esc(p.model || 'model: auto')} · ${esc(p.key.slice(0, 5))}…${esc(p.key.slice(-4))}</div></div>
    </div>
    <div class="row" style="margin-top:10px;flex-wrap:wrap">
      <button class="btn sm" data-use="${p.id}">Use</button>
      <button class="btn sm" data-test="${p.id}">Test</button>
      <button class="btn sm" data-models="${p.id}">Change model</button>
      <button class="btn sm dng" data-rem="${p.id}">Remove</button>
    </div></div>`).join('') : '<p class="sub">No APIs added yet.</p>';
  openSheet('API options', `
    <div class="sec"><h3>Your APIs</h3>${list}</div>
    <div class="sec"><h3>Add an API</h3>
      <div class="chips" id="presets">${PRESETS.map(x => `<button class="btn ${x.id === formPreset.id ? 'on' : ''}" data-preset="${x.id}">${x.name}</button>`).join('')}</div>
      <p class="sub" id="pHint">${esc(formPreset.hint)}</p>
      <label>API key</label><input id="fKey" type="password" autocomplete="off" placeholder="Paste your key">
      <label>Base URL ${formPreset.id === 'oss' ? '(required)' : '(optional)'}</label><input id="fBase" type="text" value="${esc(formPreset.base)}" placeholder="https://…">
      <label>Model (optional; leave empty to auto-detect)</label><input id="fModel" type="text" placeholder="e.g. gpt-4o">
      <label>Format</label>
      <select id="fType"><option value="auto">Auto</option><option value="openai">OpenAI-compatible</option><option value="anthropic">Anthropic</option><option value="gemini">Gemini</option></select>
      <div style="margin-top:14px"><button class="btn pri" id="fSave">Save and detect model</button></div>
      <p class="sub">Keys are stored only on this device (browser storage) and sent only to the API you choose.</p>
    </div>`, root => {
    $('#fType').value = formPreset.type;
    root.onclick = async e => {
      const t = e.target.closest('button'); if (!t) return;
      if (t.dataset.preset) { formPreset = PRESETS.find(x => x.id === t.dataset.preset); openApi(); return; }
      if (t.dataset.use) { S.active = t.dataset.use; saveS(); render(); openApi(); return; }
      if (t.dataset.rem) { S.providers = S.providers.filter(x => x.id !== t.dataset.rem); if (S.active === t.dataset.rem) S.active = null; saveS(); render(); openApi(); return; }
      if (t.dataset.test) {
        const p = S.providers.find(x => x.id === t.dataset.test); toast('Testing…');
        try { p.verified = false; p.tried = false; await ensureReady(p); const r = await ask(p, 'Reply with the single word OK.', [{ role: 'user', content: 'ping' }]); toast('Works: ' + r.slice(0, 40)); }
        catch (er) { toast('Failed: ' + er.message.slice(0, 120)); }
        render(); openApi(); return;
      }
      if (t.dataset.models) {
        const p = S.providers.find(x => x.id === t.dataset.models);
        await ensureReady(p).catch(() => { });
        const ms = p.models || [];
        openSheet('Choose model', (ms.length ? ms.map(m => `<div class="card"><button class="btn" data-pick="${esc(m)}" style="width:100%;text-align:left">${esc(m)}</button></div>`).join('') : '<p class="sub">Could not load the model list. Type a model name when adding the API.</p>') +
          '<p class="sub">Tip: remove and re-add the API to type a model name manually.</p>', r2 => {
            r2.onclick = ev => { const b = ev.target.closest('[data-pick]'); if (!b) return; p.model = b.dataset.pick; saveS(); render(); openApi(); };
          });
        return;
      }
      if (t.id === 'fSave') {
        const key = $('#fKey').value.trim(), base = $('#fBase').value.trim(), model = $('#fModel').value.trim(), type = $('#fType').value;
        if (!key) return toast('Paste an API key first');
        if (formPreset.id === 'oss' && !base) return toast('Open-source needs a base URL');
        const p = { id: uid(), name: formPreset.name, key, base, model, type, verified: false };
        S.providers.push(p); S.active = p.id; saveS();
        t.disabled = true; t.textContent = 'Detecting…';
        await ensureReady(p).catch(() => { });
        toast(p.verified ? `Connected: ${p.type} · ${p.model}` : 'Saved. Could not detect the model, so requests will try common formats directly.');
        render(); openApi();
      }
    };
  });
}

/* Settings sheet */
function openSettings() {
  openSheet('Settings', `
    <div class="sec"><h3>Agent</h3>
      <label>Custom instructions (added to every chat)</label>
      <textarea class="f" id="sSys" placeholder="e.g. Prefer React. Keep code short.">${esc(S.system)}</textarea>
      <label>Maximum agent steps per request (1-20)</label><input id="sMax" type="number" min="1" max="20" value="${+S.maxSteps || 8}">
      <label><input type="checkbox" id="sLearn" ${S.learn ? 'checked' : ''}> Learn from mistakes (saves lessons and reuses them)</label>
    </div>
    <div class="sec"><h3>App</h3>
      <div class="chips"><button class="btn" id="sInstall">Install as app</button></div>
      <p class="sub">Opens full-screen without the browser bar after installing.</p>
    </div>
    <div class="sec"><h3>Data</h3>
      <div class="chips">
        <button class="btn" id="sExport">Export all chats</button>
        <button class="btn dng" id="sDelChats">Delete all chats</button>
        <button class="btn dng" id="sReset">Reset everything</button>
      </div>
    </div>`, root => {
    root.onchange = () => { S.system = $('#sSys').value; S.maxSteps = Math.max(1, Math.min(20, +$('#sMax').value || 8)); S.learn = $('#sLearn').checked; saveS(); };
    $('#sSys').oninput = () => { S.system = $('#sSys').value; saveS(); };
    root.onclick = async e => {
      const id = e.target.id;
      if (id === 'sInstall') {
        if (deferredInstall) { deferredInstall.prompt(); deferredInstall = null; }
        else toast('Use your browser menu → "Install app" / "Add to Home screen"');
      }
      if (id === 'sExport') download(new Blob([JSON.stringify(chats, null, 2)], { type: 'application/json' }), 'dev-agent-chats.json');
      if (id === 'sDelChats' && confirm('Delete ALL chats? This cannot be undone.')) { chats = []; curId = null; saveC(); render(); renderChatList(); toast('All chats deleted'); }
      if (id === 'sReset' && confirm('Delete chats, APIs, lessons and settings?')) { localStorage.clear(); location.reload(); }
    };
  });
}

/* Experience / GGUF sheet */
function datasetJsonl() {
  return chats.filter(c => c.messages.length > 1).map(c => JSON.stringify({ messages: toApi(c) })).join('\n');
}
const README_GGUF = `# Learning pack

Contents
- dataset.jsonl : your chats (chat-format training examples)
- experience.json : lessons the agent saved from its own mistakes
- train_lora.py : template that fine-tunes a small open model with LoRA on dataset.jsonl

This app runs in a browser, which cannot train or write GGUF files by itself.
Use this pack on a PC (or a cloud GPU notebook) to turn your experience into a GGUF model.

Steps
1. pip install transformers peft trl datasets accelerate
2. python train_lora.py   (edit BASE_MODEL at the top first; use a small model)
3. Convert the merged model with llama.cpp:
   python convert_hf_to_gguf.py ./merged --outfile dev-agent.gguf --outtype q8_0
4. Serve it offline:
   llama-server -m dev-agent.gguf --port 8080
5. In the app: API options -> "Offline (GGUF)" preset (base URL http://127.0.0.1:8080/v1).
   If the browser blocks the request, start the server with CORS enabled (for example the --api-key / CORS options of your server version).

Repeat the cycle regularly to keep improving the model from new experience.
`;
const TRAIN_PY = `# Template: LoRA fine-tune on dataset.jsonl. Adjust for your hardware and library versions.
BASE_MODEL = "Qwen/Qwen2.5-Coder-1.5B-Instruct"   # change to the model you want

from datasets import load_dataset
from peft import LoraConfig
from trl import SFTTrainer, SFTConfig
from transformers import AutoModelForCausalLM, AutoTokenizer

tok = AutoTokenizer.from_pretrained(BASE_MODEL)
model = AutoModelForCausalLM.from_pretrained(BASE_MODEL)
ds = load_dataset("json", data_files="dataset.jsonl", split="train")

trainer = SFTTrainer(
    model=model,
    train_dataset=ds,
    processing_class=tok,
    peft_config=LoraConfig(r=16, lora_alpha=32, target_modules="all-linear", task_type="CAUSAL_LM"),
    args=SFTConfig(output_dir="out", num_train_epochs=2, per_device_train_batch_size=1,
                   gradient_accumulation_steps=8, learning_rate=2e-4, logging_steps=5),
)
trainer.train()
merged = trainer.model.merge_and_unload()
merged.save_pretrained("merged")
tok.save_pretrained("merged")
print("Saved ./merged. Now convert it to GGUF with llama.cpp (see README_GGUF.md).")
`;

function openExperience() {
  openSheet('Experience / GGUF', `
    <div class="sec"><h3>Lessons the agent learned (${memory.length})</h3>
      ${memory.length ? memory.slice().reverse().map(m => `<div class="card"><div class="sub">${new Date(m.ts).toLocaleString()}</div>${esc(m.lesson)}<div style="margin-top:8px"><button class="btn sm dng" data-ldel="${m.id}">Delete</button></div></div>`).join('') : '<p class="sub">Nothing yet. When the agent hits an error and fixes it, it saves a lesson here and uses it in future work.</p>'}
    </div>
    <div class="sec"><h3>Save experience to a GGUF model</h3>
      <p class="sub">Browsers cannot train or write a GGUF file. This pack contains your chats as a training dataset, your lessons, and a script plus steps to build a GGUF model on a PC and run it offline.</p>
      <div class="chips"><button class="btn pri" id="xPack">Download learning pack (.zip)</button><button class="btn" id="xExp">Export lessons</button><button class="btn" id="xImp">Import lessons</button></div>
    </div>`, root => {
    root.onclick = e => {
      const t = e.target.closest('button'); if (!t) return;
      if (t.dataset.ldel) { memory = memory.filter(m => m.id !== t.dataset.ldel); saveM(); openExperience(); }
      if (t.id === 'xPack') {
        download(FA.makeZip({ 'dataset.jsonl': datasetJsonl(), 'experience.json': JSON.stringify(memory, null, 2), 'README_GGUF.md': README_GGUF, 'train_lora.py': TRAIN_PY }), 'learning-pack.zip');
      }
      if (t.id === 'xExp') download(new Blob([JSON.stringify(memory, null, 2)], { type: 'application/json' }), 'experience.json');
      if (t.id === 'xImp') {
        const i = document.createElement('input'); i.type = 'file'; i.accept = '.json';
        i.onchange = async () => {
          try { const arr = JSON.parse(await i.files[0].text()); if (Array.isArray(arr)) { arr.forEach(m => m && m.lesson && memory.push({ id: uid(), lesson: String(m.lesson), ts: m.ts || Date.now() })); saveM(); openExperience(); toast('Imported'); } }
          catch { toast('Invalid file'); }
        };
        i.click();
      }
    };
  });
}

/* Files sheet */
function openFiles() {
  const c = curChat(); const names = c ? Object.keys(c.files || {}) : [];
  if (!names.length) return openSheet('Project files', '<p class="sub">No files yet. Ask the agent to build something and the files will appear here.</p>');
  openSheet('Project files', `
    <div class="chips" style="margin:6px 0 12px">
      <button class="btn pri" id="fZip">Download ZIP</button>
      ${c.files['index.html'] != null ? '<button class="btn" id="fPrev">Preview app</button>' : ''}
    </div>
    ${names.map(n => `<div class="card"><div class="row"><div class="grow"><b>${esc(n)}</b><div class="sub">${c.files[n].length} characters</div></div><button class="btn sm" data-view="${esc(n)}">View</button><button class="btn sm" data-copy="${esc(n)}">Copy</button></div><div data-box="${esc(n)}"></div></div>`).join('')}`,
    root => {
      root.onclick = e => {
        const t = e.target.closest('button'); if (!t) return;
        if (t.id === 'fZip') download(FA.makeZip(c.files), (c.title || 'project').replace(/[^\w-]+/g, '_').slice(0, 40) + '.zip');
        if (t.id === 'fPrev') { closeSheet(); $('#pvFrame').srcdoc = FA.buildPage(c.files); $('#preview').hidden = false; }
        if (t.dataset.view) {
          const box = root.querySelector(`[data-box="${CSS.escape(t.dataset.view)}"]`);
          box.innerHTML = box.innerHTML ? '' : `<pre><code>${esc(c.files[t.dataset.view])}</code></pre>`;
        }
        if (t.dataset.copy) navigator.clipboard.writeText(c.files[t.dataset.copy]).then(() => toast('Copied'), () => toast('Copy failed'));
      };
    });
}

/* ---------- actions ---------- */
function newChat() { curId = null; closeDrawer(); render(); renderChatList(); $('#input').focus(); }
function openChat(id) { if (busy) return toast('Wait for the agent to finish or stop it first'); curId = id; closeDrawer(); render(); renderChatList(); }
function deleteChat(id) {
  if (busy && id === curId) return toast('Stop the agent first');
  if (!confirm('Delete this chat?')) return;
  chats = chats.filter(c => c.id !== id); if (curId === id) curId = null;
  saveC(); render(); renderChatList();
}
const openDrawer = () => { $('#drawer').classList.add('open'); $('#scrim').hidden = false; renderChatList(); };
const closeDrawer = () => { $('#drawer').classList.remove('open'); $('#scrim').hidden = true; };

async function send() {
  if (busy) { ctl && ctl.abort(); return; }
  const text = $('#input').value.trim();
  if (!text && !attach.length) return;
  const p = activeP();
  if (!p) { toast('Add an API first'); openApi(); return; }
  let c = curChat();
  if (!c) {
    c = { id: uid(), title: (text || attach[0].name).slice(0, 40), messages: [], files: {}, updated: Date.now() };
    chats.push(c); curId = c.id;
  }
  let full = text, shown = text;
  attach.forEach(a => { full += `\n\n[Attached file: ${a.name}]\n${F}\n${a.text}\n${F}`; shown += `\n📎 ${a.name}`; });
  c.messages.push({ id: uid(), kind: 'user', content: full, shown: shown.trim() });
  attach = []; renderAttach(); $('#input').value = ''; grow(); saveC(); render(); renderChatList();
  await runAgent(c, p);
}
function grow() { const i = $('#input'); i.style.height = 'auto'; i.style.height = Math.min(i.scrollHeight, 160) + 'px'; updateSend(); }

/* ---------- wiring ---------- */
$('#menuBtn').onclick = openDrawer;
$('#scrim').onclick = closeDrawer;
$('#newBtn').onclick = newChat;
$('#dNew').onclick = newChat;
$('#filesBtn').onclick = openFiles;
$('#modelChip').onclick = openApi;
$('#shClose').onclick = closeSheet;
$('#sheet').onclick = e => { if (e.target.id === 'sheet') closeSheet(); };
$('#pvClose').onclick = () => { $('#preview').hidden = true; $('#pvFrame').srcdoc = ''; };
$('#statusRow').onclick = openSummary;
$('#sendBtn').onclick = send;
$('#input').addEventListener('input', grow);
$('#input').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 800) { e.preventDefault(); send(); } });
$('#plusBtn').onclick = () => $('#fileIn').click();
$('#fileIn').onchange = async e => {
  for (const f of e.target.files) {
    if (f.size > 400000) { toast(f.name + ' is too large (max 400 KB)'); continue; }
    try { attach.push({ name: f.name, text: await f.text() }); } catch { toast('Cannot read ' + f.name); }
  }
  e.target.value = ''; renderAttach();
};
$('#attachRow').onclick = e => { const b = e.target.closest('[data-rm]'); if (b) { attach.splice(+b.dataset.rm, 1); renderAttach(); } };
$('#micBtn').onclick = () => {
  const R = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!R) return toast('Voice input is not supported in this browser');
  const r = new R(); r.lang = navigator.language || 'en-US';
  r.onresult = e => { const i = $('#input'); i.value += (i.value ? ' ' : '') + e.results[0][0].transcript; grow(); };
  r.onerror = () => toast('Voice input failed');
  r.start(); toast('Listening…');
};
$('#drawer').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.open) openChat(b.dataset.open);
  if (b.dataset.del) deleteChat(b.dataset.del);
  if (b.dataset.go) { closeDrawer(); ({ api: openApi, exp: openExperience, set: openSettings })[b.dataset.go](); }
});
$('#msgs').addEventListener('click', e => { const b = e.target.closest('[data-steps]'); if (b) openSteps(+b.dataset.steps); });
addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; });

render(); renderChatList(); updateSend();
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) navigator.serviceWorker.register('sw.js').catch(() => { });
