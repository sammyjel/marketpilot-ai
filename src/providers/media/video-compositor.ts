import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppError } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { CompositorImageProvider } from './compositor';
import {
  ASPECT_DIMENSIONS,
  type AspectRatio,
  type VideoBeat,
  type VideoGenerationProvider,
  type VideoGenerationRequest,
  type VideoJobHandle,
} from './types';

/**
 * Deterministic video compositor.
 *
 * This is NOT a generative video model and never claims to be. It animates the
 * REAL product photograph: one still per beat, each a push-in, cut together
 * with the beat's on-screen text burned in and the voice-over laid under it.
 *
 * Why this is the right default for product advertising rather than a
 * compromise:
 *
 *   1. The product is pixel-identical to what the customer uploaded. A
 *      generative model re-imagines it -- a different bottle, a different
 *      label, a price that was never real -- and the output of this app goes
 *      in front of a paying audience as an advert.
 *   2. It costs nothing per render. A generative model at $0.50 a video costs
 *      more than the Agency plan earns if a subscriber uses their allowance,
 *      so metered generation cannot be the baseline offering.
 *   3. ffmpeg is already installed on this host for the radio streams, and
 *      sharp is already a dependency, so there is nothing new to run.
 *
 * Every asset is labelled `composited` so the interface can say plainly how it
 * was made.
 *
 * The render is synchronous inside `start()`. That is safe because `start()` is
 * only ever called from the queue worker, never inside an HTTP request -- the
 * job IS the render. ffmpeg is niced and limited to one thread so it can never
 * starve the three live encoders sharing this single core.
 */

/** Frame rate. 24 is enough for a slideshow-style advert and a third cheaper than 30. */
const FPS = 24;

/** A render that has not finished by now is wedged; kill it rather than hold the worker. */
const RENDER_TIMEOUT_MS = 180_000;

/** Beats shorter than this are unreadable; the text cannot be taken in. */
const MIN_BEAT_SECONDS = 1.5;

/** More stills than this makes each beat too short to read, whatever the script says. */
const MAX_BEATS = 6;

const WORK_ROOT = path.join(tmpdir(), 'marketpilot-video');

/**
 * Shares out the total duration across the beats.
 *
 * The AI writes beat lengths that rarely add up to the chosen duration, so they
 * are treated as PROPORTIONS of it rather than absolute seconds. Without this a
 * "15 second" advert runs 23 seconds and is rejected by the platform that
 * commissioned the length.
 */
export function distributeBeatSeconds(beats: VideoBeat[], durationSeconds: number): number[] {
  const used = beats.slice(0, MAX_BEATS);
  if (used.length === 0) return [durationSeconds];

  // Enough beats in a short enough advert and the minimum cannot be honoured at
  // all. An even split is the honest compromise; clamping each beat instead
  // would silently overrun the length the advert was commissioned at.
  if (MIN_BEAT_SECONDS * used.length >= durationSeconds) {
    const even = Math.round((durationSeconds / used.length) * FPS) / FPS;
    return used.map(() => even);
  }

  // A beat sheet with no usable lengths gets an even split.
  const weights = used.map((beat) => (Number.isFinite(beat.seconds) && beat.seconds > 0 ? beat.seconds : 1));
  const total = weights.reduce((sum, weight) => sum + weight, 0);

  const raw = weights.map((weight) => (weight / total) * durationSeconds);

  // Raising a too-short beat has to come out of the others, or the total grows.
  const shortfall = raw.reduce((sum, seconds) => sum + Math.max(0, MIN_BEAT_SECONDS - seconds), 0);
  const donors = raw.filter((seconds) => seconds > MIN_BEAT_SECONDS);
  const donated = donors.reduce((sum, seconds) => sum + (seconds - MIN_BEAT_SECONDS), 0);

  const adjusted = raw.map((seconds) => {
    if (seconds <= MIN_BEAT_SECONDS) return MIN_BEAT_SECONDS;
    if (donated <= 0) return seconds;
    return seconds - (shortfall * (seconds - MIN_BEAT_SECONDS)) / donated;
  });

  // Round to whole frames so the segments concatenate without drift.
  return adjusted.map((seconds) => Math.max(MIN_BEAT_SECONDS, Math.round(seconds * FPS) / FPS));
}

/**
 * Builds the ffmpeg filter graph for the still sequence.
 *
 * Each still is a single input frame that `zoompan` expands into its own
 * segment, which is the canonical Ken Burns construction: looping the input
 * instead would multiply frames by `d` and produce a clip hundreds of times too
 * long. The push-in is deliberately slight -- it should read as a camera that
 * is alive, not as a zoom.
 */
