// Checks a Set written offline (by a person or another AI) and, with --publish, adds it to the bank.
// Needs no running server, no model and no API key: every check here is deterministic code the
// generation pipeline also runs. The model-judged checks (verification of explanations, difficulty
// remediation) do not run, so a draft is only as good as its author's own review.
//
//   npx tsx --env-file=.env scripts/offline-add-set.ts <draft.json>             check only
//   npx tsx --env-file=.env scripts/offline-add-set.ts <draft.json> --publish   check, then add
//
// A draft is one JSON file in the shape the app's own GENERATE call returns for its kind (the
// *GenerationInputSchema in shared/src/schemas). The server-owned fields (id, source, createdAt,
// generationPlan, audio, audioProfile) may be left out or given placeholders; they are replaced.
//
// --publish for Writing writes the Set into the bank. For Speaking and Listening it stages the Set in
// data/outbox/<setId>/ with a manifest of audio clips to voice, and prints the next command
// (scripts/offline-tts.ts). Reading drafts are not supported yet. Exit codes: 0 fine, 1 refused.
import crypto from "node:crypto";
import fs from "node:fs";
import {
  AnySetSchema,
  ListeningGenerationInputSchema,
  SpeakingGenerationInputSchema,
  WritingGenerationInputSchema,
  toPersistedWritingSet,
  type AnySet,
} from "@toefl-prep/shared";
import { buildASentenceViolations } from "../server/src/services/buildASentenceConformance.js";
import { validateItemIds } from "../server/src/services/generationCandidateLoop.js";
import { assignSpeakerRendering, deterministicListeningPreChecks } from "../server/src/services/listeningGenerator.js";
import { buildRenderPlan, listeningClipIdProblem } from "../server/src/services/listeningAudioRenderer.js";
import { compareListeningModuleDifficulty, moduleDifficultyDetail } from "../server/src/services/moduleDifficulty.js";
import { writeOutbox } from "../server/src/services/offlineTts.js";
import { speakingClipIdProblem } from "../server/src/services/speakingAudioRenderer.js";
import { listenAndRepeatViolations } from "../server/src/services/speakingConformance.js";
import { setStore } from "../server/src/services/setStore.js";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const publish = args.includes("--publish");
if (!file) throw new Error("usage: offline-add-set.ts <draft.json> [--publish]");

const problems: string[] = [];
const notes: string[] = [];
const fail = (message: string): void => void problems.push(message);

let raw: Record<string, unknown>;
try {
  raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
} catch (error) {
  console.log(`cannot read ${file} as JSON: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
const kind = raw.kind;
const prefix = { speaking: "spk", writing: "wri", listening: "lsn" } as const;
if (kind !== "speaking" && kind !== "writing" && kind !== "listening") {
  console.log(`"kind" must be speaking, writing or listening (got ${JSON.stringify(kind)}); reading drafts are not supported yet`);
  process.exit(1);
}
const setId = `${prefix[kind]}-${crypto.randomUUID().slice(0, 8)}`;
const server = { id: setId, source: "imported", createdAt: new Date().toISOString() };
const placeholder = { ...raw, ...server };

// Runs a check that throws, reporting its message instead of crashing.
const attempt = (label: string, check: () => void): void => {
  try {
    check();
  } catch (error) {
    fail(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
};
const zodProblems = (error: unknown): string =>
  error && typeof error === "object" && "issues" in error
    ? (error as { issues: { path: PropertyKey[]; message: string }[] }).issues
        .slice(0, 12).map((i) => `${i.path.map(String).join(".")}: ${i.message}`).join("\n  ")
    : String(error);

let set: AnySet | undefined;
if (kind === "speaking") {
  const parsed = SpeakingGenerationInputSchema.safeParse(placeholder);
  if (!parsed.success) fail(`schema:\n  ${zodProblems(parsed.error)}`);
  else {
    attempt("item ids", () => validateItemIds(parsed.data));
    const clip = speakingClipIdProblem(parsed.data);
    if (clip) fail(`clip names: ${clip}`);
    for (const v of listenAndRepeatViolations(parsed.data.listenAndRepeat.items)) {
      notes.push(`listen-and-repeat ${v.kind}: ${JSON.stringify(v)}`);
    }
    set = AnySetSchema.parse({ ...parsed.data, advisoryNotes: [] });
  }
} else if (kind === "listening") {
  const parsed = ListeningGenerationInputSchema.safeParse(placeholder);
  if (!parsed.success) fail(`schema:\n  ${zodProblems(parsed.error)}`);
  else {
    // Casts every speaker's voice and provider; accents are replaced again when the Set is staged.
    const candidate = assignSpeakerRendering(parsed.data);
    attempt("item ids", () => validateItemIds(candidate));
    const clip = listeningClipIdProblem(candidate);
    if (clip) fail(`clip names: ${clip}`);
    const difficulty = compareListeningModuleDifficulty(candidate);
    if (!difficulty.upperIsHarder) fail(`difficulty: ${moduleDifficultyDetail(difficulty)}`);
    attempt("content gate", () => deterministicListeningPreChecks(candidate));
    attempt("audio plan", () => void buildRenderPlan(AnySetSchema.parse({ ...candidate, advisoryNotes: [] }) as never));
    set = AnySetSchema.parse({ ...candidate, advisoryNotes: [] });
  }
} else {
  const parsed = WritingGenerationInputSchema.safeParse(placeholder);
  if (!parsed.success) fail(`schema:\n  ${zodProblems(parsed.error)}`);
  else {
    const persisted = toPersistedWritingSet(parsed.data);
    attempt("item ids", () => validateItemIds(persisted));
    for (const v of buildASentenceViolations(persisted)) notes.push(`build-a-sentence ${v.kind}: ${JSON.stringify(v)}`);
    set = AnySetSchema.parse({ ...persisted, advisoryNotes: [] });
  }
}

for (const note of notes) console.log(`note   ${note}`);
for (const problem of problems) console.log(`FAIL   ${problem}`);
if (problems.length > 0 || !set) {
  console.log(`\nnot added: ${problems.length} problem(s). Fix the draft and check again.`);
  process.exit(1);
}
console.log(`\n${kind} draft passes the deterministic checks${notes.length > 0 ? ` (${notes.length} note(s) above)` : ""}.`);
if (!publish) {
  console.log("Nothing written. Add --publish to add it.");
  process.exit(0);
}

if (set.kind === "writing") {
  const done = await setStore.publish({ kind: "writing", setId, set });
  if (!done) throw new Error("publication was refused");
  console.log(`published ${setId}`);
} else if (set.kind === "listening" || set.kind === "speaking") {
  const { dir } = writeOutbox(set);
  console.log(`staged ${setId} in ${dir}`);
  console.log(`Voice the clips in manifest.json, then: npx tsx --env-file=.env scripts/offline-tts.ts ${setId} <folder-or-zip>`);
}
