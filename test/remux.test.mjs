// 執行：node --test bili-downloader/test/   （需要 PATH 裡有 ffmpeg / ffprobe）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../remux.js';

const { remux } = globalThis.BiliDL;
let dir;
const at = (name) => join(dir, name);
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' });

/** 每個封包的 dts / pts / 長度 / 雜湊，換算成秒，方便跨檔案比較。 */
function packets(file, stream) {
  const json = execFileSync('ffprobe', ['-v', 'error', '-select_streams', stream, '-show_packets',
    '-show_data_hash', 'md5', '-of', 'json', file], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return JSON.parse(json).packets.map((p) => ({
    pts: Number(p.pts_time), dts: Number(p.dts_time),
    size: p.size, key: p.flags[0], hash: p.data_hash,
  }));
}

/**
 * 封包內容要完全相同；時間只允許整軌平移 shift 秒。
 * 來源的 edit list 記錄了 B 幀位移，但 ffprobe 讀 fragmented 檔時不會套用，所以會差一個固定值。
 */
function assertSamePackets(actual, source, shift) {
  const content = (list) => list.map(({ size, key, hash }) => ({ size, key, hash }));
  assert.deepEqual(content(actual), content(source));
  actual.forEach((p, i) => {
    assert.ok(Math.abs(p.pts + shift - source[i].pts) < 0.001, `pts #${i}: ${p.pts} / ${source[i].pts}`);
    assert.ok(Math.abs(p.dts + shift - source[i].dts) < 0.001, `dts #${i}: ${p.dts} / ${source[i].dts}`);
  });
}
const B_FRAME_DELAY = 2 / 24;

const load = (name) => new Blob([readFileSync(at(name))]);
async function save(blob, name) {
  writeFileSync(at(name), Buffer.from(await blob.arrayBuffer()));
  return at(name);
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'bilidl-'));
  const frag = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof+dash'];
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=12', '-c:v', 'libx264', '-bf', '2', '-g', '48', ...frag, at('v.mp4'));
  ffmpeg('-f', 'lavfi', '-i', 'sine=440:d=12:r=48000', '-c:a', 'aac', ...frag, '-frag_duration', '2000000', at('a.mp4'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('合併後每個封包的內容與時間都和原始檔相同', async () => {
  const out = await save(await remux([load('v.mp4'), load('a.mp4')]), 'av.mp4');
  const video = packets(at('v.mp4'), 'v');
  assert.equal(video.length, 288);
  assertSamePackets(packets(out, 'v'), video, B_FRAME_DELAY);
  assert.equal(packets(out, 'v')[0].pts, 0);
  assertSamePackets(packets(out, 'a'), packets(at('a.mp4'), 'a'), 0);
});

test('輸出能完整解碼，沒有任何警告', async () => {
  const out = await save(await remux([load('v.mp4'), load('a.mp4')]), 'decode.mp4');
  const log = execFileSync('ffmpeg', ['-v', 'warning', '-xerror', '-i', out, '-f', 'null', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(log, '');
});

test('單獨一軌也能封裝（分開下載）', async () => {
  const v = await save(await remux([load('v.mp4')]), 'only-v.mp4');
  assertSamePackets(packets(v, 'v'), packets(at('v.mp4'), 'v'), B_FRAME_DELAY);
  const a = await save(await remux([load('a.mp4')]), 'only-a.m4a');
  assertSamePackets(packets(a, 'a'), packets(at('a.mp4'), 'a'), 0);
});

test('檔案被截斷時要報錯，不能產生壞檔', async () => {
  const full = load('v.mp4');
  await assert.rejects(remux([full.slice(0, full.size - 5000)]), /不完整/);
});

for (const [name, codec] of [['HEVC', ['libx265', '-x265-params', 'log-level=error']], ['AV1', ['libaom-av1', '-cpu-used', '8']]]) {
  test(`${name} 畫面也能合併並完整解碼`, async () => {
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=4', '-c:v', ...codec, '-g', '48',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof', at(`${name}.mp4`));
    const out = await save(await remux([load(`${name}.mp4`), load('a.mp4')]), `${name}-av.mp4`);
    assert.deepEqual(packets(out, 'v').map((p) => p.hash), packets(at(`${name}.mp4`), 'v').map((p) => p.hash));
    assert.equal(packets(out, 'v')[0].pts, 0);
    ffmpeg('-xerror', '-i', out, '-f', 'null', '-');
  });
}