export function buildFilterGraph(
  segments: number[],
  dimensions: { width: number; height: number },
  options: { silentAudio: boolean },
): string {
  const { width, height } = dimensions;
  const parts: string[] = [];

  segments.forEach((seconds, index) => {
    const frames = Math.max(1, Math.round(seconds * FPS));
    // Zooming a frame of exactly the output size makes zoompan jitter on whole
    // pixels, so it is scaled up first and sampled back down.
    parts.push(
      `[${index}:v]scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase,` +
        `crop=${width * 2}:${height * 2},` +
        `zoompan=z='min(zoom+0.0009,1.10)':d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':` +
        `s=${width}x${height}:fps=${FPS},setsar=1[v${index}]`,
    );
  });

  const chain = segments.map((_, index) => `[v${index}]`).join('');
  parts.push(`${chain}concat=n=${segments.length}:v=1:a=0[v]`);

  if (options.silentAudio) {
    // Some platforms reject or mis-handle a video with no audio stream at all,
    // so a silent track is cheaper than a rejected upload.
    parts.push(`anullsrc=channel_layout=stereo:sample_rate=44100[a]`);
  }

  return parts.join(';');
}

let ffmpegChecked: boolean | undefined;

/**
 * Whether ffmpeg can actually be run here.
 *
 * Checked once and cached. It is a real check rather than an assumption because
 * the answer differs by machine: present on the server that runs the radio,
 * absent on a development box, and unreachable where process spawning is
 * blocked entirely.
 */
export function ffmpegAvailable(): boolean {
  if (ffmpegChecked !== undefined) return ffmpegChecked;

  try {
    const probe = spawnSync('ffmpeg', ['-version'], { timeout: 5_000, stdio: 'ignore' });
    ffmpegChecked = probe.status === 0;
  } catch {
    ffmpegChecked = false;
  }

  if (!ffmpegChecked) {
    logger.warn('video.ffmpeg_unavailable', {
      detail: 'ffmpeg could not be run, so deterministic video rendering is off.',
    });
  }
  return ffmpegChecked;
}

/** Test seam, so a suite can assert both branches without ffmpeg installed. */
export function resetFfmpegCheck(value?: boolean): void {
  ffmpegChecked = value;
}

export class CompositorVideoProvider implements VideoGenerationProvider {
  readonly name = 'compositor';

  private readonly stills = new CompositorImageProvider();

  isConfigured(): boolean {
    return ffmpegAvailable();
  }

