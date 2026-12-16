'use strict';
/* OC Console Web IDE — personal, serverless (GitHub Pages friendly).
   Token lives in localStorage only and is sent only to api.github.com.
   Agent work runs through the existing OC Console bot (GitHub Actions):
   this app posts /oc tasks to your console issue and shows replies/runs.
   File edits commit directly to the selected branch via the Contents API. */

const $ = (id) => document.getElementById(id);
const API = 'https://api.github.com';
const LS = { token: 'ocw_token', consoleRepo: 'ocw_console_repo', consoleIssue: 'ocw_console_issue', clientId: 'ocw_client_id', specSlug: 'ocw_spec_slug', proxy: 'ocw_proxy' };
// Public GitHub App Client ID (not a secret — the same approve-code app
// the OC Console Android app uses, shipped in its public source). This
// makes "Login with GitHub" one tap with no setup. A manually pasted
// Client ID in Settings overrides this default.
const DEFAULT_GITHUB_CLIENT_ID = 'Iv23liEGK9Idv8IDxB9L';

// GitHub client IDs are long alphanumeric tokens (e.g. Iv23…). Browser
// autofill can dump junk like "admin" into the field — never accept it.
function validClientId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{19,}$/.test(v.trim());
}

const state = {
  token: localStorage.getItem(LS.token) || '',
  consoleRepo: localStorage.getItem(LS.consoleRepo) || 'ddertmo/opencode-console',
  consoleIssue: localStorage.getItem(LS.consoleIssue) || '6',
  user: null,
  repo: '',
  branch: '',
  tree: new Map(), // path -> {path, sha, size, type}
  current: null,   // {path, sha}
  dirty: false,
  editor: null,
  model: null,
  threadTimer: null,
  pollUntil: 0,
  lastSeenCommentId: 0,
  clientId: validClientId(localStorage.getItem(LS.clientId)) ? localStorage.getItem(LS.clientId).trim() : DEFAULT_GITHUB_CLIENT_ID,
  proxyUrl: (localStorage.getItem(LS.proxy) || '').replace(/\/+$/, ''),
  specSlug: localStorage.getItem(LS.specSlug) || '',
  devicePollCancelled: false,
};

