/**
 * Local addition: lets the Antigravity CLI (`agy`) stand in for the Codex CLI when
 * CODEX_BACKEND=antigravity. It keeps the "codex" provider name everywhere, so routing, the
 * database and the UI are unchanged. CODEX_BIN names the `agy` executable and CODEX_MODEL one of
 * the slugs `agy models` lists.
 */
import type { ReasoningFailureKind } from "@toefl-prep/shared";
import { config } from "../../lib/config.js";
import { extractJsonObject } from "../../lib/jsonExtract.js";
import { reportTranscript } from "../claudeRunner.js";
import {
  classifyFailureText,
  classifyProcessFailure,
  failureTranscriptResponse,
  privateTempFile,
  readBoundedOutput,
  sanitizedCliEnv,
  spawnBounded,
  withPrivateTempDir,
  writePrivateFile,
} from "./cliProcess.js";
import type { RunCodexOptions } from "./codexRunner.js";
import type { ProviderResult } from "./contracts.js";
import {
  remainingDeadlineMs,
  runBeforeDeadline,
  throwIfDeadlineExpired,
  type ProviderDeadline,
} from "./deadline.js";

const REPAIR_PREFIX =
  "Your previous output was invalid. Output ONLY JSON matching the schema.";

// `agy` reads and writes anywhere by default, and plan mode and --sandbox do not stop it. Every
// prompt is self-contained, so every tool is denied.
const DENY_ALL_TOOLS = JSON.stringify({
  permissions: {
    deny: [
      "read_file(*)",
      "write_file(*)",
      "command(*)",
      "read_url(*)",
      "execute_url(*)",
      "mcp(*)",
    ],
  },
});

/** `agy` keeps its state under these on Windows. */
export function antigravityEnv(): NodeJS.ProcessEnv {
  const env = sanitizedCliEnv();
  for (const name of ["USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

type AgyResult = {
  status?: string;
  response?: string;
  error?: string;
  structured_output?: unknown;
};

/** The final `result` event of a stream-json run. */
function finalResult(stream: string): AgyResult | undefined {
  for (const line of stream.split(/\r?\n/).reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as { event?: string; result?: AgyResult };
      if (event.event === "result") return event.result;
    } catch {
      // A truncated line is not the result.
    }
  }
  return undefined;
}

function failure<T>(kind: ReasoningFailureKind): ProviderResult<T, "codex"> {
  return { ok: false, failure: { provider: "codex", kind, source: "call" } };
}

export async function runAntigravity<T>(
  options: RunCodexOptions<T>,
  deadline: ProviderDeadline,
): Promise<ProviderResult<T, "codex">> {
  return withPrivateTempDir("toefl-agy-", async (tempDir) => {
    const schemaPath = privateTempFile(tempDir, "schema.json");
    const streamPath = privateTempFile(tempDir, "stream.ndjson");
    await runBeforeDeadline(deadline, () =>
      writePrivateFile(schemaPath, JSON.stringify(options.jsonSchema)),
    );

    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      options.model ?? config.codexModel,
      "--json-schema",
      schemaPath,
      "--settings",
      DENY_ALL_TOOLS,
      "--disable-slash-commands",
    ];

    let prompt = options.prompt;

    for (let attemptNumber = 0; attemptNumber < 2; attemptNumber += 1) {
      await runBeforeDeadline(deadline, () => writePrivateFile(streamPath, ""));
      const remainingMs = remainingDeadlineMs(deadline);
      if (remainingMs <= 0) return failure<T>("timeout");
      const startedAtMs = Date.now();
      const processResult = await spawnBounded({
        bin: options.bin ?? config.codexBin,
        args,
        // The prompt goes over stdin: a rubric-sized prompt overruns the Windows argument limit.
        prompt: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
        cwd: tempDir,
        env: antigravityEnv(),
        timeoutMs: remainingMs,
        stdoutFilePath: streamPath,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const stream = await readBoundedOutput(streamPath);
      const result = stream.ok ? finalResult(stream.text) : undefined;
      const response =
        result?.structured_output === undefined
          ? result?.response
          : JSON.stringify(result.structured_output);

      if (!processResult.ok || result?.status !== "SUCCESS") {
        const transcript = failureTranscriptResponse({
          stdout: processResult.stdoutTail,
          stderr: processResult.stderrTail,
        });
        reportTranscript(options.onTranscript, {
          prompt,
          ...(transcript === undefined ? {} : { response: transcript }),
          startedAtMs,
          finishedAtMs: Date.now(),
        });
        const lastStderr = (processResult.stderrTail ?? "").trim().split(/\r?\n/).at(-1) ?? "";
        return failure<T>(
          classifyProcessFailure(processResult) ??
            classifyFailureText(result?.error ?? lastStderr) ??
            "provider",
        );
      }

      reportTranscript(options.onTranscript, {
        prompt,
        ...(response === undefined ? {} : { response }),
        startedAtMs,
        finishedAtMs: Date.now(),
      });
      const extracted = extractJsonObject(response ?? "");
      if (extracted.ok) {
        try {
          const value = options.parse(extracted.value);
          throwIfDeadlineExpired(deadline);
          return { ok: true, value, provider: "codex" };
        } catch (error) {
          throwIfDeadlineExpired(deadline);
          void error;
        }
      }
      prompt = `${REPAIR_PREFIX}\n\nOriginal request:\n${options.prompt}`;
    }

    return failure<T>("invalid-output");
  }, deadline);
}
