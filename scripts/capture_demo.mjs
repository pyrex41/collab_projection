#!/usr/bin/env node
/**
 * Spins up CollabCanvas locally, drives a real Chrome browser via `rodney` CLI
 * alongside a live WebSocket collaborator ("Bob"), captures 5 hero screenshots
 * and a 30-second MP4 video demo (`demo/demo.mp4`) via ffmpeg.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createServer } from '../server/index.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEMO_DIR = path.join(ROOT, 'demo');
const FRAMES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-frames-'));
const DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-demo-db-'));

const WIDTH = 1280;
const HEIGHT = 800;

async function rodney(...args) {
  const { stdout } = await execFileAsync('rodney', ['--local', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
  return stdout.trim();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  fs.mkdirSync(DEMO_DIR, { recursive: true });
  const srv = await createServer({ port: 3456, dbPath: path.join(DB_DIR, 'demo.sqlite') });
  const base = `http://127.0.0.1:${srv.port}`;
  const wsBase = `ws://127.0.0.1:${srv.port}/ws`;

  let frameIdx = 0;
  let bobWs = null;

  const snapFrame = async (copies = 1) => {
    const f0 = path.join(FRAMES_DIR, `frame_${String(frameIdx).padStart(4, '0')}.png`);
    await rodney('screenshot', '-w', String(WIDTH), '-h', String(HEIGHT), f0);
    frameIdx++;
    for (let i = 1; i < copies; i++) {
      const fi = path.join(FRAMES_DIR, `frame_${String(frameIdx).padStart(4, '0')}.png`);
      fs.copyFileSync(f0, fi);
      frameIdx++;
    }
    return f0;
  };

  const saveHero = async (name) => {
    const src = await snapFrame(1);
    const dst = path.join(DEMO_DIR, name);
    fs.copyFileSync(src, dst);
    console.log(`[demo] Saved screenshot ${dst}`);
    return dst;
  };

  const moveBobCursor = async (x0, y0, x1, y1, steps = 5) => {
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = Math.round(x0 + (x1 - x0) * t);
      const y = Math.round(y0 + (y1 - y0) * t);
      if (bobWs && bobWs.readyState === 1) {
        bobWs.send(JSON.stringify({ type: 'cursor', x, y, sentAt: Date.now() }));
      }
      await sleep(80);
      await snapFrame(1);
    }
  };

  try {
    // 1. Register collaborator Bob over API + connect Bob via WebSocket
    const bobRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'password123', displayName: 'Bob (Peer)' }),
    }).then((r) => r.json());

    bobWs = new WebSocket(`${wsBase}?room=default&token=${encodeURIComponent(bobRes.token)}`);
    await new Promise((res, rej) => { bobWs.on('open', res); bobWs.on('error', rej); });

    // 2. Launch clean headless Chrome via rodney
    console.log('[demo] Starting rodney Chrome session...');
    try { await rodney('stop'); } catch {}
    fs.rmSync(path.join(ROOT, '.rodney'), { recursive: true, force: true });
    await rodney('start');
    console.log('[demo] Opening CollabCanvas...');
    await rodney('open', `${base}/?room=default`);
    await sleep(500);

    // Scene 1: Auth modal & Futamura WASM Ready
    await saveHero('01_login.png');
    await snapFrame(4);

    // Register Alice in the UI
    console.log('[demo] Registering Alice...');
    await rodney('input', '#auth-username', 'alice');
    await rodney('input', '#auth-password', 'password123');
    await rodney('input', '#auth-display', 'Alice');
    await snapFrame(2);
    await rodney('click', '#btn-register');
    await sleep(500);
    await snapFrame(3);

    // Scene 2: Real-time multiplayer cursor from Bob + AI Login Form
    console.log('[demo] Scene 2: Bob live cursor + AI Login Form...');
    await moveBobCursor(180, 140, 420, 260, 5);
    await rodney('input', '#ai-input', 'Create a login form with username and password fields');
    await snapFrame(2);
    await rodney('click', '#ai-send');
    await sleep(350);
    await moveBobCursor(420, 260, 560, 320, 4);
    await saveHero('02_ai_login_form.png');
    await snapFrame(4);

    // Scene 3: Bob creates a live circle concurrently + Alice runs AI Navbar & 3x3 Grid
    console.log('[demo] Scene 3: Bob live shape + AI Navbar + 3x3 Grid...');
    bobWs.send(JSON.stringify({
      type: 'op', reqId: 'bob-c1',
      op: { kind: 'upsert', id: 'bob-circle-1', ts: Date.now() * 10, type: 'circle', props: { x: 100, y: 210, w: 100, h: 100, fill: '#22c55e', stroke: '#14532d', rotation: 0 } },
    }));
    await moveBobCursor(560, 320, 150, 260, 4);

    await rodney('clear', '#ai-input');
    await rodney('input', '#ai-input', 'Build a navigation bar with 4 menu items');
    await snapFrame(2);
    await rodney('click', '#ai-send');
    await sleep(300);
    await snapFrame(3);

    await rodney('clear', '#ai-input');
    await rodney('input', '#ai-input', 'Create a grid of 3x3 squares');
    await snapFrame(2);
    await rodney('click', '#ai-send');
    await sleep(300);
    await rodney('js', `document.querySelector('#canvas').dispatchEvent(new WheelEvent('wheel', { deltaY: 160, clientX: 640, clientY: 400, bubbles: true }))`);
    await sleep(250);
    await saveHero('03_ai_navbar_and_grid.png');
    await snapFrame(4);

    // Scene 4: Select layer, add comment, save version snapshot
    console.log('[demo] Scene 4: Inspector, comments, version snapshot...');
    await rodney('js', `document.querySelector('.layer-item')?.click()`);
    await sleep(200);
    await fetch(`${base}/api/rooms/default/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bobRes.token}` },
      body: JSON.stringify({ text: 'Verified by Shen Prolog + WASM!', x: 340, y: 180 }),
    });
    await rodney('input', '#version-label', 'MVP Release v1');
    await rodney('click', '#btn-save-version');
    await sleep(350);
    await moveBobCursor(150, 260, 340, 180, 4);
    await saveHero('04_multiplayer_and_comments.png');
    await snapFrame(4);

    // Scene 5: 10,000+ objects off-screen WASM culling live in the browser!
    console.log('[demo] Scene 5: 10,000+ objects live WASM culling...');
    const ops10k = [];
    for (let i = 0; i < 10000; i++) {
      const col = i % 100;
      const row = Math.floor(i / 100);
      ops10k.push({
        kind: 'upsert',
        id: `k-${i}`,
        ts: Date.now() * 10 + i,
        actor: bobRes.user.actorNum,
        type: i % 4 === 0 ? 'circle' : 'rect',
        props: {
          x: 780 + col * 90,
          y: 120 + row * 90,
          w: 64,
          h: 48,
          fill: ['#3b82f6', '#6366f1', '#14b8a6', '#f97316'][i % 4],
          stroke: '#1e293b',
          rotation: 0,
        },
      });
    }
    srv.store.applyBatch('default', ops10k, 'Bob (10k Stress)');
    await rodney('reload');
    await sleep(800);
    await rodney('js', `document.querySelector('#canvas').dispatchEvent(new WheelEvent('wheel', { deltaY: 220, clientX: 640, clientY: 400, bubbles: true }))`);
    await sleep(300);
    await saveHero('05_scale_10k_culled.png');
    await snapFrame(6);

    while (frameIdx < 60) await snapFrame(1);

    console.log(`[demo] Captured ${frameIdx} frames. Encoding 30.0s MP4 via ffmpeg...`);
    const mp4Path = path.join(DEMO_DIR, 'demo.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-framerate', String(frameIdx / 30),
      '-i', path.join(FRAMES_DIR, 'frame_%04d.png'),
      '-c:v', 'libx264',
      '-r', '30',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-t', '30',
      mp4Path,
    ]);

    const stat = fs.statSync(mp4Path);
    console.log(`[demo] Encoded ${mp4Path} (${(stat.size / 1024).toFixed(1)} KB, 30.0s)`);
  } finally {
    if (bobWs) bobWs.close();
    try { await rodney('stop'); } catch {}
    await srv.close();
    fs.rmSync(FRAMES_DIR, { recursive: true, force: true });
    fs.rmSync(DB_DIR, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[demo] FAILED:', err);
  process.exit(1);
});
