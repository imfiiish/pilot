import { marked } from "/vendor/marked.esm.js";
import DOMPurify from "/vendor/purify.es.mjs";

// ---------------------------------------------------------------------------
// Elements & constants
// ---------------------------------------------------------------------------

const $ = (selector) => document.querySelector(selector);

const ui = {
	body: document.body,
	sidebar: $("#sidebar"),
	scrim: $("#scrim"),
	conn: $("#conn"),
	title: $("#session-title"),
	cwd: $("#cwd"),
	version: $("#version"),
	empty: $("#empty"),
	emptyCwd: $("#empty-cwd"),
	history: $("#history"),
	live: $("#live"),
	pending: $("#pending"),
	messages: $("#messages"),
	scrollBottom: $("#scroll-bottom"),
	banner: $("#banner"),
	bannerText: $("#banner-text"),
	model: $("#model-select"),
	thinking: $("#thinking-select"),
	compact: $("#btn-compact"),
	exportBtn: $("#btn-export"),
	cloneBtn: $("#btn-clone"),
	treeBtn: $("#btn-tree"),
	treeModal: $("#tree-modal"),
	treeList: $("#tree-list"),
	treeClose: $("#tree-close"),
	treeSummarize: $("#tree-summarize"),
	treeSub: $("#tree-sub"),
	treeNote: $("#tree-note"),
	treeFilter: $("#tree-filter"),
	treeCount: $("#tree-count"),
	rename: $("#rename"),
	newChat: $("#new-chat"),
	refreshSessions: $("#refresh-sessions"),
	addWorkspace: $("#add-workspace"),
	workspaceList: $("#workspace-list"),
	input: $("#input"),
	send: $("#send"),
	stop: $("#stop"),
	attach: $("#attach"),
	fileInput: $("#file-input"),
	attachments: $("#attachments"),
	queueMode: $("#queue-mode"),
	hint: $("#hint"),
	stats: $("#stats"),
	toast: $("#toast"),
};

marked.setOptions({ gfm: true, breaks: true });
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
	if (node.tagName === "A") {
		const href = node.getAttribute("href") ?? "";
		if (/^(https?:|mailto:)/i.test(href)) {
			node.setAttribute("target", "_blank");
			node.setAttribute("rel", "noopener noreferrer");
		}
	}
});

const THINKING_LABELS = {
	off: "no thinking",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};
const IMAGE_RE = /^image\/(png|jpeg|webp|gif|bmp)$/;
const DONE = Symbol("done");
const mdHtmlCache = new Map();
const highlightCache = new Map();

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const state = {
	key: null,
	cwd: "",
	models: [],
	workspaces: [],
	sessions: [],
	activeWorkspaceId: null,
	collapsedWorkspaces: loadCollapsedWorkspaces(),
	snapshot: null,
	messages: [],
	streaming: null,
	liveTools: new Map(),
	toolCards: new Map(),
	toolExpanded: new Map(),
	liveFrame: null,
	historyNodes: new WeakMap(),
	historyRendered: false,
	pendingSig: "",
	treeData: null,
	cloning: false,
	navigating: false,
	busy: false,
	pending: { steering: [], followUp: [] },
	banner: null,
	attachments: [],
	es: null,
	recoverTimer: null,
	connected: false,
	autoScroll: true,
	renderTimer: null,
	wantFullRender: false,
	refreshTimer: null,
	sessionRefreshTimer: null,
	sending: false,
	toolTimers: new Map(),
};

const COLLAPSED_WORKSPACES_KEY = "piweb.collapsedWorkspaces";

function loadCollapsedWorkspaces() {
	try {
		const saved = JSON.parse(localStorage.getItem(COLLAPSED_WORKSPACES_KEY) ?? "[]");
		return new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : []);
	} catch {
		return new Set();
	}
}

function saveCollapsedWorkspaces() {
	try {
		localStorage.setItem(COLLAPSED_WORKSPACES_KEY, JSON.stringify([...state.collapsedWorkspaces]));
	} catch {
		// Private browsing or a full quota: collapsing still works for this page.
	}
}

function workspaceById(id) {
	return state.workspaces.find((workspace) => workspace.id === id) ?? null;
}

function setWorkspaceCollapsed(id, collapsed) {
	if (collapsed) state.collapsedWorkspaces.add(id);
	else state.collapsedWorkspaces.delete(id);
	saveCollapsedWorkspaces();
}

function expandWorkspace(id) {
	if (id && state.collapsedWorkspaces.delete(id)) saveCollapsedWorkspaces();
}

/** Adopt a workspace tree from the server and rebuild the flat session lookup. */
function applyWorkspaces(list) {
	state.workspaces = Array.isArray(list) ? list : [];
	state.sessions = state.workspaces.flatMap((workspace) =>
		workspace.sessions.map((session) => ({ ...session, workspaceId: workspace.id })),
	);
	const snapshotWorkspace = state.snapshot?.workspaceId;
	if (snapshotWorkspace && workspaceById(snapshotWorkspace)) state.activeWorkspaceId = snapshotWorkspace;
	else if (!state.activeWorkspaceId || !workspaceById(state.activeWorkspaceId)) {
		state.activeWorkspaceId = state.workspaces[0]?.id ?? null;
	}
	renderWorkspaces();
}

function currentWorkspaceId() {
	return state.snapshot?.workspaceId ?? state.activeWorkspaceId ?? state.workspaces[0]?.id ?? null;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function el(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined && text !== null) node.textContent = text;
	return node;
}

