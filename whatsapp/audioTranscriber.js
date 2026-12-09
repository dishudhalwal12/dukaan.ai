import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import { downloadContentFromMessage } from '@whiskeysockets/baileys';

const execPromise = promisify(exec);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Anchored to this module, not process.cwd(): a server started from another
// working directory must transcribe into the same store the bot reads.
export const TEMP_DIR = path.resolve(__dirname, 'store/temp_audio');

if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}

/**
 * The local whisper binary: $WHISPER_BIN wins when set (deployment/Docker),
 * then the historical developer-machine path when it exists, then `whisper`
 * on PATH. The hardcoded personal path survives only as a last-resort
 * fallback after the env override, never as the default priority.
 */
export function resolveWhisperBin(env = process.env, exists = (p) => fs.existsSync(p)) {
  const fromEnv = String(env.WHISPER_BIN || '').trim();
  if (fromEnv) return fromEnv;
  const personalPath = '/Users/dishu/Library/Python/3.9/bin/whisper';
  return exists(personalPath) ? personalPath : 'whisper';
}

export const WHISPER_BIN = resolveWhisperBin();

/**
 * Local whisper CLI invocation. No --language flag (M16/L5): customers send
 * Hinglish/Hindi voice notes at least as often as English, and forcing 'en'
 * garbled both. OpenAI-whisper auto-detects the language when the flag is
 * omitted; 'auto' is not an accepted value for the Python CLI, so dropping
 * the flag is the auto-detect spelling.
 */
export function buildLocalWhisperCommand(audioToTranscribe, { bin = WHISPER_BIN, tempDir = TEMP_DIR } = {}) {
  return `${bin} "${audioToTranscribe}" --model tiny --fp16 False --output_format txt --output_dir "${tempDir}" 2>/dev/null`;
}

// Bounds (H-B6): every await in transcription either times out or fails soft
// (returns null / falls through to the next stage). The audio cap matches the
// cloud Whisper upload limit; an oversized download is dropped instead of
// being buffered unboundedly in memory.
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const CLOUD_WHISPER_TIMEOUT_MS = 30_000;
export const FFMPEG_TIMEOUT_MS = 30_000;
export const LOCAL_WHISPER_TIMEOUT_MS = 120_000;

/**
 * Transcribe a WhatsApp audioMessage using local Whisper or Groq/OpenAI Whisper
 */
export async function transcribeAudioMessage(audioMessage) {
  if (!audioMessage) return null;

  const tempId = `voice_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const inputOggPath = path.join(TEMP_DIR, `${tempId}.ogg`);
  const wavPath = path.join(TEMP_DIR, `${tempId}.wav`);

  try {
    // 1. Download audio stream from WhatsApp servers
    console.log('[Audio] Downloading WhatsApp voice note...');
    const stream = await downloadContentFromMessage(audioMessage, 'audio');
    const chunks = [];
    let totalBytes = 0;
    for await (const chunk of stream) {
      totalBytes += chunk.length;
      if (totalBytes > MAX_AUDIO_BYTES) {
        console.warn(`[Audio] Voice note exceeds ${MAX_AUDIO_BYTES} byte cap; skipping transcription`);
        return null;
      }
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks, totalBytes);

    if (!buffer || buffer.length === 0) {
      console.warn('[Audio] Downloaded empty audio buffer');
      return null;
    }

    fs.writeFileSync(inputOggPath, buffer);
    console.log(`[Audio] Saved voice note (${(buffer.length / 1024).toFixed(1)} KB)`);

    // 2. Check for Cloud Whisper API (Groq or OpenAI) for sub-second cloud transcription
    const groqKey = (process.env.GROQ_API_KEY || '').trim();
    const openaiKey = (process.env.OPENAI_API_KEY || '').trim();

    if (groqKey || openaiKey) {
      try {
        const apiUrl = groqKey
          ? 'https://api.groq.com/openai/v1/audio/transcriptions'
          : 'https://api.openai.com/v1/audio/transcriptions';
        const apiKey = groqKey || openaiKey;
        const model = groqKey ? 'whisper-large-v3' : 'whisper-1';

        const formData = new FormData();
        const fileBlob = new Blob([buffer], { type: audioMessage.mimetype || 'audio/ogg' });
        formData.append('file', fileBlob, 'audio.ogg');
        formData.append('model', model);
        // No `language` field (M16/L5): Whisper auto-detects when it is
        // omitted. Forcing 'en' garbled the Hindi/Hinglish voice notes this
        // bot mostly receives.

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), CLOUD_WHISPER_TIMEOUT_MS);
        timer.unref?.();
        try {
          const apiRes = await fetch(apiUrl, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${apiKey}` },
            body: formData,
            signal: ctrl.signal,
          });

          if (apiRes.ok) {
            const result = await apiRes.json();
            if (result.text && result.text.trim()) {
              console.log(`[Audio Cloud Whisper] Transcribed: "${result.text.trim()}"`);
              cleanup([inputOggPath, wavPath]);
              return result.text.trim();
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch (cloudErr) {
        console.warn('[Audio] Cloud Whisper failed, falling back to local Whisper:', cloudErr.message);
      }
    }

    // 3. Convert OGG to WAV using FFmpeg for optimal Whisper processing
    try {
      await execPromise(`ffmpeg -y -i "${inputOggPath}" -ar 16000 -ac 1 -c:a pcm_s16le "${wavPath}" 2>/dev/null`, { timeout: FFMPEG_TIMEOUT_MS });
    } catch (ffmpegErr) {
      // If ffmpeg fails, try passing ogg directly to whisper
      console.warn('[Audio] FFmpeg conversion notice, using input file directly');
    }

    const audioToTranscribe = fs.existsSync(wavPath) ? wavPath : inputOggPath;

    // 4. Run local Whisper CLI
    console.log('[Audio] Running local Whisper transcription...');
    const startTime = Date.now();
    const cmd = buildLocalWhisperCommand(audioToTranscribe);
    await execPromise(cmd, { timeout: LOCAL_WHISPER_TIMEOUT_MS });

    const baseName = path.basename(audioToTranscribe, path.extname(audioToTranscribe));
    const txtPath = path.join(TEMP_DIR, `${baseName}.txt`);

    let transcribedText = '';
    if (fs.existsSync(txtPath)) {
      transcribedText = fs.readFileSync(txtPath, 'utf8').trim();
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[Audio Local Whisper] Finished in ${duration}s: "${transcribedText}"`);

    cleanup([inputOggPath, wavPath, txtPath]);
    return transcribedText || null;
  } catch (err) {
    console.error('[Audio] Transcription error:', err.message);
    cleanup([inputOggPath, wavPath]);
    return null;
  }
}

function cleanup(files) {
  for (const f of files) {
    try {
      if (f && fs.existsSync(f)) fs.unlinkSync(f);
    } catch (e) {}
  }
}
