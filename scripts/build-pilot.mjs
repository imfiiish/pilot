#!/usr/bin/env node
/**
 * Build the single-file `pilot` executable.
 *
 *   npm run build:binary            → dist/pilot
 *   npm run build:binary -- --install  (also copy to ~/.local/bin/pilot)
 *
 * How it works:
 *   1. collect server.mjs + public/ + prod node_modules into a gzipped archive
 *   2. bake the archive into a Node SEA (single executable application) as an asset
 *   3. the launcher unpacks it into ~/.cache/pilot/<build id> on first run and boots the server
 *
 * The result is a standalone binary: copy it anywhere and run `pilot` from any directory.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD_DIR = path.join(ROOT, "dist", "pilot-build");
const STAGE = path.join(BUILD_DIR, "stage");
const ARCHIVE = path.join(BUILD_DIR, "app.bin");
const LAUNCHER = path.join(BUILD_DIR, "launcher.cjs");
const CONFIG = path.join(BUILD_DIR, "sea-config.json");
const OUTPUT = path.join(ROOT, "dist", "pilot");

const MAGIC = "PILOT01";

// Packages only needed for development (or other platforms) — keep the binary lean.
const EXCLUDE = new Set([
	"esbuild",
	"@esbuild",
	"@types",
	".bin",
	".cache",
	".package-lock.json",
]);
const EXCLUDE_SUFFIX = [/\.map$/, /\.ts$/, /\.d\.mts$/, /\.tgz$/];

function log(message) {
	console.log(`[pilot] ${message}`);
}

function sizeLabel(bytes) {
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function copyRuntime() {
	fs.mkdirSync(STAGE, { recursive: true });
	for (const name of ["server.mjs", "package.json", "inspect-image.mjs"]) {
		fs.copyFileSync(path.join(ROOT, name), path.join(STAGE, name));
	}
	fs.copyFileSync(path.join(ROOT, "scripts", "pilot-bootstrap.cjs"), path.join(STAGE, "bootstrap.cjs"));
	fs.cpSync(path.join(ROOT, "public"), path.join(STAGE, "public"), { recursive: true });
	fs.cpSync(path.join(ROOT, "node_modules"), path.join(STAGE, "node_modules"), {
		recursive: true,
		dereference: false,
		filter: (src) => {
			const rel = path.relative(path.join(ROOT, "node_modules"), src);
			if (!rel) return true;
			const parts = rel.split(path.sep);
			if (parts.some((part) => EXCLUDE.has(part))) return false;
			if (EXCLUDE_SUFFIX.some((pattern) => pattern.test(rel))) return false;
			return true;
		},
	});
}

/** Walk the staging tree, emitting {type, rel, size, mode, link} records in a stable order. */
function collect(dir, rel = "", out = []) {
	const entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
	for (const entry of entries) {
		const child = rel ? path.join(rel, entry.name) : entry.name;
		const absolute = path.join(dir, child);
		const stat = fs.lstatSync(absolute);
		const mode = stat.mode & 0o777;
		if (stat.isDirectory()) {
			out.push({ t: "d", p: child, m: mode });
			collect(dir, child, out);
		} else if (stat.isSymbolicLink()) {
			out.push({ t: "l", p: child, m: mode, l: fs.readlinkSync(absolute) });
		} else if (stat.isFile()) {
			out.push({ t: "f", p: child, m: mode, s: stat.size });
		}
	}
	return out;
}

async function writeArchive() {
	const entries = collect(STAGE);
	const header = Buffer.from(JSON.stringify(entries.map(({ t, p, m, s, l }) => ({ t, p, m, s, l }))), "utf8");
	const head = Buffer.alloc(MAGIC.length + 4);
	head.write(MAGIC, 0, "latin1");
	head.writeUInt32LE(header.length, MAGIC.length);

	// Stream: head + header + file bodies → gzip → app.bin (the tarball never lives in memory).
	const { once } = await import("node:events");
	const { pipeline } = await import("node:stream/promises");
	const gzip = zlib.createGzip({ level: 9 });
	const done = pipeline(gzip, fs.createWriteStream(ARCHIVE));

	const write = async (chunk) => {
		if (!gzip.write(chunk)) await once(gzip, "drain");
	};
	await write(head);
	await write(header);
	for (const entry of entries) {
		if (entry.t !== "f" || entry.s === 0) continue;
		await write(fs.readFileSync(path.join(STAGE, entry.p)));
	}
	gzip.end();
	await done;
	return entries.length;
}

function hashFile(file) {
	const hash = crypto.createHash("sha256");
	const fd = fs.openSync(file, "r");
	const buffer = Buffer.allocUnsafe(1 << 20);
	let read;
	while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
	fs.closeSync(fd);
	return hash.digest("hex");
}

function buildExecutable(buildId) {
	const launcher = fs.readFileSync(path.join(ROOT, "scripts", "pilot-launcher.cjs"), "utf8");
	fs.writeFileSync(LAUNCHER, launcher.replace("__BUILD_ID__", buildId));
	fs.writeFileSync(
		CONFIG,
		JSON.stringify(
			{
				main: "launcher.cjs",
				output: OUTPUT,
				disableExperimentalSEAWarning: true,
				assets: { "app.bin": ARCHIVE },
			},
			null,
			"\t",
		),
	);
	fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
	fs.rmSync(OUTPUT, { force: true });
	log("building single executable application (node --build-sea)…");
	const result = spawnSync(process.execPath, [`--build-sea=${CONFIG}`], { cwd: BUILD_DIR, stdio: "inherit" });
	if (result.status !== 0) throw new Error(`node --build-sea failed with status ${result.status}`);
	fs.chmodSync(OUTPUT, 0o755);
}

function installBinary() {
	const target = path.join(os.homedir(), ".local", "bin", "pilot");
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.copyFileSync(OUTPUT, target);
	fs.chmodSync(target, 0o755);
	log(`installed → ${target}`);
}

async function main() {
	fs.rmSync(BUILD_DIR, { recursive: true, force: true });
	fs.mkdirSync(BUILD_DIR, { recursive: true });

	log("collecting runtime (server.mjs, public/, node_modules)…");
	copyRuntime();

	log("compressing runtime archive…");
	const count = await writeArchive();
	const buildId = hashFile(ARCHIVE).slice(0, 16);
	log(`archive: ${sizeLabel(fs.statSync(ARCHIVE).size)} · ${count} entries · build ${buildId}`);

	buildExecutable(buildId);
	log(`done: ${OUTPUT} (${sizeLabel(fs.statSync(OUTPUT).size)})`);

	if (process.argv.includes("--install")) installBinary();

	// Keep only the final binary; staging + archive are throwaway.
	fs.rmSync(STAGE, { recursive: true, force: true });
	fs.rmSync(ARCHIVE, { force: true });
}

main().catch((error) => {
	console.error(`[pilot] build failed: ${error?.stack || error}`);
	process.exit(1);
});