function escapeHtml(value) {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function imagesOf(content) {
	if (!Array.isArray(content)) return [];
	return content.filter((block) => block?.type === "image");
}

function sameMessage(a, b) {
	if (!a || !b || a.role !== b.role || a.timestamp !== b.timestamp) return false;
	if (a.role === "toolResult" && a.toolCallId !== b.toolCallId) return false;
	return true;
}

function samePayload(a, b) {
	try {
		return JSON.stringify(a) === JSON.stringify(b);
	} catch {
		return false;
	}
}

// Reuse unchanged message objects when a snapshot arrives so cached DOM nodes and
// their state (open tool cards, scroll position) survive refreshes.
function reuseMessages(previous, incoming) {
	const pool = new Map();
	for (const message of previous) {
		const key = `${message.role}:${message.timestamp ?? ""}:${message.toolCallId ?? ""}`;
		const list = pool.get(key);
		if (list) list.push(message);
		else pool.set(key, [message]);
	}
	return incoming.map((message) => {
		const list = pool.get(`${message.role}:${message.timestamp ?? ""}:${message.toolCallId ?? ""}`);
		if (!list) return message;
		const index = list.findIndex((candidate) => samePayload(candidate, message));
		if (index < 0) return message;
		return list.splice(index, 1)[0];
	});
}

function cloneMessage(message) {
	if (typeof structuredClone === "function") {
		try {
			return structuredClone(message);
		} catch {
			/* fall through */
		}
	}
	try {
		return JSON.parse(JSON.stringify(message));
	} catch {
		return message;
	}
}

function pendingAssistant() {
	for (let index = state.messages.length - 1; index >= 0; index--) {
		const message = state.messages[index];
		if (message?.role === "assistant" && message.stopReason === "pending") return message;
	}
	return null;
}

function assistantNeedsLive(message) {
	if (!message || message.role !== "assistant") return false;
	if (message.stopReason === "pending") return true;
	const calls = (message.content ?? []).filter((block) => block?.type === "toolCall" && block.id);
	if (calls.length === 0) return false;
	const results = new Set(
		state.messages.filter((entry) => entry.role === "toolResult" && entry.toolCallId).map((entry) => entry.toolCallId),
	);
	return calls.some((call) => !results.has(call.id));
}

function ensureStreamingMessage(timestamp) {
	if (state.streaming) return state.streaming;
	const pending = pendingAssistant();
	if (pending && (!timestamp || pending.timestamp === timestamp)) {
		state.streaming = cloneMessage(pending);
		return state.streaming;
	}
	state.streaming = {
		role: "assistant",
		content: [],
		timestamp: timestamp || Date.now(),
		model: state.snapshot?.model?.id || "",
		usage: null,
		stopReason: "pending",
	};
	return state.streaming;
}

function commitStreaming() {
	const message = state.streaming;
	if (!message) return;
	upsertMessage(message);
	state.streaming = null;
}

function blockAt(message, index, type) {
	if (!Array.isArray(message.content)) message.content = [];
	let block = message.content[index];
	if (!block || block.type !== type) {
		if (type === "text") block = { type: "text", text: "" };
		else if (type === "thinking") block = { type: "thinking", thinking: "" };
		else if (type === "toolCall") {
			block = { type: "toolCall", id: `tool-${index}`, name: "tool", arguments: {} };
		} else {
			block = { type };
		}
		message.content[index] = block;
	}
	return block;
}

function applyAssistantDelta(event) {
	const update = event.assistantMessageEvent;
	if (!update) return;
	if (state.streaming && event.messageTimestamp && state.streaming.timestamp !== event.messageTimestamp) {
		commitStreaming();
	}
	const message = ensureStreamingMessage(event.messageTimestamp);
	const index = Number.isInteger(update.contentIndex) ? update.contentIndex : (Array.isArray(message.content) ? message.content.length : 0);

	switch (update.type) {
		case "text_start": {
			blockAt(message, index, "text");
			break;
		}
		case "text_delta": {
			const block = blockAt(message, index, "text");
			block.text = (block.text || "") + (update.delta || "");
			break;
		}
		case "text_end": {
			const block = blockAt(message, index, "text");
			if (typeof update.content === "string") block.text = update.content;
			block[DONE] = true;
			break;
		}
		case "thinking_start": {
			blockAt(message, index, "thinking");
			break;
		}
		case "thinking_delta": {
			const block = blockAt(message, index, "thinking");
			block.thinking = (block.thinking || "") + (update.delta || "");
			break;
		}
		case "thinking_end": {
			const block = blockAt(message, index, "thinking");
			if (typeof update.content === "string") block.thinking = update.content;
			block[DONE] = true;
			break;
		}
		case "toolcall_start": {
			const block = blockAt(message, index, "toolCall");
			if (update.id) block.id = update.id;
			if (update.toolName) block.name = update.toolName;
			if (update.arguments && typeof update.arguments === "object") block.arguments = update.arguments;
			block.rawArgs = block.rawArgs || "";
			break;
		}
		case "toolcall_delta": {
			const block = blockAt(message, index, "toolCall");
			if (update.id) block.id = update.id;
			if (update.toolName) block.name = update.toolName;
			block.rawArgs = (block.rawArgs || "") + (update.delta || "");
			break;
		}
		case "toolcall_end": {
			if (update.toolCall && typeof update.toolCall === "object") {
				message.content[index] = { ...update.toolCall, [DONE]: true };
			} else {
				const block = blockAt(message, index, "toolCall");
				block[DONE] = true;
			}
			break;
		}
		default:
			break;
	}
}

function formatDuration(ms) {
	if (typeof ms !== "number") return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function formatTime(timestamp) {
	if (!timestamp) return "";
	const date = new Date(timestamp);
	return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatCount(value) {
	const number = Number(value) || 0;
	if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1)}m`;
	if (number >= 1_000) return `${(number / 1_000).toFixed(1)}k`;
	return String(number);
}

function timeAgo(iso) {
	if (!iso) return "";
	const date = new Date(iso);
	const seconds = Math.round((Date.now() - date.getTime()) / 1000);
	if (seconds < 60) return "just now";
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
	if (seconds < 604_800) return `${Math.floor(seconds / 86_400)}d ago`;
	return date.toLocaleDateString();
}

function toast(message, timeout = 5000) {
	ui.toast.textContent = message;
	ui.toast.classList.remove("hidden");
	clearTimeout(toast._timer);
	toast._timer = setTimeout(() => ui.toast.classList.add("hidden"), timeout);
}

async function api(path, options = {}) {
	const response = await fetch(path, {
		method: options.method ?? "GET",
		headers: options.body ? { "Content-Type": "application/json" } : undefined,
		body: options.body ? JSON.stringify(options.body) : undefined,
	});
	if (response.status === 204) return null;
	let payload;
	try {
		payload = await response.json();
	} catch {
		payload = null;
	}
	if (!response.ok) throw new Error(payload?.error ?? `Request failed (${response.status})`);
	return payload;
}

// ---------------------------------------------------------------------------
// Icons & markdown
// ---------------------------------------------------------------------------

const icon = (name, cls = "") => `<svg class="icon${cls ? ` ${cls}` : ""}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

const LANG_BY_EXT = {
	ts: "typescript",
	tsx: "typescript",
	mts: "typescript",
	cts: "typescript",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	py: "python",
	rb: "ruby",
	rs: "rust",
	go: "go",
	java: "java",
	c: "c",
	h: "c",
	cpp: "cpp",
	hpp: "cpp",
	cc: "cpp",
	cs: "csharp",
	php: "php",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	fish: "bash",
	sql: "sql",
	html: "html",
	htm: "html",
	css: "css",
	scss: "scss",
	less: "less",
	json: "json",
	yaml: "yaml",
	yml: "yaml",
	xml: "xml",
	toml: "ini",
	ini: "ini",
	md: "markdown",
	mdx: "markdown",
	swift: "swift",
	kt: "kotlin",
	kts: "kotlin",
};

function languageOfPath(filePath) {
	const ext = String(filePath ?? "").split(".").pop()?.toLowerCase();
	return LANG_BY_EXT[ext] ?? "";
}

function highlightCode(code, lang, auto = false) {
	const value = String(code ?? "");
	const key = `${lang || ""}|${auto ? 1 : 0}|${value}`;
	if (value.length <= 60_000) {
		const cached = highlightCache.get(key);
		if (cached !== undefined) return cached;
	}
	let html = escapeHtml(value);
	try {
		if (lang && window.hljs?.getLanguage(lang)) html = window.hljs.highlight(value, { language: lang }).value;
		else if (auto && window.hljs && value.length < 30_000) html = window.hljs.highlightAuto(value).value;
	} catch {
		/* fall through to plain text */
	}
	if (value.length <= 60_000) {
		if (highlightCache.size >= 200) highlightCache.delete(highlightCache.keys().next().value);
		highlightCache.set(key, html);
	}
	return html;
}

function sanitizeHref(value) {
	const href = String(value ?? "").trim().replace(/[\x00-\x1f\x7f]/g, "");
	if (!href) return href;
	const scheme = href.match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
	if (scheme && !/^(https?|mailto|tel|ftp)$/i.test(scheme[1])) return null;
	return href;
}

const cjkFriendly = window.markedCjkFriendly ? window.markedCjkFriendly() : null;

marked.use({
	...(cjkFriendly ? { tokenizer: { emStrong: cjkFriendly.tokenizer.emStrong } } : {}),
	renderer: {
		link(token) {
			const href = sanitizeHref(token.href);
			if (href === null) return this.parser.parseInline(token.tokens);
			let out = `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"`;
			if (token.title) out += ` title="${escapeHtml(token.title)}"`;
			out += `>${this.parser.parseInline(token.tokens)}</a>`;
			return out;
		},
		image(token) {
			const href = sanitizeHref(token.href);
			if (href === null) return escapeHtml(token.text ?? "");
			let out = `<img src="${escapeHtml(href)}" alt="${escapeHtml(token.text ?? "")}" loading="lazy"`;
			if (token.title) out += ` title="${escapeHtml(token.title)}"`;
			out += ">";
			return out;
		},
		code(token) {
			const code = token.text ?? "";
			const lang = String(token.lang ?? "").trim().split(/\s+/)[0].toLowerCase();
			return (
				`<div class="codeblock"><div class="codeblock-head">` +
				`<span class="codeblock-lang">${escapeHtml(lang || "text")}</span>` +
				`<button type="button" class="copybtn" data-copy-code>Copy</button></div>` +
				`<pre><code class="hljs">${highlightCode(code, lang, true)}</code></pre></div>`
			);
		},
		codespan(token) {
			return `<code>${escapeHtml(token.text ?? "")}</code>`;
		},
	},
});

function markdownHtml(text) {
	const key = String(text ?? "");
	const cached = mdHtmlCache.get(key);
	if (cached !== undefined) return cached;
	let html;
	try {
		html = marked.parse(key);
	} catch {
		html = `<pre>${escapeHtml(key)}</pre>`;
	}
	html = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
	if (mdHtmlCache.size >= 320) mdHtmlCache.delete(mdHtmlCache.keys().next().value);
	mdHtmlCache.set(key, html);
	return html;
}

function markdownBlock(text, extra = "") {
	const div = el("div", extra ? `markdown ${extra}` : "markdown");
	div.innerHTML = markdownHtml(text);
	return div;
}

function ensureThinkingShell(details) {
	if (details.__body) return;
	details.innerHTML =
		`<summary>${icon("brain")}<span class="think-label">Thinking</span>` +
		`<span class="spinner" hidden></span><span class="think-meta"></span></summary>` +
		`<div class="thinking-body markdown"></div>`;
	details.__body = details.querySelector(".thinking-body");
	details.__meta = details.querySelector(".think-meta");
	details.__spinner = details.querySelector(".spinner");
}

function updateThinkingNode(details, part, streaming = false) {
	ensureThinkingShell(details);
	const text = part.thinking ?? "";
	const redacted = Boolean(part.redacted);
	const done = !streaming || Boolean(part[DONE]);
	const key = `${redacted ? 1 : 0}:${done ? 1 : 0}:${text}`;
	if (details.__key === key) return;
	details.__key = key;

	if (details.__meta) {
		details.__meta.textContent = redacted ? "redacted" : `${text.length} chars`;
	}
	if (details.__spinner) details.__spinner.hidden = !streaming || done || redacted;

	const body = details.__body;
	if (!body) return;
	if (redacted) {
		body.textContent = "Thinking content is redacted.";
		details.__renderedText = null;
	} else if (!done) {
		// Streaming thinking is plain text: no markdown parser, no sanitizer, no
		// reflow of the whole block on every token.
		body.textContent = text;
		details.__renderedText = null;
	} else if (details.__renderedText !== text) {
		body.innerHTML = markdownHtml(text);
		details.__renderedText = text;
	}
}

// ---------------------------------------------------------------------------
// Tool rendering
// ---------------------------------------------------------------------------

function resultText(message) {
	if (!message) return "";
	const parts = (message.content ?? []).filter((block) => block?.type === "text").map((block) => block.text);
	return parts.join("\n");
}

function resultImages(message) {
	return (message?.content ?? []).filter((block) => block?.type === "image");
}

function partialResultText(result) {
	if (!result) return "";
	if (typeof result === "string") return result;
	if (Array.isArray(result?.content)) return textOf(result.content);
	if (typeof result.text === "string") return result.text;
	if (typeof result.output === "string") return result.output;
	return "";
}

function filePathOf(args) {
	if (!args || typeof args !== "object") return "";
	return args.file_path || args.path || args.filePath || "";
}

function safeJson(value) {
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function toolSummary(name, args = {}) {
	const first = (...keys) => keys.map((key) => args?.[key]).find((value) => typeof value === "string" && value);
	switch (name) {
		case "bash":
		case "powershell":
			return first("command") ?? "";
		case "read": {
			const filePath = filePathOf(args);
			const offset = Number(args.offset) || 0;
			const limit = Number(args.limit) || 0;
			if (!offset && !limit) return filePath;
			const start = offset || 1;
			return `${filePath}  ·  ${start}${limit ? `–${start + limit - 1}` : ""}`;
		}
		case "write":
		case "edit":
			return filePathOf(args);
		case "grep":
		case "find":
			return [args.pattern, args.path].filter(Boolean).join("  in  ");
		case "ls":
			return first("path") ?? "";
		case "inspect_image": {
			const paths = Array.isArray(args.paths) ? args.paths : [];
			const count = paths.length === 1 ? "1 image" : `${paths.length} images`;
			const question = first("question") ?? "";
			return [count, question].filter(Boolean).join("  ·  ");
		}
		default: {
			if (!args || Object.keys(args).length === 0) return "";
			const json = safeJson(args);
			return json.length > 110 ? `${json.slice(0, 110)}…` : json;
		}
	}
}

function toolIconName(name) {
	switch (name) {
		case "bash":
		case "powershell":
			return "terminal";
		case "read":
			return "file";
		case "write":
		case "edit":
			return "pencil";
		case "grep":
		case "find":
			return "search";
		case "ls":
			return "folder";
		case "inspect_image":
			return "image";
		default:
			return "wrench";
	}
}

function toolStatusHtml({ running, preparing, hasResult, isError, durationMs, output }) {
	if (running) return `<span class="spinner"></span><span>running</span>`;
	if (preparing) return `<span class="spinner"></span><span>preparing</span>`;
	const lines = output ? String(output).replace(/\n$/, "").split("\n").length : 0;
	const lineInfo = lines ? `<span>${lines} lines</span>` : "";
	const dur = durationMs ? `<span>${formatDuration(durationMs)}</span>` : "";
	if (hasResult) {
		return isError
			? `${icon("x")}<span>failed</span>${lineInfo}${dur}`
			: `${icon("check")}<span>done</span>${lineInfo}${dur}`;
	}
	return `${icon("clock")}<span>waiting</span>`;
}

function outputBlock(text, lang, maxLines = 14) {
	if (!text) return "";
	let raw = String(text).replace(/\t/g, "    ");
	const MAX = 200_000;
	let clipped = false;
	if (raw.length > MAX) {
		raw = raw.slice(0, MAX);
		clipped = true;
	}
	const lines = raw.split("\n");
	const truncated = lines.length > maxLines;
	const preview = truncated ? lines.slice(0, maxLines).join("\n") : raw;
	let html = `<div class="tool-output${truncated ? " expandable" : ""}">`;
	html += `<pre><code class="hljs">${highlightCode(preview, lang, !lang)}</code></pre>`;
	if (truncated) {
		if (raw.length <= 60_000) {
			html +=
				`<button class="linkbtn" type="button" data-expand-output>Show all ${lines.length} lines</button>` +
				`<div class="tool-output-full" hidden><pre><code class="hljs">${highlightCode(raw, lang, !lang)}</code></pre></div>`;
		} else {
			html += `<div class="tool-args">${lines.length} lines — showing the first ${maxLines}.</div>`;
		}
	}
	if (clipped) html += `<div class="tool-args">Output clipped to ${MAX} characters.</div>`;
	return `${html}</div>`;
}

function diffBlock(diff) {
	const lines = String(diff).replace(/\t/g, "    ").split("\n");
	const limited = lines.slice(0, 800);
	const body = limited
		.map((line) => {
			let cls = "diff-ctx";
			if (line.startsWith("+") && !line.startsWith("+++")) cls = "diff-add";
			else if (line.startsWith("-") && !line.startsWith("---")) cls = "diff-del";
			return `<div class="diff-line ${cls}">${escapeHtml(line)}</div>`;
		})
		.join("");
	const extra =
		lines.length > limited.length ? `<div class="tool-args">… ${lines.length - limited.length} more lines</div>` : "";
	return `<div class="tool-diff">${body}${extra}</div>`;
}

function imagesBlock(images) {
	return (
		`<div class="tool-images">` +
		images
			.map(
				(image) =>
					`<img class="tool-image" src="data:${escapeHtml(image.mimeType || "image/png")};base64,${escapeHtml(
						image.data || "",
					)}" alt="Tool image" loading="lazy">`,
			)
			.join("") +
		`</div>`
	);
}

function argsBlock(args) {
	return `<div class="tool-args">${escapeHtml(JSON.stringify(args ?? {}, null, 2))}</div>`;
}

function toolBodyHtml({ name, args, result, partial, running, isError, rawArgs = "" }) {
	const output = resultText(result) || partial || "";
	let html = "";

	if (rawArgs && !result && !running) {
		return (
			`<div class="tool-args">Generating arguments…</div>` +
			`<pre class="tool-raw">${escapeHtml(rawArgs)}</pre>`
		);
	}

	switch (name) {
		case "bash":
		case "powershell": {
			html += `<div class="tool-command-line"><span class="prompt-char">$</span> ${escapeHtml(args.command ?? "")}</div>`;
			if (output) html += outputBlock(output, "bash", 16);
			else if (running) html += `<div class="tool-args">Running…</div>`;
			break;
		}
		case "read": {
			const filePath = filePathOf(args);
			const lang = languageOfPath(filePath);
			if (output) html += outputBlock(output, lang, 18);
			else if (running) html += `<div class="tool-args">Reading…</div>`;
			else html += argsBlock(args);
			break;
		}
		case "write": {
			const filePath = filePathOf(args);
			const content = typeof args.content === "string" ? args.content : "";
			if (content) html += outputBlock(content, languageOfPath(filePath), 14);
			else html += argsBlock(args);
			if (output) html += outputBlock(output, "", 8);
			break;
		}
		case "edit": {
			const diff = result?.details?.diff;
			const synth = [];
			if (Array.isArray(args.edits) && args.edits.length > 0) {
				for (const edit of args.edits) {
					if (typeof edit?.oldText === "string") for (const line of edit.oldText.split("\n")) synth.push(`-${line}`);
					if (typeof edit?.newText === "string") for (const line of edit.newText.split("\n")) synth.push(`+${line}`);
				}
			} else {
				if (typeof args.oldText === "string") for (const line of args.oldText.split("\n")) synth.push(`-${line}`);
				if (typeof args.newText === "string") for (const line of args.newText.split("\n")) synth.push(`+${line}`);
			}
			if (typeof diff === "string" && diff) html += diffBlock(diff);
			else if (synth.length > 0) html += diffBlock(synth.join("\n"));
			if (output && !diff) html += outputBlock(output, "", 8);
			if (!diff && !output && running) html += `<div class="tool-args">Applying changes…</div>`;
			if (!diff && !output && !running && synth.length === 0) html += argsBlock(args);
			break;
		}
		case "grep":
		case "find":
		case "ls": {
			if (output) html += outputBlock(output, "", 16);
			else if (running) html += `<div class="tool-args">Searching…</div>`;
			else html += argsBlock(args);
			break;
		}
		default: {
			if (output) html += outputBlock(output, "", 14);
			if (running && !output) html += `<div class="tool-args">Running…</div>`;
			if (!output || running) html += argsBlock(args);
			break;
		}
	}

	const images = resultImages(result);
	if (images.length > 0) html += imagesBlock(images);
	if (result?.nestedCalls?.calls?.length) {
		const nested = result.nestedCalls;
		html +=
			`<div class="tool-nested"><div>Nested calls ${nested.calls.length}${nested.complete ? "" : " (incomplete)"}</div>` +
			nested.calls
				.map(
					(call) =>
						`<div class="nested-call"><span>${escapeHtml(call.name)}</span>` +
						`<span>${escapeHtml(call.durationMs !== undefined ? formatDuration(call.durationMs) : "")}</span></div>`,
				)
				.join("") +
			`</div>`;
	}
	if (isError && !output.trim()) html += `<div class="tool-args">The tool returned an error.</div>`;
	return html || `<div class="tool-args">No output</div>`;
}

function toolCard(call, result, live) {
	const details = el("details", "tool");
	updateToolCard(details, call, result, live, { initial: true });
	// Remember manual expand/collapse so later status updates don't override it.
	// The native <details> toggle runs after this click handler, so invert.
	details.addEventListener("click", (event) => {
		const head = event.target.closest(".tool-head");
		if (!head || head.parentElement !== details) return;
		const id = details.dataset.toolcallid;
		if (id) state.toolExpanded.set(id, !details.open);
	});
	return details;
}

function argsSignature(args) {
	if (!args || typeof args !== "object") return "";
	const parts = [];
	for (const key of Object.keys(args).sort()) {
		const value = args[key];
		if (typeof value === "string") parts.push(`${key}:${value.length}`);
		else if (Array.isArray(value)) parts.push(`${key}:[${value.length}]`);
		else parts.push(`${key}:${typeof value}`);
	}
	return parts.join(",");
}

// Patches an existing card in place so streaming tool output does not flicker or
// collapse the card the user opened.
function updateToolCard(details, call, result, live, { initial = false } = {}) {
	const name = call?.name ?? live?.toolName ?? "tool";
	const args = (call?.arguments && typeof call.arguments === "object" ? call.arguments : live?.args) ?? {};
	const effectiveResult = result ?? live?.result ?? null;
	const running = live?.status === "running";
	const isError = Boolean(effectiveResult?.isError) || live?.status === "error";
	const status = running ? "running" : isError ? "error" : effectiveResult ? "success" : "pending";
	const durationMs = live?.durationMs ?? effectiveResult?.durationMs;
	const partial = live?.output ?? "";
	const output = resultText(effectiveResult) || partial;
	const rawArgs = call?.rawArgs ?? live?.rawArgs ?? "";
	const summary = toolSummary(name, args);
	const sig = [
		status,
		name,
		summary,
		argsSignature(args),
		rawArgs.length,
		rawArgs.slice(-48),
		durationMs ?? "",
		output.length,
		output.slice(-48),
		effectiveResult?.details?.diff ? effectiveResult.details.diff.length : "",
		effectiveResult ? effectiveResult.timestamp ?? 1 : 0,
	].join("|");
	if (!initial && details.__sig === sig) return;

	details.__sig = sig;
	details.className = `tool ${status}`;
	details.dataset.status = status;
	const toolCallId = call?.id ?? effectiveResult?.toolCallId ?? live?.toolCallId;
	if (toolCallId) {
		details.dataset.toolcallid = toolCallId;
		state.toolCards.set(toolCallId, details);
	}
	// Match pi-RPC: open while running/pending or on error, then collapse to the
	// header once the tool finishes unless the user toggled it manually.
	let expanded = running || status === "error" || status === "pending";
	if (toolCallId && state.toolExpanded.has(toolCallId)) expanded = state.toolExpanded.get(toolCallId);
	if (details.open !== expanded) details.open = expanded;

	let head = details.querySelector(":scope > .tool-head");
	if (!head) {
		head = el("summary", "tool-head");
		details.prepend(head);
	}
	head.innerHTML =
		icon(toolIconName(name)) +
		`<span class="tool-name">${escapeHtml(name)}</span>` +
		`<span class="tool-summary" title="${escapeHtml(summary)}">${escapeHtml(summary)}</span>` +
		`<span class="tool-status">${toolStatusHtml({
			running,
			preparing: status === "pending" && Boolean(rawArgs),
			hasResult: Boolean(effectiveResult),
			isError,
			durationMs,
			output,
		})}</span>` +
		icon("chevron", "tool-chevron");

	let body = details.querySelector(":scope > .tool-body");
	if (!body) {
		body = el("div", "tool-body");
		details.appendChild(body);
	}
	body.innerHTML = toolBodyHtml({
		name,
		args,
		result: effectiveResult,
		partial,
		running,
		isError,
		rawArgs,
	});
}

function findToolCall(toolCallId) {
	const messages = state.streaming ? [state.streaming, ...state.messages] : state.messages;
	for (const message of messages) {
		if (message?.role !== "assistant") continue;
		for (const block of message.content ?? []) {
			if (block?.type === "toolCall" && block.id === toolCallId) return block;
		}
	}
	return null;
}

function refreshToolCard(toolCallId) {
	const card = state.toolCards.get(toolCallId);
	if (!card || !card.isConnected) {
		if (card) state.toolCards.delete(toolCallId);
		return false;
	}
	updateToolCard(card, findToolCall(toolCallId), collectToolResults(state.messages).get(toolCallId), state.liveTools.get(toolCallId));
	return true;
}

function bashExecutionCard(message) {
	const wrap = el("div", "msg assistant");
	const avatar = el("div", "avatar", "π");
	const body = el("div", "msg-body");
	const exit =
		message.exitCode === undefined || message.exitCode === null ? "" : ` · exit ${message.exitCode}`;
	const meta = [
		message.cancelled ? "cancelled" : "",
		message.truncated ? "output truncated" : "",
		exit,
		message.timestamp ? formatTime(message.timestamp) : "",
	]
		.filter(Boolean)
		.join(" · ");
	const card = el("div", "bash-exec");
	card.innerHTML =
		`<div class="bash-exec-head">${icon("terminal")}<span>$ ${escapeHtml(message.command ?? "")}</span></div>` +
		`<div class="bash-exec-body">${escapeHtml(message.output ?? "")}</div>` +
		`<div class="bash-exec-meta">${escapeHtml(meta)}</div>`;
	body.appendChild(card);
	wrap.append(avatar, body);
	return wrap;
}

function toolResultMessage(message) {
	const wrap = el("div", "msg assistant");
	const avatar = el("div", "avatar", "π");
	const body = el("div", "msg-body");
	const head = el("div", "msg-head");
	head.innerHTML =
		`<span class="msg-role">Tool result</span>` +
		`<span class="msg-model">${escapeHtml(message.toolName || "tool")}</span>` +
		(message.timestamp ? `<span class="msg-time">${formatTime(message.timestamp)}</span>` : "");
	const card = toolCard(
		{ name: message.toolName, arguments: {}, id: message.toolCallId },
		message,
		state.liveTools.get(message.toolCallId),
	);
	card.open = true;
	body.append(head, card);
	wrap.append(avatar, body);
	return wrap;
}

// ---------------------------------------------------------------------------
// Message rendering
// ---------------------------------------------------------------------------

function copyButtonHtml() {
	return `<div class="msg-tools"><button class="icon-btn" type="button" data-copy-message title="Copy message">${icon("copy")}</button></div>`;
}

function userMessage(message) {
	const wrap = el("div", `msg user${message.optimistic ? " optimistic" : ""}`);
	const avatar = el("div", "avatar", "You");
	const body = el("div", "msg-body");
	const head = el("div", "msg-head");
	head.innerHTML =
		`<span class="msg-role">You</span>` +
		(message.timestamp ? `<span class="msg-time">${formatTime(message.timestamp)}</span>` : "") +
		copyButtonHtml();
	body.appendChild(head);

	const text = textOf(message.content);
	if (text) body.appendChild(markdownBlock(text, "user-bubble"));

	const images = imagesOf(message.content);
	if (images.length > 0) {
		const row = el("div", "user-images");
		for (const image of images) {
			const img = el("img", "user-image");
			img.src = `data:${image.mimeType};base64,${image.data}`;
			img.alt = "Attached image";
			img.loading = "lazy";
			row.appendChild(img);
		}
		body.appendChild(row);
	}
	if (!text && images.length === 0) body.appendChild(el("div", "tool-args", "(empty message)"));

	wrap.append(avatar, body);
	return wrap;
}

function assistantShell() {
	const wrap = el("div", "msg assistant");
	const avatar = el("div", "avatar", "π");
	const body = el("div", "msg-body");
	const head = el("div", "msg-head");
	const content = el("div", "msg-content");
	body.append(head, content);
	wrap.append(avatar, body);
	return { node: wrap, head, content, headSig: "", blocks: [], typing: null, errorNode: null, noticeNode: null };
}

function updateAssistantHead(frame, message) {
	const modelName = message.responseModel || message.model || "";
	const sig = `${modelName}|${message.timestamp ?? ""}`;
	if (frame.headSig === sig) return;
	frame.headSig = sig;
	frame.head.innerHTML =
		`<span class="msg-role">pi</span>` +
		(modelName ? `<span class="msg-model">${escapeHtml(modelName)}</span>` : "") +
		(message.timestamp ? `<span class="msg-time">${formatTime(message.timestamp)}</span>` : "") +
		copyButtonHtml();
}

function shouldShowBlock(block, streaming) {
	if (!block) return false;
	if (block.type === "text") return streaming || Boolean(block.text);
	if (block.type === "thinking") return streaming || Boolean(block.thinking || block.redacted);
	if (block.type === "toolCall") return true;
	if (block.type === "image") return Boolean(block.data);
	return false;
}

function createBlockNode(block, streaming) {
	if (block.type === "text") return markdownBlock("", "assistant-text");
	if (block.type === "thinking") {
		const details = el("details", "thinking");
		updateThinkingNode(details, block, streaming);
		return details;
	}
	if (block.type === "toolCall") return toolCard(block, undefined, undefined);
	if (block.type === "image") return el("div", "tool-images");
	return el("div");
}

function updateBlockNode(node, block, toolResults, streaming) {
	switch (block.type) {
		case "text": {
			const text = block.text ?? "";
			if (node.__text === text) return;
			node.__text = text;
			node.innerHTML = markdownHtml(text);
			return;
		}
		case "thinking":
			updateThinkingNode(node, block, streaming);
			return;
		case "toolCall":
			updateToolCard(node, block, toolResults.get(block.id), state.liveTools.get(block.id));
			return;
		case "image": {
			const key = `${block.mimeType ?? ""}:${block.data?.length ?? 0}`;
			if (node.__key === key) return;
			node.__key = key;
			node.innerHTML = imagesBlock([block]);
			return;
		}
		default:
			return;
	}
}

function reconcileBlockNodes(content, nodes) {
	let cursor = content.firstElementChild;
	for (const node of nodes) {
		if (node === cursor) {
			cursor = cursor.nextElementSibling;
			continue;
		}
		content.insertBefore(node, cursor);
	}
}

function syncAssistantContent(frame, message, toolResults, streaming) {
	const content = frame.content;
	const blocks = Array.isArray(message.content) ? message.content : [];
	const previous = frame.blocks;
	const next = new Array(blocks.length);

	for (let index = 0; index < blocks.length; index++) {
		const block = blocks[index];
		const existing = previous[index];
		if (!block || !shouldShowBlock(block, streaming)) {
			if (existing) existing.remove();
			continue;
		}
		let node = existing;
		if (!node || node.__blockType !== block.type) {
			if (node) node.remove();
			node = createBlockNode(block, streaming);
			node.__blockType = block.type;
		}
		updateBlockNode(node, block, toolResults, streaming);
		next[index] = node;
	}

	const keep = new Set(next.filter(Boolean));
	for (const node of previous) {
		if (node && !keep.has(node)) node.remove();
	}
	frame.blocks = next;
	reconcileBlockNodes(content, next.filter(Boolean));

	if (keep.size === 0 && streaming) {
		if (!frame.typing) {
			frame.typing = el("div", "typing");
			frame.typing.innerHTML = `<span class="spinner"></span><span>Waiting for pi…</span>`;
		}
		if (frame.typing.parentElement !== content) content.appendChild(frame.typing);
	} else if (frame.typing) {
		frame.typing.remove();
		frame.typing = null;
	}

	const errorText = message.errorMessage ?? "";
	if (errorText) {
		if (!frame.errorNode) frame.errorNode = el("div", "error-box");
		if (frame.errorNode.textContent !== errorText) frame.errorNode.textContent = errorText;
		if (frame.errorNode.parentElement !== content) content.appendChild(frame.errorNode);
	} else if (frame.errorNode) {
		frame.errorNode.remove();
		frame.errorNode = null;
	}

	const noticeText =
		message.stopReason === "aborted"
			? "Generation stopped."
			: message.stopReason === "length"
				? "Reached the output length limit."
				: "";
	if (noticeText) {
		if (!frame.noticeNode) frame.noticeNode = el("div", "notice");
		if (frame.noticeNode.textContent !== noticeText) frame.noticeNode.textContent = noticeText;
		if (frame.noticeNode.parentElement !== content) content.appendChild(frame.noticeNode);
	} else if (frame.noticeNode) {
		frame.noticeNode.remove();
		frame.noticeNode = null;
	}
}

function assistantMessage(message, toolResults, { streaming = false } = {}) {
	const frame = assistantShell();
	frame.node.classList.toggle("streaming", streaming);
	updateAssistantHead(frame, message);
	syncAssistantContent(frame, message, toolResults, streaming);
	return frame.node;
}

function customMessage(message) {
	const wrap = el("div", "msg assistant");
	const avatar = el("div", "avatar", "π");
	const body = el("div", "msg-body");
	const text = textOf(message.content);
	const notice = el("div", "notice");
	notice.innerHTML =
		`<div class="notice-head">${icon("message")}<span>${escapeHtml(message.customType || "custom message")}</span></div>` +
		`<div class="notice-body markdown">${markdownHtml(text)}</div>`;
	body.appendChild(notice);
	wrap.append(avatar, body);
	return wrap;
}

function summaryMessage(message, label) {
	const wrap = el("div", "msg assistant");
	const avatar = el("div", "avatar", "π");
	const body = el("div", "msg-body");
	const text = textOf(message.content) || message.summary || "";
	const details = el("details", "notice");
	const extra =
		label.toLowerCase().includes("compaction") && message.tokensBefore
			? ` · ${formatCount(message.tokensBefore)} tokens before`
			: "";
	details.innerHTML =
		`<summary class="notice-head">${icon("brain")}<span>${escapeHtml(label)}${escapeHtml(extra)}</span></summary>` +
		`<div class="notice-body markdown">${markdownHtml(text)}</div>`;
	body.appendChild(details);
	wrap.append(avatar, body);
	return wrap;
}

function systemMessage(message) {
	const wrap = el("div", "msg assistant");
	const avatar = el("div", "avatar", "π");
	const body = el("div", "msg-body");
	const text = textOf(message.content);
	body.appendChild(el("div", "system-msg", text || "(empty)"));
	wrap.append(avatar, body);
	return wrap;
}

function renderMessage(message, toolResults) {
	switch (message.role) {
		case "user":
			return userMessage(message);
		case "assistant":
			return assistantMessage(message, toolResults);
		case "toolResult":
			return toolResultMessage(message);
		case "bashExecution":
			return bashExecutionCard(message);
		case "custom":
			return customMessage(message);
		case "branchSummary":
			return summaryMessage(message, "Branch summary");
		case "compactionSummary":
			return summaryMessage(message, "Compaction summary");
		default:
			return systemMessage(message);
	}
}

function collectToolResults(messages) {
	const results = new Map();
	for (const message of messages) {
		if (message.role === "toolResult" && message.toolCallId) results.set(message.toolCallId, message);
	}
	return results;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function visibleMessages() {
	return state.messages.filter((message) => {
		if (state.streaming && sameMessage(message, state.streaming)) return false;
		if (message.role === "assistant" && message.stopReason === "pending") return false;
		return true;
	});
}

function reconcileHistoryNodes(nodes) {
	const desired = new Set(nodes);
	let child = ui.history.lastElementChild;
	while (child) {
		const previous = child.previousElementSibling;
		if (!desired.has(child)) child.remove();
		child = previous;
	}
	let cursor = ui.history.firstElementChild;
	for (const node of nodes) {
		if (node === cursor) {
			cursor = cursor.nextElementSibling;
			continue;
		}
		ui.history.insertBefore(node, cursor);
	}
}

function renderHistory() {
	const messages = visibleMessages();
	const toolResults = collectToolResults(messages);
	// Tool results are shown inside the matching tool card of their assistant message.
	const renderedCalls = new Set();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content ?? []) {
			if (block?.type === "toolCall" && block.id) renderedCalls.add(block.id);
		}
	}
	// The live assistant message is not in `messages`, but its tool results still
	// must stay hidden until the turn is committed to history.
	for (const block of state.streaming?.content ?? []) {
		if (block?.type === "toolCall" && block.id) renderedCalls.add(block.id);
	}
	const renderable = messages.filter(
		(message) => !(message.role === "toolResult" && renderedCalls.has(message.toolCallId)),
	);
	const animate = !state.historyRendered;
	state.historyRendered = true;
	const nodes = renderable.map((message) => {
		const sig = historySignature(message, toolResults);
		const cached = state.historyNodes.get(message);
		if (cached && cached.sig === sig) return cached.node;
		const node = renderMessage(message, toolResults);
		if (animate) markAppear(node);
		state.historyNodes.set(message, { sig, node });
		return node;
	});
	reconcileHistoryNodes(nodes);
	ui.empty.classList.toggle("hidden", messages.length > 0 || Boolean(state.streaming));
}

// The assistant message object stays the same when its tool results arrive, so
// include those results in the cache signature.
function historySignature(message, toolResults) {
	if (message.role !== "assistant") return "";
	let sig = "";
	for (const block of message.content ?? []) {
		if (block?.type !== "toolCall") continue;
		const result = toolResults.get(block.id);
		sig += result
			? `${block.id}:${result.isError ? "e" : "o"}:${resultText(result).length}:${result.details?.diff ? "d" : ""}:${resultImages(result).length};`
			: `${block.id}:-;`;
	}
	return sig;
}

function markAppear(node) {
	node.classList.add("appear");
	node.addEventListener("animationend", () => node.classList.remove("appear"), { once: true });
}

function renderLive() {
	if (!state.streaming) {
		if (state.liveFrame || ui.live.childElementCount > 0) {
			state.liveFrame = null;
			ui.live.replaceChildren();
		}
		return;
	}
	const message = state.streaming;
	const toolResults = collectToolResults(state.messages);
	let frame = state.liveFrame;
	if (!frame || frame.timestamp !== message.timestamp || frame.node.parentElement !== ui.live) {
		frame = assistantShell();
		frame.timestamp = message.timestamp;
		frame.node.classList.add("streaming");
		markAppear(frame.node);
		state.liveFrame = frame;
		ui.live.replaceChildren(frame.node);
	}
	updateAssistantHead(frame, message);
	syncAssistantContent(frame, message, toolResults, true);
	ui.empty.classList.add("hidden");
}

function renderPending() {
	const sig = JSON.stringify(state.pending);
	if (sig === state.pendingSig) return;
	state.pendingSig = sig;
	const items = [];
	for (const text of state.pending.steering) items.push({ mode: "steer", text });
	for (const text of state.pending.followUp) items.push({ mode: "follow up", text });
	if (items.length === 0) {
		ui.pending.replaceChildren();
		return;
	}
	const nodes = items.map((item) => {
		const node = el("div", "queued");
		node.appendChild(el("span", "queued-mode", item.mode));
		node.appendChild(el("span", "queued-text", item.text));
		return node;
	});
	ui.pending.replaceChildren(...nodes);
}

function renderBanner() {
	if (!state.banner) {
		ui.banner.classList.add("hidden");
		return;
	}
	ui.banner.classList.remove("hidden");
	ui.banner.dataset.kind = state.banner.kind ?? "info";
	ui.bannerText.textContent = state.banner.text;
}

function updateTitle() {
	const snapshot = state.snapshot;
	let title = snapshot?.sessionName;
	if (!title) {
		const firstUser = state.messages.find((message) => message.role === "user");
		title = firstUser ? textOf(firstUser.content).slice(0, 80) : "";
	}
	if (!title) title = "New session";
	ui.title.textContent = title;
	ui.title.title = title;
	ui.rename.disabled = !state.key;
	ui.exportBtn.disabled = !state.key;
	ui.compact.disabled = !state.key || state.busy;
}

function ensureModelOption(model) {
	const value = `${model.provider}/${model.id}`;
	if (!ui.model.querySelector(`option[value="${CSS.escape(value)}"]`)) {
		const option = el("option", "", model.name || model.id);
		option.value = value;
		ui.model.appendChild(option);
	}
	return value;
}

function updateModelControls() {
	const snapshot = state.snapshot;
	ui.model.disabled = !state.key || state.models.length === 0;
	if (!snapshot?.model) {
		ui.model.value = "";
	} else {
		ui.model.value = ensureModelOption(snapshot.model);
	}

	const levels = snapshot?.thinkingLevels?.length ? snapshot.thinkingLevels : ["off"];
	ui.thinking.disabled = !state.key || levels.length <= 1;
	const current = snapshot?.thinkingLevel ?? "off";
	ui.thinking.replaceChildren(
		...levels.map((level) => {
			const option = el("option", "", THINKING_LABELS[level] ?? level);
			option.value = level;
			return option;
		}),
	);
	ui.thinking.value = current;
}

function updateBusyControls() {
	const busy = state.busy;
	ui.stop.classList.toggle("hidden", !busy || !state.key);
	ui.queueMode.classList.toggle("hidden", !busy || !state.key);
	const label = busy ? "Queue message" : "Send message";
	if (ui.send.title !== label) {
		ui.send.title = label;
		ui.send.setAttribute("aria-label", label);
	}
	ui.send.classList.toggle("queueing", busy);
	ui.send.disabled = !state.key || state.sending || (!ui.input.value.trim() && state.attachments.length === 0);
	const hint = busy
		? `pi is working — messages are queued as “${ui.queueMode.value === "steer" ? "steer" : "follow up"}”`
		: "Enter to send · Shift+Enter for a newline · paste or drop images to attach";
	if (ui.hint.textContent !== hint) ui.hint.textContent = hint;
	ui.compact.disabled = !state.key || busy;
	ui.cloneBtn.disabled = !state.key || busy || state.cloning;
	ui.treeBtn.disabled = !state.key;
	ui.attach.disabled = !state.key;
}

function renderStats() {
	const stats = state.snapshot?.stats;
	if (!stats || (!stats.userMessages && !stats.assistantMessages)) {
		ui.stats.replaceChildren();
		return;
	}
	const parts = [];
	const { tokens, cost, contextUsage } = stats;
	if (tokens) {
		parts.push(el("span", "stat", `↑ ${formatCount(tokens.input)}  ↓ ${formatCount(tokens.output)}`));
		if (tokens.cacheRead) parts.push(el("span", "stat", `cache ${formatCount(tokens.cacheRead)}`));
	}
	if (typeof cost === "number" && cost > 0) parts.push(el("span", "stat", `$${cost.toFixed(4)}`));
	if (contextUsage && contextUsage.percent !== null && contextUsage.percent !== undefined) {
		const wrap = el("span", "stat context-stat");
		const percent = contextUsage.percent < 1 ? contextUsage.percent.toFixed(1) : String(Math.round(contextUsage.percent));
		const label = el("span", "", `context ${percent}%`);
		const bar = el("span", "context-bar");
		const fill = el("span", "context-fill");
		fill.style.width = `${Math.min(100, Math.max(0, contextUsage.percent))}%`;
		if (contextUsage.percent > 85) fill.dataset.high = "true";
		bar.appendChild(fill);
		wrap.append(label, bar);
		parts.push(wrap);
	}
	if (stats.toolCalls) parts.push(el("span", "stat", `${stats.toolCalls} tool call${stats.toolCalls === 1 ? "" : "s"}`));
	ui.stats.replaceChildren(...parts);
}

function updateConnection() {
	ui.conn.dataset.state = state.connected ? "on" : "off";
	ui.conn.title = state.connected ? "Connected" : "Reconnecting…";
}

function scheduleRender(full = false) {
	if (full) state.wantFullRender = true;
	if (state.renderTimer) return;
	state.renderTimer = setTimeout(() => {
		state.renderTimer = null;
		const fullNow = state.wantFullRender;
		state.wantFullRender = false;
		if (fullNow) {
			renderHistory();
			renderPending();
			renderStats();
			updateTitle();
			updateModelControls();
		}
		renderLive();
		renderBanner();
		updateBusyControls();
		updateConnection();
		maybeScroll();
		updateScrollButton();
	}, 40);
}

function maybeScroll() {
	if (state.autoScroll) ui.messages.scrollTop = ui.messages.scrollHeight;
}

function updateScrollButton() {
	if (!ui.scrollBottom) return;
	const far = ui.messages.scrollHeight - ui.messages.scrollTop - ui.messages.clientHeight > 180;
	ui.scrollBottom.classList.toggle("hidden", !far);
}

// ---------------------------------------------------------------------------
// Snapshot & events
// ---------------------------------------------------------------------------

function applySnapshot(snapshot) {
	const optimistic = state.messages.filter((message) => message.optimistic);
	const keyChanged = snapshot.key !== state.key;
	state.snapshot = snapshot;
	state.key = snapshot.key;
	state.cwd = snapshot.cwd;
	if (snapshot.workspaceId) {
		state.activeWorkspaceId = snapshot.workspaceId;
		expandWorkspace(snapshot.workspaceId);
	}
	state.messages = reuseMessages(
		state.messages,
		Array.isArray(snapshot.messages) ? snapshot.messages : [],
	);
	for (const message of optimistic) {
		if (!state.messages.some((existing) => existing.role === "user" && textOf(existing.content) === textOf(message.content))) {
			state.messages.push(message);
		}
	}
	state.pending = snapshot.pending ?? { steering: [], followUp: [] };
	state.busy = Boolean(snapshot.isStreaming || snapshot.isCompacting || snapshot.isRetrying);
	if (!snapshot.isStreaming) {
		state.streaming = null;
		state.liveTools.clear();
		state.liveFrame = null;
		for (const timer of state.toolTimers.values()) clearTimeout(timer);
		state.toolTimers.clear();
	} else if (!state.streaming) {
		// Reconnect in the middle of a run: hydrate the live message from the
		// snapshot if the server already has a partial assistant message.
		for (let index = state.messages.length - 1; index >= 0; index--) {
			const message = state.messages[index];
			if (assistantNeedsLive(message)) {
				state.streaming = cloneMessage(message);
				break;
			}
		}
	}
	if (keyChanged) {
		state.historyNodes = new WeakMap();
		state.historyRendered = false;
		state.pendingSig = "";
		state.toolCards.clear();
		state.toolExpanded.clear();
	}
	if (snapshot.sessionName) state.snapshot.sessionName = snapshot.sessionName;
	ui.emptyCwd.textContent = snapshot.cwd;
	ui.cwd.textContent = snapshot.cwd;
	ui.cwd.title = snapshot.cwd;
	renderWorkspaces();
	updateTitle();
	updateModelControls();
	renderStats();
	renderHistory();
	renderLive();
	renderPending();
	renderBanner();
	updateBusyControls();
	updateConnection();
	if (state.autoScroll) scrollToBottom();
	updateScrollButton();
}

function scrollToBottom() {
	ui.messages.scrollTop = ui.messages.scrollHeight;
	state.autoScroll = true;
	updateScrollButton();
}

function upsertMessage(message) {
	if (!message || message.role === "system") return;
	if (message.role === "user") {
		const index = state.messages.findIndex(
			(existing) => existing.optimistic && textOf(existing.content) === textOf(message.content),
		);
		if (index >= 0) state.messages.splice(index, 1);
	}
	const existing = state.messages.findIndex((current) => sameMessage(current, message));
	if (existing >= 0) state.messages[existing] = message;
	else state.messages.push(message);
}

function scheduleToolRender(toolCallId) {
	if (state.toolTimers.has(toolCallId)) return;
	state.toolTimers.set(
		toolCallId,
		setTimeout(() => {
			state.toolTimers.delete(toolCallId);
			if (!refreshToolCard(toolCallId)) scheduleRender();
		}, 80),
	);
}

function clearToolTimer(toolCallId) {
	const timer = state.toolTimers.get(toolCallId);
	if (timer) clearTimeout(timer);
	state.toolTimers.delete(toolCallId);
}

function handleEvent(event) {
	switch (event.type) {
		case "agent_start": {
			if (state.streaming) commitStreaming();
			state.busy = true;
			state.liveFrame = null;
			scheduleRender();
			break;
		}
		case "message_start": {
			if (event.message?.role === "assistant") {
				if (state.streaming && !sameMessage(state.streaming, event.message)) commitStreaming();
				state.streaming = cloneMessage(event.message);
				state.busy = true;
			} else {
				upsertMessage(event.message);
				scheduleRender(true);
			}
			scheduleRender();
			break;
		}
		case "message_update": {
			if (event.assistantMessageEvent) {
				applyAssistantDelta(event);
				state.busy = true;
			} else if (event.message?.role === "assistant") {
				// Compatibility with older servers that still send cumulative messages.
				state.streaming = event.message;
				state.busy = true;
			}
			scheduleRender();
			break;
		}
		case "message_end": {
			if (event.message?.role === "assistant") {
				for (const block of event.message.content ?? []) {
					if (block && typeof block === "object") block[DONE] = true;
				}
				// Keep this message live through tool execution so its tool cards can
				// still receive streaming updates. It is committed on turn_end.
				state.streaming = event.message;
			}
			upsertMessage(event.message);
			scheduleRender(true);
			break;
		}
		case "turn_end": {
			const live = state.streaming;
			if (live && (!event.message || !sameMessage(live, event.message))) upsertMessage(live);
			state.streaming = null;
			if (event.message) {
				for (const block of event.message.content ?? []) {
					if (block && typeof block === "object") block[DONE] = true;
				}
				upsertMessage(event.message);
			}
			for (const result of event.toolResults ?? []) upsertMessage(result);
			scheduleRender(true);
			break;
		}
		case "tool_execution_start": {
			clearToolTimer(event.toolCallId);
			state.liveTools.set(event.toolCallId, {
				toolName: event.toolName,
				args: event.args,
				status: "running",
				output: "",
			});
			if (!refreshToolCard(event.toolCallId)) scheduleRender();
			break;
		}
		case "tool_execution_update": {
			const live = state.liveTools.get(event.toolCallId) ?? {
				toolName: event.toolName,
				args: event.args,
				status: "running",
				output: "",
			};
			const text = partialResultText(event.partialResult);
			if (text) live.output = text;
			live.status = "running";
			state.liveTools.set(event.toolCallId, live);
			scheduleToolRender(event.toolCallId);
			break;
		}
		case "tool_execution_end": {
			clearToolTimer(event.toolCallId);
			const live = state.liveTools.get(event.toolCallId) ?? { toolName: event.toolName, args: event.args };
			live.status = event.isError ? "error" : "ok";
			live.result = event.result;
			live.durationMs = event.durationMs;
			const output = partialResultText(event.result);
			if (output) live.output = output;
			state.liveTools.set(event.toolCallId, live);
			if (!refreshToolCard(event.toolCallId)) scheduleRender();
			break;
		}
		case "agent_end": {
			// Retries and queued work may still follow; agent_settled is authoritative.
			break;
		}
		case "agent_settled": {
			if (state.streaming) commitStreaming();
			state.busy = false;
			state.liveTools.clear();
			for (const timer of state.toolTimers.values()) clearTimeout(timer);
			state.toolTimers.clear();
			scheduleRender(true);
			refreshState();
			scheduleSessionRefresh();
			break;
		}
		case "queue_update": {
			state.pending = { steering: [...(event.steering ?? [])], followUp: [...(event.followUp ?? [])] };
			scheduleRender();
			break;
		}
		case "compaction_start": {
			state.banner = { text: "Compacting conversation…", kind: "info" };
			state.busy = true;
			renderBanner();
			updateBusyControls();
			break;
		}
		case "compaction_end": {
			state.banner = event.errorMessage ? { text: `Compaction failed: ${event.errorMessage}`, kind: "error" } : null;
			state.busy = false;
			renderBanner();
			refreshState();
			break;
		}
		case "auto_retry_start": {
			state.banner = {
				text: `Retrying (${event.attempt}/${event.maxAttempts}) in ${Math.round((event.delayMs ?? 0) / 1000)}s — ${event.errorMessage ?? ""}`,
				kind: "warn",
			};
			state.busy = true;
			renderBanner();
			updateBusyControls();
			break;
		}
		case "auto_retry_end": {
			state.banner = event.success ? null : { text: `Retry failed: ${event.finalError ?? "unknown error"}`, kind: "error" };
			renderBanner();
			break;
		}
		case "session_info_changed": {
			state.snapshot = { ...(state.snapshot ?? {}), sessionName: event.name ?? null };
			updateTitle();
			scheduleSessionRefresh();
			break;
		}
		case "thinking_level_changed": {
			if (state.snapshot) state.snapshot.thinkingLevel = event.level;
			updateModelControls();
			break;
		}
		case "entry_appended": {
			const entry = event.entry;
			if (entry?.type === "message" && entry.message) {
				upsertMessage(entry.message);
				if (entry.message.role === "user") scheduleSessionRefresh();
				scheduleRender(true);
			}
			break;
		}
		default:
			break;
	}
}

function scheduleStateRefresh() {
	clearTimeout(state.refreshTimer);
	state.refreshTimer = setTimeout(refreshState, 350);
}

function scheduleSessionRefresh() {
	clearTimeout(state.sessionRefreshTimer);
	state.sessionRefreshTimer = setTimeout(() => refreshWorkspaces(), 800);
}

async function refreshState() {
	if (!state.key) return;
	try {
		const snapshot = await api(`/api/sessions/${state.key}`);
		if (snapshot.key !== state.key) return;
		applySnapshot(snapshot);
	} catch (error) {
		// The connection handler will recover if the server went away.
		void error;
	}
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function workspaceAction(className, iconName, label, workspaceId, action) {
	const button = el("button", `workspace-action ${className}`);
	button.type = "button";
	button.title = label;
	button.setAttribute("aria-label", label);
	button.dataset.workspaceId = workspaceId;
	button.dataset.workspaceAction = action;
	button.innerHTML = icon(iconName);
	return button;
}

function sessionRow(session, workspace, activePath) {
	const title = session.name || session.firstMessage || "Untitled session";
	const item = el("div", "session-item");
	item.dataset.path = session.path;
	item.dataset.workspaceId = workspace.id;
	if (activePath && session.path === activePath) item.classList.add("active");

	const open = el("button", "session-open");
	open.type = "button";
	open.dataset.path = session.path;
	open.title = title;
	open.appendChild(el("span", "session-title", title));
	const meta = el("span", "session-meta");
	meta.appendChild(el("span", "", timeAgo(session.modified)));
	meta.appendChild(el("span", "", `${session.messageCount} msg`));
	open.appendChild(meta);

	const remove = el("button", "session-delete", "✕");
	remove.type = "button";
	remove.title = "Delete session";
	remove.setAttribute("aria-label", `Delete session: ${title}`);

	item.append(open, remove);
	return item;
}

function renderWorkspaces() {
	if (state.workspaces.length === 0) {
		ui.workspaceList.replaceChildren(el("div", "session-empty", "No workspaces yet. Add a folder to begin."));
		return;
	}

	const activePath = state.snapshot?.sessionFile;
	const activeWorkspace = currentWorkspaceId();
	const nodes = state.workspaces.map((workspace) => {
		const collapsed = state.collapsedWorkspaces.has(workspace.id);
		const group = el("div", "workspace-group");
		group.dataset.workspaceId = workspace.id;
		if (workspace.id === activeWorkspace) group.classList.add("active");
		if (collapsed) group.classList.add("collapsed");
		if (workspace.missing) group.classList.add("missing");

		const head = el("div", "workspace-head");
		head.title = workspace.path;

		const toggle = el("button", "workspace-toggle");
		toggle.type = "button";
		toggle.dataset.workspaceToggle = workspace.id;
		toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
		toggle.setAttribute("aria-label", `${collapsed ? "Expand" : "Collapse"} ${workspace.title}`);
		toggle.innerHTML = icon("chevron");

		const folder = el("span", "workspace-folder");
		folder.innerHTML = icon("folder");

		const name = el("button", "workspace-name");
		name.type = "button";
		name.dataset.workspaceOpen = workspace.id;
		name.title = workspace.path;
		name.appendChild(el("span", "workspace-title", workspace.title));

		const count = el("span", "workspace-count", workspace.missing ? "missing" : String(workspace.sessions.length));

		const actions = el("div", "workspace-actions");
		actions.append(
			workspaceAction("workspace-new", "plus", `New session in ${workspace.title}`, workspace.id, "new"),
			workspaceAction("workspace-rename", "pencil", `Rename ${workspace.title}`, workspace.id, "rename"),
			workspaceAction("workspace-delete", "x", `Remove ${workspace.title}`, workspace.id, "delete"),
		);

		head.append(toggle, folder, name, count, actions);

		const sessionList = el("div", "workspace-sessions");
		if (!collapsed) {
			if (workspace.missing) {
				sessionList.appendChild(el("div", "workspace-empty", "Folder not found"));
			} else if (workspace.sessions.length === 0) {
				sessionList.appendChild(el("div", "workspace-empty", "No sessions yet"));
			} else {
				sessionList.append(...workspace.sessions.map((session) => sessionRow(session, workspace, activePath)));
			}
		}

		group.append(head, sessionList);
		return group;
	});
	ui.workspaceList.replaceChildren(...nodes);
}

async function refreshWorkspaces(list) {
	try {
		const groups = list ?? (await api("/api/workspaces")).workspaces;
		applyWorkspaces(groups);
	} catch (error) {
		void error;
	}
}

async function openSession({ sessionPath, workspaceId } = {}, { quiet = false } = {}) {
	closeTree();
	state.sending = false;
	state.busy = false;
	state.streaming = null;
	state.liveTools.clear();
	state.toolCards.clear();
	state.toolExpanded.clear();
	state.liveFrame = null;
	for (const timer of state.toolTimers.values()) clearTimeout(timer);
	state.toolTimers.clear();
	state.pending = { steering: [], followUp: [] };
	state.banner = null;
	closeEvents();
	try {
		const body = sessionPath ? { sessionPath } : workspaceId ? { workspaceId } : {};
		const snapshot = await api("/api/sessions", { method: "POST", body });
		localStorage.setItem("piweb.key", snapshot.key);
		applySnapshot(snapshot);
		connectEvents();
		ui.input.focus();
		if (window.innerWidth <= 860) closeSidebar();
		await refreshWorkspaces();
		return true;
	} catch (error) {
		if (!quiet) toast(error.message);
		return false;
	}
}

function closeEvents() {
	if (state.es) {
		state.es.close();
		state.es = null;
	}
	state.connected = false;
}

function connectEvents() {
	closeEvents();
	if (!state.key) return;
	const key = state.key;
	const source = new EventSource(`/api/sessions/${key}/events`);
	state.es = source;

	source.onopen = () => {
		state.connected = true;
		updateConnection();
	};
	source.onerror = () => {
		state.connected = false;
		updateConnection();
		if (state.es !== source) return;
		source.close();
		state.es = null;
		scheduleReconnect();
	};
	source.onmessage = (message) => {
		let payload;
		try {
			payload = JSON.parse(message.data);
		} catch {
			return;
		}
		if (payload.type === "snapshot") applySnapshot(payload.state);
		else if (payload.type === "event") handleEvent(payload.event);
	};
}

function scheduleReconnect() {
	if (state.recoverTimer) return;
	state.recoverTimer = setTimeout(async () => {
		state.recoverTimer = null;
		if (!state.key) return;
		try {
			await api(`/api/sessions/${state.key}`);
			connectEvents();
		} catch {
			const sessionPath = state.snapshot?.sessionFile;
			const reopened = await openSession(sessionPath ? { sessionPath } : {}, { quiet: true });
			if (!reopened) {
				// The session may have been deleted, or the workspace switched in
				// another tab. Resync against the current workspace and start fresh.
				try {
					const bootInfo = await api("/api/bootstrap");
					applyWorkspaces(bootInfo.workspaces ?? []);
					const active = workspaceById(state.activeWorkspaceId);
					state.cwd = active?.path ?? bootInfo.cwd;
					ui.cwd.textContent = state.cwd;
					ui.cwd.title = state.cwd;
					ui.emptyCwd.textContent = state.cwd;
					await openSession({ workspaceId: state.activeWorkspaceId });
				} catch (resyncError) {
					toast(resyncError.message);
				}
			}
		}
	}, 1200);
}

// ---------------------------------------------------------------------------
// Composer
// ---------------------------------------------------------------------------

function autosize() {
	ui.input.style.height = "auto";
	ui.input.style.height = `${Math.min(ui.input.scrollHeight, 240)}px`;
}

function renderAttachments() {
	if (state.attachments.length === 0) {
		ui.attachments.replaceChildren();
		ui.attachments.classList.add("hidden");
		return;
	}
	ui.attachments.classList.remove("hidden");
	const nodes = state.attachments.map((attachment, index) => {
		const wrap = el("div", "attachment");
		const img = el("img");
		img.src = attachment.preview;
		img.alt = attachment.name ?? "attachment";
		wrap.appendChild(img);
		const remove = el("button", "attachment-remove", "×");
		remove.type = "button";
		remove.title = "Remove image";
		remove.dataset.index = String(index);
		wrap.appendChild(remove);
		return wrap;
	});
	ui.attachments.replaceChildren(...nodes);
}

function addFiles(files) {
	for (const file of files) {
		if (!IMAGE_RE.test(file.type)) {
			toast(`Unsupported image type: ${file.type || file.name}`);
			continue;
		}
		if (file.size > 8 * 1024 * 1024) {
			toast(`Image is too large (max 8 MB): ${file.name}`);
			continue;
		}
		if (state.attachments.length >= 6) {
			toast("At most 6 images per message");
			break;
		}
		const reader = new FileReader();
		reader.onload = () => {
			const dataUrl = String(reader.result ?? "");
			const comma = dataUrl.indexOf(",");
			state.attachments.push({
				data: dataUrl.slice(comma + 1),
				mimeType: file.type,
				name: file.name,
				preview: dataUrl,
			});
			renderAttachments();
			updateBusyControls();
		};
		reader.onerror = () => toast(`Could not read ${file.name}`);
		reader.readAsDataURL(file);
	}
}

function buildUserContent(text, attachments) {
	if (attachments.length === 0) return text;
	const content = [];
	if (text) content.push({ type: "text", text });
	for (const attachment of attachments) {
		content.push({ type: "image", data: attachment.data, mimeType: attachment.mimeType });
	}
	return content;
}

async function send() {
	const text = ui.input.value.trim();
	const attachments = [...state.attachments];
	if (!state.key || state.sending || (!text && attachments.length === 0)) return;
	const message = text || "Please analyze the attached image.";

	// Optimistic user bubble; reconciled when the server emits the real message.
	state.messages.push({
		role: "user",
		content: buildUserContent(message, attachments),
		timestamp: Date.now(),
		optimistic: true,
	});
	ui.input.value = "";
	autosize();
	state.attachments = [];
	renderAttachments();
	state.busy = true;
	state.sending = true;
	state.autoScroll = true;
	scheduleRender(true);
	updateBusyControls();
	scrollToBottom();

	try {
		const response = await api(`/api/sessions/${state.key}/prompt`, {
			method: "POST",
			body: {
				message,
				images: attachments.map(({ data, mimeType }) => ({ data, mimeType })),
				streamingBehavior: ui.queueMode.value,
			},
		});
		if (!response?.ok) throw new Error(response?.error ?? "Prompt failed");
		if (response.disposition === "handled" || response.disposition === "finished") {
			state.busy = false;
			scheduleStateRefresh();
		}
	} catch (error) {
		toast(error.message);
		const index = state.messages.findIndex((entry) => entry.optimistic && textOf(entry.content) === message);
		if (index >= 0) state.messages.splice(index, 1);
		state.busy = false;
		scheduleRender(true);
	} finally {
		state.sending = false;
		updateBusyControls();
	}
}

async function stop() {
	if (!state.key || !state.busy) return;
	state.banner = { text: "Stopping…", kind: "warn" };
	renderBanner();
	try {
		await api(`/api/sessions/${state.key}/abort`, { method: "POST" });
	} catch (error) {
		toast(error.message);
	} finally {
		state.banner = null;
		renderBanner();
		refreshState();
	}
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

function fillModelOptions() {
	const groups = new Map();
	for (const model of state.models) {
		if (!groups.has(model.provider)) groups.set(model.provider, []);
		groups.get(model.provider).push(model);
	}
	ui.model.replaceChildren();
	if (state.models.length === 0) {
		ui.model.appendChild(el("option", "", "No models available"));
		return;
	}
	for (const [provider, models] of groups) {
		const group = document.createElement("optgroup");
		group.label = provider;
		for (const model of models) {
			const option = el("option", "", model.name);
			option.value = `${model.provider}/${model.id}`;
			option.title = `${model.provider}/${model.id}`;
			group.appendChild(option);
		}
		ui.model.appendChild(group);
	}
	const current = state.snapshot?.model;
	if (current) ui.model.value = ensureModelOption(current);
}

async function onModelChange() {
	if (!state.key) return;
	const value = ui.model.value;
	const slash = value.indexOf("/");
	if (slash < 0) return;
	const provider = value.slice(0, slash);
	const id = value.slice(slash + 1);
	try {
		const snapshot = await api(`/api/sessions/${state.key}/model`, { method: "POST", body: { provider, id } });
		applySnapshot(snapshot);
		toast(`Model: ${snapshot.model?.name ?? id}`);
	} catch (error) {
		toast(error.message);
		updateModelControls();
	}
}

async function onThinkingChange() {
	if (!state.key) return;
	const level = ui.thinking.value;
	try {
		const snapshot = await api(`/api/sessions/${state.key}/thinking`, { method: "POST", body: { level } });
		applySnapshot(snapshot);
	} catch (error) {
		toast(error.message);
		updateModelControls();
	}
}

async function onCompact() {
	if (!state.key) return;
	if (!window.confirm("Compact the conversation context? The current run will be stopped.")) return;
	state.banner = { text: "Compacting conversation…", kind: "info" };
	state.busy = true;
	renderBanner();
	updateBusyControls();
	try {
		const snapshot = await api(`/api/sessions/${state.key}/compact`, { method: "POST" });
		state.banner = null;
		applySnapshot(snapshot);
		toast("Conversation compacted");
	} catch (error) {
		state.banner = { text: `Compaction failed: ${error.message}`, kind: "error" };
		toast(error.message);
	} finally {
		state.busy = state.snapshot?.isStreaming ?? false;
		renderBanner();
		updateBusyControls();
	}
}

async function onRename() {
	if (!state.key) return;
	const current = ui.title.textContent;
	const name = window.prompt("Session name", current === "New session" ? "" : current);
	if (name === null) return;
	try {
		const snapshot = await api(`/api/sessions/${state.key}/name`, { method: "POST", body: { name } });
		applySnapshot(snapshot);
		scheduleSessionRefresh();
	} catch (error) {
		toast(error.message);
	}
}

function onExport() {
	if (!state.key) return;
	window.location.href = `/api/sessions/${state.key}/export`;
}

// ---------------------------------------------------------------------------
// Clone & session tree
// ---------------------------------------------------------------------------

async function cloneSession() {
	if (!state.key || state.busy || state.cloning) return;
	state.cloning = true;
	ui.cloneBtn.disabled = true;
	try {
		const snapshot = await api(`/api/sessions/${state.key}/clone`, { method: "POST" });
		applySnapshot(snapshot);
		await refreshWorkspaces();
		toast("Session cloned into a new file");
	} catch (error) {
		toast(error.message);
	} finally {
		state.cloning = false;
		updateBusyControls();
	}
}

function flattenTree(nodes, depth = 0, out = []) {
	for (const node of nodes ?? []) {
		out.push({ node, depth });
		flattenTree(node.children, depth + 1, out);
	}
	return out;
}

function treeRoleLabel(node) {
	if (node.role) return node.role;
	return String(node.type ?? "entry").replace(/_/g, " ");
}

async function openTree() {
	if (!state.key) return;
	ui.treeModal.classList.remove("hidden");
	ui.treeNote.textContent = "Click an entry to move the leaf there.";
	ui.treeSub.textContent = state.snapshot?.sessionFile ?? "";
	ui.treeFilter.value = "";
	ui.treeList.replaceChildren(el("div", "tree-empty", "Loading…"));
	try {
		const data = await api(`/api/sessions/${state.key}/tree`);
		state.treeData = data;
		renderTreeRows();
	} catch (error) {
		ui.treeList.replaceChildren(el("div", "tree-empty", error.message));
	}
}

function renderTreeRows() {
	const data = state.treeData;
	if (!data) return;
	const all = flattenTree(data.nodes);
	const query = ui.treeFilter.value.trim().toLowerCase();
	const flat = query
		? all.filter(({ node }) =>
				`${treeRoleLabel(node)} ${node.preview ?? ""} ${node.label ?? ""}`.toLowerCase().includes(query),
			)
		: all;
	ui.treeCount.textContent = query ? `${flat.length} / ${all.length}` : `${all.length} entries`;

	if (flat.length === 0) {
		ui.treeList.replaceChildren(el("div", "tree-empty", all.length === 0 ? "This session has no entries yet." : "No matching entries."));
		return;
	}
	const rows = flat.map(({ node, depth }) => {
		const row = el("button", "tree-row");
		row.type = "button";
		row.dataset.entryId = node.id;
		row.style.paddingLeft = `${10 + Math.min(depth, 10) * 18}px`;
		row.title = node.preview || node.label || node.type;
		if (node.active) row.classList.add("active");
		if (node.id === data.leafId) row.classList.add("leaf");

		row.appendChild(el("span", "tree-rail", node.id === data.leafId ? "◉" : node.active ? "●" : depth > 0 ? "└" : "○"));
		row.appendChild(el("span", `tree-role role-${node.role ?? node.type}`, treeRoleLabel(node)));
		row.appendChild(el("span", "tree-text", node.preview || node.label || "(no text)"));
		if (node.label) row.appendChild(el("span", "tree-label", node.label));
		row.appendChild(el("span", "tree-meta", node.timestamp ? timeAgo(node.timestamp) : ""));
		return row;
	});
	ui.treeList.replaceChildren(...rows);
	const current = ui.treeList.querySelector(".tree-row.leaf") ?? ui.treeList.querySelector(".tree-row.active");
	current?.scrollIntoView({ block: "nearest" });
}

function closeTree() {
	ui.treeModal.classList.add("hidden");
}

async function deleteSession(sessionPath) {
	if (!sessionPath) return;
	const session = state.sessions.find((entry) => entry.path === sessionPath);
	const title = session?.name || session?.firstMessage || "this session";
	const label = title.length > 90 ? `${title.slice(0, 90)}…` : title;
	if (!window.confirm(`Delete session?\n\n${label}\n\nThe session file will be removed from disk.`)) return;
	try {
		if (state.snapshot?.sessionFile === sessionPath) {
			await openSession({ workspaceId: session?.workspaceId ?? currentWorkspaceId() });
		}
		const data = await api("/api/sessions/delete", { method: "POST", body: { sessionPath } });
		applyWorkspaces(data.workspaces ?? []);
		toast("Session deleted");
	} catch (error) {
		toast(error.message);
	}
}

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

let pickingWorkspace = false;

async function pickWorkspace() {
	if (pickingWorkspace) return;
	pickingWorkspace = true;
	ui.addWorkspace.disabled = true;
	try {
		const data = await api("/api/workspaces/pick", {
			method: "POST",
			body: { base: state.cwd || undefined },
		});
		if (data.cancelled) return;
		applyWorkspaces(data.workspaces ?? []);
		state.activeWorkspaceId = data.workspace.id;
		expandWorkspace(data.workspace.id);
		toast(data.created ? `Added workspace: ${data.workspace.title}` : `Workspace already added: ${data.workspace.title}`);
		await openSession({ workspaceId: data.workspace.id });
	} catch (error) {
		toast(error.message);
	} finally {
		pickingWorkspace = false;
		ui.addWorkspace.disabled = false;
	}
}

async function newSessionInWorkspace(workspaceId) {
	expandWorkspace(workspaceId);
	state.activeWorkspaceId = workspaceId;
	await openSession({ workspaceId });
}

async function renameWorkspace(workspaceId) {
	const workspace = workspaceById(workspaceId);
	if (!workspace) return;
	const title = window.prompt("Workspace name", workspace.title);
	if (title === null) return;
	try {
		const data = await api(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
			method: "PATCH",
			body: { title: title.trim() },
		});
		applyWorkspaces(data.workspaces ?? []);
		toast(title.trim() ? "Workspace renamed" : "Workspace name reset");
	} catch (error) {
		toast(error.message);
	}
}

async function deleteWorkspace(workspaceId) {
	const workspace = workspaceById(workspaceId);
	if (!workspace) return;
	const label = `${workspace.title}\n${workspace.path}`;
	if (!window.confirm(`Remove workspace?\n\n${label}\n\nSession files stay on disk; only the workspace is removed from the sidebar.`)) {
		return;
	}
	try {
		const wasActive = state.snapshot?.workspaceId === workspaceId;
		const data = await api(`/api/workspaces/${encodeURIComponent(workspaceId)}`, { method: "DELETE" });
		applyWorkspaces(data.workspaces ?? []);
		if (wasActive) {
			const fallback = state.workspaces[0];
			if (fallback) await openSession({ workspaceId: fallback.id });
		}
		toast("Workspace removed");
	} catch (error) {
		toast(error.message);
	}
}

function toggleWorkspace(workspaceId) {
	setWorkspaceCollapsed(workspaceId, !state.collapsedWorkspaces.has(workspaceId));
	renderWorkspaces();
}

async function navigateTree(entryId) {
	if (!state.key || state.navigating) return;
	state.navigating = true;
	const summarize = ui.treeSummarize.checked;
	ui.treeNote.textContent = summarize ? "Summarizing the abandoned branch…" : "Navigating…";
	try {
		const snapshot = await api(`/api/sessions/${state.key}/tree/navigate`, {
			method: "POST",
			body: { entryId, summarize },
		});
		closeTree();
		applySnapshot(snapshot);
		if (snapshot.editorText && !ui.input.value.trim()) {
			ui.input.value = snapshot.editorText;
			autosize();
			updateBusyControls();
		}
		toast("Moved to the selected point");
		refreshWorkspaces();
	} catch (error) {
		ui.treeNote.textContent = error.message;
		toast(error.message);
	} finally {
		state.navigating = false;
	}
}

function openSidebar() {
	ui.sidebar.classList.add("open");
	ui.scrim.classList.add("visible");
}

function closeSidebar() {
	ui.sidebar.classList.remove("open");
	ui.scrim.classList.remove("visible");
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function wire() {
	ui.send.addEventListener("click", () => send());
	ui.stop.addEventListener("click", () => stop());
	ui.scrollBottom?.addEventListener("click", () => scrollToBottom());
	ui.newChat.addEventListener("click", () => openSession({ workspaceId: currentWorkspaceId() }));
	ui.refreshSessions.addEventListener("click", () => refreshWorkspaces());
	ui.addWorkspace.addEventListener("click", pickWorkspace);
	ui.rename.addEventListener("click", () => onRename());
	ui.exportBtn.addEventListener("click", onExport);
	ui.compact.addEventListener("click", onCompact);
	ui.cloneBtn.addEventListener("click", cloneSession);
	ui.treeBtn.addEventListener("click", openTree);
	ui.treeClose.addEventListener("click", closeTree);
	ui.treeModal.addEventListener("click", (event) => {
		if (event.target.closest("[data-close-tree]")) closeTree();
	});
	ui.treeFilter.addEventListener("input", () => renderTreeRows());
	ui.treeList.addEventListener("click", (event) => {
		const row = event.target.closest(".tree-row");
		if (!row) return;
		if (row.classList.contains("leaf")) {
			ui.treeNote.textContent = "Already at this point.";
			return;
		}
		navigateTree(row.dataset.entryId);
	});
	ui.model.addEventListener("change", onModelChange);
	ui.thinking.addEventListener("change", onThinkingChange);
	ui.queueMode.addEventListener("change", updateBusyControls);

	ui.attach.addEventListener("click", () => ui.fileInput.click());
	ui.fileInput.addEventListener("change", () => {
		addFiles(ui.fileInput.files ?? []);
		ui.fileInput.value = "";
	});

	ui.attachments.addEventListener("click", (event) => {
		const button = event.target.closest(".attachment-remove");
		if (!button) return;
		state.attachments.splice(Number(button.dataset.index), 1);
		renderAttachments();
		updateBusyControls();
	});

	ui.input.addEventListener("input", () => {
		autosize();
		updateBusyControls();
	});
	ui.input.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			send();
		}
	});
	ui.input.addEventListener("paste", (event) => {
		const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/"));
		if (files.length > 0) {
			event.preventDefault();
			addFiles(files);
		}
	});

	const composer = $("#composer");
	composer.addEventListener("dragover", (event) => {
		event.preventDefault();
		composer.classList.add("dragging");
	});
	composer.addEventListener("dragleave", () => composer.classList.remove("dragging"));
	composer.addEventListener("drop", (event) => {
		event.preventDefault();
		composer.classList.remove("dragging");
		const files = [...(event.dataTransfer?.files ?? [])].filter((file) => file.type.startsWith("image/"));
		if (files.length > 0) addFiles(files);
	});

	ui.workspaceList.addEventListener("click", (event) => {
		const action = event.target.closest("[data-workspace-action]");
		if (action) {
			event.preventDefault();
			const workspaceId = action.dataset.workspaceId;
			if (action.dataset.workspaceAction === "new") newSessionInWorkspace(workspaceId);
			else if (action.dataset.workspaceAction === "rename") renameWorkspace(workspaceId);
			else if (action.dataset.workspaceAction === "delete") deleteWorkspace(workspaceId);
			return;
		}

		const item = event.target.closest(".session-item");
		if (item) {
			if (event.target.closest(".session-delete")) {
				deleteSession(item.dataset.path);
				return;
			}
			if (item.classList.contains("active")) {
				if (window.innerWidth <= 860) closeSidebar();
				return;
			}
			openSession({ sessionPath: item.dataset.path });
			return;
		}

		const toggle = event.target.closest("[data-workspace-toggle]");
		if (toggle) {
			toggleWorkspace(toggle.dataset.workspaceToggle);
			return;
		}

		const name = event.target.closest("[data-workspace-open]");
		if (name) toggleWorkspace(name.dataset.workspaceOpen);
	});

	ui.empty.addEventListener("click", (event) => {
		const button = event.target.closest("button[data-prompt]");
		if (!button) return;
		ui.input.value = button.dataset.prompt ?? "";
		autosize();
		updateBusyControls();
		send();
	});

	ui.messages.addEventListener("scroll", () => {
		const distance = ui.messages.scrollHeight - ui.messages.scrollTop - ui.messages.clientHeight;
		state.autoScroll = distance < 120;
		updateScrollButton();
	});

	$("#toggle-sidebar").addEventListener("click", openSidebar);
	ui.scrim.addEventListener("click", closeSidebar);

	document.addEventListener("click", async (event) => {
		const expand = event.target.closest("[data-expand-output]");
		if (expand) {
			const full = expand.parentElement?.querySelector(".tool-output-full");
			if (full) {
				if (!expand.dataset.label) expand.dataset.label = expand.textContent;
				const showing = !full.hidden;
				full.hidden = showing;
				expand.textContent = showing ? expand.dataset.label : "Show less";
			}
			return;
		}

		const copyButton = event.target.closest(".copybtn[data-copy-code]");
		if (copyButton) {
			const code = copyButton.closest(".codeblock")?.querySelector("pre")?.innerText ?? "";
			try {
				await navigator.clipboard.writeText(code);
				copyButton.textContent = "Copied";
				setTimeout(() => {
					copyButton.textContent = "Copy";
				}, 1200);
			} catch {
				toast("Could not copy to clipboard");
			}
			return;
		}

		const messageButton = event.target.closest("[data-copy-message]");
		if (messageButton) {
			const message = messageButton.closest(".msg");
			const text = message?.querySelector(".msg-content, .user-bubble")?.innerText ?? "";
			try {
				await navigator.clipboard.writeText(text);
				toast("Message copied");
			} catch {
				toast("Could not copy to clipboard");
			}
		}
	});

	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && !ui.treeModal.classList.contains("hidden")) {
			event.preventDefault();
			closeTree();
			return;
		}
		if (event.key === "Escape" && state.busy && !event.defaultPrevented) {
			const active = document.activeElement;
			if (active === ui.input) return;
			stop();
		}
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
			event.preventDefault();
			ui.input.focus();
		}
	});

	window.addEventListener("beforeunload", closeEvents);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
	wire();
	ui.emptyCwd.textContent = "…";
	autosize();
	try {
		const bootInfo = await api("/api/bootstrap");
		state.models = bootInfo.models ?? [];
		applyWorkspaces(bootInfo.workspaces ?? []);
		const startupWorkspace = state.workspaces.find((workspace) => workspace.path === bootInfo.cwd);
		if (startupWorkspace) state.activeWorkspaceId = startupWorkspace.id;
		const active = workspaceById(state.activeWorkspaceId);
		state.cwd = active?.path ?? bootInfo.cwd;
		ui.cwd.textContent = state.cwd;
		ui.cwd.title = state.cwd;
		ui.emptyCwd.textContent = state.cwd;
		ui.version.textContent = `pi ${bootInfo.version}`;
		if (bootInfo.modelsError) toast(`Could not list models: ${bootInfo.modelsError}`, 8000);
		fillModelOptions();

		const savedKey = localStorage.getItem("piweb.key");
		if (savedKey) {
			try {
				const snapshot = await api(`/api/sessions/${savedKey}`);
				localStorage.setItem("piweb.key", snapshot.key);
				applySnapshot(snapshot);
				connectEvents();
				return;
			} catch {
				localStorage.removeItem("piweb.key");
			}
		}
		// Start fresh by default; stored sessions are one click away in the sidebar.
		await openSession({ workspaceId: state.activeWorkspaceId });
	} catch (error) {
		ui.emptyCwd.textContent = "unavailable";
		toast(`Could not connect to the pi web server: ${error.message}`, 15000);
	}
}

boot();