function toast(msg) {
  const t = $('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 3200);
}
// Never leave an error silent: surface script errors and rejected promises.
window.addEventListener('error', (e) => toast('Error: ' + (e.message || 'unexpected')));
window.addEventListener('unhandledrejection', (e) => toast('Error: ' + ((e.reason && e.reason.message) || e.reason || 'failed')));
function setStatus(msg) { $('statusText').textContent = msg; }

/* ---------------- Visible-feedback helpers ---------------- */
// Wrap any button handler: async failures must always show something.
function safe(fn, label) {
  return async (...args) => {
    try { return await fn(...args); }
    catch (e) { toast(`${label} failed: ${e.message || e}`); setStatus(`${label} failed`); }
  };
}
function requireToken() {
  if (!state.token) {
    toast('Connect GitHub first — tap "Login with GitHub" (top) or ⚙ Connect.');
    openSettings();
    return false;
  }
  return true;
}
function setDeviceStatus(msg) {
  $('deviceStatus').textContent = msg;
  $('bannerDeviceStatus').textContent = msg;
}
function showLoginBanner() {
  $('loginBanner').classList.remove('hidden');
  $('loginBanner').scrollIntoView({ block: 'nearest' });
}
function hideLoginBanner() { $('loginBanner').classList.add('hidden'); }
function showBannerFallback() {
  showLoginBanner();
  $('bannerFallback').classList.remove('hidden');
  $('bannerProxyInput').value = state.proxyUrl || '';
  if (!$('bannerTokenInput').value) $('bannerTokenInput').value = state.token || '';
}
function syncBannerFromSettings() {
  $('bannerProxyInput').value = $('proxyInput').value || '';
  $('bannerTokenInput').value = $('tokenInput').value || '';
}
function syncSettingsFromBanner() {
  $('proxyInput').value = $('bannerProxyInput').value.trim();
  $('tokenInput').value = $('bannerTokenInput').value.trim();
}
function togglePanel(id) { $(id).classList.toggle('closed'); }
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function linkify(escaped) {
  return escaped.replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
}
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(String(b64).replace(/\n/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    method: opts.method || 'GET',
    headers: {
      Authorization: `Bearer ${state.token}`,
      Accept: opts.accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    redirect: opts.redirect || 'follow',
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const d = await res.json(); if (d.message) msg = d.message; } catch (_) {}
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  if (opts.raw) return res;
  return res.json();
}

/* ---------------- Monaco ---------------- */
function langFor(path) {
  const ext = (path.split('.').pop() || '').toLowerCase();
  return {
    dart: 'dart', js: 'javascript', mjs: 'javascript', ts: 'typescript', tsx: 'typescript',
    json: 'json', md: 'markdown', yaml: 'yaml', yml: 'yaml', html: 'html', css: 'css',
    dart2: 'dart', kt: 'kotlin', kts: 'kotlin', java: 'java', py: 'python', sh: 'shell',
    xml: 'xml', gradle: 'groovy', pro: 'ini', properties: 'properties', txt: 'plaintext',
    php: 'php', sql: 'sql', swift: 'swift', c: 'c', cpp: 'cpp', go: 'go', rs: 'rust',
  }[ext] || 'plaintext';
}
function initMonaco() {
  if (state.editor || typeof require === 'undefined') return;
  require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs' } });
  require(['vs/editor/editor.main'], () => {
    state.editor = monaco.editor.create($('monaco'), {
      theme: 'vs-dark', automaticLayout: true, minimap: { enabled: false },
      fontSize: 13.5, wordWrap: 'on', scrollBeyondLastLine: false,
    });
    state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveCurrent());
    state.editor.onDidChangeModelContent(() => {
      if (!state.dirty) { state.dirty = true; updateFileInfo(); }
    });
    if (state.pendingOpen) { const p = state.pendingOpen; state.pendingOpen = null; openFile(p); }
  }, () => toast('Editor failed to load — check connection and reload'));
}
function showEditor() {
  $('welcome').classList.add('hidden');
  $('binaryPreview').classList.add('hidden');
  $('monaco').classList.remove('hidden');
  if (state.editor) state.editor.layout();
}

/* ---------------- GitHub: user/repos/tree/files ---------------- */
async function validateAndLoad() {
  if (!state.token) { setStatus('Not connected — paste a GitHub token'); return false; }
  try {
    state.user = await api('/user');
  } catch (e) {
    setStatus(`Connect failed: ${e.message}`);
    $('settingsError').textContent = `Token rejected: ${e.message}`;
    toast(`Connect failed: ${e.message}`);
    return false;
  }
  $('userChip').textContent = `@${state.user.login}`;
  $('userChip').classList.remove('hidden');
  $('settingsBtn').textContent = '⚙ GitHub settings';
  setStatus(`Connected as @${state.user.login}`);
  await loadRepos();
  loadThread(true);
  return true;
}

async function loadRepos() {
  try {
    const repos = await api('/user/repos?per_page=100&sort=pushed');
    const sel = $('repoSelect');
    sel.innerHTML = '<option value="">Select a repo…</option>' +
      repos.map((r) => `<option value="${esc(r.full_name)}">${esc(r.full_name)}</option>`).join('');
    if (state.repo && repos.some((r) => r.full_name === state.repo)) {
      sel.value = state.repo;
      await loadBranches(repos.find((r) => r.full_name === state.repo)?.default_branch || '');
    }
  } catch (e) { toast(`Could not load repos: ${e.message}`); }
}

async function loadBranches(preferred = '') {
  if (!state.repo) return;
  try {
    const branches = await api(`/repos/${state.repo}/branches?per_page=100`);
    const sel = $('branchSelect');
    sel.innerHTML = branches.map((b) => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join('');
    sel.value = branches.some((b) => b.name === preferred) ? preferred : (branches[0]?.name || '');
    state.branch = sel.value;
    await loadTree();
    loadWorkflows();
    loadRuns();
  } catch (e) { toast(`Could not load branches: ${e.message}`); }
}

async function loadTree() {
  if (!state.repo || !state.branch) return;
  setStatus(`Loading files ${state.repo}@${state.branch}…`);
  try {
    const data = await api(`/repos/${state.repo}/git/trees/${encodeURIComponent(state.branch)}?recursive=1`);
    state.tree.clear();
    for (const item of data.tree || []) if (item.type === 'blob') state.tree.set(item.path, item);
    renderTree();
    detectSpec();
    setStatus(`${state.tree.size} files · ${state.repo}@${state.branch}`);
  } catch (e) { toast(`Could not load file tree: ${e.message}`); }
}

function buildTreeObject(filter) {
  const root = { children: new Map(), files: [] };
  for (const path of state.tree.keys()) {
    if (filter && !path.toLowerCase().includes(filter)) continue;
    const parts = path.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!node.children.has(parts[i])) node.children.set(parts[i], { children: new Map(), files: [] });
      node = node.children.get(parts[i]);
    }
    node.files.push(parts[parts.length - 1]);
  }
  return root;
}

