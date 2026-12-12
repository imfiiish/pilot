# π pilot

A local web UI for the [Pi coding agent](https://pi.dev). Built on the `@earendil-works/pi-coding-agent` SDK, it drives Pi directly inside a Node process and streams replies, reasoning, tool calls, and terminal output to the browser over SSE.

![screenshot](docs/screenshot.png)

## Features

- **Streaming chat**: text, reasoning, tool calls, and tool results render live, with Markdown, code blocks, and copy buttons.
- **Tool visualization**: `read` / `write` / `edit` / `bash` / `grep` / `find` / `ls` and other tools appear as cards with collapsible results; `edit` shows a colorized diff, `bash` shows the command and output.
- **Session management**: the sidebar groups history by workspace; create, switch, rename, or delete sessions (deleting removes the `.jsonl` file on disk). Sessions persist in Pi's default `~/.pi/agent/sessions` and can be resumed from the CLI.
- **Workspaces**: register any number of directories, each with its own session history, and switch between them without restarting. Workspaces can be collapsed, renamed, removed, and opened from the sidebar. The folder icon in the Workspaces header opens the host's native folder chooser (zenity/kdialog on Linux, the standard dialog on macOS/Windows). The registry is stored in `~/.pi/pilot/workspaces.json`.
- **Clone**: copy the current branch into a new session file and continue there, leaving the original untouched.
- **Tree**: shows the whole session tree as a list (user/assistant/tool/compaction/branch summaries, etc.); search and jump to any node to continue, optionally having the model summarize abandoned branches.
- **Models and thinking levels**: dropdowns for available models and thinking levels (`off` / `low` / `high` / `max`, depending on model capabilities).
- **Run controls**: abort the current run, compact context manually, or export the session as a standalone HTML file.
- **Queued messages**: keep sending messages while Pi is working, choosing `follow up` (wait until the current task finishes) or `steer` (insert after the current turn).
- **Image attachments**: click `+`, paste, or drag and drop images as visual input.
- **`inspect_image` tool**: the agent can analyze screenshots and other images through a separate vision call that returns only text, so image bytes never enter the main conversation. This keeps long, image-heavy sessions fast and cheap; the tool supports batching several files per call and caching repeated questions. See [Image inspection](#image-inspection).
- **Stats bar**: token usage, cache hits, cost, context usage, and tool call count.
- **Responsive layout**: two columns on desktop, drawer-style sidebar on mobile.

## Running

Requires Node.js >= 22.19 and configured Pi credentials (run `/login` in the CLI, or set a provider API key).

```bash
npm install
npm start
```

Then open <http://localhost:3141/>.

```bash
# Specify the initial workspace and port
npm start -- --cwd /path/to/project --port 8080

# Open the browser automatically
npm start -- --open
```

| Option | Description |
| --- | --- |
| `-p, --port <port>` | Port to listen on, default `3141` |
| `--host <host>` | Address to bind, default `0.0.0.0` |
| `-C, --cwd <dir>` | Initial workspace, default current directory |
| `--open` | Open in the system browser (default when started as the `pilot` binary) |
| `--no-open` | Do not open a browser |

During development, use `npm run dev` (`node --watch`); refresh the browser after changing frontend files.

## Image inspection

Pilot registers an `inspect_image` tool in every session. Instead of `read`ing a
screenshot (which embeds the image in the transcript and re-sends it on every
later turn), the agent can call:

```json
{
  "paths": ["/tmp/hero.png", "/tmp/mobile.png"],
  "question": "Does the header overlap the primary button? Reply PASS/FAIL with coordinates.",
  "format": "text"
}
```

The tool reads the files, optionally downscales them to 1600 px, sends them in a
single nested vision request, and returns only the model's text answer. Main
conversation context stays image-free.

Options:

| Field | Default | Description |
| --- | --- | --- |
| `paths` | required | 1–32 image files (PNG, JPEG, GIF, WebP, BMP) |
| `question` | describe the image | What to find out; concrete questions work best |
| `format` | `text` | `json` asks for a single JSON object |
| `model` | current model | `provider/modelId` override for a different vision model |
| `maxTokens` | `1536` | Output limit for the nested call |
| `resize` | `true` | Downscale before sending |
| `cache` | `true` | Reuse results for identical files + question + model |

## Build a single-file executable (pilot)

```bash
npm run build:binary              # → dist/pilot (~77 MB, bundles the Node runtime)
npm run build:binary -- --install # also install to ~/.local/bin/pilot
```

`dist/pilot` is a single executable (Node SEA) with `server.mjs`, `public/`, and `node_modules` embedded. On first run it extracts the runtime to `~/.cache/pilot/<build id>/` (override with `PILOT_CACHE_DIR`) and reuses it afterward. Old versions unused for more than 30 days are cleaned up automatically.

Copy it anywhere and start it from any directory:

```bash
cd ~/some/project
pilot                 # listens on 3141 and opens the browser, starting in the current directory
pilot -p 8080 --open
pilot -p 8080 --no-open
```

If the port is already taken by another `pilot`/pi web instance, `pilot` does not start a second copy: it detects the running server and opens it in the browser instead. A different program on that port is still reported as an error.

> `--install` writes to `~/.local/bin`. If that directory is not in your `PATH`, add this line to `~/.config/fish/config.fish` (or `~/.bashrc`):
> `contains $HOME/.local/bin $PATH; or set -gx PATH $HOME/.local/bin $PATH`
> Rebuilding automatically expires the old cache directory, so no manual cleanup is needed.

## How it works

```
Browser ── HTTP/SSE ──> server.mjs ── pi SDK ──> models / tools / session files
```

- `server.mjs` uses the SDK's `createAgentSession()` to create an `AgentSession` for every open session and subscribes to `AgentSessionEvent`.
- The browser receives events over SSE via `GET /api/sessions/:key/events`; `POST /api/sessions/:key/prompt` sends messages, while `/abort`, `/compact`, `/model`, and `/thinking` control the run.
- Workspaces are kept in a small JSON registry (`~/.pi/pilot/workspaces.json`, override with `PILOT_WORKSPACES_FILE`). `GET/POST /api/workspaces` lists, registers, and manages them; `POST /api/workspaces/pick` opens the native folder chooser and registers the selected directory. Every workspace is listed with its own `SessionManager.list(workspacePath)` result, and `POST /api/sessions` accepts a `workspaceId` so a new `AgentSession` starts in that directory.
- Cloning uses `SessionManager.createBranchedSession()` to create a new file and then rebuilds the `AgentSession`; the session tree is rendered from `SessionManager.getTree()`, and navigation uses `AgentSession.navigateTree()` (moving the leaf within the same file).
- Sessions are loaded on demand and released from memory after 10 minutes without a client (the file stays on disk and can be reopened from the sidebar).
- The frontend is build-free native ES modules: `marked` renders Markdown, `DOMPurify` sanitizes HTML, `highlight.js` (in `public/vendor/`) provides syntax highlighting, and `express` serves the two ESM files from `node_modules`.
- The chat area's look and feel follows pi-RPC: avatar + message body, user bubbles, reasoning cards, tool cards with icons/status/collapse, and code blocks with a language bar and copy button.

Main files:

```
server.mjs          HTTP API, SSE, session lifecycle
public/index.html   page structure
public/app.js       frontend logic: SSE, rendering, input
public/style.css    styles
```

## Security

- By default it listens on all interfaces (`0.0.0.0`) and has no authentication. Anyone who can reach the port can make the agent read/write files and run commands on your machine. To restrict it to this machine, start it with `--host 127.0.0.1`, and avoid exposing it on an untrusted network.
- Page content is sanitized with DOMPurify and protected by a CSP to prevent script injection from model output.
- Do not open the same session file for writing in both the Pi CLI and the web UI at the same time. The web UI creates new sessions by default and opens historical sessions on demand; wait for a CLI session to finish before continuing it in the web UI.

## Known limitations

- Each browser tab drives one open session at a time. Opening a session from another workspace switches the visible conversation, but the previous session stays open on the server until it has been idle for 10 minutes.
- Workspace rows are ordered by registration. Drag-to-reorder and session search are not implemented.
- Removing a workspace only removes it from the sidebar; its session files remain on disk but are no longer listed until the directory is added again.
- The add-workspace button uses a native OS folder chooser on the machine running the server, not in the browser. Linux hosts need `zenity` or `kdialog` installed; remote deployments cannot browse the viewer's local filesystem.
- Interactive extension UI (`ctx.ui.select/confirm/input`) has no web equivalent; extension commands that depend on dialogs may not work. Regular tools, skills, prompt templates, and most extensions still work.
- Image attachments depend on the model's vision capabilities.

## License

MIT
