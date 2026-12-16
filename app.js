'use strict';
/* OC Console Web IDE — personal, serverless (GitHub Pages friendly).
   Token lives in localStorage only and is sent only to api.github.com.
   Agent work runs through the existing OC Console bot (GitHub Actions):
   this app posts /oc tasks to your console issue and shows replies/runs.
   File edits commit directly to the selected branch via the Contents API. */

const $ = (id) => document.getElementById(id);
const API = 'https://api.github.com';
const LS = { token: 'ocw_token', consoleRepo: 'ocw_console_repo', consoleIssue: 'ocw_console_issue' };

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
};

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 3200);
}
function setStatus(msg) { $('statusText').textContent = msg; }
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
  });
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
      el.onclick = () => openFile(path);
      parent.append(el);
    }
  }
  renderNode(root, '', host);
  if (!state.tree.size) host.innerHTML = '<div class="hint" style="padding:8px">No files loaded. Pick a repo + branch.</div>';
}

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|apk|aab|zip|jar|so|dll|exe|pdf|mp3|mp4|wav|woff2?|ttf|otf|gz|xz|7z)$/i;
async function openFile(path) {
  if (!state.repo || !state.branch) return;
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
  if (!state.current || !state.model) { toast('Open a text file first'); return; }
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
  if (!state.current) return;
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
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await api(`/repos/${state.repo}/actions/workflows/${encodeURIComponent(w.path.split('/').pop())}/dispatches`, {
            method: 'POST', body: { ref: state.branch },
          });
          toast('Workflow dispatched ✓');
          await loadRuns();
        } catch (e) { toast(`Dispatch failed: ${e.message}`); }
        btn.disabled = false;
      };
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
      el.onclick = () => showRunLog(run);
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
  if (!state.token) { openSettings(); return; }
  const text = $('agentPrompt').value.trim();
  if (!text) { toast('Write a message first'); return; }
  const mode = $('agentMode').value;
  let body;
  const ctx = [];
  if (state.repo) ctx.push(`IDE repo: ${state.repo}${state.branch ? '@' + state.branch : ''}`);
  if ($('includeFileCtx').checked && state.current) ctx.push(`Open file: ${state.current.path}`);
  if (mode === 'task') {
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
  }
  $('sendAgentBtn').disabled = false;
  $('sendAgentBtn').textContent = 'Send to agent';
}

/* ---------------- Settings ---------------- */
function openSettings() {
  $('tokenInput').value = state.token;
  $('consoleRepoInput').value = state.consoleRepo;
  $('consoleIssueInput').value = state.consoleIssue;
  $('settingsError').textContent = '';
  $('settingsDialog').showModal();
}
async function saveSettings(ev) {
  ev.preventDefault();
  const token = $('tokenInput').value.trim();
  state.consoleRepo = $('consoleRepoInput').value.trim() || state.consoleRepo;
  state.consoleIssue = $('consoleIssueInput').value.trim() || state.consoleIssue;
  if (!token) { $('settingsError').textContent = 'Paste a GitHub token first.'; return; }
  state.token = token;
  localStorage.setItem(LS.token, token);
  localStorage.setItem(LS.consoleRepo, state.consoleRepo);
  localStorage.setItem(LS.consoleIssue, state.consoleIssue);
  const ok = await validateAndLoad();
  if (ok) { $('settingsDialog').close(); toast('Connected ✓'); }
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
  $('settingsDialog').close();
}

/* ---------------- Wire up ---------------- */
function wire() {
  $('settingsBtn').onclick = openSettings;
  $('welcomeConnectBtn').onclick = openSettings;
  $('cancelSettingsBtn').onclick = () => $('settingsDialog').close();
  $('disconnectBtn').onclick = disconnect;
  $('settingsForm').addEventListener('submit', saveSettings);
  $('repoSelect').onchange = async (e) => {
    state.repo = e.target.value;
    state.current = null;
    $('activeTabLabel').textContent = 'Welcome';
    if (!state.repo) return;
    try {
      const info = await api(`/repos/${state.repo}`);
      await loadBranches(info.default_branch || '');
    } catch (err) { toast(`Could not load repo: ${err.message}`); }
  };
  $('branchSelect').onchange = () => { state.branch = $('branchSelect').value; loadTree(); loadWorkflows(); loadRuns(); };
  $('fileSearch').oninput = renderTree;
  $('refreshTreeBtn').onclick = loadTree;
  $('newFileBtn').onclick = newFile;
  $('sidebarToggle').onclick = () => $('sidebar').classList.toggle('closed');
  $('agentToggle').onclick = () => $('agentPanel').classList.toggle('closed');
  $('sendAgentBtn').onclick = sendAgent;
  $('refreshThreadBtn').onclick = () => loadThread(true);
  $('logCloseBtn').onclick = () => $('logPane').classList.add('hidden');
  $('tabAgent').onclick = () => { $('tabAgent').classList.add('active'); $('tabChatLog').classList.remove('active'); $('paneAgent').classList.remove('hidden'); $('paneChatLog').classList.add('hidden'); };
  $('tabChatLog').onclick = () => { $('tabChatLog').classList.add('active'); $('tabAgent').classList.remove('active'); $('paneChatLog').classList.remove('hidden'); $('paneAgent').classList.add('hidden'); loadThread(true); };
  window.addEventListener('beforeunload', (e) => { if (state.dirty) e.preventDefault(); });
  // dyn save/delete buttons in the tab bar
  const saveBtn = document.createElement('button');
  saveBtn.className = 'mini-btn'; saveBtn.textContent = 'Save (Ctrl+S)'; saveBtn.onclick = saveCurrent;
  const delBtn = document.createElement('button');
  delBtn.className = 'mini-btn'; delBtn.textContent = 'Delete file'; delBtn.onclick = deleteCurrent;
  const holder = document.createElement('span');
  holder.style.marginLeft = 'auto'; holder.style.display = 'flex'; holder.style.gap = '6px'; holder.style.paddingBottom = '6px';
  holder.append(saveBtn, delBtn);
  $('editorTabs').append(holder);
}

(async function init() {
  wire();
  initMonaco();
  if (state.token) await validateAndLoad();
  else setStatus('Not connected — paste a GitHub token');
})();