function renderTree() {
  const filter = $('fileSearch').value.trim().toLowerCase();
  const host = $('fileTree');
  host.innerHTML = '';
  $('treeTitle').textContent = state.repo ? state.repo.split('/')[1] : 'Files';
  const root = buildTreeObject(filter);
  function renderNode(node, prefix, parent) {
    for (const [name, child] of [...node.children.entries()].sort()) {
      const wrap = document.createElement('div');
      const label = document.createElement('div');
      label.className = 'tree-name tree-folder';
      label.textContent = `▾ ${name}`;
      label.onclick = () => {
        const sib = wrap.querySelector('.tree-children');
        if (sib) sib.classList.toggle('closed');
        label.textContent = `${sib && !sib.classList.contains('closed') ? '▾' : '▸'} ${name}`;
      };
      const kids = document.createElement('div');
      kids.className = 'tree-children';
      wrap.append(label, kids);
      parent.append(wrap);
      renderNode(child, prefix ? `${prefix}/${name}` : name, kids);
    }
    for (const name of node.files.sort()) {
      const path = prefix ? `${prefix}/${name}` : name;
      const el = document.createElement('div');
      el.className = 'tree-name' + (state.current?.path === path ? ' active' : '');
      el.textContent = name;
      el.title = path;
      el.onclick = () => safe(() => openFile(path), 'Open file')();
      parent.append(el);
    }
  }
  renderNode(root, '', host);
  if (!state.tree.size) host.innerHTML = '<div class="hint" style="padding:8px">No files loaded. Pick a repo + branch.</div>';
}

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|apk|aab|zip|jar|so|dll|exe|pdf|mp3|mp4|wav|woff2?|ttf|otf|gz|xz|7z)$/i;
async function openFile(path) {
  if (!state.repo || !state.branch) { toast('Pick a repo + branch first (top bar), then open a file.'); return; }
  setStatus(`Opening ${path}…`);
  try {
    const data = await api(`/repos/${state.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(state.branch)}`);
    $('activeTabLabel').textContent = path;
    state.current = { path, sha: data.sha };
    state.dirty = false;
    renderTree();
    if (BINARY_EXT.test(path) || (data.size || 0) > 1_000_000) {
      $('welcome').classList.add('hidden');
      $('monaco').classList.add('hidden');
      const pre = $('binaryPreview');
      pre.classList.remove('hidden');
      pre.textContent = `Binary or large file (${((data.size || 0) / 1024).toFixed(0)} KB) — preview / edit unavailable in the browser IDE.\nPath: ${path}`;
      state.model = null;
    } else {
      showEditor();
      initMonaco();
      const text = data.encoding === 'base64' ? b64decode(data.content) : String(data.content || '');
      if (state.editor) {
        state.model = monaco.editor.createModel(text, langFor(path));
        state.editor.setModel(state.model);
      } else {
        state.pendingOpen = path;
        state.pendingText = text;
      }
    }
    updateFileInfo();
    setStatus(`Opened ${path}`);
  } catch (e) { toast(`Could not open file: ${e.message}`); }
}

function updateFileInfo() {
  const parts = [];
  if (state.current) parts.push(state.current.path);
  if (state.branch) parts.push(`@${state.branch}`);
  if (state.dirty) parts.push('● unsaved');
  $('fileInfo').textContent = parts.join(' ');
  $('activeTabLabel').textContent = state.current ? state.current.path + (state.dirty ? ' ●' : '') : 'Welcome';
}

async function saveCurrent() {
  if (!state.current || !state.model) { toast('Open a text file first (tap a file in the tree).'); return; }
  const text = state.model.getValue();
  const message = prompt(`Commit message for ${state.current.path}:`, `Update ${state.current.path.split('/').pop()}`);
  if (message === null) return;
  setStatus('Saving…');
  try {
    const res = await api(`/repos/${state.repo}/contents/${state.current.path.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'PUT',
      body: { message, content: b64encode(text), branch: state.branch, sha: state.current.sha },
    });
    state.current.sha = res.content.sha;
    state.dirty = false;
    updateFileInfo();
    setStatus(`Saved ✓ ${res.commit.sha.slice(0, 7)}`);
    toast('Saved to GitHub ✓');
    await loadTree();
  } catch (e) { toast(`Save failed: ${e.message}`); setStatus('Save failed'); }
}

async function newFile() {
  if (!state.repo || !state.branch) { toast('Pick a repo + branch first'); return; }
  const path = prompt('New file path (e.g. notes/todo.md):');
  if (!path) return;
  if (state.tree.has(path)) { toast('That file already exists'); return; }
  const message = prompt('Commit message:', `Add ${path}`);
  if (message === null) return;
  try {
    await api(`/repos/${state.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'PUT',
      body: { message, content: b64encode(''), branch: state.branch },
    });
    toast('File created ✓');
    await loadTree();
    openFile(path);
  } catch (e) { toast(`Create failed: ${e.message}`); }
}

