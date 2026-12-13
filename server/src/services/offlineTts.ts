import fs from "node:fs";
import path from "node:path";
import {
  AnySetSchema,
  type AnySet,
  type ListeningModule,
  type ListeningSet,
  type SpeakingSet,
} from "@toefl-prep/shared";
import { config } from "../lib/config.js";
import { assessPace, countEnglishWords, targetDurationSec, type PaceBand } from "./audioPace.js";
import {
  buildRenderPlan,
  deliveryNotes as listeningDeliveryNotes,
  LISTENING_ROLE_POLICY,
  spokenWordCount,
} from "./listeningAudioRenderer.js";
import { buildSpeakingRenderPlan, deliveryNotes as speakingDeliveryNotes } from "./speakingAudioRenderer.js";
import { profileForSetId } from "./speakingAudioProfile.js";
import type { TtsRequest } from "./tts.js";

// Offline text-to-speech (TTS_BACKEND=offline): instead of synthesizing a Set's clips, generation
// stops after verification and writes an outbox for a person to voice by other means. The outbox is
// data/outbox/<setId>/, holding set.json (the verified Set, no audio yet) and manifest.json (one
// entry per clip: file name, transcript, speakers, pace band). The voiced mp3s come back as a folder
// or zip, and scripts/offline-tts.ts renders the Set from them through the SAME renderers the
// Gemini path uses, so the pace measurement, the take manifest and the audio profile are not a second
// implementation. Nothing here spends a provider call.

export type OfflineVoice = "male_us" | "female_us";

export type OfflineManifestItem = {
  /** The name the clip must have in data/audio/stimuli/<setId>/, extension included. */
  file: string;
  type:
    | "listen_choose"
    | "dialogue"
    | "announcement"
    | "lecture"
    | "listen_repeat"
    | "interview"
    | "intro"
    | "briefing";
  /** Words that count toward pace: a dialogue's `Name:` prefixes are not spoken, so not counted. */
  wordCount: number;
  targetWpm: number;
  wpmRange: [number, number];
  targetDurationSec: number;
  speakers: { name: string; voice: OfflineVoice }[];
  style: string;
  transcript: string;
};

export type OfflineManifest = {
  setId: string;
  kind: "speaking" | "listening";
  /** How the app measures a clip, so the voicing side can aim at the same number. */
  pace: string;
  items: OfflineManifestItem[];
};

const PACE_NOTE =
  "wpm = wordCount / speech seconds * 60, where speech seconds is the file's duration less the " +
  "silence at each end (interior pauses count). The app re-measures every file itself.";

export class OfflineTtsExportedError extends Error {
  constructor(public readonly setId: string, public readonly dir: string) {
    super(
      `Offline TTS: Set ${setId} was written to ${dir} and not published. Voice the clips listed in ` +
        `manifest.json, then run: npx tsx --env-file=.env scripts/offline-tts.ts ${setId} <folder-or-zip>`,
    );
    this.name = "OfflineTtsExportedError";
  }
}

export function outboxDir(setId: string): string {
  return path.join(config.dataDir, "outbox", setId);
}

const bandOf = (band: PaceBand): { targetWpm: number; wpmRange: [number, number] } => ({
  targetWpm: band.targetWpm,
  wpmRange: [band.minWpm, band.maxWpm],
});

function voiceOf(gender: "male" | "female"): OfflineVoice {
  return gender === "male" ? "male_us" : "female_us";
}

function listeningModules(set: ListeningSet): ListeningModule[] {
  return [set.router, set.lowerModule, set.upperModule];
}

