const path = require("node:path");
const { modelStatusForFile, PARAKEET_PROOF_MODEL } = require("./model.cjs");
const { PersistentParakeetServer } = require("./parakeet-server.cjs");
const { runCommand } = require("./process.cjs");
const { resolveRuntimeBinary } = require("./runtime.cjs");

const SAMPLE_RATE = 16_000;
const DECODE_TIMEOUT_MS = 30 * 60 * 1000;
// Mono PCM16 at 16 kHz, so a little over four hours of audio.
const MAX_PCM_BYTES = 500_000_000;
// The first launch compiles the Metal shaders and reads a 941 MB model, which
// can outlast the live server's limits on a slow disk.
const STARTUP_TIMEOUT_MS = 3 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 2 * 60 * 1000;

// Longer pieces make the model drop words and use far more memory.
const MAX_CHUNK_SECONDS = 20;
const MIN_CHUNK_SECONDS = 10;
const LEVEL_FRAME_SECONDS = 0.02;
// Wide enough that the closure inside a word ("ap-t") is never the quietest
// place, so a cut lands in a real pause.
const CUT_WINDOW_FRAMES = 15;

const REPEAT_MIN_WORDS = 12;
const REPEAT_SHARE = 0.8;

/** The bundled parakeet-server is an Apple silicon build. */
function supportsParakeetProof(platform = process.platform, arch = process.arch) {
  return platform === "darwin" && arch === "arm64";
}

/**
 * Split a recording into pieces the model can hold, cutting each time at the
 * quietest moment in reach. Every sample lands in exactly one piece: nothing is
 * dropped as "not speech", because a dropped word reads as a narrator's skip.
 */
function proofChunks(samples, sampleRate = SAMPLE_RATE) {
  if (samples.length === 0) {
    return [];
  }
  const frameLength = Math.round(LEVEL_FRAME_SECONDS * sampleRate);
  const frames = Math.floor(samples.length / frameLength);
  // Running totals make every window's level a single subtraction.
  const energy = new Float64Array(frames + 1);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let index = frame * frameLength; index < (frame + 1) * frameLength; index += 1) {
      sum += samples[index] * samples[index];
    }
    energy[frame + 1] = energy[frame] + sum;
  }

  const maxFrames = Math.round(MAX_CHUNK_SECONDS / LEVEL_FRAME_SECONDS);
  const minFrames = Math.round(MIN_CHUNK_SECONDS / LEVEL_FRAME_SECONDS);
  const half = Math.floor(CUT_WINDOW_FRAMES / 2);
  const chunks = [];
  let from = 0;
  while (frames - from > maxFrames) {
    let cut = from + maxFrames;
    let quietest = Infinity;
    for (let frame = from + minFrames; frame <= from + maxFrames; frame += 1) {
      const level = energy[Math.min(frames, frame + half + 1)] - energy[frame - half];
      if (level <= quietest) {
        quietest = level;
        cut = frame;
      }
    }
    chunks.push({ start: from * frameLength, end: cut * frameLength });
    from = cut;
  }
  chunks.push({ start: from * frameLength, end: samples.length });
  return chunks;
}

/** Wrap mono PCM16 samples in the WAV container the local server accepts. */
function pcm16Wav(samples, sampleRate = SAMPLE_RATE) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + samples.byteLength, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([header, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)]);
}

/**
 * True when a piece came back as one word over and over. A Metal fault on some
 * Macs does this instead of failing, and the result would otherwise be filed as
 * a page of misreads.
 */
function isRepeatedOutput(words) {
  if (words.length < REPEAT_MIN_WORDS) {
    return false;
  }
  const counts = new Map();
  let most = 0;
  for (const word of words) {
    const key = word.text.toLocaleLowerCase("en-US");
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    most = Math.max(most, count);
  }
  return most / words.length >= REPEAT_SHARE;
}

/** Move a piece's words onto the chapter clock, keeping times in order. */
function appendChunkWords(words, chunkWords, offsetSeconds, endSeconds) {
  let previousStart = words.at(-1)?.start ?? 0;
  let previousEnd = words.at(-1)?.end ?? 0;
  for (const word of chunkWords) {
    const start = Math.min(endSeconds, Math.max(previousStart, offsetSeconds + word.start));
    const end = Math.min(endSeconds, Math.max(previousEnd, start, offsetSeconds + word.end));
    words.push({ ...word, start, end });
    previousStart = start;
    previousEnd = end;
  }
}

