// Publishes a Set that was staged by an offline TTS export (TTS_BACKEND=offline), from clips voiced
// elsewhere. Needs no running server and no provider key: it measures each mp3 with ffprobe/ffmpeg,
// then renders and publishes through the same renderers a Gemini run uses.
//
//   npx tsx --env-file=.env scripts/offline-tts.ts <setId> <folder-or-zip> [--check] [--accept-warnings]
//
// The manifest to voice is data/outbox/<setId>/manifest.json. Every file it names must be in the
// folder or zip (any subfolder; only the names in the manifest are read). Exit codes: 0 published
// (or --check found nothing wrong), 1 a file is missing or unusable, 2 files are out of their pace
// band and --accept-warnings was not given. A published Set is never edited, so out-of-band clips
// are listed for re-voicing first; import again once they are replaced.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { checkInbox, outboxDir, readOutbox } from "../server/src/services/offlineTts.js";
import { probeSpeechDurationSec } from "../server/src/services/transcode.js";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const [setId, source] = args.filter((a) => !a.startsWith("--"));
if (!setId || !source || !/^[A-Za-z0-9_-]+$/.test(setId)) {
  throw new Error("usage: offline-tts.ts <setId> <folder-or-zip> [--check] [--accept-warnings]");
}

const { manifest } = readOutbox(setId);
const wanted = new Set(manifest.items.map((item) => item.file));

// A zip is unpacked by the system `tar` (bsdtar reads zips; it ships with Windows 10+ and macOS) into
// a scratch folder, so no unzip dependency is added. Nothing outside the manifest's names is copied.
let readFrom = path.resolve(source);
if (!fs.existsSync(readFrom)) throw new Error(`not found: ${readFrom}`);
const inbox = path.join(outboxDir(setId), "inbox");
fs.rmSync(inbox, { recursive: true, force: true });
fs.mkdirSync(inbox, { recursive: true });
if (fs.statSync(readFrom).isFile()) {
  const scratch = path.join(outboxDir(setId), "unzipped");
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(scratch, { recursive: true });
  // On Windows, the System32 tar is bsdtar; a `tar` earlier on PATH (Git's GNU tar) cannot read zips.
  const tar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const result = spawnSync(tar, ["-xf", readFrom, "-C", scratch], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`could not unpack the zip with tar: ${result.stderr || result.error}`);
  readFrom = scratch;
}
const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]
  );
for (const file of walk(readFrom)) {
  if (wanted.has(path.basename(file))) fs.copyFileSync(file, path.join(inbox, path.basename(file)));
}
fs.rmSync(path.join(outboxDir(setId), "unzipped"), { recursive: true, force: true });

const rows = await checkInbox(manifest, inbox, probeSpeechDurationSec);
const pad = (value: unknown, width: number): string => String(value ?? "-").padEnd(width);
console.log(`${pad("file", 22)}${pad("status", 11)}${pad("wpm", 8)}${pad("range", 11)}target`);
for (const row of rows) {
  console.log(`${pad(row.file, 22)}${pad(row.status, 11)}${pad(row.wpm, 8)}${pad(row.wpmRange.join("-"), 11)}${row.targetWpm}`);
}
const names = (status: string): string[] => rows.filter((row) => row.status === status).map((row) => row.file);
const missing = names("missing");
const broken = names("malfunction");
const warn = names("warn");
console.log(`\n${rows.length - missing.length - broken.length - warn.length} pass, ${warn.length} out of band, ${missing.length} missing, ${broken.length} unusable`);
if (missing.length > 0) console.log(`missing: ${missing.join(", ")}`);
if (broken.length > 0) console.log(`unusable (truncated, empty or stuck): ${broken.join(", ")}`);
if (warn.length > 0) console.log(`out of band, to re-voice: ${warn.join(", ")}`);
if (missing.length > 0 || broken.length > 0) {
  console.log("Not published.");
  process.exit(1);
}
if (flags.has("--check")) process.exit(0);
if (warn.length > 0 && !flags.has("--accept-warnings")) {
  console.log("Not published. Re-voice the files above and import again, or pass --accept-warnings to publish as they are.");
  process.exit(2);
}

// After the checks, so a bad folder is reported without opening the database. The same two sinks
// scripts/generate-set.ts installs, so the clip measurements are recorded.
const { openDb } = await import("../server/src/db/db.js");
const { createSqliteStores } = await import("../server/src/db/stores/index.js");
const { createRepoClipMeasurementSink, setClipMeasurementSink } = await import("../server/src/services/clipMeasurementLog.js");
const { createRepoModelCallSink, setModelCallSink } = await import("../server/src/services/modelCallLog.js");
const { publishOfflineSet } = await import("../server/src/services/generator.js");
const stores = createSqliteStores(openDb());
setModelCallSink(createRepoModelCallSink(stores.diagnostics));
setClipMeasurementSink(createRepoClipMeasurementSink(stores.clipMeasurements));

await publishOfflineSet(setId, inbox);
console.log("published", setId);
