// 和 B 站溝通：查影片資訊、查可用清晰度、分段下載。
// 全部以頁面自己的身分發請求，所以能拿到什麼清晰度，取決於目前登入的帳號。
(() => {
  const API = 'https://api.bilibili.com';
  const PART_SIZE = 4 * 1024 * 1024;
  const PARALLEL = 4;
  const ATTEMPTS = 4;

  const QUALITY = {
    127: '8K 超高清', 126: '杜比視界', 125: 'HDR 真彩', 120: '4K 超高清',
    116: '1080P 60幀', 112: '1080P 高碼率', 100: '智能修復', 80: '1080P 高清',
    74: '720P 60幀', 64: '720P 準高清', 32: '480P 標清', 16: '360P 流暢',
  };
  // 同一清晰度通常有三種編碼，優先挑相容性最好的 H.264。
  const CODECS = [['avc', 'H.264'], ['hev', 'H.265'], ['hvc', 'H.265'], ['dvh', '杜比視界'], ['av01', 'AV1']];
  const codecRank = (v) => {
    const i = CODECS.findIndex(([prefix]) => v.codecs.startsWith(prefix));
    return i < 0 ? CODECS.length : i;
  };

  /** 從網址找出目前的影片；不是影片頁就回傳 null。 */
  function parseUrl(href) {
    const url = new URL(href);
    const id = url.pathname.match(/\/video\/(BV\w+|av\d+)/i)?.[1]
      ?? (/\/list\//.test(url.pathname) ? url.searchParams.get('bvid') : null);
    if (!id) return null;
    return { id, page: Math.max(1, Number(url.searchParams.get('p')) || 1) };
  }

  async function api(path, params) {
    const res = await fetch(`${API}${path}?${new URLSearchParams(params)}`, { credentials: 'include' });
    if (!res.ok) throw new Error(`B 站拒絕了請求（${res.status}），請稍後再試`);
    const json = await res.json();
    if (json.code !== 0) throw new Error(`B 站回應：${json.message || json.code}`);
    return json.data;
  }

  async function getVideo({ id, page }) {
    const data = await api('/x/web-interface/view', /^av/i.test(id) ? { aid: id.slice(2) } : { bvid: id });
    const part = data.pages.find((p) => p.page === page) ?? data.pages[0];
    return {
      bvid: data.bvid,
      cid: part.cid,
      duration: part.duration,
      title: data.pages.length > 1 ? `${data.title} P${part.page} ${part.part}`.trim() : data.title,
    };
  }

  const urlsOf = (s) => [s.baseUrl, ...(s.backupUrl ?? [])];

  async function getStreams(video) {
    const data = await api('/x/player/playurl', {
      bvid: video.bvid, cid: video.cid, qn: 127, fnver: 0, fnval: 4048, fourk: 1,
    });
    if (!data.dash?.video?.length) {
      throw new Error('B 站沒有提供這支影片的下載格式（可能是付費、試看或很舊的影片）');
    }
    const audio = [...(data.dash.audio ?? [])].sort((a, b) => b.bandwidth - a.bandwidth)[0];
    const ids = [...new Set([...(data.accept_quality ?? []), ...data.dash.video.map((v) => v.id)])];

    return {
      audio: audio && { urls: urlsOf(audio), bandwidth: audio.bandwidth },
      qualities: ids.sort((a, b) => b - a).map((id) => {
        const best = data.dash.video.filter((v) => v.id === id).sort((a, b) => codecRank(a) - codecRank(b))[0];
        const name = QUALITY[id]
          ?? data.support_formats?.find((f) => f.quality === id)?.new_description ?? `清晰度 ${id}`;
        return {
          id,
          name,
          video: best && {
            urls: urlsOf(best), bandwidth: best.bandwidth, codec: CODECS[codecRank(best)]?.[1] ?? best.codecs,
          },
        };
      }),
    };
  }

  const wait = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });

  /** 下載 [start, end]；失敗就換備用線路重試。 */
  async function fetchPart(urls, start, end, onBytes, signal) {
    let lastError;
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      let got = 0;
      try {
        if (attempt > 0) await wait(500 * attempt, signal);
        const res = await fetch(urls[attempt % urls.length], { headers: { Range: `bytes=${start}-${end}` }, signal });
        if (res.status !== 206) throw new Error(`伺服器回應 ${res.status}`);
        const total = Number(res.headers.get('content-range')?.split('/')[1]);
        const chunks = [];
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          got += value.length;
          onBytes(value.length);
        }
        const expected = Math.min(end, total ? total - 1 : end) - start + 1;
        if (got !== expected) throw new Error('連線中斷');
        return { blob: new Blob(chunks), total };
      } catch (error) {
        onBytes(-got);
        if (signal.aborted) throw signal.reason;
        lastError = error;
      }
    }
    throw new Error(`下載失敗：${lastError.message}`);
  }

  /**
   * 分段並行下載整個檔案。資料放在 Blob 裡，檔案大時瀏覽器會自動改存到硬碟。
   * @param {(total: number) => void} onTotal 得知檔案大小時呼叫一次
   * @param {(delta: number) => void} onBytes 每收到資料就呼叫（重試時會是負數）
   */
  async function download(urls, { onTotal, onBytes, signal }) {
    const first = await fetchPart(urls, 0, PART_SIZE - 1, onBytes, signal);
    if (!first.total) throw new Error('下載失敗：伺服器沒有回報檔案大小');
    onTotal(first.total);

    const parts = [first.blob];
    const count = Math.ceil(first.total / PART_SIZE);
    let next = 1;
    const worker = async () => {
      while (next < count) {
        const i = next++;
        const end = Math.min((i + 1) * PART_SIZE, first.total) - 1;
        parts[i] = (await fetchPart(urls, i * PART_SIZE, end, onBytes, signal)).blob;
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    return new Blob(parts);
  }

  /** 去掉 Windows 檔名不允許的字元。 */
  function safeName(name) {
    const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
    return [...clean].slice(0, 120).join('').replace(/[. ]+$/, '') || 'bilibili';
  }

  globalThis.BiliDL = { ...globalThis.BiliDL, parseUrl, getVideo, getStreams, download, safeName };
})();