  async start(request: VideoGenerationRequest): Promise<VideoJobHandle> {
    if (!ffmpegAvailable()) {
      throw new AppError(
        'unsupported_capability',
        'Video cannot be rendered on this installation because ffmpeg is not available. ' +
          'The storyboard, script, voice-over lines and on-screen text are ready on the campaign.',
      );
    }

    const dimensions = ASPECT_DIMENSIONS[request.aspectRatio as AspectRatio];
    const beats = request.beats.slice(0, MAX_BEATS);
    const segments = distributeBeatSeconds(beats, request.durationSeconds);

    const dir = await mkdtemp(path.join(await this.ensureRoot(), 'job-'));
    const externalId = path.basename(dir);
    const output = path.join(dir, 'out.mp4');

    try {
      const stillPaths = await this.renderStills(dir, beats, segments.length, request);
      await this.runFfmpeg(dir, stillPaths, segments, dimensions, request, output);
      return { externalId, status: 'succeeded' };
    } catch (error) {
      const message = error instanceof AppError ? error.message : 'The video could not be rendered.';
      // Recorded on disk rather than in memory so the answer survives a worker
      // restart between start and poll.
      await writeFile(path.join(dir, 'error.txt'), message, 'utf8').catch(() => undefined);
      logger.error('video.compositor_failed', {
        externalId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { externalId, status: 'failed', error: message };
    }
  }

  async poll(externalId: string): Promise<VideoJobHandle> {
    // The id is a directory name this provider created. Anything else is either
    // a handle from a different provider or an attempt to read elsewhere on
    // disk, and is refused rather than resolved.
    if (!/^job-[A-Za-z0-9]+$/.test(externalId)) {
      return { externalId, status: 'failed', error: 'That video job is not one this renderer produced.' };
    }

    const dir = path.join(WORK_ROOT, externalId);
    const output = path.join(dir, 'out.mp4');
    const errorFile = path.join(dir, 'error.txt');

    if (existsSync(output)) {
      const buffer = await readFile(output);
      const seconds = Number(await readFile(path.join(dir, 'seconds.txt'), 'utf8').catch(() => '0'));
      await this.cleanup(dir);
      return {
        externalId,
        status: 'succeeded',
        asset: {
          buffer,
          mimeType: 'video/mp4',
          durationSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : undefined,
          costMicros: 0,
          producedBy: 'composited',
        },
      };
    }

    if (existsSync(errorFile)) {
      const message = await readFile(errorFile, 'utf8').catch(() => 'The video could not be rendered.');
      await this.cleanup(dir);
      return { externalId, status: 'failed', error: message };
    }

    if (!existsSync(dir)) {
      // Rendering happens inside start(), so a missing directory means the
      // worker restarted mid-render. Say so instead of polling forever.
      return {
        externalId,
        status: 'failed',
        error: 'That render did not complete. Start it again.',
      };
    }

    return { externalId, status: 'processing' };
  }

  async cancel(externalId: string): Promise<void> {
    if (!/^job-[A-Za-z0-9]+$/.test(externalId)) return;
    await this.cleanup(path.join(WORK_ROOT, externalId));
  }

  private async ensureRoot(): Promise<string> {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(WORK_ROOT, { recursive: true });
    return WORK_ROOT;
  }

  private async cleanup(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** One still per beat, each built by the image compositor already in use. */
  private async renderStills(
    dir: string,
    beats: VideoBeat[],
    count: number,
    request: VideoGenerationRequest,
  ): Promise<string[]> {
    const paths: string[] = [];

    for (let index = 0; index < count; index += 1) {
      const beat = beats[index];
      const asset = await this.stills.generate({
        // The visual note drives only the background seed, so the same script
        // always produces the same advert.
        prompt: beat?.visual ?? `beat ${index}`,
        aspectRatio: request.aspectRatio,
        productImage: request.productImage,
        ...(request.brandColors ? { brandColors: request.brandColors } : {}),
        overlayText: request.captions ? (beat?.onScreen ?? null) : null,
      });

      const file = path.join(dir, `still-${index}.jpg`);
      await writeFile(file, asset.buffer);
      paths.push(file);
    }

    return paths;
  }

  private async runFfmpeg(
    dir: string,
    stills: string[],
    segments: number[],
    dimensions: { width: number; height: number },
    request: VideoGenerationRequest,
    output: string,
  ): Promise<void> {
    const voiceFile = request.voiceover ? path.join(dir, 'voice.audio') : null;
    if (voiceFile && request.voiceover) await writeFile(voiceFile, request.voiceover.buffer);

    const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
    for (const still of stills) args.push('-i', still);
    if (voiceFile) args.push('-i', voiceFile);

    args.push('-filter_complex', buildFilterGraph(segments, dimensions, { silentAudio: !voiceFile }));
    args.push('-map', '[v]');
    args.push('-map', voiceFile ? `${stills.length}:a` : '[a]');

    args.push(
      '-c:v',
      'libx264',
      // veryfast and a modest CRF because this shares one core with three live
      // encoders; a slower preset would buy quality nobody watching a 15-second
      // advert on a phone can see.
      '-preset',
      'veryfast',
      '-crf',
      '26',
      '-pix_fmt',
      'yuv420p',
      '-r',
      String(FPS),
      '-threads',
      '1',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      // Without this a voice-over longer than the pictures would stretch the
      // advert past the length it was commissioned at.
      '-shortest',
      '-movflags',
      '+faststart',
      output,
    );

    await this.spawnFfmpeg(args);

    const total = segments.reduce((sum, seconds) => sum + seconds, 0);
    await writeFile(path.join(dir, 'seconds.txt'), String(total), 'utf8');
  }

  private spawnFfmpeg(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      // Niced so the radio encoders always win the core. `nice` is POSIX-only;
      // elsewhere ffmpeg is run directly.
      const useNice = process.platform !== 'win32';
      const child = useNice
        ? spawn('nice', ['-n', '15', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
        : spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });

      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        // Bounded: a failing filter graph can print megabytes.
        if (stderr.length < 4_000) stderr += chunk.toString();
      });

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new AppError('provider_unavailable', 'The video took too long to render.', { retryable: true }));
      }, RENDER_TIMEOUT_MS);

      child.on('error', (error) => {
        clearTimeout(timer);
        reject(new AppError('provider_unavailable', `The video renderer could not start: ${error.message}`));
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) return resolve();
        logger.error('video.ffmpeg_exit', { code, stderr: stderr.slice(0, 1_000) });
        reject(new AppError('provider_unavailable', 'The video renderer failed on this storyboard.'));
      });
    });
  }
}
