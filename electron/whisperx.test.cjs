const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  alignImportedAudioWithWhisperX,
  buildWhisperXArgs,
  parseWhisperXWords,
  resolveWhisperXCommand,
  transcribeImportedAudio,
} = require("./whisperx.cjs");

describe("WhisperX imported-audio alignment", () => {
  it("uses native Whisper directly on Intel Macs without starting the unsupported PyTorch stack", async () => {
    let attemptedWhisperX = false;
    const words = [{ text: "chapter", start: 0, end: 0.5, confidence: 0.9 }];
    const result = await transcribeImportedAudio({
      platform: "darwin", arch: "x64",
      alignWithWhisperX: async () => { attemptedWhisperX = true; throw new Error("unsupported"); },
      transcribeWithWhisper: async () => ({ engine: "whisper.cpp", words }),
    });
    expect(attemptedWhisperX).toBe(false);
    expect(result).toMatchObject({ words, timingEngine: "whisper.cpp", alignmentFallback: true });
  });
  it("seeds the bundled Silero VAD cache before WhisperX starts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kosmos-whisperx-silero-"));
    const resourcesPath = path.join(root, "resources");
    const userDataPath = path.join(root, "user-data");
    const audioPath = path.join(root, "chapter.wav");
    const bundledSileroPath = path.join(
      resourcesPath,
      "silero-vad",
      "snakers4_silero-vad_master",
    );
    const cachedHubconfPath = path.join(
      userDataPath,
      "models",
      "whisperx",
      "torch",
      "hub",
      "snakers4_silero-vad_master",
      "hubconf.py",
    );
    const cachedRevisionPath = path.join(
      path.dirname(cachedHubconfPath),
      ".kosmos-silero-vad-revision",
    );
    try {
      fs.mkdirSync(bundledSileroPath, { recursive: true });
      fs.writeFileSync(path.join(bundledSileroPath, "hubconf.py"), "# bundled", "utf8");
      fs.writeFileSync(
        path.join(bundledSileroPath, ".kosmos-silero-vad-revision"),
        "pinned-revision\n",
        "utf8",
      );
      fs.mkdirSync(path.dirname(cachedHubconfPath), { recursive: true });
      fs.writeFileSync(cachedHubconfPath, "# stale", "utf8");
      fs.writeFileSync(cachedRevisionPath, "old-revision\n", "utf8");
      fs.writeFileSync(audioPath, "audio", "utf8");

      await alignImportedAudioWithWhisperX({
        audioPath,
        userDataPath,
        resourcesPath,
        appPath: path.join(root, "app"),
        requireBundled: true,
        resolveCommand: () => path.join(resourcesPath, "whisperx", "whisperx"),
        run: async (_command, args) => {
          expect(fs.readFileSync(cachedHubconfPath, "utf8")).toBe("# bundled");
          expect(fs.readFileSync(cachedRevisionPath, "utf8")).toBe("pinned-revision\n");
          const outputDir = args[args.indexOf("--output_dir") + 1];
          fs.writeFileSync(path.join(outputDir, "chapter.json"), JSON.stringify({
            word_segments: [{ word: "aligned", start: 0, end: 0.5, score: 0.9 }],
          }));
        },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("puts the bundled ffmpeg beside WhisperX on PATH", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kosmos-whisperx-path-"));
    const resourcesPath = path.join(root, "resources");
    const userDataPath = path.join(root, "user-data");
    const audioPath = path.join(root, "chapter.wav");
    let runOptions;
    try {
      fs.writeFileSync(audioPath, "audio", "utf8");
      await alignImportedAudioWithWhisperX({
        audioPath,
        userDataPath,
        resourcesPath,
        appPath: path.join(root, "app"),
        resolveCommand: () => path.join(resourcesPath, "whisperx", "whisperx"),
        run: async (_command, args, options) => {
          runOptions = options;
          const outputDir = args[args.indexOf("--output_dir") + 1];
          fs.writeFileSync(path.join(outputDir, "chapter.json"), JSON.stringify({
            word_segments: [{ word: "aligned", start: 0, end: 0.5, score: 0.9 }],
          }));
        },
      });

      expect(runOptions.env.PATH.split(path.delimiter)[0]).toBe(path.join(resourcesPath, "bin"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers the bundled onedir runtime shipped inside app resources", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kosmos-whisperx-runtime-"));
    const executable = path.join(root, "whisperx", process.platform === "win32" ? "whisperx.exe" : "whisperx");
    try {
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      fs.writeFileSync(executable, "bundled runtime", "utf8");

      expect(resolveWhisperXCommand({
        resourcesPath: root,
        appPath: "/missing/app",
        cwd: "/missing/cwd",
        env: {},
        requireBundled: true,
      })).toBe(executable);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs local CPU alignment with JSON word output and no diarization", () => {
    expect(buildWhisperXArgs({
      audioPath: "/books/chapter.wav",
      outputDir: "/tmp/aligned",
      modelDir: "/models/whisperx",
      language: "en",
    })).toEqual([
      "/books/chapter.wav",
      "--model", "small.en",
      "--language", "en",
      "--device", "cpu",
      "--compute_type", "int8",
      "--batch_size", "4",
      "--vad_method", "silero",
      "--output_dir", "/tmp/aligned",
      "--output_format", "json",
      "--model_dir", "/models/whisperx",
      "--verbose", "False",
      "--print_progress", "False",
    ]);
  });

  it("converts forced-aligned words to Kosmos transcript timing", () => {
    expect(parseWhisperXWords({
      word_segments: [
        { word: " At", start: 2.32, end: 2.48, score: 0.97 },
        { word: "dusk", start: 2.49, end: 2.81, score: 0.91 },
        { word: "sky.", start: 5.12, end: 5.52, score: 0.88 },
      ],
    })).toEqual([
      { text: "At", start: 2.32, end: 2.48, confidence: 0.97 },
      { text: "dusk", start: 2.49, end: 2.81, confidence: 0.91 },
      { text: "sky", start: 5.12, end: 5.52, confidence: 0.88 },
    ]);
  });

  describe("with Parakeet", () => {
    const aligned = {
      engine: "whisperx",
      modelPath: "/models/whisperx",
      words: [{ text: "aligned", start: 1.1, end: 1.5, confidence: 0.94 }],
    };
    const run = async (transcribeWithParakeet) => {
      const calls = [];
      const fallbacks = [];
      const result = await transcribeImportedAudio({
        platform: "darwin",
        arch: "arm64",
        transcribeWithParakeet,
        alignWithWhisperX: async () => { calls.push("whisperx"); return aligned; },
        transcribeWithWhisper: async () => { calls.push("whisper.cpp"); return aligned; },
        onFallback: (error, engine) => fallbacks.push([engine, error.message]),
      }).catch((error) => ({ error }));
      return { calls, fallbacks, result };
    };

    it("uses Parakeet's words without starting another engine", async () => {
      const words = [{ text: "chapter", start: 0, end: 0.5, confidence: 0.9 }];
      const { calls, result } = await run(async () => ({ engine: "parakeet", words }));
      expect(result).toMatchObject({ words, timingEngine: "parakeet", alignmentFallback: false });
      expect(calls).toEqual([]);
    });

    it("moves on quietly when Parakeet is not available yet", async () => {
      const { calls, fallbacks, result } = await run(async () => null);
      expect(result.timingEngine).toBe("whisperx");
      expect(calls).toEqual(["whisperx"]);
      expect(fallbacks).toEqual([]);
    });

    it("reports a Parakeet failure and proofs with WhisperX", async () => {
      const { fallbacks, result } = await run(async () => { throw new Error("no Metal device"); });
      expect(result.timingEngine).toBe("whisperx");
      expect(fallbacks).toEqual([["parakeet", "no Metal device"]]);
    });

    it("does not start another engine after the app stopped the proof", async () => {
      const stopped = Object.assign(new Error("Proofreading was stopped."), { proofStopped: true });
      const { calls, result } = await run(async () => { throw stopped; });
      expect(result.error).toBe(stopped);
      expect(calls).toEqual([]);
    });
  });

  it("falls back to bundled Whisper when WhisperX is unavailable", async () => {
    const fallback = {
      engine: "whisper.cpp",
      modelPath: "/models/small.en.bin",
      words: [{ text: "fallback", start: 0, end: 0.5, confidence: 0.7 }],
    };
    const result = await transcribeImportedAudio({
      platform: "darwin",
      arch: "arm64",
      alignWithWhisperX: async () => { throw new Error("whisperx not found"); },
      transcribeWithWhisper: async () => fallback,
    });

    expect(result).toMatchObject({
      ...fallback,
      timingEngine: "whisper.cpp",
      alignmentFallback: true,
    });
  });

  it("uses WhisperX timings without running the fallback recognizer", async () => {
    let fallbackRuns = 0;
    const result = await transcribeImportedAudio({
      platform: "darwin",
      arch: "arm64",
      alignWithWhisperX: async () => ({
        engine: "whisperx",
        modelPath: "/models/whisperx",
        words: [{ text: "aligned", start: 1.1, end: 1.5, confidence: 0.94 }],
      }),
      transcribeWithWhisper: async () => {
        fallbackRuns += 1;
        throw new Error("should not run");
      },
    });

    expect(result).toMatchObject({
      engine: "whisperx",
      timingEngine: "whisperx",
      alignmentFallback: false,
    });
    expect(fallbackRuns).toBe(0);
  });
});
