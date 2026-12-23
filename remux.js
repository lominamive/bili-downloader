// 把 B 站的 fragmented MP4（.m4s）重新封裝成一般 MP4，不轉碼。
//
// m4s 的結構是 ftyp + moov(沒有樣本表) + 很多組 moof(這一段的樣本表) + mdat(資料)。
// 這裡讀出所有 moof，拼成一份完整的樣本表放進新的 moov，影音資料本身只用
// Blob.slice 引用，不會讀進 JS 記憶體，所以長影片也不會吃光記憶體。
(() => {
  const MOVIE_TIMESCALE = 1000;
  const U32_MAX = 0xffffffff;

  // ---------- 讀取 ----------

  const typeAt = (view, pos) =>
    String.fromCharCode(view.getUint8(pos), view.getUint8(pos + 1), view.getUint8(pos + 2), view.getUint8(pos + 3));

  /** 列出 [start, end) 內的 box。view 是整個 moov / moof 的 DataView。 */
  function listBoxes(view, start, end) {
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = view.getUint32(pos);
      let header = 8;
      if (size === 1) {
        size = Number(view.getBigUint64(pos + 8));
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) throw new Error('MP4 結構損壞');
      boxes.push({ type: typeAt(view, pos + 4), start: pos, body: pos + header, end: pos + size });
      pos += size;
    }
    return boxes;
  }

  const child = (view, box, type) => listBoxes(view, box.body, box.end).find((b) => b.type === type);

  function need(view, box, type) {
    const found = child(view, box, type);
    if (!found) throw new Error(`MP4 缺少 ${type}`);
    return found;
  }

  const copy = (view, box) => new Uint8Array(view.buffer.slice(view.byteOffset + box.start, view.byteOffset + box.end));

  /** 從 Blob 逐一讀出最外層 box 的位置（只讀標頭）。 */
  async function* topLevelBoxes(blob) {
    let pos = 0;
    while (pos + 8 <= blob.size) {
      const view = new DataView(await blob.slice(pos, pos + 16).arrayBuffer());
      let size = view.getUint32(0);
      if (size === 1) size = Number(view.getBigUint64(8));
      else if (size === 0) size = blob.size - pos;
      if (size < 8 || pos + size > blob.size) throw new Error('下載的檔案不完整');
      yield { type: typeAt(view, 4), start: pos, end: pos + size };
      pos += size;
    }
  }

  function parseInit(view) {
    const moov = listBoxes(view, 0, view.byteLength)[0];
    const mvhd = need(view, moov, 'mvhd');
    const movieTimescale = view.getUint32(mvhd.body + (view.getUint8(mvhd.body) === 1 ? 20 : 12));

    const trak = need(view, moov, 'trak');
    const mdia = need(view, trak, 'mdia');
    const mdhd = need(view, mdia, 'mdhd');
    const minf = need(view, mdia, 'minf');
    const stbl = need(view, minf, 'stbl');
    const hdlr = need(view, mdia, 'hdlr');
    const longMdhd = view.getUint8(mdhd.body) === 1;
    const timescale = view.getUint32(mdhd.body + (longMdhd ? 20 : 12));

    // elst：空白編輯 = 延後開始；media_time = 跳過開頭多少（B 幀位移、AAC priming）。
    let delay = 0;
    let mediaTime = 0;
    const edts = child(view, trak, 'edts');
    const elst = edts && child(view, edts, 'elst');
    if (elst) {
      const long = view.getUint8(elst.body) === 1;
      const count = view.getUint32(elst.body + 4);
      let pos = elst.body + 8;
      for (let i = 0; i < count; i++, pos += long ? 20 : 12) {
        const duration = long ? Number(view.getBigUint64(pos)) : view.getUint32(pos);
        const time = long ? Number(view.getBigInt64(pos + 8)) : view.getInt32(pos + 4);
        if (time >= 0) {
          mediaTime = time;
          break;
        }
        delay += (duration * timescale) / movieTimescale;
      }
    }

    const trex = { duration: 0, size: 0, flags: 0 };
    const mvex = child(view, moov, 'mvex');
    const trexBox = mvex && child(view, mvex, 'trex');
    if (trexBox) {
      trex.duration = view.getUint32(trexBox.body + 12);
      trex.size = view.getUint32(trexBox.body + 16);
      trex.flags = view.getUint32(trexBox.body + 20);
    }

    return {
      kind: typeAt(view, hdlr.body + 8), // 'vide' 或 'soun'
      timescale,
      language: view.getUint16(mdhd.body + (longMdhd ? 32 : 20)),
      startOffset: delay - mediaTime,
      trex,
      tkhd: copy(view, need(view, trak, 'tkhd')),
      hdlr: copy(view, hdlr),
      // vmhd / smhd、dinf 原樣沿用
      minfHead: listBoxes(view, minf.body, minf.end).filter((b) => b.type !== 'stbl').map((b) => copy(view, b)),
      stsd: copy(view, need(view, stbl, 'stsd')),
    };
  }

  /** 讀一個 moof，把樣本加進 track。moofStart 是它在檔案裡的位置。 */
  function parseMoof(view, moofStart, track) {
    const moof = listBoxes(view, 0, view.byteLength)[0];
    const { samples, trex } = track;

    for (const traf of listBoxes(view, moof.body, moof.end).filter((b) => b.type === 'traf')) {
      const tfhd = need(view, traf, 'tfhd');
      const tf = view.getUint32(tfhd.body) & 0xffffff;
      let pos = tfhd.body + 8;
      let base = moofStart;
      const def = { ...trex };
      if (tf & 0x1) { base = Number(view.getBigUint64(pos)); pos += 8; }
      if (tf & 0x2) pos += 4;
      if (tf & 0x8) { def.duration = view.getUint32(pos); pos += 4; }
      if (tf & 0x10) { def.size = view.getUint32(pos); pos += 4; }
      if (tf & 0x20) { def.flags = view.getUint32(pos); pos += 4; }

      const tfdt = child(view, traf, 'tfdt');
      if (tfdt) {
        const time = view.getUint8(tfdt.body) === 1
          ? Number(view.getBigUint64(tfdt.body + 4))
          : view.getUint32(tfdt.body + 4);
        if (samples.durations.length === 0) {
          track.firstDts = time;
          track.nextDts = time;
        } else if (time !== track.nextDts) {
          // 段落之間有空隙或重疊：調整前一個樣本的長度，避免後面影音不同步。
          const last = samples.durations.length - 1;
          const fixed = samples.durations[last] + (time - track.nextDts);
          if (fixed >= 0) {
            samples.durations[last] = fixed;
            track.nextDts = time;
          }
        }
      }

      let dataPos = base;
      for (const trun of listBoxes(view, traf.body, traf.end).filter((b) => b.type === 'trun')) {
        const flags = view.getUint32(trun.body) & 0xffffff;
        const count = view.getUint32(trun.body + 4);
        let p = trun.body + 8;
        if (flags & 0x1) { dataPos = base + view.getInt32(p); p += 4; }
        let firstFlags = null;
        if (flags & 0x4) { firstFlags = view.getUint32(p); p += 4; }

        const chunk = { track, offset: dataPos, size: 0, count, time: track.nextDts / track.timescale };
        for (let i = 0; i < count; i++) {
          let { duration, size, flags: sampleFlags } = def;
          let cto = 0;
          if (flags & 0x100) { duration = view.getUint32(p); p += 4; }
          if (flags & 0x200) { size = view.getUint32(p); p += 4; }
          if (flags & 0x400) { sampleFlags = view.getUint32(p); p += 4; }
          if (flags & 0x800) { cto = view.getInt32(p); p += 4; }
          if (i === 0 && firstFlags !== null) sampleFlags = firstFlags;
          samples.durations.push(duration);
          samples.sizes.push(size);
          samples.ctos.push(cto);
          samples.sync.push((sampleFlags & 0x10000) === 0);
          chunk.size += size;
          track.nextDts += duration;
        }
        dataPos += chunk.size;
        if (chunk.offset + chunk.size > track.blob.size) throw new Error('下載的檔案不完整');
        if (count > 0) track.chunks.push(chunk);
      }
    }
  }

  async function readTrack(blob) {
    let track = null;
    for await (const box of topLevelBoxes(blob)) {
      if (box.type !== 'moov' && box.type !== 'moof') continue;
      const view = new DataView(await blob.slice(box.start, box.end).arrayBuffer());
      if (box.type === 'moov') {
        track = {
          blob,
          ...parseInit(view),
          chunks: [],
          samples: { durations: [], sizes: [], ctos: [], sync: [] },
          firstDts: 0,
          nextDts: 0,
        };
      } else {
        if (!track) throw new Error('MP4 缺少 moov');
        parseMoof(view, box.start, track);
      }
    }
    if (!track || track.chunks.length === 0) throw new Error('檔案裡沒有影音資料');
    return track;
  }

  // ---------- 寫入 ----------

  function concat(parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  }

  const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

  function u32(...values) {
    const out = new Uint8Array(values.length * 4);
    const view = new DataView(out.buffer);
    values.forEach((v, i) => view.setUint32(i * 4, v)); // 負數會自動以二補數寫入
    return out;
  }

  function u64(...values) {
    const out = new Uint8Array(values.length * 8);
    const view = new DataView(out.buffer);
    values.forEach((v, i) => view.setBigUint64(i * 8, BigInt(v)));
    return out;
  }

  function box(type, ...parts) {
    const body = concat(parts);
    return concat([u32(body.length + 8), ascii(type), body]);
  }

  /** 連續相同的值壓成 [次數, 值, 次數, 值…]（stts / ctts 的格式）。 */
  function runs(values) {
    const out = [];
    for (const v of values) {
      if (out.length && out[out.length - 1] === v) out[out.length - 2]++;
      else out.push(1, v);
    }
    return out;
  }

  /** u32 陣列可能有幾十萬項，不能用展開參數，直接寫入。 */
  function u32Table(head, values) {
    const out = new Uint8Array((head.length + values.length) * 4);
    const view = new DataView(out.buffer);
    let pos = 0;
    for (const v of head) { view.setUint32(pos, v); pos += 4; }
    for (const v of values) { view.setUint32(pos, v); pos += 4; }
    return out;
  }

  function buildStbl(track, useCo64) {
    const { durations, sizes, ctos, sync } = track.samples;
    const parts = [track.stsd];

    const stts = runs(durations);
    parts.push(box('stts', u32Table([0, stts.length / 2], stts)));

    if (ctos.some((c) => c !== 0)) {
      const ctts = runs(ctos);
      const version = ctos.some((c) => c < 0) ? 0x01000000 : 0;
      parts.push(box('ctts', u32Table([version, ctts.length / 2], ctts)));
    }

    if (sync.includes(false)) {
      const keys = [];
      sync.forEach((s, i) => { if (s) keys.push(i + 1); });
      parts.push(box('stss', u32Table([0, keys.length], keys)));
    }

    const stsc = [];
    track.chunks.forEach((c, i) => {
      if (i === 0 || c.count !== track.chunks[i - 1].count) stsc.push(i + 1, c.count, 1);
    });
    parts.push(box('stsc', u32Table([0, stsc.length / 3], stsc)));
    parts.push(box('stsz', u32Table([0, 0, sizes.length], sizes)));

    const offsets = track.chunks.map((c) => c.outOffset);
    parts.push(useCo64
      ? box('co64', u32(0, offsets.length), u64(...offsets))
      : box('stco', u32Table([0, offsets.length], offsets)));
    return box('stbl', ...parts);
  }

  function buildTrak(track, id, useCo64) {
    const mediaDuration = track.nextDts - track.firstDts;
    // 第一個樣本相對於影片開頭的位置：正數要補空白，負數要跳過開頭。
    const start = track.firstDts + track.startOffset;
    const skip = Math.max(0, Math.round(-start));
    const toMovie = (t) => Math.round((t * MOVIE_TIMESCALE) / track.timescale);
    const emptyEdit = toMovie(Math.max(0, start));
    const playEdit = toMovie(mediaDuration - skip);
    track.movieDuration = emptyEdit + playEdit;

    const tkhd = track.tkhd.slice();
    const tk = new DataView(tkhd.buffer);
    tk.setUint32(8, (tk.getUint32(8) & 0xff000000) | 0x3); // enabled + in movie
    if (tkhd[8] === 1) {
      tk.setUint32(28, id);
      tk.setBigUint64(36, BigInt(track.movieDuration));
    } else {
      tk.setUint32(20, id);
      tk.setUint32(28, track.movieDuration);
    }

    const edits = emptyEdit > 0 ? [[emptyEdit, -1], [playEdit, skip]] : [[playEdit, skip]];
    const elst = box('elst', u32(0, edits.length), ...edits.map(([d, t]) => u32(d, t, 0x00010000)));

    const mdhd = box('mdhd', u32(0x01000000), u64(0, 0), u32(track.timescale), u64(mediaDuration),
      u32(track.language * 0x10000));
    const minf = box('minf', ...track.minfHead, buildStbl(track, useCo64));
    return box('trak', tkhd, box('edts', elst), box('mdia', mdhd, track.hdlr, minf));
  }

  function buildMoov(tracks, useCo64) {
    const traks = tracks.map((t, i) => buildTrak(t, i + 1, useCo64));
    const duration = Math.max(...tracks.map((t) => t.movieDuration));
    const mvhd = box('mvhd',
      u32(0, 0, 0, MOVIE_TIMESCALE, duration, 0x00010000, 0x01000000, 0, 0),
      u32(0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000), // 單位矩陣
      u32(0, 0, 0, 0, 0, 0, tracks.length + 1));
    return box('moov', mvhd, ...traks);
  }

  /**
   * 把一到多個單軌 fMP4 封裝成一個 MP4。
   * @param {Blob[]} blobs 例如 [畫面, 聲音]，或只放其中一個
   * @returns {Promise<Blob>}
   */
  async function remux(blobs) {
    const tracks = [];
    for (const blob of blobs) tracks.push(await readTrack(blob));

    // 依時間交錯排列，播放器才不用在檔案兩頭來回讀。
    const chunks = tracks.flatMap((t) => t.chunks).sort((a, b) => a.time - b.time);
    const dataSize = chunks.reduce((n, c) => n + c.size, 0);
    const audioOnly = tracks.every((t) => t.kind === 'soun');
    const ftyp = box('ftyp', ascii(audioOnly ? 'M4A ' : 'isom'), u32(512), ascii('isomiso2mp41'));

    const useCo64 = dataSize > U32_MAX - 64 * 1024 * 1024;
    const mdatHeader = dataSize + 8 > U32_MAX
      ? concat([u32(1), ascii('mdat'), u64(dataSize + 16)])
      : concat([u32(dataSize + 8), ascii('mdat')]);

    // moov 的大小跟位移的數值無關，先算一次大小，再填入真正的位移。
    for (const c of chunks) c.outOffset = 0;
    let pos = ftyp.length + buildMoov(tracks, useCo64).length + mdatHeader.length;
    for (const c of chunks) {
      c.outOffset = pos;
      pos += c.size;
    }

    return new Blob(
      [ftyp, buildMoov(tracks, useCo64), mdatHeader,
        ...chunks.map((c) => c.track.blob.slice(c.offset, c.offset + c.size))],
      { type: audioOnly ? 'audio/mp4' : 'video/mp4' },
    );
  }

  globalThis.BiliDL = { ...globalThis.BiliDL, remux };
})();
