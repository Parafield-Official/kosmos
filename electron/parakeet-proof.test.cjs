const {
  ParakeetProof,
  appendChunkWords,
  isRepeatedOutput,
  pcm16Wav,
  proofChunks,
} = require("./parakeet-proof.cjs");

const RATE = 16_000;

/** Loud speech-like noise with quiet gaps at the given [start, end] seconds. */
function recording(seconds, gaps = []) {
  const samples = new Int16Array(Math.round(seconds * RATE));
  for (let index = 0; index < samples.length; index += 1) {
    const at = index / RATE;
    const quiet = gaps.some(([start, end]) => at >= start && at < end);
    samples[index] = (quiet ? 20 : 8_000) * (index % 2 === 0 ? 1 : -1);
  }
  return samples;
}

function bytesOf(samples) {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

const seconds = (chunks) => chunks.map(({ start, end }) => [start / RATE, end / RATE]);

describe("proof chunks", () => {
  it("keeps a short take whole", () => {
    expect(seconds(proofChunks(recording(12)))).toEqual([[0, 12]]);
    expect(proofChunks(new Int16Array(0))).toEqual([]);
  });

  it("cuts inside the pause, not at the time limit", () => {
    const [first, second] = seconds(proofChunks(recording(30, [[14, 14.6]])));
    expect(first[1]).toBeGreaterThan(14);
    expect(first[1]).toBeLessThan(14.6);
    expect(second).toEqual([first[1], 30]);
  });

  it("ignores a gap too short to be a pause", () => {
    // 60 ms is a stop consonant. The half-second gap is where the reader paused.
    const [first] = seconds(proofChunks(recording(30, [[12, 12.06], [16, 16.5]])));
    expect(first[1]).toBeGreaterThan(16);
    expect(first[1]).toBeLessThan(16.5);
  });

  it("covers every sample once and never exceeds the model's limit", () => {
    const samples = recording(95.013, [[11, 11.5], [27, 27.4], [60, 72]]);
    const chunks = proofChunks(samples);
    expect(chunks[0].start).toBe(0);
    expect(chunks.at(-1).end).toBe(samples.length);
    chunks.forEach((chunk, index) => {
      expect(chunk.end - chunk.start).toBeLessThanOrEqual(20.02 * RATE);
      if (index > 0) {
        expect(chunk.start).toBe(chunks[index - 1].end);
      }
    });
  });
});

describe("Parakeet words", () => {
  it("wraps samples in a WAV the local server can read", () => {
    const wav = pcm16Wav(Int16Array.from([1, -2, 3]));
    expect(wav.toString("latin1", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(RATE);
    expect(wav.readUInt32LE(40)).toBe(6);
    expect([44, 46, 48].map((at) => wav.readInt16LE(at))).toEqual([1, -2, 3]);
  });

  it("moves words onto the chapter clock in order and inside their piece", () => {
    const words = [{ text: "end", start: 19.2, end: 19.9 }];
    appendChunkWords(words, [
      { text: "next", start: 0, end: 0.4 },
      { text: "word", start: 0.3, end: 0.35 },
      { text: "last", start: 9.9, end: 10.3 },
    ], 19.5, 29.5);
    expect(words.map(({ text, start, end }) => [text, start, end])).toEqual([
      ["end", 19.2, 19.9],
      ["next", 19.5, 19.9],
      ["word", 19.8, 19.9],
      ["last", 29.4, 29.5],
    ]);
  });

  it("spots one word repeated in place of a transcript", () => {
    const said = (text) => text.split(" ").map((word) => ({ text: word }));
    expect(isRepeatedOutput(said(Array(30).fill("tamb").join(" ")))).toBe(true);
    expect(isRepeatedOutput(said("never never never never never he said and then he said it again"))).toBe(false);
    expect(isRepeatedOutput(said("no no no"))).toBe(false);
  });
});

describe("Parakeet proof", () => {
  function proof({ replies = [], samples = recording(30, [[14, 14.6]]), ...overrides } = {}) {
    const requests = [];
    const server = {
      stopped: 0,
      transcribe: async (request) => {
        requests.push(request);
        const reply = replies[requests.length - 1] ?? [];
        if (reply instanceof Error) {
          throw reply;
        }
        return { words: typeof reply === "function" ? reply() : reply };
      },
      stop() { this.stopped += 1; },
    };
    const engine = new ParakeetProof({
      server,
      run: async () => bytesOf(samples),
      findModel: async () => "/models/proof.gguf",
      resolveBinary: ({ name }) => `/bin/${name}`,
      platform: "darwin",
      arch: "arm64",
      ...overrides,
    });
    return { engine, requests, server, transcribe: () => engine.transcribe({ audioPath: "/take.wav" }) };
  }
  const word = (text, start, end) => ({ text, start, end, confidence: 0.9 });

  it("joins the pieces into one chapter transcript", async () => {
    const { requests, transcribe } = proof({ replies: [[word("first", 1, 1.5)], [word("second", 1, 1.5)]] });
    const result = await transcribe();
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ serverPath: "/bin/parakeet-server", modelPath: "/models/proof.gguf" });
    expect(result.engine).toBe("parakeet");
    expect(result.words.map(({ text }) => text)).toEqual(["first", "second"]);
    expect(result.words[1].start).toBeGreaterThan(15);
    expect(result.words[1].start).toBeLessThan(15.6);
  });

  it("is unavailable without the model, the server or Apple silicon", async () => {
    await expect(proof({ findModel: async () => null }).transcribe()).resolves.toBeNull();
    await expect(proof({ resolveBinary: () => null }).transcribe()).resolves.toBeNull();
    await expect(proof({ arch: "x64" }).transcribe()).resolves.toBeNull();
    await expect(proof({ platform: "win32" }).transcribe()).resolves.toBeNull();
  });

  it("rejects bad output so the chapter is proofed by Whisper instead", async () => {
    const tamb = Array.from({ length: 30 }, (_, index) => word("tamb", index / 10, index / 10 + 0.1));
    await expect(proof({ replies: [[word("fine", 0, 1)], tamb] }).transcribe()).rejects.toThrow(/over and over/);
    await expect(proof().transcribe()).rejects.toThrow(/did not hear/);
    await expect(proof({ replies: [new Error("HTTP 500")] }).transcribe()).rejects.toThrow("HTTP 500");
  });

  it("marks a proof the app stopped, whatever error the engine gave", async () => {
    const aborted = proof({ replies: [() => { aborted.engine.stop({ force: true }); throw new Error("aborted"); }] });
    await expect(aborted.transcribe()).rejects.toMatchObject({ proofStopped: true });
    expect(aborted.server.stopped).toBe(1);

    const between = proof({ replies: [() => { between.engine.stop(); return [word("first", 0, 1)]; }] });
    await expect(between.transcribe()).rejects.toMatchObject({ proofStopped: true });
    expect(between.requests).toHaveLength(1);
  });
});
