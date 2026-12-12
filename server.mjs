#!/usr/bin/env node
/**
 * pi Web UI — a local web front end for the Pi coding agent SDK.
 *
 * Run:  npm start [-- --cwd /path/to/project --port 3141]
 */

import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import {
	createAgentSession,
	ModelRuntime,
	SessionManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";

import { inspectImageTool } from "./inspect-image.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Marker returned by /api/health so a second invocation can recognise this server. */
const APP_ID = "pilot";

// ---------------------------------------------------------------------------
// CLI arguments
// ---------------------------------------------------------------------------

// The standalone `pilot` executable opens the browser by default (the launcher sets PILOT_LAUNCHED);
// `npm start` stays quiet and only opens it with an explicit --open.
const LAUNCHED_AS_APP = process.env.PILOT_LAUNCHED === "1";

function parseArgs(argv) {
	const opts = { port: 3141, host: "0.0.0.0", cwd: process.cwd(), open: LAUNCHED_AS_APP };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const value = argv[++i];
			if (value === undefined) die(`Missing value for ${arg}`);
			return value;
		};
		switch (arg) {
			case "--port":
			case "-p":
				opts.port = Number.parseInt(next(), 10);
				break;
			case "--host":
				opts.host = next();
				break;
			case "--cwd":
			case "-C":
				opts.cwd = next();
				break;
			case "--open":
				opts.open = true;
				break;
			case "--no-open":
				opts.open = false;
				break;
			case "--help":
			case "-h":
				console.log(`pi web — web UI for the Pi coding agent

Usage: pilot [options]          (or: npm start -- [options])

Options:
  -p, --port <port>   Port to listen on (default: 3141)
      --host <host>   Host/interface to bind (default: 0.0.0.0)
  -C, --cwd <dir>     Initial workspace (default: current directory)
      --open          Open the UI in your browser (default for the pilot binary)
      --no-open       Do not open a browser
  -h, --help          Show this help`);
				process.exit(0);
			default:
				die(`Unknown option: ${arg}`);
		}
	}
	if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) die("Invalid port");
	return opts;
}

function die(message) {
	console.error(`pi web: ${message}`);
	process.exit(1);
}

const opts = parseArgs(process.argv.slice(2));
const START_CWD = path.resolve(opts.cwd);
if (!fs.existsSync(START_CWD) || !fs.statSync(START_CWD).isDirectory()) {
	die(`Workspace is not a directory: ${START_CWD}`);
}

// ---------------------------------------------------------------------------
// Workspace registry
// ---------------------------------------------------------------------------

const WORKSPACES_FILE =
	process.env.PILOT_WORKSPACES_FILE || path.join(os.homedir(), ".pi", "pilot", "workspaces.json");

/** @typedef {{ id: string, path: string, title: string | null, createdAt: number, updatedAt: number }} Workspace */

/** Canonicalize a directory so the same folder is not registered twice. */
function canonicalWorkspacePath(input) {
	const resolved = path.resolve(expandHome(input));
	try {
		return fs.realpathSync.native(resolved);
	} catch {
		return resolved;
	}
}

function workspaceIdFor(workspacePath) {
	return crypto.createHash("sha1").update(workspacePath).digest("hex").slice(0, 12);
}

function defaultWorkspaceTitle(workspacePath) {
	return path.basename(workspacePath) || workspacePath;
}

function workspaceTitle(workspace) {
	return workspace.title?.trim() || defaultWorkspaceTitle(workspace.path);
}

function workspaceView(workspace) {
	return {
		id: workspace.id,
		path: workspace.path,
		title: workspaceTitle(workspace),
		customTitle: Boolean(workspace.title?.trim()),
		createdAt: workspace.createdAt,
		updatedAt: workspace.updatedAt,
	};
}

function loadWorkspaces() {
	let raw;
	try {
		raw = JSON.parse(fs.readFileSync(WORKSPACES_FILE, "utf8"));
	} catch (error) {
		if (error.code !== "ENOENT") console.error("[pi-web] Failed to read workspaces:", errorMessage(error));
		return [];
	}
	const list = Array.isArray(raw) ? raw : raw?.workspaces;
	if (!Array.isArray(list)) return [];

	const seen = new Set();
	const loaded = [];
	for (const entry of list) {
		if (!entry || typeof entry.path !== "string" || !entry.path) continue;
		const workspacePath = canonicalWorkspacePath(entry.path);
		if (seen.has(workspacePath)) continue;
		seen.add(workspacePath);
		loaded.push({
			id: typeof entry.id === "string" && entry.id ? entry.id : workspaceIdFor(workspacePath),
			path: workspacePath,
			title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : null,
			createdAt: Number(entry.createdAt) || Date.now(),
			updatedAt: Number(entry.updatedAt) || Date.now(),
		});
	}
	return loaded;
}