async function deleteCurrent() {
  if (!state.current) { toast('Open a file first, then Delete.'); return; }
  if (!confirm(`Delete ${state.current.path} on branch ${state.branch}? This commits the deletion to GitHub.`)) return;
  try {
    await api(`/repos/${state.repo}/contents/${state.current.path.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'DELETE',
      body: { message: `Delete ${state.current.path}`, branch: state.branch, sha: state.current.sha },
    });
    toast('File deleted ✓');
    state.current = null;
    if (state.editor) state.editor.setModel(null);
    $('activeTabLabel').textContent = 'Welcome';
    await loadTree();
  } catch (e) { toast(`Delete failed: ${e.message}`); }
}

/* ---------------- Workflows / runs (terminal substitute) ---------------- */
async function loadWorkflows() {
  const host = $('workflowList');
  if (!state.repo) return;
  try {
    const data = await api(`/repos/${state.repo}/actions/workflows?per_page=100`);
    const list = (data.workflows || []).filter((w) => w.path && w.path.startsWith('.github/workflows/'));
    host.innerHTML = list.length ? '' : '<div class="hint">No workflows in this repo.</div>';
    for (const w of list) {
      const row = document.createElement('div');
      row.className = 'workflow-item';
      const name = document.createElement('span');
      name.textContent = w.name || w.path.split('/').pop();
      const btn = document.createElement('button');
      btn.className = 'mini-btn';
      btn.textContent = '▶ Run';
      btn.title = `Dispatch ${w.path} on ${state.branch}`;
      btn.onclick = safe(async () => {
        if (!state.token) { toast('Connect GitHub first — tap "Login with GitHub" (top) or ⚙ Connect.'); openSettings(); return; }
        if (!state.repo || !state.branch) { toast('Pick a repo + branch first (top bar), then Run.'); return; }
        btn.disabled = true;
        try {
          await api(`/repos/${state.repo}/actions/workflows/${encodeURIComponent(w.path.split('/').pop())}/dispatches`, {
            method: 'POST', body: { ref: state.branch },
          });
          toast('Workflow dispatched ✓');
          await loadRuns();
        } catch (e) { toast(`Dispatch failed: ${e.message}`); }
        finally { btn.disabled = false; }
      }, 'Run workflow');
      row.append(name, btn);
      host.append(row);
    }
  } catch (e) { host.innerHTML = `<div class="hint">Workflows unavailable: ${esc(e.message)}</div>`; }
}

async function loadRuns() {
  const host = $('runList');
  if (!state.repo) return;
  try {
    const data = await api(`/repos/${state.repo}/actions/runs?per_page=10`);
    host.innerHTML = '';
    for (const run of data.workflow_runs || []) {
      const el = document.createElement('div');
      el.className = 'run-item';
      const icon = run.status !== 'completed' ? '⏳' : run.conclusion === 'success' ? '✅' : run.conclusion === 'cancelled' ? '⊘' : '❌';
      el.innerHTML = `<span class="${run.conclusion ? 'run-conclusion-' + run.conclusion : ''}">${icon}</span> ${esc(run.name || run.display_title || 'Run')} <span style="color:var(--muted)">#${run.id}</span>`;
      el.onclick = () => safe(() => showRunLog(run), 'Load log')();
      host.append(el);
    }
    if (!host.children.length) host.innerHTML = '<div class="hint">No runs yet.</div>';
  } catch (e) { host.innerHTML = `<div class="hint">Runs unavailable: ${esc(e.message)}</div>`; }
}

async function showRunLog(run) {
  $('logTitle').textContent = `Run #${run.id} — ${run.name || ''}`;
  $('logText').textContent = 'Downloading log…';
  $('logPane').classList.remove('hidden');
  try {
    const res = await api(`/repos/${state.repo}/actions/runs/${run.id}/logs`, { raw: true });
    const blob = await res.blob();
    const zip = await JSZip.loadAsync(blob);
    const files = Object.values(zip.files).filter((f) => !f.dir && f.name.endsWith('.txt'));
    files.sort((a, b) => b._data.uncompressedSize - a._data.uncompressedSize);
    if (!files.length) { $('logText').textContent = '(log zip contained no text files)'; return; }
    $('logText').textContent = await files[0].async('string');
  } catch (e) {
    $('logText').textContent = `Could not load logs: ${e.message}\nOpen the run on GitHub:\nhttps://github.com/${state.repo}/actions/runs/${run.id}`;
    toast('Could not load log — see the pane for a GitHub link.');
  }
}

/* ---------------- Agent (console bot) ---------------- */
function classifyBot(body) {
  if (body.includes('✅ Done')) return { text: '✅ Done — see the reply below.', cls: 'done' };
  if (body.includes('❌ Failed')) return { text: '❌ Failed — see the reply below for the reason.', cls: 'failed' };
  if (body.includes('Working on it')) return { text: '⏳ Working on it… the bot is running in GitHub Actions.', cls: 'working' };
  return null;
}

function renderThread(comments, host) {
  host.innerHTML = '';
  const myLogin = (state.user?.login || '').toLowerCase();
  for (const c of comments) {
    const mine = (c.user?.login || '').toLowerCase() === myLogin;
    const isBot = /bot/i.test(c.user?.login || '');
    if (!mine && !isBot) continue;
    const div = document.createElement('div');
    div.className = `msg ${mine ? 'mine' : 'bot'}`;
    div.innerHTML = `<div class="meta">${esc(c.user?.login || '')} · ${new Date(c.created_at).toLocaleString()}</div>${linkify(esc(c.body || ''))}`;
    host.append(div);
  }
  if (!host.children.length) host.innerHTML = '<div class="hint">No conversation yet. Send a task or chat message above.</div>';
  host.scrollTop = host.scrollHeight;
}