function toSamples(pcm) {
  // Copied because a pooled Buffer may start on an odd byte.
  const bytes = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength - (pcm.byteLength % 2));
  return new Int16Array(bytes);
}

async function findParakeetProofModel({ userDataPath, appPath }) {
  const candidates = [
    process.env.PARAKEET_PROOF_MODEL_PATH,
    userDataPath && path.join(userDataPath, "models", PARAKEET_PROOF_MODEL.fileName),
    appPath && path.join(appPath, "vendor", "models", PARAKEET_PROOF_MODEL.fileName),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const status = await modelStatusForFile(candidate, PARAKEET_PROOF_MODEL.sha256);
    if (status.available) {
      return candidate;
    }
  }
  return null;
}

/** Transcribes finished chapters with the bundled Parakeet server. */
class ParakeetProof {
  constructor({
    server = new PersistentParakeetServer({
      startupTimeoutMs: STARTUP_TIMEOUT_MS,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      // ggml's M5 tensor kernels turn some clips into one repeated token:
      // https://github.com/mudler/parakeet.cpp/issues/115. Other Macs never
      // use those kernels, so this costs them nothing.
      env: { GGML_METAL_TENSOR_DISABLE: "1" },
    }),
    run = runCommand,
    findModel = findParakeetProofModel,
    resolveBinary = resolveRuntimeBinary,
    platform = process.platform,
    arch = process.arch,
  } = {}) {
    this.server = server;
    this.run = run;
    this.findModel = findModel;
    this.resolveBinary = resolveBinary;
    this.platform = platform;
    this.arch = arch;
    this.stops = 0;
  }

  /**
   * Resolves to null when this Mac cannot use Parakeet yet, and rejects when it
   * tried and failed. A rejection carries `proofStopped` when the app shut the
   * engine down, so the caller does not start another one in its place.
   */
  async transcribe({ audioPath, userDataPath, resourcesPath, appPath, requireBundled = false }) {
    if (!supportsParakeetProof(this.platform, this.arch)) {
      return null;
    }
    const stops = this.stops;
    const serverPath = this.resolveBinary({
      name: "parakeet-server",
      envVar: "PARAKEET_SERVER_PATH",
      resourcesPath,
      appPath,
      optional: true,
    });
    const modelPath = serverPath ? await this.findModel({ userDataPath, appPath }) : null;
    if (!modelPath) {
      return null;
    }

    try {
      const ffmpegPath = this.resolveBinary({
        name: "ffmpeg",
        envVar: "FFMPEG_PATH",
        resourcesPath,
        appPath,
        requireBundled,
      });
      const samples = toSamples(await this.run(ffmpegPath, [
        "-v", "error", "-i", audioPath,
        "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", String(SAMPLE_RATE), "pipe:1",
      ], { timeoutMs: DECODE_TIMEOUT_MS, maxOutputBytes: MAX_PCM_BYTES }));

      const words = [];
      for (const chunk of proofChunks(samples)) {
        if (this.stops !== stops) {
          throw new Error("Proofreading was stopped.");
        }
        const result = await this.server.transcribe({
          serverPath,
          modelPath,
          wavBytes: pcm16Wav(samples.subarray(chunk.start, chunk.end)),
        });
        if (isRepeatedOutput(result.words)) {
          throw new Error("Parakeet returned one word over and over.");
        }
        appendChunkWords(words, result.words, chunk.start / SAMPLE_RATE, chunk.end / SAMPLE_RATE);
      }
      if (words.length === 0) {
        throw new Error("Parakeet did not hear any spoken words.");
      }
      return { engine: "parakeet", modelPath, words };
    } catch (error) {
      if (this.stops !== stops) {
        throw Object.assign(new Error("Proofreading was stopped."), { proofStopped: true, cause: error });
      }
      throw error;
    }
  }

  stop(options) {
    this.stops += 1;
    this.server.stop(options);
  }
}

module.exports = {
  ParakeetProof,
  appendChunkWords,
  findParakeetProofModel,
  isRepeatedOutput,
  pcm16Wav,
  proofChunks,
  supportsParakeetProof,
};
