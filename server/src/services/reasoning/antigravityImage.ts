/**
 * Local addition: paints a scene image with the Antigravity CLI's built-in image generator (the
 * `image-generator` subagent, a Gemini image model) instead of OpenAI, when
 * SCENE_IMAGE_BACKEND=antigravity (sceneImage.ts). It spends the Antigravity subscription's quota,
 * not an API key.
 *
 * `agy` saves a generated image under its own state directory, never the working directory, and
 * reports the path in its answer. That path is model output, so it is trusted only as far as: a
 * regular image file inside `~/.gemini/antigravity-cli`. The bytes are copied out and converted to
 * WebP, the format the Set stores (sceneImage.ts), by ffmpeg.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../../lib/config.js";
import { antigravityEnv } from "./antigravityRunner.js";
import {
  privateTempFile,
  readBoundedOutput,
  spawnBounded,
  withPrivateTempDir,
  writePrivateFile,
} from "./cliProcess.js";

/** What the answer must be: the files the generator saved. */
const RESULT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    saved_paths: { type: "array", items: { type: "string" } },
  },
  required: ["ok", "saved_paths"],
  additionalProperties: false,
};

// Reading and shell are denied, as in antigravityRunner.ts. Writing is not: the image subagent saves
// its output itself, and a denied write stops it. The prompt names no path to write.
const DENY_READ_AND_RUN = JSON.stringify({
  permissions: {
    deny: ["read_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
  },
});

const IMAGE_TIMEOUT_MS = 240_000;
const ACCEPTED_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export class AntigravityImageError extends Error {
  constructor(public readonly reason: string) {
    super(`antigravity image: ${reason}`);
    this.name = "AntigravityImageError";
  }
}

function agyStateDir(): string {
  return path.join(process.env.USERPROFILE ?? os.homedir(), ".gemini", "antigravity-cli");
}

/** The first reported path that is a real image file inside agy's state directory, as its bytes. */
export function readReportedImage(reported: readonly string[], stateDir = agyStateDir()): Buffer {
  const root = fs.realpathSync(stateDir);
  for (const candidate of reported) {
    try {
      const real = fs.realpathSync(candidate);
      const inside = real === root || real.startsWith(root + path.sep);
      const stat = fs.statSync(real);
      if (
        inside && stat.isFile() && stat.size > 0 && stat.size <= MAX_IMAGE_BYTES &&
        ACCEPTED_EXTENSIONS.has(path.extname(real).toLowerCase())
      ) {
        return fs.readFileSync(real);
      }
    } catch {
      // A path that does not exist or cannot be read is skipped; the next one may be the image.
    }
  }
  throw new AntigravityImageError("agy reported no usable image file");
}

/** The result event's structured answer from a stream-json run, or undefined. */
function savedPaths(stream: string): string[] | undefined {
  for (const line of stream.split(/\r?\n/).reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as {
        event?: string;
        result?: { status?: string; structured_output?: { ok?: unknown; saved_paths?: unknown } };
      };
      if (event.event !== "result") continue;
      const out = event.result?.structured_output;
      if (event.result?.status !== "SUCCESS" || out?.ok !== true || !Array.isArray(out.saved_paths)) return undefined;
      return out.saved_paths.filter((p): p is string => typeof p === "string");
    } catch {
      // A truncated line is not the result.
    }
  }
  return undefined;
}

function toWebp(bytes: Buffer, timeoutMs = 60_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "ffmpeg",
      ["-v", "error", "-i", "pipe:0", "-c:v", "libwebp", "-quality", "80", "-f", "webp", "pipe:1"],
      { encoding: "buffer", maxBuffer: MAX_IMAGE_BYTES, timeout: timeoutMs },
      (error, stdout) => {
        if (error) reject(new AntigravityImageError("ffmpeg could not convert the image to WebP"));
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(bytes);
  });
}

/**
 * Generates one scene image from `brief` and returns it as WebP bytes. `brief` is passed to the
 * image generator as written; the caller owns it (sceneImage.ts's composed prompt).
 */
export async function generateImageWithAntigravity(
  brief: string,
  options: { signal?: AbortSignal } = {},
): Promise<Buffer> {
  return withPrivateTempDir("toefl-agy-img-", async (tempDir) => {
    const schemaPath = privateTempFile(tempDir, "schema.json");
    const streamPath = privateTempFile(tempDir, "stream.ndjson");
    await writePrivateFile(schemaPath, JSON.stringify(RESULT_SCHEMA));
    await writePrivateFile(streamPath, "");
    const prompt =
      "Create exactly one image with your built-in image generator: call invoke_subagent with " +
      'TypeName "image-generator" and pass everything between the BRIEF markers below as the Prompt, ' +
      "word for word. Do not call any other tool. When it has finished, answer with ok true and the " +
      "full file paths of the image(s) it saved (saved_paths), or ok false and an empty list if it failed.\n\n" +
      `<<<BRIEF\n${brief}\nBRIEF>>>`;
    const processResult = await spawnBounded({
      bin: config.codexBin,
      args: [
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--model", config.codexModel,
        "--json-schema", schemaPath,
        "--settings", DENY_READ_AND_RUN,
        "--disable-slash-commands",
      ],
      prompt: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
      cwd: tempDir,
      env: antigravityEnv(),
      timeoutMs: IMAGE_TIMEOUT_MS,
      stdoutFilePath: streamPath,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const stream = await readBoundedOutput(streamPath);
    const paths = stream.ok ? savedPaths(stream.text) : undefined;
    if (!processResult.ok || !paths) throw new AntigravityImageError("agy did not report a saved image");
    return toWebp(readReportedImage(paths));
  });
}
