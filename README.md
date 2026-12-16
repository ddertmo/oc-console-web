# OC Console Web IDE

A personal, browser-based IDE for OC Console: browse GitHub repos, edit code
with Monaco, save commits via the GitHub API, send agent tasks through your
existing OC Console bot, and watch GitHub Actions runs/logs — from one page.
No server to host; it is a static site (GitHub Pages ready).

## Use

1. Open the deployed page.
2. Connect GitHub either way (token stored only in this browser's
   `localStorage`, sent only to `api.github.com`):
   - **Login with GitHub:** tap **Login with GitHub** → tap the approve
     link (code prefilled) → approve on GitHub → this page signs you in
     automatically. It reuses the OC Console Android app's GitHub App
     (approve-code device flow, public Client ID — no client secret
     anywhere). ⚠ GitHub's login endpoints send no CORS headers, so a
     browser page cannot read the device code directly ("Failed to
     fetch" — verified on device). For the automatic flow, deploy the
     free proxy in `worker.js` (Cloudflare Workers: create a Worker,
     paste the file, Deploy — no account secrets involved, it only
     forwards the two device-flow endpoints) and paste its URL into
     ⚙ settings → **OAuth proxy URL**. Until then, use one-tap token
     creation below — same result, one extra copy-paste.
   - **Paste a token:** classic `repo` + `workflow`, or fine-grained
     equivalent.
3. Pick a repository + branch. Files load in the left tree; click a file to
   edit it; **Save (Ctrl+S)** commits directly to the selected branch.
4. Agent panel: Task mode posts a `/oc` task to your console issue
   (`Build repo:` is set to the selected repo automatically); Chat mode
   posts `/oc [CHAT] …`. Replies, run status, PR and build progress appear
   in the panel. The bot itself runs in GitHub Actions (existing setup).
5. Actions panel (left sidebar): list workflows, dispatch them on the
   selected branch, click a run to view its log (`terminal substitute`).

### Spec flow (Kiro-style, via GitHub chats)

Agent panel → mode **Spec**: describe the feature; the bot creates only
`.kiro/specs/<name>/requirements.md` (+ `design.md` + `tasks.md`) in the
repo and replies SPEC-READY. Open those files in the editor, comment in
chat to revise them, then tap **✓ Approved — implement spec tasks**: the
bot implements `tasks.md` in order as a normal task PR. The spec status
bar in the agent panel tracks which spec files exist in the tree.

Settings (⚙): token, console repo (default `ddertmo/opencode-console`),
console issue # (default `6`). **Disconnect** removes the token.

## Honest limitations (v1)

- No real interactive terminal in the browser (static hosting has nowhere
  to run a shell). CI logs + workflow dispatch cover most needs.
- The agent does not edit files live in this page; it works in the GitHub
  VM via your console bot and returns a PR, exactly like the Android app.
  After a merge, refresh the file tree to see changes.
- Editing commits go straight to the selected branch via the GitHub
  Contents API. Large/binary files (>1 MB) open as a preview notice.
- Monaco + JSZip load from jsDelivr CDN (needs internet).

## Deploy (GitHub Pages)

Repo Settings → Pages → Build and deployment → Source: **Deploy from a
branch**, Branch: `main`, folder `/ (root)`. The IDE is then at
`https://ddertmo.github.io/oc-console-web/`.

## Files

- `index.html` — layout (top bar, file tree, editor, agent panel, settings)
- `styles.css` — dark theme matching OC Console Android
- `app.js` — GitHub API client, tree/editor, agent posting/polling,
  workflows/run logs
