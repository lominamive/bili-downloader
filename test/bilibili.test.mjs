import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import '../bilibili.js';

const { parseUrl, download, safeName } = globalThis.BiliDL;
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test('從各種網址認出影片', () => {
  const b = 'https://www.bilibili.com';
  assert.deepEqual(parseUrl(`${b}/video/BV1p98q6dEdz/?spm=1`), { id: 'BV1p98q6dEdz', page: 1 });
  assert.deepEqual(parseUrl(`${b}/zh-Hant/video/BV1p98q6dEdz?p=3`), { id: 'BV1p98q6dEdz', page: 3 });
  assert.deepEqual(parseUrl(`${b}/video/av170001`), { id: 'av170001', page: 1 });
  assert.deepEqual(parseUrl(`${b}/list/watchlater?oid=1&bvid=BV1p98q6dEdz`), { id: 'BV1p98q6dEdz', page: 1 });
  assert.equal(parseUrl(`${b}/list/watchlater`), null);
  assert.equal(parseUrl(`${b}/`), null);
});

test('檔名去掉 Windows 不允許的字元', () => {
  assert.equal(safeName('a/b:c*?"<>|d. '), 'a b c d');
  assert.equal(safeName('【してはる|熟肉】向米娜桑汇报￥化情况！'), '【してはる 熟肉】向米娜桑汇报￥化情况！');
  assert.equal(safeName('???'), 'bilibili');
});

const data = Uint8Array.from({ length: 10 * 1024 * 1024 + 123 }, (_, i) => (i * 7 + (i >> 12)) & 255);
/** 假伺服器；broken(url, start) 回傳 'status' 或 'short' 時模擬故障。 */
function serve(broken = () => null) {
  globalThis.fetch = async (url, { headers }) => {
    const [start, end] = headers.Range.match(/\d+/g).map(Number);
    const fault = broken(url, start);
    if (fault === 'status') return new Response('', { status: 403 });
    const body = data.slice(start, end + 1);
    return new Response(fault === 'short' ? body.slice(0, 100) : body, {
      status: 206, headers: { 'content-range': `bytes ${start}-${end}/${data.length}` },
    });
  };
}
async function run(urls, signal = new AbortController().signal) {
  let total = 0;
  let received = 0;
  const blob = await download(urls, { signal, onTotal: (n) => { total = n; }, onBytes: (n) => { received += n; } });
  return { bytes: Buffer.from(await blob.arrayBuffer()), total, received };
}

test('分段下載後依正確順序拼回', async () => {
  serve();
  const r = await run(['main']);
  assert.ok(r.bytes.equals(Buffer.from(data)));
  assert.equal(r.total, data.length);
  assert.equal(r.received, data.length);
});

test('主線路故障或中途斷線時改用備用線路，進度不會重複計算', async () => {
  serve((url, start) => (url === 'main' ? (start === 0 ? 'status' : 'short') : null));
  const r = await run(['main', 'backup']);
  assert.ok(r.bytes.equals(Buffer.from(data)));
  assert.equal(r.received, data.length);
});

test('所有線路都失敗時回報錯誤', async () => {
  serve(() => 'status');
  await assert.rejects(run(['main', 'backup']), /下載失敗.*403/);
});

test('取消會立刻停止', async () => {
  serve(() => 'status');
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('已取消')), 50);
  await assert.rejects(run(['main'], controller.signal), /已取消/);
});