function listeningItems(set: ListeningSet): OfflineManifestItem[] {
  const speakerById = new Map<string, { role: string; gender: "male" | "female" }>();
  const conversationSpeakers = new Map<string, readonly { gender: "male" | "female" }[]>();
  for (const module of listeningModules(set)) {
    for (const item of module.listenChoose) speakerById.set(item.speaker.id, item.speaker);
    for (const announcement of module.announcements) speakerById.set(announcement.speaker.id, announcement.speaker);
    for (const talk of module.academicTalks) speakerById.set(talk.speaker.id, talk.speaker);
    for (const conversation of module.conversations) conversationSpeakers.set(conversation.id, conversation.speakers);
  }
  const typeOfRole = {
    "lcr-utterance": "listen_choose",
    conversation: "dialogue",
    announcement: "announcement",
    "academic-talk": "lecture",
  } as const;
  return buildRenderPlan(set).map((clip): OfflineManifestItem => {
    const band = LISTENING_ROLE_POLICY[clip.role];
    const words = spokenWordCount(clip.text, clip.speakers);
    let speakers: OfflineManifestItem["speakers"];
    if (clip.speakers) {
      const genders = conversationSpeakers.get(clip.stimulusId);
      if (!genders || genders.length !== 2) throw new Error(`offline TTS: conversation "${clip.stimulusId}" has no speaker pair`);
      speakers = clip.speakers.map((speaker, index) => ({ name: speaker.speaker, voice: voiceOf(genders[index]!.gender) }));
    } else {
      const speaker = speakerById.get(clip.speakerId);
      if (!speaker) throw new Error(`offline TTS: clip "${clip.file}" names an unknown speaker`);
      speakers = [{ name: speaker.role.trim() || "Speaker", voice: voiceOf(speaker.gender) }];
    }
    return {
      file: path.posix.basename(clip.file),
      type: typeOfRole[clip.role],
      wordCount: words,
      ...bandOf(band),
      targetDurationSec: Number(targetDurationSec(words, band).toFixed(1)),
      speakers,
      style: `${listeningDeliveryNotes(clip).style}; clear American English`,
      transcript: clip.text,
    };
  });
}

function speakingItems(set: SpeakingSet): OfflineManifestItem[] {
  const typeOfRole = {
    "lr-briefing": "briefing",
    "lr-item": "listen_repeat",
    "interview-intro": "intro",
    "interview-question": "interview",
  } as const;
  // One voice per half, as the Gemini profile does, but fixed to the two this path offers: the
  // interviewer is the female voice, the Listen and Repeat model speaker the male one.
  const voiceFor = { "lr-briefing": "male_us", "lr-item": "male_us", "interview-intro": "female_us", "interview-question": "female_us" } as const;
  const nameFor = { "lr-briefing": "Narrator", "lr-item": "Narrator", "interview-intro": "Interviewer", "interview-question": "Interviewer" } as const;
  return buildSpeakingRenderPlan(set, profileForSetId(set.id)).map((clip): OfflineManifestItem => {
    const words = countEnglishWords(clip.text);
    return {
      file: clip.file,
      type: typeOfRole[clip.role],
      wordCount: words,
      ...bandOf(clip.band),
      targetDurationSec: Number(targetDurationSec(words, clip.band).toFixed(1)),
      speakers: [{ name: nameFor[clip.role], voice: voiceFor[clip.role] }],
      style: `${speakingDeliveryNotes(clip).style}; clear American English`,
      transcript: clip.text,
    };
  });
}

export function buildOfflineManifest(set: ListeningSet | SpeakingSet): OfflineManifest {
  return {
    setId: set.id,
    kind: set.kind,
    pace: PACE_NOTE,
    items: set.kind === "listening" ? listeningItems(set) : speakingItems(set),
  };
}

/**
 * Listening speakers are voiced by two American voices here, so the staged Set says so: its avatar
 * cards would otherwise name a British or Australian accent the audio does not have.
 */
function withAmericanAccents(set: ListeningSet): ListeningSet {
  const speaker = <T extends { accent: string }>(s: T): T => ({ ...s, accent: "north-american" });
  const module = (m: ListeningModule): ListeningModule => ({
    ...m,
    listenChoose: m.listenChoose.map((item) => ({ ...item, speaker: speaker(item.speaker) })),
    conversations: m.conversations.map((c) => ({ ...c, speakers: c.speakers.map(speaker) })),
    announcements: m.announcements.map((a) => ({ ...a, speaker: speaker(a.speaker) })),
    academicTalks: m.academicTalks.map((t) => ({ ...t, speaker: speaker(t.speaker) })),
  });
  return { ...set, router: module(set.router), lowerModule: module(set.lowerModule), upperModule: module(set.upperModule) };
}

/**
 * Writes the outbox for a verified Set and returns the Set as staged. Refuses to overwrite an
 * existing outbox: a Set id is minted once per run, so one that exists is somebody's work.
 */
