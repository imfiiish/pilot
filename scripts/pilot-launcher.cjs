/**
 * pilot launcher — entry point of the single executable application.
 *
 * The executable embeds a gzipped archive of the whole app runtime (server.mjs, public/,
 * node_modules/). On first run it is unpacked into the user cache dir, then server.mjs is
 * imported from there, so the app behaves exactly like `npm start` — only the working
 * directory is taken from wherever you invoke `pilot`.
 *
 * NOTE: this file must stay dependency-free (node builtins only) — it runs inside the SEA
 * snapshot, where only the archiver payload is available.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const BUILD_ID = "__BUILD_ID__";
const ASSET = "app.bin";
const MAGIC = "PILOT01";

function cacheRoot() {
	const base = process.env.PILOT_CACHE_DIR || process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
	return path.join(base, "pilot");
}

function readArchive() {
	const sea = require("node:sea");
	if (!sea.isSea()) return null;
	const raw = Buffer.from(sea.getRawAsset(ASSET));
	return zlib.gunzipSync(raw);
}

function extract(buf, dest) {
	if (buf.subarray(0, MAGIC.length).toString("latin1") !== MAGIC) {
		throw new Error("corrupted runtime archive");
	}
	let off = MAGIC.length;
	const headerLen = buf.readUInt32LE(off);
	off += 4;
	const entries = JSON.parse(buf.subarray(off, off + headerLen).toString("utf8"));
	off += headerLen;

	for (const entry of entries) {
		const target = path.join(dest, entry.p);
		const mode = entry.m | 0o600;
		if (entry.t === "d") {
			fs.mkdirSync(target, { recursive: true, mode: mode | 0o700 });
			continue;
		}
		fs.mkdirSync(path.dirname(target), { recursive: true });
		if (entry.t === "l") {
			try {
				fs.symlinkSync(entry.l, target);
			} catch {
				// best effort: dangling/duplicate links are harmless
			}
			continue;
		}
		const data = buf.subarray(off, off + entry.s);
		off += entry.s;
		fs.writeFileSync(target, data, { mode });
		try {
			fs.chmodSync(target, mode);
		} catch {
			// ignore
		}
	}
}

function pruneStale(root, keep) {
	let names;
	try {
		names = fs.readdirSync(root);
	} catch {
		return;
	}
	const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
	for (const name of names) {
		if (name === keep) continue;
		try {
			const marker = fs.statSync(path.join(root, name, ".pilot-ok"));
			if (marker.mtimeMs < cutoff) fs.rmSync(path.join(root, name), { recursive: true, force: true });
		} catch {
			// not one of ours / already gone
		}
	}
}

function ensureRuntime() {
	const root = cacheRoot();
	const dir = path.join(root, BUILD_ID);
	const marker = path.join(dir, ".pilot-ok");
	if (fs.existsSync(marker) && fs.existsSync(path.join(dir, "server.mjs"))) {
		const now = new Date();
		try {
			fs.utimesSync(marker, now, now);
		} catch {
			// ignore
		}
		pruneStale(root, BUILD_ID);
		return dir;
	}

	const buf = readArchive();
	if (!buf) {
		// Running from source (node scripts/pilot-launcher.cjs) — use the repo checkout.
		return path.join(__dirname, "..");
	}

	const tmp = `${dir}.tmp-${process.pid}`;
	process.stderr.write(`pilot: unpacking runtime to ${dir} (first run only)…\n`);
	fs.rmSync(tmp, { recursive: true, force: true });
	fs.mkdirSync(tmp, { recursive: true });
	extract(buf, tmp);
	fs.writeFileSync(path.join(tmp, ".pilot-ok"), BUILD_ID);
	fs.rmSync(dir, { recursive: true, force: true });
	try {
		fs.renameSync(tmp, dir);
	} catch (error) {
		fs.rmSync(tmp, { recursive: true, force: true });
		if (!fs.existsSync(marker)) throw error;
	}
	pruneStale(root, BUILD_ID);
	return dir;
}

const runtimeDir = ensureRuntime();

// Let server.mjs know it runs as the standalone app: it then opens the browser by default.
process.env.PILOT_LAUNCHED = "1";

// server.mjs parses process.argv.slice(2). Depending on the Node version, a SEA binary either
// sets argv[1] to the binary path (newer) or to the first user argument (older), so normalise.
const invokedAs = process.argv[1];
const isSelf = invokedAs !== undefined && path.basename(invokedAs) === path.basename(process.execPath);
if (!isSelf) process.argv.splice(1, 0, process.execPath);

// Deliberately a require(): the SEA main script may only import() builtin modules, so the real
// entry point is imported from the extracted bootstrap, which runs as a normal on-disk module.
const { createRequire } = require("node:module");
createRequire(path.join(runtimeDir, "bootstrap.cjs"))("./bootstrap.cjs");