async function loadThread(scroll = false) {
  if (!state.token || !state.consoleIssue) return;
  try {
    const comments = await api(`/repos/${state.consoleRepo}/issues/${state.consoleIssue}/comments?per_page=100`);
    renderThread(comments, $('botThread'));
    renderThread(comments, $('fullThread'));
    state.lastSeenCommentId = comments.reduce((m, c) => Math.max(m, c.id), 0);
    const botComments = comments.filter((c) => /bot/i.test(c.user?.login || ''));
    const lastBot = botComments[botComments.length - 1];
    if (lastBot) {
      const s = classifyBot(lastBot.body || '');
      if (s) {
        $('botStatus').textContent = s.text;
        $('botStatus').className = `bot-status ${s.cls}`;
      }
    }
    if (scroll) $('botThread').scrollTop = $('botThread').scrollHeight;
  } catch (e) {
    $('botStatus').textContent = `Could not load console thread: ${e.message}`;
  }
}

function startThreadPolling() {
  stopThreadPolling();
  state.threadTimer = setInterval(async () => {
    if (Date.now() > state.pollUntil) { stopThreadPolling(); return; }
    await loadThread(false);
  }, 15000);
}
function stopThreadPolling() {
  if (state.threadTimer) clearInterval(state.threadTimer);
  state.threadTimer = null;
}

async function sendAgent() {
  if (!state.token) { toast('Connect GitHub first — tap "Login with GitHub" (top) or ⚙ Connect.'); openSettings(); return; }
  const text = $('agentPrompt').value.trim();
  if (!text) { toast('Write a message first'); return; }
  const mode = $('agentMode').value;
  let body;
  const ctx = [];
  if (state.repo) ctx.push(`IDE repo: ${state.repo}${state.branch ? '@' + state.branch : ''}`);
  if ($('includeFileCtx').checked && state.current) ctx.push(`Open file: ${state.current.path}`);
  if (mode === 'spec') {
    const slug = slugify(text);
    state.specSlug = slug;
    localStorage.setItem(LS.specSlug, slug);
    body = `/oc ${state.repo ? `Build repo: ${state.repo}\n` : ''}Create a Kiro-style spec for this feature (plan only, do NOT implement code yet): ${text}

Create ONLY these files (new files in this repo):
- .kiro/specs/${slug}/requirements.md — user stories + acceptance criteria (or bugfix.md with current/expected/unchanged behavior if this is a bug)
- .kiro/specs/${slug}/design.md — architecture, files to touch, data flow, risks, testing strategy
- .kiro/specs/${slug}/tasks.md — discrete ordered implementation tasks as checkboxes, each small and independently checkable
End your summary with SPEC-READY and the spec folder path.${ctx.length ? `\n\n(Context: ${ctx.join(' · ')})` : ''}`;
  } else if (mode === 'task') {
    body = `/oc ${state.repo ? `Build repo: ${state.repo}\n` : ''}${text}${ctx.length ? `\n\n(${ctx.join(' · ')})` : ''}`;
  } else {
    body = `/oc [CHAT] ${text}${ctx.length ? `\n\n(Context: ${ctx.join(' · ')})` : ''}`;
  }
  $('sendAgentBtn').disabled = true;
  $('sendAgentBtn').textContent = 'Sending…';
  try {
    await api(`/repos/${state.consoleRepo}/issues/${state.consoleIssue}/comments`, { method: 'POST', body: { body } });
    $('agentPrompt').value = '';
    $('botStatus').textContent = 'Sent ✓ — the bot will reply “Working on it…” first, then post the result here.';
    $('botStatus').className = 'bot-status working';
    state.pollUntil = Date.now() + 12 * 60 * 1000;
    await loadThread(true);
    startThreadPolling();
    toast('Sent to the bot ✓');
  } catch (e) {
    toast(`Send failed: ${e.message}`);
  } finally {
    $('sendAgentBtn').disabled = false;
    $('sendAgentBtn').textContent = 'Send to agent';
  }
}

/* ---------------- GitHub login (device flow, no secret) ----------------
   GitHub docs: device flow needs only client_id (no client_secret).
   Form-encoded POSTs are CORS-simple requests (no preflight), which is
   what a static Pages site can do. Token paste stays as fallback. */
async function devicePost(path, params) {
  // github.com login endpoints send no CORS headers, so direct browser
  // calls fail with "Failed to fetch" (verified on device). When a proxy
  // URL is configured (worker.js), route through it; it only forwards
  // these two endpoints and adds CORS headers. No secret is involved.
  const base = state.proxyUrl || 'https://github.com';
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  return res.json();
}