export function writeOutbox(set: ListeningSet | SpeakingSet): { dir: string; set: ListeningSet | SpeakingSet } {
  const staged = set.kind === "listening" ? withAmericanAccents(set) : set;
  const manifest = buildOfflineManifest(staged);
  const dir = outboxDir(set.id);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "set.json"), JSON.stringify(staged, null, 2));
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return { dir, set: staged };
}

export function readOutbox(setId: string): { set: ListeningSet | SpeakingSet; manifest: OfflineManifest; dir: string } {
  const dir = outboxDir(setId);
  const read = (name: string): unknown => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      throw new Error(`offline TTS: no ${name} in ${dir} (was the Set exported with TTS_BACKEND=offline?)`);
    }
  };
  const set: AnySet = AnySetSchema.parse(read("set.json"));
  if (set.kind !== "listening" && set.kind !== "speaking") throw new Error(`offline TTS: ${setId} is a ${set.kind} Set`);
  if (set.id !== setId) throw new Error("offline TTS: set.json does not match its directory");
  return { set, manifest: read("manifest.json") as OfflineManifest, dir };
}

/** The clip file an outPath the renderers pass to `synthesize` is the FIRST take of, if it is one. */
function firstTakeFile(outPath: string): string | undefined {
  // Both renderers write the first take to `.<file>.tmp` and corrective takes to `.<file>.retake*.tmp`.
  return /^\.(.+\.mp3)\.tmp$/u.exec(path.basename(outPath))?.[1];
}

/**
 * A `synthesize` that copies the voiced file instead of calling a provider. The first take is the
 * file from `inboxDir`; a corrective take is refused, which the pace loop reads as a failed retake
 * and keeps the first (audioPaceCorrection.ts): there is nobody to re-voice a clip mid-render, and
 * the import script reports every out-of-band file beforehand so it can be redone and imported again.
 */
export function inboxSynthesize(inboxDir: string): (request: TtsRequest, outPath: string) => Promise<void> {
  return async (_request, outPath) => {
    const file = firstTakeFile(outPath);
    if (!file) throw new Error("offline TTS has no corrective takes");
    const source = path.join(inboxDir, file);
    if (!fs.existsSync(source)) throw new Error(`offline TTS: ${file} is missing from the inbox`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.copyFileSync(source, outPath);
  };
}

export type InboxRow = {
  file: string;
  type: OfflineManifestItem["type"];
  status: "pass" | "warn" | "missing" | "malfunction";
  wordCount: number;
  targetWpm: number;
  wpmRange: [number, number];
  wpm?: number;
  durationSec?: number;
};

/**
 * Checks every manifest file against the inbox, measuring each one here rather than trusting any
 * report that came with the audio. `missing` and `malfunction` (a truncated or stuck clip) block
 * publication; `warn` (out of band) is the renderers' advisory tier and does not, unless the caller
 * decides otherwise, since a published Set is never edited.
 */
export async function checkInbox(
  manifest: OfflineManifest,
  inboxDir: string,
  probeDuration: (filePath: string) => Promise<number>,
): Promise<InboxRow[]> {
  const rows: InboxRow[] = [];
  for (const item of manifest.items) {
    const base = { file: item.file, type: item.type, wordCount: item.wordCount, targetWpm: item.targetWpm, wpmRange: item.wpmRange };
    const filePath = path.join(inboxDir, item.file);
    if (!fs.existsSync(filePath)) {
      rows.push({ ...base, status: "missing" });
      continue;
    }
    const band: PaceBand = { targetWpm: item.targetWpm, minWpm: item.wpmRange[0], maxWpm: item.wpmRange[1] };
    try {
      const durationSec = await probeDuration(filePath);
      const assessment = assessPace({ wordCount: item.wordCount, durationSec, band });
      rows.push({
        ...base,
        status: assessment.verdict === "in-band" ? "pass" : assessment.verdict === "malfunction" ? "malfunction" : "warn",
        wpm: Number(assessment.wpm.toFixed(1)),
        durationSec: Number(assessment.durationSec.toFixed(2)),
      });
    } catch {
      rows.push({ ...base, status: "malfunction" });
    }
  }
  return rows;
}
