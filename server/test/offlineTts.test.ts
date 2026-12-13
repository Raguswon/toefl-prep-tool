import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AnySetSchema } from "@toefl-prep/shared";
import { buildOfflineManifest, checkInbox, inboxSynthesize } from "../src/services/offlineTts.js";

// A banked Set read straight from the repo's bank: the manifest builder is pure, so nothing is written.
const bank = path.resolve(__dirname, "../../data/question-sets");
const load = (file: string) => AnySetSchema.parse(JSON.parse(fs.readFileSync(path.join(bank, file), "utf8")));

describe("offline TTS manifest", () => {
  const listening = load("listening/lsn-03948a55.json");
  if (listening.kind !== "listening") throw new Error("fixture");
  const manifest = buildOfflineManifest(listening);

  it("lists one clip per Stimulus under its real file name, with the role's pace band", () => {
    expect(manifest.items).toHaveLength(36);
    const conv = manifest.items.find((item) => item.file === "conv-r1.mp3")!;
    expect(conv).toMatchObject({ type: "dialogue", targetWpm: 162, wpmRange: [150, 175] });
    const lcr = manifest.items.find((item) => item.file === "lcr-r1.mp3")!;
    expect(lcr).toMatchObject({ type: "listen_choose", targetWpm: 170, wpmRange: [135, 205] });
    expect(new Set(manifest.items.map((item) => item.file)).size).toBe(36);
  });

  it("gives a dialogue two differently-voiced speakers whose names prefix its transcript lines", () => {
    const conv = manifest.items.find((item) => item.type === "dialogue")!;
    expect(new Set(conv.speakers.map((s) => s.voice))).toEqual(new Set(["male_us", "female_us"]));
    for (const speaker of conv.speakers) expect(conv.transcript).toContain(`${speaker.name}:`);
    // Pace counts spoken words only: the `Name:` prefixes are not spoken.
    expect(conv.wordCount).toBeLessThan(conv.transcript.split(/\s+/).length);
  });

  it("covers a Speaking Set's thirteen clips with their per-item bands", () => {
    const speaking = load("speaking/spk-071d01af.json");
    if (speaking.kind !== "speaking") throw new Error("fixture");
    const items = buildOfflineManifest(speaking).items;
    expect(items.map((item) => item.type)).toEqual([
      "briefing", ...Array(7).fill("listen_repeat"), "intro", ...Array(4).fill("interview"),
    ]);
    for (const item of items) expect(item.wpmRange[0]).toBeLessThan(item.wpmRange[1]);
  });
});

describe("offline TTS inbox", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offline-tts-"));
  const manifest = {
    setId: "s", kind: "listening" as const, pace: "",
    items: ["a.mp3", "b.mp3", "c.mp3", "d.mp3"].map((file) => ({
      file, type: "announcement" as const, wordCount: 50, targetWpm: 150, wpmRange: [140, 160] as [number, number],
      targetDurationSec: 20, speakers: [], style: "", transcript: "",
    })),
  };
  for (const file of ["a.mp3", "b.mp3", "d.mp3"]) fs.writeFileSync(path.join(dir, file), "x");
  // 50 words: 20 s is 150 WPM (pass), 10 s is 300 WPM (out of band), 0.1 s is a malfunction.
  const seconds: Record<string, number> = { "a.mp3": 20, "b.mp3": 10, "d.mp3": 0.1 };

  it("measures each file itself and reports pass, warn, missing and malfunction apart", async () => {
    const rows = await checkInbox(manifest, dir, async (file) => seconds[path.basename(file)]!);
    expect(Object.fromEntries(rows.map((row) => [row.file, row.status]))).toEqual({
      "a.mp3": "pass", "b.mp3": "warn", "c.mp3": "missing", "d.mp3": "malfunction",
    });
  });

  it("serves a first take from the inbox and refuses a corrective take", async () => {
    const synthesize = inboxSynthesize(dir);
    const out = path.join(dir, "out");
    fs.mkdirSync(out);
    await synthesize({ text: "", provider: "gemini", voice: "v" }, path.join(out, ".a.mp3.tmp"));
    expect(fs.existsSync(path.join(out, ".a.mp3.tmp"))).toBe(true);
    await expect(synthesize({ text: "", provider: "gemini", voice: "v" }, path.join(out, ".a.mp3.retake.tmp")))
      .rejects.toThrow("no corrective takes");
    await expect(synthesize({ text: "", provider: "gemini", voice: "v" }, path.join(out, ".c.mp3.tmp")))
      .rejects.toThrow("missing from the inbox");
  });
});