async function startDeviceLogin() {
  let clientId = ($('clientIdInput').value.trim() || state.clientId || '').trim();
  if (!validClientId(clientId)) {
    // Autofill junk (e.g. "admin") or empty: fall back to the built-in
    // OC Console GitHub App Client ID instead of sending garbage.
    clientId = DEFAULT_GITHUB_CLIENT_ID;
    $('clientIdInput').value = clientId;
  }
  state.proxyUrl = ($('proxyInput').value.trim() || '').replace(/\/+$/, '');
  if (state.proxyUrl) localStorage.setItem(LS.proxy, state.proxyUrl);
  state.clientId = clientId;
  localStorage.setItem(LS.clientId, clientId);
  state.devicePollCancelled = false;
  $('settingsError').textContent = '';
  $('deviceLoginBox').classList.remove('hidden');
  $('bannerFallback').classList.add('hidden');
  showLoginBanner();
  $('deviceCode').textContent = '…';
  $('bannerDeviceCode').textContent = '…';
  setDeviceStatus('Asking GitHub for a device code…');
  let dev;
  try {
    // GitHub Apps take their permissions from the app registration (no
    // scope param, same as the Android app); a custom OAuth App gets the
    // classic repo+workflow scopes requested explicitly.
    const params = { client_id: clientId };
    if (clientId !== DEFAULT_GITHUB_CLIENT_ID) params.scope = 'repo workflow';
    dev = await devicePost('/login/device/code', params);
  } catch (e) {
    setDeviceStatus(state.proxyUrl
      ? `Could not reach the proxy/GitHub (${e.message}). Check the proxy URL, or paste a token below instead.`
      : 'GitHub blocks this call from websites (no CORS headers — this is expected). Two options: deploy the free proxy from worker.js in the repo and paste its URL above, or use Create-token/Paste token below. No code can appear until one of those works.');
    showBannerFallback();
    toast('GitHub login blocked — use the proxy URL or Create-token + paste a token in the banner.');
    return;
  }
  if (!dev.device_code) {
    setDeviceStatus(`GitHub refused: ${dev.error_description || dev.error || 'unknown error'}. Is Device Flow enabled on the OAuth app?`);
    showBannerFallback();
    return;
  }
  $('deviceCode').textContent = dev.user_code || '—';
  $('bannerDeviceCode').textContent = dev.user_code || '—';
  // One tap to approve: GitHub returns a prefilled verification link for
  // GitHub Apps (verification_uri_complete); fall back to appending the
  // user code so the device page opens with it already entered.
  const baseVerify = dev.verification_uri || 'https://github.com/login/device';
  const verifyUrl = dev.verification_uri_complete ||
    (dev.user_code ? `${baseVerify}?user_code=${encodeURIComponent(dev.user_code)}` : baseVerify);
  $('deviceVerifyLink').href = verifyUrl;
  $('bannerDeviceVerifyLink').href = verifyUrl;
  $('deviceVerifyLink').textContent = 'Tap to approve on GitHub ↗';
  $('bannerDeviceVerifyLink').textContent = 'Tap to approve on GitHub ↗';
  setDeviceStatus('Approve in GitHub — this page will sign you in automatically…');
  let interval = Math.max(5, dev.interval || 5);
  const deadline = Date.now() + (dev.expires_in || 900) * 1000;
  while (!state.devicePollCancelled && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval * 1000));
    if (state.devicePollCancelled) break;
    let tok;
    try {
      tok = await devicePost('/login/oauth/access_token', {
        client_id: clientId,
        device_code: dev.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
    } catch (e) { continue; }
    if (tok.access_token) {
      state.token = tok.access_token;
      localStorage.setItem(LS.token, tok.access_token);
      setDeviceStatus('Approved ✓ Signing you in…');
      const ok = await validateAndLoad();
      if (ok) {
        hideLoginBanner();
        if ($('settingsDialog').open) $('settingsDialog').close();
        toast('Logged in with GitHub ✓');
      } else {
        setDeviceStatus('Approved on GitHub, but connect failed — paste a token below or try again.');
        showBannerFallback();
      }
      return;
    }
    if (tok.error === 'slow_down') interval += 5;
    else if (tok.error === 'access_denied') { setDeviceStatus('Cancelled on GitHub. You can try again.'); showBannerFallback(); return; }
    else if (tok.error === 'expired_token') { setDeviceStatus('Code expired — tap Login with GitHub to get a fresh code.'); showBannerFallback(); return; }
    else if (tok.error && tok.error !== 'authorization_pending') {
      setDeviceStatus(`GitHub: ${tok.error_description || tok.error}. You can also paste a token below.`);
      showBannerFallback();
      return;
    }
  }
  if (!state.devicePollCancelled) {
    setDeviceStatus('Timed out waiting for approval — tap Login with GitHub to retry.');
    showBannerFallback();
  }
}

/* ---------------- Spec mode (Kiro-style flow via bot) ---------------- */
function slugify(text) {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || 'feature';
}