function saveWorkspaces() {
	try {
		fs.mkdirSync(path.dirname(WORKSPACES_FILE), { recursive: true });
		const temp = `${WORKSPACES_FILE}.${process.pid}.tmp`;
		fs.writeFileSync(temp, `${JSON.stringify({ version: 1, workspaces }, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temp, WORKSPACES_FILE);
	} catch (error) {
		console.error("[pi-web] Failed to save workspaces:", errorMessage(error));
	}
}

/** @type {Workspace[]} */
let workspaces = loadWorkspaces();

function findWorkspace(id) {
	return workspaces.find((workspace) => workspace.id === id);
}

function findWorkspaceByPath(workspacePath) {
	const resolved = canonicalWorkspacePath(workspacePath);
	return workspaces.find((workspace) => workspace.path === resolved);
}

function ensureWorkspace(workspacePath, { title = null, front = false } = {}) {
	const resolved = canonicalWorkspacePath(workspacePath);
	const existing = workspaces.find((workspace) => workspace.path === resolved);
	if (existing) return { workspace: existing, created: false };

	const now = Date.now();
	const workspace = {
		id: workspaceIdFor(resolved),
		path: resolved,
		title: title?.trim() ? title.trim() : null,
		createdAt: now,
		updatedAt: now,
	};
	if (front) workspaces.unshift(workspace);
	else workspaces.push(workspace);
	saveWorkspaces();
	return { workspace, created: true };
}

// The directory passed on the command line is always available, even on a fresh install.
ensureWorkspace(START_CWD);

function defaultWorkspace() {
	return findWorkspaceByPath(START_CWD) ?? workspaces[0];
}

/** Validate a directory before registering it as a workspace. */
function assertWorkspaceDirectory(workspacePath) {
	let stat;
	try {
		stat = fs.statSync(workspacePath);
	} catch {
		throw new HttpError(400, `Directory not found: ${workspacePath}`);
	}
	if (!stat.isDirectory()) throw new HttpError(400, `Not a directory: ${workspacePath}`);
	try {
		fs.accessSync(workspacePath, fs.constants.R_OK | fs.constants.X_OK);
	} catch {
		throw new HttpError(400, `Directory is not readable: ${workspacePath}`);
	}
}

function runPickerCommand(command, args) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
	});
}

/** Open the host's native folder chooser and return the selected directory, or null when cancelled. */
async function pickDirectory(startDirectory) {
	const title = "Add a workspace to pi web";
	const start = startDirectory ? `${startDirectory}${path.sep}` : undefined;

	if (process.platform === "darwin") {
		const script = `POSIX path of (choose folder with prompt "${title}")`;
		try {
			const result = await runPickerCommand("osascript", ["-e", script]);
			return result.code === 0 && result.stdout ? result.stdout.replace(/\/$/, "") || "/" : null;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
			throw new HttpError(501, "Could not open the macOS folder chooser");
		}
	}

	if (process.platform === "win32") {
		const script = [
			"Add-Type -AssemblyName System.Windows.Forms;",
			"$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
			`$d.Description = '${title}';`,
			"if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }",
		].join(" ");
		try {
			const result = await runPickerCommand("powershell.exe", ["-NoProfile", "-STA", "-Command", script]);
			return result.code === 0 && result.stdout ? result.stdout.split(/\r?\n/)[0] : null;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
			throw new HttpError(501, "Could not open the Windows folder chooser");
		}
	}

	const candidates = [
		["zenity", ["--file-selection", "--directory", `--title=${title}`, ...(start ? [`--filename=${start}`] : [])]],
		["kdialog", ["--getexistingdirectory", ...(start ? [start] : []), "--title", title]],
		["yad", ["--file", "--directory", `--title=${title}`, ...(start ? [`--filename=${start}`] : [])]],
		["qarma", ["--file-selection", "--directory", `--title=${title}`, ...(start ? [`--filename=${start}`] : [])]],
		["matedialog", ["--file-selection", "--directory", `--title=${title}`, ...(start ? [`--filename=${start}`] : [])]],
	];

	for (const [command, args] of candidates) {
		try {
			const result = await runPickerCommand(command, args);
			if (result.code === 0 && result.stdout) return result.stdout.split(/\r?\n/)[0];
			if (result.code !== 1 && result.stderr) {
				throw new HttpError(500, result.stderr.split(/\r?\n/)[0]);
			}
			return null;
		} catch (error) {
			if (error.code === "ENOENT") continue;
			throw error;
		}
	}
	throw new HttpError(501, "No native folder chooser found; install zenity or kdialog");
}

// ---------------------------------------------------------------------------
// Pi model runtime + model catalog
// ---------------------------------------------------------------------------

const modelRuntime = await ModelRuntime.create();

let modelsCache = { at: 0, list: [], error: undefined };
const MODELS_TTL = 10_000;

async function getModels() {
	if (Date.now() - modelsCache.at < MODELS_TTL) return modelsCache;
	try {
		const available = await modelRuntime.getAvailable();
		const list = available
			.filter((m) => !m.type || m.type === "chat")
			.map((m) => ({
				provider: m.provider,
				id: m.id,
				name: m.name || m.id,
				reasoning: Boolean(m.reasoning),
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
			}))
			.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
		modelsCache = { at: Date.now(), list, error: undefined };
	} catch (error) {
		modelsCache = { at: Date.now(), list: [], error: errorMessage(error) };
	}
	return modelsCache;
}

function modelInfo(model) {
	if (!model) return null;
	return {
		provider: model.provider,
		id: model.id,
		name: model.name || model.id,
		reasoning: Boolean(model.reasoning),
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
}

// ---------------------------------------------------------------------------
// Session registry
// ---------------------------------------------------------------------------

/** @type {Map<string, SessionRecord>} */
const sessions = new Map();

class HttpError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

function expandHome(input) {
	if (input === "~") return os.homedir();
	if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2));
	return input;
}

/** Resolve a user-typed path (relative, absolute or ~-prefixed) to an absolute directory. */
function resolveWorkspacePath(input, base = START_CWD) {
	const expanded = expandHome(input === "" ? "." : input);
	return path.resolve(base, expanded);
}

async function listStoredSessions(workspacePath) {
	try {
		const infos = await SessionManager.list(workspacePath);
		return infos.map((info) => ({
			id: info.id,
			path: info.path,
			name: info.name ?? null,
			cwd: info.cwd,
			created: info.created?.toISOString?.() ?? null,
			modified: info.modified?.toISOString?.() ?? null,
			messageCount: info.messageCount,
			firstMessage: info.firstMessage?.slice(0, 300) ?? "",
		}));
	} catch (error) {
		console.error(`[pi-web] Failed to list sessions for ${workspacePath}:`, errorMessage(error));
		return [];
	}
}

async function listWorkspaceGroups() {
	return Promise.all(
		workspaces.map(async (workspace) => {
			let missing = false;
			try {
				if (!fs.statSync(workspace.path).isDirectory()) missing = true;
			} catch {
				missing = true;
			}
			return {
				...workspaceView(workspace),
				missing,
				sessions: missing ? [] : await listStoredSessions(workspace.path),
			};
		}),
	);
}

async function findStoredSession(sessionPathOrId) {
	for (const workspace of workspaces) {
		try {
			if (!fs.statSync(workspace.path).isDirectory()) continue;
		} catch {
			continue;
		}
		const stored = await listStoredSessions(workspace.path);
		const match = stored.find((session) => session.path === sessionPathOrId || session.id === sessionPathOrId);
		if (match) return { session: match, workspace };
	}
	throw new HttpError(404, "Session not found");
}

async function createSessionRecord({ sessionPath, workspaceId } = {}) {
	let manager;
	let workspace;
	let path = null;
	let sessionCwd;
	if (sessionPath) {
		const found = await findStoredSession(sessionPath);
		workspace = found.workspace;
		path = found.session.path;
		// Never open two AgentSessions on the same JSONL file: they would both append to it.
		for (const existing of sessions.values()) {
			if (existing.session.sessionFile === path) return existing;
		}
		sessionCwd = workspace.path;
		manager = SessionManager.open(path, undefined, sessionCwd);
	} else {
		workspace = workspaceId ? findWorkspace(workspaceId) : defaultWorkspace();
		if (!workspace) throw new HttpError(400, "Workspace not found");
		assertWorkspaceDirectory(workspace.path);
		sessionCwd = workspace.path;
		manager = SessionManager.create(sessionCwd);
	}

	const { session, modelFallbackMessage } = await createAgentSession({
		cwd: sessionCwd,
		modelRuntime,
		sessionManager: manager,
		customTools: [inspectImageTool],
	});

	const record = {
		key: crypto.randomUUID(),
		session,
		workspaceId: workspace.id,
		cwd: sessionCwd,
		clients: new Set(),
		createdAt: Date.now(),
		lastActivity: Date.now(),
		unsubscribe: undefined,
	};
	sessions.set(record.key, record);

	record.unsubscribe = subscribeSession(record, session);
	await bindSessionExtensions(session);
	record.fallbackMessage = modelFallbackMessage;
	return record;
}

// `AgentSession` events carry the cumulative partial message (and the nested
// assistant event carries another cumulative `partial` snapshot). Sending those
// on every token makes the SSE stream O(n²). Keep only the delta fields that the
// browser needs to reconstruct the live message, mirroring pi's RPC wire format.
function wireMessageUpdate(event) {
	const update = event.assistantMessageEvent;
	if (!update) return null;
	const wire = { type: update.type };
	for (const key of ["contentIndex", "delta", "content", "reason"]) {
		if (update[key] !== undefined) wire[key] = update[key];
	}

	if (update.type === "toolcall_end" && update.toolCall) {
		wire.toolCall = update.toolCall;
		wire.id = update.toolCall.id;
		wire.toolName = update.toolCall.name;
	}
	if (update.type === "toolcall_start" || update.type === "toolcall_delta") {
		const content = update.partial?.content;
		const block = Array.isArray(content) ? content[update.contentIndex] : undefined;
		if (block?.type === "toolCall") {
			wire.id = block.id;
			wire.toolName = block.name;
			if (update.type === "toolcall_start" && block.arguments) wire.arguments = block.arguments;
		}
	}

	return {
		type: "message_update",
		usage: event.usage,
		messageTimestamp: event.message?.timestamp,
		assistantMessageEvent: wire,
	};
}

function subscribeSession(record, session) {
	return session.subscribe((event) => {
		record.lastActivity = Date.now();
		if ((event.type === "message_start" || event.type === "message_end") && event.message?.role === "system") {
			return;
		}
		if (event.type === "entry_appended" && event.entry?.message?.role === "system") {
			return;
		}
		if (event.type === "message_update") {
			const wire = wireMessageUpdate(event);
			if (wire) broadcast(record, { type: "event", event: wire });
			return;
		}
		// `agent_end` carries the whole transcript, including the system prompt and tool declarations.
		// The client refreshes authoritative state on settle, so skip the bulk.
		if (event.type === "agent_end") {
			broadcast(record, { type: "event", event: { ...event, messages: [] } });
			return;
		}
		broadcast(record, { type: "event", event });
	});
}

async function bindSessionExtensions(session) {
	try {
		await session.bindExtensions({
			mode: "rpc",
			onError: (error) => console.error(`[extension] ${error.extensionPath} ${error.event}: ${error.error}`),
		});
	} catch (error) {
		console.error("[pi-web] Failed to bind extensions:", errorMessage(error));
	}
}

/** Swap the AgentSession behind a record to another session file (clone / fork). */
async function replaceSession(record, sessionPath) {
	const manager = SessionManager.open(sessionPath, undefined, record.cwd);
	const { session, modelFallbackMessage } = await createAgentSession({
		cwd: record.cwd,
		modelRuntime,
		sessionManager: manager,
		customTools: [inspectImageTool],
	});

	const previous = record.session;
	record.unsubscribe?.();
	record.session = session;
	record.fallbackMessage = modelFallbackMessage;
	record.unsubscribe = subscribeSession(record, session);
	await bindSessionExtensions(session);
	try {
		previous.dispose();
	} catch (error) {
		console.error("[pi-web] Session dispose failed:", errorMessage(error));
	}
	broadcast(record, { type: "snapshot", state: serializeState(record) });
	return record;
}

function entryPreview(entry) {
	if (entry.type === "message") {
		const content = entry.message?.content;
		const blocks = Array.isArray(content) ? content : [];
		const text = blocks
			.filter((block) => block?.type === "text")
			.map((block) => block.text)
			.join("\n")
			.trim();
		if (text) return text;
		const call = blocks.find((block) => block?.type === "toolCall");
		if (call) {
			const command = call.arguments?.command;
			const detail = typeof command === "string" ? command : JSON.stringify(call.arguments ?? {});
			return `${call.name} ${detail}`.trim();
		}
		if (blocks.some((block) => block?.type === "image")) return "(image)";
		return "";
	}
	switch (entry.type) {
		case "model_change":
			return `${entry.provider}/${entry.modelId}`;
		case "thinking_level_change":
			return `thinking: ${entry.thinkingLevel}`;
		case "compaction":
			return entry.summary ?? "compaction";
		case "branch_summary":
			return entry.summary ?? "branch summary";
		case "custom_message":
			return entry.customType ?? "custom message";
		case "custom":
			return entry.customType ?? "custom";
		case "session_info":
			return entry.name ?? "session name";
		case "label":
			return entry.label ?? "";
		case "context_edit":
			return "context edit";
		default:
			return entry.type ?? "";
	}
}

function serializeTreeNode(node, branchIds) {
	const entry = node.entry;
	return {
		id: entry.id,
		type: entry.type,
		role: entry.type === "message" ? (entry.message?.role ?? null) : null,
		timestamp: entry.timestamp ?? null,
		preview: String(entryPreview(entry) ?? "").slice(0, 300),
		label: node.label ?? null,
		active: branchIds.has(entry.id),
		children: (node.children ?? []).map((child) => serializeTreeNode(child, branchIds)),
	};
}

function getRecord(req) {
	const record = sessions.get(req.params.key);
	if (!record) throw new HttpError(404, "Session is not open");
	record.lastActivity = Date.now();
	return record;
}

function serializeState(record) {
	const session = record.session;
	let stats;
	try {
		stats = session.getSessionStats();
	} catch {
		stats = null;
	}
	let thinkingLevels = [];
	try {
		thinkingLevels = session.getAvailableThinkingLevels();
	} catch {
		thinkingLevels = [];
	}
	return {
		key: record.key,
		cwd: record.cwd,
		workspaceId: record.workspaceId,
		sessionId: session.sessionId,
		sessionFile: session.sessionFile ?? null,
		sessionName: session.sessionName ?? null,
		model: modelInfo(session.model),
		thinkingLevel: session.thinkingLevel,
		thinkingLevels,
		messages: session.messages.filter((message) => message.role !== "system"),
		tools: session.getActiveToolNames(),
		stats,
		isStreaming: session.isStreaming,
		isCompacting: session.isCompacting,
		isRetrying: session.isRetrying,
		pending: {
			steering: [...session.getSteeringMessages()],
			followUp: [...session.getFollowUpMessages()],
		},
		fallbackMessage: record.fallbackMessage ?? null,
	};
}

function broadcast(record, payload) {
	if (record.clients.size === 0) return;
	const frame = `data: ${JSON.stringify(payload)}\n\n`;
	for (const client of record.clients) {
		try {
			client.write(frame);
		} catch {
			// The close handler removes dead clients.
		}
	}
}

function closeRecord(record) {
	record.unsubscribe?.();
	for (const client of record.clients) {
		try {
			client.end();
		} catch {
			// ignore
		}
	}
	record.clients.clear();
	try {
		record.session.dispose();
	} catch (error) {
		console.error("[pi-web] Session dispose failed:", errorMessage(error));
	}
	sessions.delete(record.key);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "100mb" }));
app.use((req, res, next) => {
	res.setHeader(
		"Content-Security-Policy",
		"default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; base-uri 'none'; form-action 'self'",
	);
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Referrer-Policy", "no-referrer");
	next();
});

const wrap = (handler) => (req, res, next) => {
	Promise.resolve(handler(req, res, next)).catch((error) => {
		const status = error instanceof HttpError ? error.status : 500;
		if (status >= 500) console.error(`[pi-web] ${req.method} ${req.originalUrl}:`, error);
		if (!res.headersSent) res.status(status).json({ error: errorMessage(error) });
	});
};

app.get("/api/health", (_req, res) => {
	// Used by a second `pilot` invocation to recognise an already running instance on its port.
	res.json({ app: APP_ID, pid: process.pid, version: VERSION });
});

app.get("/api/bootstrap", wrap(async (_req, res) => {
	const models = await getModels();
	const groups = await listWorkspaceGroups();
	const initial = findWorkspaceByPath(START_CWD) ?? defaultWorkspace();
	res.json({
		version: VERSION,
		cwd: initial?.path ?? START_CWD,
		sessionDir: SessionManager.create(initial?.path ?? START_CWD).getSessionDir(),
		models: models.list,
		modelsError: models.error ?? null,
		workspaces: groups,
		sessions: groups.flatMap((workspace) =>
			workspace.sessions.map((session) => ({ ...session, workspaceId: workspace.id })),
		),
	});
}));

app.get("/api/workspaces", wrap(async (_req, res) => {
	res.json({ workspaces: await listWorkspaceGroups() });
}));

app.post("/api/workspaces", wrap(async (req, res) => {
	const requested = typeof req.body?.path === "string" ? req.body.path.trim() : "";
	if (!requested) throw new HttpError(400, "path is required");
	const baseInput = typeof req.body?.base === "string" && req.body.base.trim() ? req.body.base.trim() : START_CWD;
	const base = resolveWorkspacePath(baseInput, START_CWD);
	const resolved = canonicalWorkspacePath(resolveWorkspacePath(requested, base));
	assertWorkspaceDirectory(resolved);
	const title = typeof req.body?.title === "string" ? req.body.title : null;
	const { workspace, created } = ensureWorkspace(resolved, { title });
	res.json({
		workspace: workspaceView(workspace),
		created,
		workspaces: await listWorkspaceGroups(),
	});
}));

app.post("/api/workspaces/pick", wrap(async (req, res) => {
	const baseInput = typeof req.body?.base === "string" && req.body.base.trim() ? req.body.base.trim() : START_CWD;
	let base = resolveWorkspacePath(baseInput, START_CWD);
	try {
		if (!fs.statSync(base).isDirectory()) base = START_CWD;
	} catch {
		base = START_CWD;
	}
	const picked = await pickDirectory(base);
	if (!picked) {
		res.json({ cancelled: true });
		return;
	}
	const resolved = canonicalWorkspacePath(picked);
	assertWorkspaceDirectory(resolved);
	const { workspace, created } = ensureWorkspace(resolved);
	res.json({
		workspace: workspaceView(workspace),
		created,
		workspaces: await listWorkspaceGroups(),
	});
}));

app.post("/api/workspaces/order", wrap(async (req, res) => {
	const ids = req.body?.ids;
	if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
		throw new HttpError(400, "ids must be an array of workspace ids");
	}
	if (ids.length !== workspaces.length || new Set(ids).size !== workspaces.length) {
		throw new HttpError(400, "ids must be a permutation of the current workspaces");
	}
	const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
	const next = [];
	for (const id of ids) {
		const workspace = byId.get(id);
		if (!workspace) throw new HttpError(400, `Unknown workspace: ${id}`);
		next.push(workspace);
	}
	workspaces = next;
	saveWorkspaces();
	res.json({ workspaces: await listWorkspaceGroups() });
}));

app.patch("/api/workspaces/:id", wrap(async (req, res) => {
	const workspace = findWorkspace(req.params.id);
	if (!workspace) throw new HttpError(404, "Workspace not found");
	if (req.body?.title !== undefined && typeof req.body.title !== "string") {
		throw new HttpError(400, "title must be a string");
	}
	const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 120) : "";
	workspace.title = title || null;
	workspace.updatedAt = Date.now();
	saveWorkspaces();
	res.json({ workspace: workspaceView(workspace), workspaces: await listWorkspaceGroups() });
}));

app.delete("/api/workspaces/:id", wrap(async (req, res) => {
	const workspace = findWorkspace(req.params.id);
	if (!workspace) throw new HttpError(404, "Workspace not found");
	if (workspaces.length <= 1) throw new HttpError(409, "At least one workspace is required");
	for (const record of [...sessions.values()]) {
		if (record.workspaceId === workspace.id) closeRecord(record);
	}
	workspaces = workspaces.filter((entry) => entry.id !== workspace.id);
	saveWorkspaces();
	res.json({ ok: true, workspaces: await listWorkspaceGroups() });
}));

app.get("/api/sessions", wrap(async (_req, res) => {
	const groups = await listWorkspaceGroups();
	res.json({
		sessions: groups.flatMap((workspace) =>
			workspace.sessions.map((session) => ({ ...session, workspaceId: workspace.id })),
		),
	});
}));

app.post("/api/sessions", wrap(async (req, res) => {
	const sessionPath = typeof req.body?.sessionPath === "string" ? req.body.sessionPath : undefined;
	const workspaceId = typeof req.body?.workspaceId === "string" ? req.body.workspaceId : undefined;
	const record = await createSessionRecord({ sessionPath, workspaceId });
	res.json(serializeState(record));
}));

app.get("/api/sessions/:key", wrap(async (req, res) => {
	res.json(serializeState(getRecord(req)));
}));

app.delete("/api/sessions/:key", wrap(async (req, res) => {
	closeRecord(getRecord(req));
	res.status(204).end();
}));

// Server-sent events: one stream per open session.
app.get("/api/sessions/:key/events", (req, res) => {
	let record;
	try {
		record = getRecord(req);
	} catch (error) {
		res.status(error.status ?? 500).json({ error: errorMessage(error) });
		return;
	}

	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	record.lastActivity = Date.now();
	res.write("retry: 2000\n\n");
	res.write(`data: ${JSON.stringify({ type: "snapshot", state: serializeState(record) })}\n\n`);
	record.clients.add(res);

	const heartbeat = setInterval(() => {
		try {
			res.write(": ping\n\n");
		} catch {
			// closed
		}
	}, 15_000);

	req.on("close", () => {
		clearInterval(heartbeat);
		record.clients.delete(res);
	});
});

app.post("/api/sessions/:key/prompt", wrap(async (req, res) => {
	const record = getRecord(req);
	const session = record.session;
	const message = req.body?.message;
	if (typeof message !== "string" || message.trim() === "") {
		throw new HttpError(400, "Message is required");
	}

	/** @type {import("@earendil-works/pi-coding-agent").PromptOptions} */
	const promptOptions = {};
	const images = req.body?.images;
	if (Array.isArray(images) && images.length > 0) {
		promptOptions.images = images.map((image) => {
			if (!image || typeof image !== "object") throw new HttpError(400, "Invalid image");
			const { data, mimeType } = image;
			if (typeof data !== "string" || typeof mimeType !== "string" || !/^image\/(png|jpeg|webp|gif|bmp)$/.test(mimeType)) {
				throw new HttpError(400, "Invalid image data");
			}
			return { type: "image", data, mimeType };
		});
	}
	if (session.isStreaming) {
		promptOptions.streamingBehavior = req.body?.streamingBehavior === "steer" ? "steer" : "followUp";
	}

	let replied = false;
	const reply = (payload) => {
		if (replied) return;
		replied = true;
		if (!res.headersSent) res.json(payload);
	};
	promptOptions.preflightResult = (disposition) => reply({ ok: true, disposition });

	session
		.prompt(message, promptOptions)
		.then(() => reply({ ok: true, disposition: "finished" }))
		.catch((error) => {
			console.error("[pi-web] Prompt failed:", errorMessage(error));
			reply({ ok: false, error: errorMessage(error) });
		});
}));

app.post("/api/sessions/:key/steer", wrap(async (req, res) => {
	const record = getRecord(req);
	const message = req.body?.message;
	if (typeof message !== "string" || message.trim() === "") throw new HttpError(400, "Message is required");
	const disposition = await record.session.steer(message);
	res.json({ ok: true, disposition });
}));

app.post("/api/sessions/:key/abort", wrap(async (req, res) => {
	const record = getRecord(req);
	record.session.abortRetry();
	record.session.abortCompaction();
	await record.session.abort();
	res.json({ ok: true });
}));

app.post("/api/sessions/:key/model", wrap(async (req, res) => {
	const record = getRecord(req);
	const { provider, id } = req.body ?? {};
	if (typeof provider !== "string" || typeof id !== "string") throw new HttpError(400, "provider and id are required");
	const models = await getModels();
	if (!models.list.some((m) => m.provider === provider && m.id === id)) {
		throw new HttpError(404, "Model is not available");
	}
	const model = modelRuntime.getModel(provider, id);
	if (!model) throw new HttpError(404, "Model not found");
	try {
		await record.session.setModel(model);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	res.json(serializeState(record));
}));

app.post("/api/sessions/:key/thinking", wrap(async (req, res) => {
	const record = getRecord(req);
	const level = req.body?.level;
	if (typeof level !== "string") throw new HttpError(400, "level is required");
	const allowed = record.session.getAvailableThinkingLevels();
	if (!allowed.includes(level)) throw new HttpError(400, `Unsupported thinking level: ${level}`);
	record.session.setThinkingLevel(level);
	res.json(serializeState(record));
}));

app.post("/api/sessions/:key/compact", wrap(async (req, res) => {
	const record = getRecord(req);
	const instructions = typeof req.body?.instructions === "string" ? req.body.instructions : undefined;
	try {
		await record.session.compact(instructions);
		res.json(serializeState(record));
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
}));

app.post("/api/sessions/:key/name", wrap(async (req, res) => {
	const record = getRecord(req);
	const name = req.body?.name;
	if (typeof name !== "string") throw new HttpError(400, "name is required");
	record.session.setSessionName(name.trim().slice(0, 120));
	res.json(serializeState(record));
}));

app.post("/api/sessions/:key/clone", wrap(async (req, res) => {
	const record = getRecord(req);
	const session = record.session;
	if (session.isStreaming || session.isCompacting || session.isRetrying) {
		throw new HttpError(409, "Wait for the current run to finish before cloning");
	}
	const manager = session.sessionManager;
	const leafId = manager.getLeafId();
	const sessionFile = manager.getSessionFile();
	if (!leafId || !sessionFile || !fs.existsSync(sessionFile)) {
		throw new HttpError(400, "Send a message before cloning this session");
	}
	let clonedPath;
	try {
		const source = SessionManager.open(sessionFile, manager.getSessionDir());
		clonedPath = source.createBranchedSession(leafId);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	if (!clonedPath) throw new HttpError(500, "Failed to create the cloned session");
	await replaceSession(record, clonedPath);
	res.json(serializeState(record));
}));

app.get("/api/sessions/:key/tree", wrap(async (req, res) => {
	const record = getRecord(req);
	const manager = record.session.sessionManager;
	const leafId = manager.getLeafId();
	const branchIds = new Set((manager.getBranch() ?? []).map((entry) => entry.id));
	const nodes = manager.getTree().map((node) => serializeTreeNode(node, branchIds));
	res.json({
		sessionId: manager.getSessionId(),
		leafId,
		nodes,
	});
}));

app.post("/api/sessions/:key/tree/navigate", wrap(async (req, res) => {
	const record = getRecord(req);
	const session = record.session;
	const entryId = req.body?.entryId;
	if (typeof entryId !== "string" || entryId === "") throw new HttpError(400, "entryId is required");
	const summarize = Boolean(req.body?.summarize);
	let result;
	try {
		result = await session.navigateTree(entryId, summarize ? { summarize: true } : undefined);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	if (result.cancelled) throw new HttpError(409, "Tree navigation was cancelled");
	broadcast(record, { type: "snapshot", state: serializeState(record) });
	res.json({ ...serializeState(record), editorText: result.editorText ?? null });
}));

app.post("/api/sessions/delete", wrap(async (req, res) => {
	const sessionPath = typeof req.body?.sessionPath === "string" ? req.body.sessionPath : "";
	if (!sessionPath) throw new HttpError(400, "sessionPath is required");
	const { session: match } = await findStoredSession(sessionPath);

	const openRecords = [...sessions.values()].filter((record) => record.session.sessionFile === match.path);
	if (openRecords.some((record) => record.session.isStreaming)) {
		throw new HttpError(409, "Stop the current run before deleting this session");
	}
	for (const record of openRecords) closeRecord(record);
	try {
		fs.unlinkSync(match.path);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	res.json({ ok: true, workspaces: await listWorkspaceGroups() });
}));

app.get("/api/sessions/:key/export", wrap(async (req, res) => {
	const record = getRecord(req);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-export-"));
	const file = path.join(dir, "session.html");
	try {
		await record.session.exportToHtml(file);
	} catch (error) {
		throw new HttpError(400, errorMessage(error));
	}
	const name = `${(record.session.sessionName || "pi-session").replace(/[^\w.-]+/g, "-")}.html`;
	res.download(file, name, () => {
		fs.rm(dir, { recursive: true, force: true }, () => {});
	});
}));

// ---------------------------------------------------------------------------
// Static assets
// ---------------------------------------------------------------------------

const publicDir = path.join(__dirname, "public");
app.use(express.static(publicDir, { extensions: ["html"] }));

const vendor = {
	"/vendor/marked.esm.js": "node_modules/marked/lib/marked.esm.js",
	"/vendor/purify.es.mjs": "node_modules/dompurify/dist/purify.es.mjs",
};
for (const [route, file] of Object.entries(vendor)) {
	app.get(route, (_req, res) => res.sendFile(file, { root: __dirname }));
}

app.use((req, res) => {
	if (req.path.startsWith("/api/")) {
		res.status(404).json({ error: "Not found" });
		return;
	}
	res.sendFile("index.html", { root: publicDir });
});

// Release idle sessions that no browser is watching. The conversation stays on disk and can be
// reopened from the sidebar.
const IDLE_TIMEOUT_MS = 10 * 60_000;
const sweeper = setInterval(() => {
	for (const record of [...sessions.values()]) {
		if (record.clients.size > 0) continue;
		if (!record.session.isIdle) continue;
		if (Date.now() - record.lastActivity < IDLE_TIMEOUT_MS) continue;
		closeRecord(record);
	}
}, 60_000);
sweeper.unref();

// ---------------------------------------------------------------------------
// Listen + shutdown
// ---------------------------------------------------------------------------

function displayUrl() {
	const displayHost = opts.host === "0.0.0.0" || opts.host === "::" ? "localhost" : opts.host;
	return `http://${displayHost}:${opts.port}/`;
}

/** Open a URL in the system browser; never fatal (headless hosts simply ignore it). */
function openBrowser(url) {
	const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
	try {
		const child = spawn(command, [url], { stdio: "ignore", detached: true });
		child.on("error", () => {});
		child.unref();
	} catch {
		// ignore: no browser available
	}
}

/** Is the thing listening at this URL another pi web instance? */
async function isPilotInstance(url) {
	const candidates = [url];
	try {
		// `localhost` may resolve to ::1 while the running server is bound to 0.0.0.0 only.
		const fallback = new URL(url);
		if (fallback.hostname === "localhost") {
			fallback.hostname = "127.0.0.1";
			candidates.push(fallback.href);
		}
	} catch {
		// keep the original URL only
	}
	for (const candidate of candidates) {
		if (await probePilot(candidate)) return true;
	}
	return false;
}

async function probePilot(url) {
	const probe = { signal: AbortSignal.timeout(3000) };
	try {
		const health = await fetch(new URL("api/health", url), probe);
		if (health.ok && (await health.json())?.app === APP_ID) return true;
	} catch {
		return false;
	}
	// Fallback for instances built before /api/health existed: recognise the UI by its title.
	try {
		const page = await fetch(url, probe);
		if (!page.ok) return false;
		return (await page.text()).includes("<title>pi web</title>");
	} catch {
		return false;
	}
}

// Use http.createServer(app) instead of app.listen(): Express 5 also calls the listen callback on
// 'error' (e.g. EADDRINUSE), which would print the banner and open a browser for a failed start.
const server = http.createServer(app);
server.listen(opts.port, opts.host, () => {
	const url = displayUrl();
	console.log("");
	console.log("  π  pi web");
	console.log(`     ${url}`);
	console.log(`     workspace: ${findWorkspaceByPath(START_CWD)?.path ?? START_CWD}`);
	if (workspaces.length > 1) console.log(`     registered workspaces: ${workspaces.length}`);
	if (opts.host !== "127.0.0.1" && opts.host !== "localhost" && opts.host !== "::1") {
		console.log("     warning: listening on a non-loopback interface; anyone who can reach this port can use the agent.");
	}
	console.log("");
	if (opts.open) openBrowser(url);
});

server.on("error", (error) => {
	if (error.code === "EADDRINUSE") {
		// The port may belong to an instance we already started: reuse it and jump to the web UI
		// instead of failing (checked asynchronously since it needs a network round trip).
		isPilotInstance(displayUrl()).then((reusable) => {
			if (!reusable) die(`Port ${opts.port} is already in use. Try --port <port>.`);
			const url = displayUrl();
			console.log("");
			console.log("  π  pi web — already running");
			console.log(`     ${url}`);
			console.log("");
			if (opts.open) openBrowser(url);
			process.exit(0);
		});
		return;
	}
	die(errorMessage(error));
});

let shuttingDown = false;
async function shutdown(signal) {
	if (shuttingDown) process.exit(1);
	shuttingDown = true;
	console.log(`\n${signal} received, shutting down...`);
	server.close();
	for (const record of [...sessions.values()]) closeRecord(record);
	try {
		await modelRuntime.settleCredentialWrites?.();
	} catch {
		// ignore
	}
	process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
