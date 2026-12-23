// 影片頁右下角的「下載」按鈕與面板。放在 shadow DOM 裡，樣式不會和 B 站互相影響。
(() => {
  const { parseUrl, getVideo, getStreams, download, remux, safeName } = globalThis.BiliDL;

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; }
    .root {
      --bg: #fff; --fg: #18191c; --dim: #6b7178; --line: #e3e5e7; --soft: #f1f2f3;
      --accent: #00769e; --on-accent: #fff; --bad: #c8321f; --ok: #1c7c3c;
      position: fixed; right: 20px; bottom: 72px; z-index: 9000; width: 372px; max-width: calc(100vw - 40px);
      max-height: calc(100vh - 92px);
      display: flex; flex-direction: column; align-items: flex-end; gap: 10px; pointer-events: none;
      font: 14px/1.5 "Microsoft JhengHei UI", "PingFang TC", "Microsoft YaHei", system-ui, sans-serif;
      color: var(--fg);
    }
    .root.dark {
      --bg: #1f2022; --fg: #e8e9eb; --dim: #a0a5ab; --line: #37393d; --soft: #2b2d30;
      --accent: #3cb9e2; --on-accent: #06222c; --bad: #ff8b7b; --ok: #6fd08c;
    }
    .root > * { pointer-events: auto; }
    [hidden] { display: none !important; }
    button { font: inherit; color: inherit; border: 0; background: none; cursor: pointer; border-radius: 6px; }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    button:disabled { cursor: default; }
    .toggle {
      flex: none;
      padding: 9px 18px; background: var(--accent); color: var(--on-accent); font-weight: 600;
      box-shadow: 0 2px 10px rgb(0 0 0 / .25);
    }
    .panel {
      width: 100%; flex: 0 1 auto; min-height: 120px; overflow-y: auto; background: var(--bg);
      border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 8px 30px rgb(0 0 0 / .28);
    }
    .title {
      padding: 14px 16px 10px; font-weight: 600; overflow: hidden;
      display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
    }
    .message { padding: 0 16px 14px; color: var(--dim); }
    .message.bad { color: var(--bad); }
    .row {
      display: grid; grid-template-columns: 1fr auto auto; gap: 6px; align-items: center;
      padding: 8px 12px 8px 16px; border-top: 1px solid var(--line);
    }
    .row small { display: block; font-size: 12px; color: var(--dim); font-variant-numeric: tabular-nums; }
    .row.locked { color: var(--dim); }
    .act { padding: 6px 12px; background: var(--soft); white-space: nowrap; }
    .act:hover { background: var(--line); }
    .act.main { background: var(--accent); color: var(--on-accent); font-weight: 600; }
    .act.main:hover { filter: brightness(1.1); }
    .act.wide { grid-column: 2 / -1; justify-self: end; }
    .jobs { width: 100%; flex: 0 1 auto; min-height: 66px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
    .jobs:empty { display: none; }
    .job {
      flex: none;
      width: 100%; padding: 10px 8px 10px 14px; background: var(--bg); border: 1px solid var(--line);
      border-radius: 10px; box-shadow: 0 4px 16px rgb(0 0 0 / .2);
      display: grid; grid-template-columns: 1fr auto; gap: 2px 6px; align-items: center;
    }
    .job .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .job .state { font-size: 12px; color: var(--dim); font-variant-numeric: tabular-nums; }
    .job.done .state { color: var(--ok); }
    .job.failed .state { color: var(--bad); }
    .job .close { grid-row: span 2; padding: 4px 10px; font-size: 13px; color: var(--dim); }
    .job .close:hover { background: var(--soft); }
    .job progress { grid-column: 1 / -1; width: 100%; height: 4px; margin-top: 6px; appearance: none; border: 0; }
    .job progress::-webkit-progress-bar { background: var(--soft); border-radius: 2px; }
    .job progress::-webkit-progress-value { background: var(--accent); border-radius: 2px; }
  `;

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function formatSize(bytes) {
    if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
    return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
  }

  const host = el('div', { id: 'bili-dl-helper' });
  const root = el('div', { className: 'root' });
  const jobs = el('div', { className: 'jobs' });
  const panel = el('div', { className: 'panel', hidden: true });
  const toggle = el('button', { className: 'toggle', type: 'button', textContent: '下載影片' });
  root.append(jobs, panel, toggle);
  host.attachShadow({ mode: 'open' }).append(el('style', { textContent: CSS }), root);

  // ---------- 下載工作 ----------

  let running = 0;
  window.addEventListener('beforeunload', (event) => {
    if (running > 0) event.preventDefault(); // 下載中關閉或重新整理前先提醒
  });

  function saveFile(blob, filename) {
    const link = el('a', { href: URL.createObjectURL(blob), download: filename });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  }

  function addJobCard(name) {
    const controller = new AbortController();
    const state = el('div', { className: 'state', textContent: '準備中…' });
    const bar = el('progress', { max: 1, value: 0 });
    const close = el('button', { className: 'close', type: 'button', textContent: '取消' });
    const card = el('div', { className: 'job' },
      el('div', { className: 'name', textContent: name, title: name }), close, state, bar);
    close.onclick = () => {
      controller.abort(new Error('已取消'));
      card.remove();
    };
    jobs.append(card);
    const finish = (className, text) => {
      card.classList.add(className);
      state.textContent = text;
      bar.remove();
      close.textContent = '關閉';
    };
    return { signal: controller.signal, state, bar, finish };
  }

  /**
   * @param mode 'merge' 合併成一個檔、'split' 畫面與聲音各一個檔、'audio' 只要聲音
   */
  async function startJob(video, qualityId, qualityName, mode) {
    const base = safeName(video.title);
    const label = { merge: qualityName, split: `${qualityName}・分開`, audio: '只要聲音' }[mode];
    const card = addJobCard(`${label}｜${video.title}`);
    running++;
    try {
      // 下載網址有時效，所以每次按下都重新取得。
      const streams = await getStreams(video);
      const picked = streams.qualities.find((q) => q.id === qualityId)?.video;
      if (mode !== 'audio' && !picked) throw new Error('這個清晰度目前無法取得');
      const sources = [mode !== 'audio' && picked, streams.audio].filter(Boolean);

      let received = 0;
      let total = 0;
      let known = 0;
      const show = () => {
        if (known < sources.length) return;
        card.bar.value = received / total;
        card.state.textContent = `下載中 ${Math.floor((received / total) * 100)}%（${formatSize(received)} / ${formatSize(total)}）`;
      };
      const abort = new AbortController(); // 其中一個檔失敗時，另一個也停下來
      const signal = AbortSignal.any([card.signal, abort.signal]);
      const blobs = await Promise.all(sources.map((s) => download(s.urls, {
        signal,
        onTotal: (n) => { total += n; known++; show(); },
        onBytes: (n) => { received += n; show(); },
      }))).catch((error) => { abort.abort(error); throw error; });

      card.state.textContent = mode === 'merge' ? '合併中…' : '整理檔案中…';
      const files = [];
      if (mode === 'merge') {
        files.push([await remux(blobs), `${base} [${qualityName}].mp4`]);
      } else {
        if (mode === 'split') files.push([await remux([blobs[0]]), `${base} [${qualityName} 畫面].mp4`]);
        if (streams.audio) files.push([await remux([blobs.at(-1)]), `${base} [聲音].m4a`]);
      }
      card.signal.throwIfAborted();
      for (const [blob, name] of files) saveFile(blob, name);
      card.finish('done', `完成，已交給瀏覽器儲存（${formatSize(files.reduce((n, [b]) => n + b.size, 0))}）`);
    } catch (error) {
      if (!card.signal.aborted) card.finish('failed', error.message);
    } finally {
      running--;
    }
  }

  // ---------- 面板 ----------

  let loaded = null; // 面板目前顯示的是哪個網址的影片

  function qualityRow(video, quality, audio, loggedIn) {
    const action = (text, mode, className) => el('button', {
      type: 'button',
      className,
      textContent: text,
      onclick: () => startJob(video, quality.id, quality.name, mode),
    });
    if (!quality.video) {
      const reason = !loggedIn ? '登入後才能取得' : quality.id > 80 ? '需要大會員' : '目前帳號無法取得';
      return el('div', { className: 'row locked' },
        el('div', {}, quality.name, el('small', { textContent: reason })));
    }
    const bytes = ((quality.video.bandwidth + (audio?.bandwidth ?? 0)) * video.duration) / 8;
    const note = `約 ${formatSize(bytes)}・${quality.video.codec}${audio ? '' : '・無聲影片'}`;
    return el('div', { className: 'row' },
      el('div', {}, quality.name, el('small', { textContent: note })),
      ...(audio
        ? [action('合併下載', 'merge', 'act main'), action('分開下載', 'split', 'act')]
        : [action('下載', 'merge', 'act main wide')]));
  }

  function audioRow(video, audio) {
    return el('div', { className: 'row' },
      el('div', {}, '只要聲音', el('small', { textContent: `約 ${formatSize((audio.bandwidth * video.duration) / 8)}・M4A` })),
      el('button', {
        type: 'button', className: 'act wide', textContent: '下載聲音', onclick: () => startJob(video, null, null, 'audio'),
      }));
  }

  async function loadPanel() {
    const target = parseUrl(location.href);
    if (!target) return;
    const key = `${target.id}/${target.page}`;
    loaded = key;
    panel.replaceChildren(
      el('div', { className: 'title', textContent: '讀取可用清晰度…' }));
    try {
      const video = await getVideo(target);
      const { qualities, audio } = await getStreams(video);
      if (loaded !== key) return; // 等待期間已經換影片
      const loggedIn = /(?:^|; )DedeUserID=/.test(document.cookie);
      panel.replaceChildren(
        el('div', { className: 'title', textContent: video.title, title: video.title }),
        ...qualities.map((q) => qualityRow(video, q, audio, loggedIn)),
        ...(audio ? [audioRow(video, audio)] : []));
    } catch (error) {
      if (loaded !== key) return;
      loaded = null; // 關掉再打開就會重試
      panel.replaceChildren(
        el('div', { className: 'title', textContent: '讀取失敗' }),
        el('div', { className: 'message bad', textContent: error.message }));
    }
  }

  /** B 站切換影片或分P時不會重新載入頁面，所以定期看網址有沒有變。 */
  function sync() {
    const target = parseUrl(location.href);
    toggle.hidden = !target;
    if (!target) panel.hidden = true;
    root.classList.toggle('dark', document.documentElement.classList.contains('bili_dark'));
    if (!panel.hidden && loaded && loaded !== `${target.id}/${target.page}`) loadPanel();
  }

  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    toggle.textContent = panel.hidden ? '下載影片' : '收起';
    const target = parseUrl(location.href);
    if (!panel.hidden && target && loaded !== `${target.id}/${target.page}`) loadPanel();
  };

  document.body.append(host);
  sync();
  setInterval(sync, 1000);
})();