function detectSpec() {
  // Prefer the most recently created .kiro/specs/<slug>/tasks.md in tree.
  const slugs = new Map();
  for (const path of state.tree.keys()) {
    const m = path.match(/^\.kiro\/specs\/([^/]+)\/(requirements|bugfix|design|tasks)\.md$/);
    if (m) {
      if (!slugs.has(m[1])) slugs.set(m[1], new Set());
      slugs.get(m[1]).add(m[2]);
    }
  }
  const el = $('specStatus');
  const approve = $('approveSpecBtn');
  if (!slugs.size) {
    el.textContent = state.specSlug
      ? `Spec "${state.specSlug}" was requested — waiting for the bot to create .kiro/specs/${state.specSlug}/ files. Refresh the tree after it replies.`
      : 'No spec yet. Choose Spec mode, describe the feature, and the bot creates .kiro/specs/<name>/ files in the repo.';
    el.className = 'bot-status';
    approve.classList.add('hidden');
    return;
  }
  const slug = state.specSlug && slugs.has(state.specSlug) ? state.specSlug : [...slugs.keys()][0];
  const have = slugs.get(slug);
  const ready = have.has('tasks') && (have.has('requirements') || have.has('bugfix')) && have.has('design');
  el.textContent = `Spec "${slug}": requirements ${have.has('requirements') || have.has('bugfix') ? '✓' : '…'} · design ${have.has('design') ? '✓' : '…'} · tasks ${have.has('tasks') ? '✓' : '…'}${ready ? ' — ready to approve & build.' : ' — still being created by the bot.'}`;
  el.className = `bot-status ${ready ? 'done' : 'working'}`;
  approve.classList.toggle('hidden', !ready);
}

/* ---------------- Settings ---------------- */
function fillSettingsFields() {
  $('tokenInput').value = state.token;
  $('clientIdInput').value = validClientId(state.clientId) ? state.clientId : DEFAULT_GITHUB_CLIENT_ID;
  $('proxyInput').value = state.proxyUrl || '';
  $('consoleRepoInput').value = state.consoleRepo;
  $('consoleIssueInput').value = state.consoleIssue;
  $('settingsError').textContent = '';
  syncBannerFromSettings();
}
function openSettings() {
  fillSettingsFields();
  if (!$('settingsDialog').open) $('settingsDialog').showModal();
}
function cancelDeviceLogin() {
  state.devicePollCancelled = true;
  setDeviceStatus('Sign-in cancelled.');
  $('bannerFallback').classList.add('hidden');
  toast('GitHub sign-in cancelled.');
}
async function saveSettings(ev) {
  ev.preventDefault();
  const token = $('tokenInput').value.trim();
  state.consoleRepo = $('consoleRepoInput').value.trim() || state.consoleRepo;
  state.consoleIssue = $('consoleIssueInput').value.trim() || state.consoleIssue;
  const typedClientId = $('clientIdInput').value.trim();
  state.clientId = validClientId(typedClientId) ? typedClientId : DEFAULT_GITHUB_CLIENT_ID;
  localStorage.setItem(LS.clientId, state.clientId);
  state.proxyUrl = $('proxyInput').value.trim().replace(/\/+$/, '');
  if (state.proxyUrl) localStorage.setItem(LS.proxy, state.proxyUrl);
  else localStorage.removeItem(LS.proxy);
  if (!token) {
    localStorage.setItem(LS.consoleRepo, state.consoleRepo);
    localStorage.setItem(LS.consoleIssue, state.consoleIssue);
    $('settingsError').textContent = '';
    if ($('settingsDialog').open) $('settingsDialog').close();
    toast('Settings saved. Paste a token or use Login with GitHub to connect.');
    return;
  }
  state.token = token;
  localStorage.setItem(LS.token, token);
  localStorage.setItem(LS.consoleRepo, state.consoleRepo);
  localStorage.setItem(LS.consoleIssue, state.consoleIssue);
  const ok = await validateAndLoad();
  if (ok) {
    if ($('settingsDialog').open) $('settingsDialog').close();
    hideLoginBanner();
    toast('Connected ✓');
  } else {
    toast('Connect failed — check the token and try again.');
  }
}
function disconnect() {
  localStorage.removeItem(LS.token);
  state.token = ''; state.user = null; state.repo = ''; state.branch = '';
  $('userChip').classList.add('hidden');
  $('settingsBtn').textContent = '⚙ Connect GitHub';
  $('repoSelect').innerHTML = '<option value="">Select a repo…</option>';
  $('branchSelect').innerHTML = '<option value="">branch</option>';
  $('fileTree').innerHTML = '';
  setStatus('Disconnected. Token removed from this browser.');
  hideLoginBanner();
  if ($('settingsDialog').open) $('settingsDialog').close();
  toast('Disconnected ✓');
}

