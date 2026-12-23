/**
 * Records the real dashboard (served by the real server) during the demo and
 * encodes it as a GIF for the README. Frames are screenshots taken by a
 * headless Chromium logged in with a member token, exactly like a person
 * opening the dashboard link that `pacto init` prints.
 */
import { writeFileSync } from 'node:fs';
import gifenc from 'gifenc';
import { PNG } from 'pngjs';
import { chromium, type Browser, type Page } from 'playwright-core';

// gifenc is CommonJS without named-export hints for Node's ESM loader.
const { GIFEncoder, applyPalette, quantize } = gifenc;

interface Frame {
  png: Buffer;
  holdMs: number;
}

export class DashboardRecorder {
  private frames: Frame[] = [];
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  private constructor(
    private readonly browser: Browser,
    readonly page: Page,
  ) {}

  static async open(
    serverUrl: string,
    token: string,
    view = '/agents',
  ): Promise<DashboardRecorder> {
    const browser = await chromium.launch({ channel: process.env.PACTO_GIF_CHANNEL });
    const page = await browser.newPage({
      viewport: { width: 1180, height: 720 },
      deviceScaleFactor: 1,
      colorScheme: 'dark',
      reducedMotion: 'reduce',
    });
    await page.goto(`${serverUrl}/#${view}&token=${encodeURIComponent(token)}`);
    await page.waitForLoadState('networkidle');
    return new DashboardRecorder(browser, page);
  }

  async show(view: string, settleMs = 600): Promise<void> {
    await this.page.evaluate((v) => {
      (globalThis as unknown as { location: { hash: string } }).location.hash = `#${v}`;
    }, view);
    await this.page.waitForTimeout(settleMs);
  }

  async snap(holdMs: number): Promise<void> {
    this.frames.push({ png: await this.page.screenshot({ type: 'png' }), holdMs });
  }

  /** A frame every `everyMs` until stop(); identical frames are merged later. */
  start(everyMs = 1000): void {
    this.stop();
    this.timer = setInterval(() => {
      if (this.busy) return;
      this.busy = true;
      this.snap(everyMs)
        .catch(() => undefined)
        .finally(() => (this.busy = false));
    }, everyMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async close(): Promise<void> {
    this.stop();
    await this.browser.close();
  }

  /**
   * Writes the GIF. Consecutive identical frames are merged (their hold times
   * add up) and no frame is held longer than `maxHoldMs`, so the GIF shows
   * every change without the idle seconds in between.
   */
  writeGif(file: string, maxHoldMs = 2500): { frames: number; bytes: number } {
    const merged: Frame[] = [];
    for (const f of this.frames) {
      const last = merged[merged.length - 1];
      if (last && last.png.equals(f.png)) last.holdMs += f.holdMs;
      else merged.push({ ...f });
    }
    const gif = GIFEncoder();
    for (const f of merged) {
      const img = PNG.sync.read(f.png);
      const rgba = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.length);
      const palette = quantize(rgba, 256);
      const index = applyPalette(rgba, palette);
      gif.writeFrame(index, img.width, img.height, {
        palette,
        delay: Math.min(f.holdMs, maxHoldMs),
      });
    }
    gif.finish();
    const bytes = Buffer.from(gif.bytes());
    writeFileSync(file, bytes);
    return { frames: merged.length, bytes: bytes.length };
  }
}