/* ---------------- Wire up ---------------- */
function wire() {
  $('settingsBtn').onclick = safe(openSettings, 'Open settings');
  $('githubLoginBtn').onclick = safe(async () => {
    if ($('settingsDialog').open) $('settingsDialog').close();
    fillSettingsFields();
    await startDeviceLogin();
  }, 'Login with GitHub');
  $('deviceLoginBtn').onclick = safe(startDeviceLogin, 'Login with GitHub');
  const openTokenPage = (focusId) => {
    window.open('https://github.com/settings/tokens/new?description=OC%20Console%20Web&scopes=repo,workflow', '_blank');
    toast('Generate the token on GitHub, copy it, then paste it below and Connect.');
    setTimeout(() => $(focusId).focus(), 300);
  };
  $('makeTokenBtn').onclick = () => openTokenPage('tokenInput');
  $('bannerMakeTokenBtn').onclick = () => openTokenPage('bannerTokenInput');
  $('bannerProxyRetryBtn').onclick = safe(async () => { syncSettingsFromBanner(); await startDeviceLogin(); }, 'Proxy retry');
  $('bannerConnectBtn').onclick = safe(async () => { syncSettingsFromBanner(); $('settingsForm').requestSubmit(); }, 'Connect');
  $('deviceCancelBtn').onclick = cancelDeviceLogin;
  $('bannerDeviceCancelBtn').onclick = cancelDeviceLogin;
  $('approveSpecBtn').onclick = safe(async () => {
    if (!requireToken()) return;
    if (!state.specSlug) { toast('No spec yet — choose Spec mode and describe the feature first.'); return; }
    const slug = state.specSlug;
    $('agentPrompt').value = `Approved spec at .kiro/specs/${slug}/. Implement tasks.md in order: smallest safe changes per task, run tests per task, tick off tasks in tasks.md as you complete them. Do not start anything not in the spec.`;
    $('agentMode').value = 'task';
    await sendAgent();
  }, 'Approve spec');
  $('welcomeConnectBtn').onclick = safe(openSettings, 'Open settings');
  $('cancelSettingsBtn').onclick = () => { if ($('settingsDialog').open) $('settingsDialog').close(); };
  $('disconnectBtn').onclick = safe(disconnect, 'Disconnect');
  $('settingsForm').addEventListener('submit', safe(saveSettings, 'Connect'));
  $('repoSelect').onchange = safe(async (e) => {
    state.repo = e.target.value;
    state.current = null;
    $('activeTabLabel').textContent = 'Welcome';
    if (!state.repo) return;
    const info = await api(`/repos/${state.repo}`);
    await loadBranches(info.default_branch || '');
  }, 'Load repo');
  $('branchSelect').onchange = safe(async () => {
    state.branch = $('branchSelect').value;
    if (!state.branch) { toast('Pick a branch first.'); return; }
    await loadTree();
    loadWorkflows();
    loadRuns();
  }, 'Load branch');
  $('fileSearch').oninput = renderTree;
  $('refreshTreeBtn').onclick = safe(async () => {
    if (!requireToken()) return;
    if (!state.repo || !state.branch) { toast('Pick a repo + branch first (top bar), then Refresh.'); return; }
    await loadTree();
  }, 'Refresh files');
  $('newFileBtn').onclick = safe(async () => { if (!requireToken()) return; await newFile(); }, 'New file');
  $('sidebarToggle').onclick = () => togglePanel('sidebar');
  $('agentToggle').onclick = () => togglePanel('agentPanel');
  $('agentShowBtn').onclick = () => togglePanel('agentPanel');
  $('sendAgentBtn').onclick = safe(sendAgent, 'Send to agent');
  $('refreshThreadBtn').onclick = safe(async () => {
    if (!requireToken()) return;
    await loadThread(true);
    toast('Conversation refreshed ✓');
  }, 'Refresh conversation');
  $('logCloseBtn').onclick = () => $('logPane').classList.add('hidden');
  $('tabAgent').onclick = () => { $('tabAgent').classList.add('active'); $('tabChatLog').classList.remove('active'); $('paneAgent').classList.remove('hidden'); $('paneChatLog').classList.add('hidden'); };
  $('tabChatLog').onclick = safe(async () => {
    $('tabChatLog').classList.add('active'); $('tabAgent').classList.remove('active'); $('paneChatLog').classList.remove('hidden'); $('paneAgent').classList.add('hidden');
    if (!state.token) { toast('Connect GitHub first — tap "Login with GitHub" (top) or ⚙ Connect.'); return; }
    await loadThread(true);
  }, 'Conversation');
  window.addEventListener('beforeunload', (e) => { if (state.dirty) e.preventDefault(); });
  // dyn save/delete buttons in the tab bar
  const saveBtn = document.createElement('button');
  saveBtn.className = 'mini-btn'; saveBtn.textContent = 'Save (Ctrl+S)'; saveBtn.onclick = safe(saveCurrent, 'Save');
  const delBtn = document.createElement('button');
  delBtn.className = 'mini-btn'; delBtn.textContent = 'Delete file'; delBtn.onclick = safe(deleteCurrent, 'Delete');
  const holder = document.createElement('span');
  holder.style.marginLeft = 'auto'; holder.style.display = 'flex'; holder.style.gap = '6px'; holder.style.paddingBottom = '6px';
  holder.append(saveBtn, delBtn);
  $('editorTabs').append(holder);
}

(async function init() {
  wire();
  initMonaco();
  // On narrow screens the fixed panels would cover the editor/topbar.
  if (window.matchMedia('(max-width: 980px)').matches) {
    $('agentPanel').classList.add('closed');
    $('sidebar').classList.add('closed');
  }
  if (state.token) await validateAndLoad();
  else setStatus('Not connected — paste a GitHub token');
})().catch((e) => toast('Startup failed: ' + (e.message || e)));
