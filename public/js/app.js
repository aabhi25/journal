/* Little Moments — progressive enhancements. Every page works without this file. */
(() => {
  'use strict';
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const formatBytes = (n) => {
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
    return `${(n / 1024 ** 3).toFixed(1)} GB`;
  };

  // ----- The app's own centred pop-up. Never the browser's alert()/confirm() boxes. -----
  const ICONS = {
    warn: '<path d="M12 9v4.5M12 17v.01"/><path d="M10.3 3.9 2.6 17.4A2 2 0 0 0 4.3 20.4h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
    ask: '<circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.6M12 17v.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8v.01"/>',
  };
  let popup = null;
  const buildPopup = () => {
    popup = document.createElement('dialog');
    popup.className = 'dialog popup';
    popup.setAttribute('role', 'alertdialog');
    popup.setAttribute('aria-labelledby', 'popup-title');
    popup.setAttribute('aria-describedby', 'popup-text');
    popup.innerHTML = '<form method="dialog" class="popup-inner">'
      + '<span class="popup-icon" aria-hidden="true"><svg viewBox="0 0 24 24"></svg></span>'
      + '<h2 class="popup-title" id="popup-title"></h2><p class="popup-text" id="popup-text"></p>'
      + '<div class="popup-actions"><button type="submit" value="cancel" class="btn btn-ghost" data-popup-cancel></button>'
      + '<button type="submit" value="ok" class="btn" data-popup-ok></button></div></form>';
    // A click on the dimmed backdrop counts as Cancel.
    popup.addEventListener('mousedown', (e) => {
      if (e.target !== popup) return;
      const r = popup.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) popup.close('cancel');
    });
    document.body.append(popup);
  };
  /**
   * Show the pop-up; resolves true when the person confirms.
   * The message's first sentence becomes the heading, the rest the text under it.
   */
  const showPopup = ({ message, ok = 'OK', cancel = 'Cancel', danger = false, alertOnly = false }) => new Promise((resolve) => {
    if (!popup) buildPopup();
    if (typeof popup.showModal !== 'function') { // very old browsers only
      resolve(alertOnly ? (window.alert(message), true) : window.confirm(message));
      return;
    }
    const m = String(message).trim().match(/^(.+?[?.!])\s+([\s\S]+)$/);
    $('.popup-title', popup).textContent = m ? m[1] : message;
    const text = $('.popup-text', popup);
    text.textContent = m ? m[2] : '';
    text.hidden = !m;
    popup.classList.toggle('is-danger', danger);
    $('.popup-icon svg', popup).innerHTML = alertOnly ? ICONS.info : (danger ? ICONS.warn : ICONS.ask);
    const okBtn = $('[data-popup-ok]', popup);
    const cancelBtn = $('[data-popup-cancel]', popup);
    okBtn.textContent = ok;
    okBtn.className = danger ? 'btn btn-danger' : 'btn';
    cancelBtn.textContent = cancel;
    cancelBtn.hidden = alertOnly;
    popup.returnValue = '';
    popup.addEventListener('close', () => resolve(popup.returnValue === 'ok'), { once: true });
    popup.showModal();
    (alertOnly || danger ? (alertOnly ? okBtn : cancelBtn) : okBtn).focus();
  });
  const DANGER = /^(delete|remove|turn off)\b/i;

  // Forms marked data-confirm ask first, using the pop-up. The confirm button takes the
  // wording of the button that was pressed ("Reset password", "Turn off", "Delete"...).
  document.addEventListener('submit', (e) => {
    const form = e.target.closest('form[data-confirm]');
    if (!form) return;
    if (form.dataset.confirmed) { delete form.dataset.confirmed; return; }
    e.preventDefault();
    const submitter = e.submitter || $('button:not([type=button]), input[type=submit]', form);
    const pressed = submitter ? (submitter.value && submitter.tagName === 'INPUT' ? submitter.value : submitter.textContent).trim() : '';
    const message = form.dataset.confirm;
    const fromMessage = (message.match(/^(Delete|Remove|Turn off|Reset|Create)\b/i) || [])[0];
    const ok = form.dataset.confirmOk || (pressed && pressed.length <= 24 && /\w/.test(pressed) ? pressed : (fromMessage || 'Continue'));
    showPopup({ message, ok, danger: DANGER.test(ok) || DANGER.test(message) }).then((yes) => {
      if (!yes) return;
      form.dataset.confirmed = '1';
      if (typeof form.requestSubmit === 'function') form.requestSubmit(submitter && submitter.form === form ? submitter : undefined);
      else form.submit();
    });
  });

  // Upload fields: previews + drag highlight. The file input covers the drop zone, so dropping works natively.
  $$('[data-dropzone]').forEach((zone) => {
    const input = $('input[type=file]', zone);
    const previews = $('[data-previews]', zone);
    const label = $('label strong', zone);
    const render = () => {
      previews.replaceChildren();
      const files = [...input.files];
      const SHOWN = 23; // a full selection can be thousands of photos: preview a few, count the rest
      files.slice(0, SHOWN).forEach((f) => {
        if (!f.type.startsWith('image/')) return;
        const img = document.createElement('img');
        img.alt = '';
        img.src = URL.createObjectURL(f);
        img.onload = () => URL.revokeObjectURL(img.src);
        previews.append(img);
      });
      if (files.length > SHOWN) {
        const more = document.createElement('span');
        more.className = 'preview-more';
        more.textContent = `+${(files.length - SHOWN).toLocaleString()}`;
        previews.append(more);
      }
      zone.classList.toggle('has-files', files.length > 0);
      const bytes = files.reduce((n, f) => n + f.size, 0);
      label.textContent = files.length
        ? `${files.length.toLocaleString()} photo${files.length === 1 ? '' : 's'} selected · ${formatBytes(bytes)}`
        : 'Choose photos';
    };
    input.addEventListener('change', render);
    input.addEventListener('dragenter', () => zone.classList.add('drag'));
    ['dragleave', 'drop'].forEach((ev) => input.addEventListener(ev, () => zone.classList.remove('drag')));
  });

  $$('[data-upload-form]:not([data-studio-upload])').forEach((form) => form.addEventListener('submit', () => {
    const btn = $('[data-submit]', form);
    if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
  }));

  // Photographer: choose the family (or type a number for someone not listed) and offer their children.
  const clientInput = $('[data-client]');
  if (clientInput) {
    const status = $('[data-lookup]');
    const select = $('[data-child-select]');
    const otherField = $('[data-other-field]');
    const otherInput = otherField && $('input', otherField);
    const OTHER = clientInput.dataset.otherValue;
    const initial = status.textContent;
    let last = null;
    let timer;
    const current = () => (OTHER && clientInput.value === OTHER ? (otherInput ? otherInput.value : '') : clientInput.value).trim();
    const setStatus = (cls, text, link) => {
      status.className = `lookup small ${cls}`;
      status.textContent = text;
      if (link) {
        const a = document.createElement('a');
        a.href = link.href;
        a.textContent = link.label;
        status.append(' ', a);
      }
    };
    const syncOther = () => {
      if (!otherField) return;
      const on = clientInput.value === OTHER;
      otherField.hidden = !on;
      otherInput.required = on;
    };
    const lookup = async () => {
      const value = current();
      if (value === last) return;
      last = value;
      select.replaceChildren(new Option('Not tagged', ''));
      select.disabled = true;
      if (!value) { setStatus('muted', initial); return; }
      try {
        const res = await fetch(`/studio/lookup?q=${encodeURIComponent(value)}`, { headers: { Accept: 'application/json' } });
        const data = await res.json();
        if (current() !== value) return;
        if (data.status === 'parent') {
          data.children.forEach((c) => select.add(new Option(c.name, c.id)));
          select.disabled = data.children.length === 0;
          setStatus('ok', data.children.length ? `✓ ${data.name}` : `✓ ${data.name} (no children added yet)`);
        } else if (data.status === 'new') {
          setStatus('muted', `No account for ${data.identifier} yet. The album will wait for them.`,
            { href: `/studio?for=${encodeURIComponent(data.identifier)}`, label: 'Create their account' });
        } else if (data.status === 'not-parent') {
          setStatus('warn', 'This belongs to a staff account, not a parent.');
        } else {
          setStatus('muted', 'Keep typing a mobile number…');
        }
      } catch { setStatus('muted', initial); }
    };
    clientInput.addEventListener('change', () => {
      syncOther();
      if (clientInput.value === OTHER && otherInput) otherInput.focus();
      lookup();
    });
    clientInput.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(lookup, 450); });
    if (otherInput) otherInput.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(lookup, 450); });
    syncOther();
    if (current()) lookup();
  }

  // ----- Photographer: upload any number of photos in the background -----
  // The album is made first; then photos go up a few at a time, each in its own request, with retries
  // when the connection drops. Progress, speed and the time left are shown as it runs.
  const bulkForm = $('[data-studio-upload]');
  const panel = $('[data-upload-panel]');
  if (bulkForm && panel && window.XMLHttpRequest && window.FormData) {
    const input = $('input[type=file]', bulkForm);
    const csrf = $('input[name=_csrf]', bulkForm).value;
    const maxBytes = (Number(bulkForm.dataset.maxMb) || 25) * 1024 * 1024;
    const PARALLEL = 3;
    const RETRY_SECONDS = [2, 5, 10, 20, 40];
    const ui = {
      eyebrow: $('[data-up-eyebrow]', panel),
      title: $('[data-up-title]', panel),
      bar: $('[data-up-bar]', panel),
      count: $('[data-up-count]', panel),
      eta: $('[data-up-eta]', panel),
      detail: $('[data-up-detail]', panel),
      note: $('[data-up-note]', panel),
      actions: $('[data-up-actions]', panel),
      pause: $('[data-up-pause]', panel),
      cancel: $('[data-up-cancel]', panel),
      failed: $('[data-up-failed]', panel),
      done: $('[data-up-done]', panel),
      open: $('[data-up-open]', panel),
      retry: $('[data-up-retry]', panel),
    };
    const pageTitle = document.title;
    let job = null;

    const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
    const timeLeft = (sec) => {
      if (sec < 45) return 'Less than a minute left';
      if (sec < 90) return 'About a minute left';
      const min = Math.round(sec / 60);
      if (min < 60) return `About ${min} minutes left`;
      const h = Math.floor(min / 60);
      const m = min % 60;
      return `About ${h} hour${h === 1 ? '' : 's'}${m ? ` ${m} min` : ''} left`;
    };

    // Leaving mid-upload stops it. In-app links and buttons ask in the app's own pop-up first;
    // closing or reloading the tab can only be caught by the browser's own prompt.
    const onBeforeUnload = (e) => { e.preventDefault(); e.returnValue = ''; };
    const confirmLeave = () => showPopup({
      message: 'Photos are still uploading. If you leave this page, the rest won’t be uploaded. The ones already done stay in the album.',
      ok: 'Leave page', cancel: 'Keep uploading', danger: true,
    });
    const guardClick = (e) => {
      const a = e.target.closest('a[href]');
      if (!a || !isRunning() || a.target === '_blank' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (a.origin !== location.origin || a.hasAttribute('data-open-dialog')) return;
      e.preventDefault();
      confirmLeave().then((yes) => { if (yes) { stopGuard(); location.href = a.href; } });
    };
    const guardSubmit = (e) => {
      // Pop-ups and dialogs submit with method="dialog": they don't leave the page.
      if (!isRunning() || panel.contains(e.target) || e.target === bulkForm || e.target.method === 'dialog') return;
      e.preventDefault();
      const form = e.target;
      confirmLeave().then((yes) => { if (yes) { stopGuard(); form.submit(); } });
    };
    const startGuard = () => {
      window.addEventListener('beforeunload', onBeforeUnload);
      document.addEventListener('click', guardClick, true);
      document.addEventListener('submit', guardSubmit, true);
    };
    const stopGuard = () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', guardClick, true);
      document.removeEventListener('submit', guardSubmit, true);
    };
    const isRunning = () => job && !job.finished;

    // Keep a laptop from sleeping halfway through a big upload, where the browser allows it.
    const wake = {
      lock: null,
      async on() { try { if (navigator.wakeLock && !this.lock) this.lock = await navigator.wakeLock.request('screen'); } catch { this.lock = null; } },
      off() { if (this.lock) this.lock.release().catch(() => {}); this.lock = null; },
    };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && isRunning() && !job.paused) wake.on(); });

    const progressBytes = () => job.items.reduce((n, it) => n + (it.state === 'done' ? it.file.size : it.state === 'sending' ? it.loaded * 0.95 : 0), 0);

    const render = () => {
      const { items, total } = job;
      const done = items.filter((it) => it.state === 'done').length;
      const failed = items.filter((it) => it.state === 'failed');
      const settled = done + failed.length;
      const sentBytes = progressBytes();
      const pct = total ? Math.min(100, (sentBytes / total) * 100) : 100;
      ui.bar.firstElementChild.style.width = `${pct}%`;
      ui.bar.setAttribute('aria-valuenow', String(Math.round(pct)));
      ui.count.textContent = `${done.toLocaleString()} of ${plural(items.length, 'photo')}`;
      ui.detail.textContent = `${formatBytes(Math.min(sentBytes, total))} of ${formatBytes(total)}${job.speed > 0 && !job.finished && !job.paused ? ` · ${formatBytes(job.speed)}/s` : ''}`;

      if (job.finished) {
        ui.eta.textContent = '';
      } else if (job.paused) {
        ui.eta.textContent = 'Paused';
      } else if (!navigator.onLine) {
        ui.eta.textContent = 'Waiting for the internet connection…';
      } else if (job.eta == null) {
        ui.eta.textContent = 'Working out the time left…';
      } else {
        ui.eta.textContent = timeLeft(job.eta);
      }
      document.title = job.finished ? pageTitle : `${Math.floor(pct)}% uploaded · ${pageTitle}`;

      ui.failed.hidden = failed.length === 0;
      if (failed.length) {
        $('summary', ui.failed).textContent = `${plural(failed.length, 'photo')} couldn’t be uploaded`;
        const list = $('ul', ui.failed);
        list.replaceChildren(...failed.slice(0, 200).map((it) => {
          const li = document.createElement('li');
          const name = document.createElement('strong');
          name.textContent = it.file.name;
          li.append(name, ` ${it.error}`);
          return li;
        }));
        if (failed.length > 200) list.append(Object.assign(document.createElement('li'), { textContent: `…and ${failed.length - 200} more` }));
      }
      return { done, failed, settled };
    };

    // Time left: measured from the last 20 seconds of progress, so it adapts when the connection speeds up or slows down.
    const tick = () => {
      if (!job || job.finished) return;
      const now = performance.now();
      if (!job.paused && navigator.onLine) {
        job.samples.push([now, progressBytes()]);
        while (job.samples.length > 2 && now - job.samples[0][0] > 20000) job.samples.shift();
        const [t0, b0] = job.samples[0];
        const span = (now - t0) / 1000;
        if (span >= 3) {
          const rate = (progressBytes() - b0) / span;
          job.speed = job.speed ? job.speed * 0.6 + rate * 0.4 : rate;
          const left = job.total - progressBytes();
          job.eta = job.speed > 0 ? left / job.speed : null;
        }
      } else {
        job.samples = [];
      }
      render();
    };

    const settle = (it, state, error) => {
      it.state = state;
      it.error = error || null;
      it.xhr = null;
      if (state !== 'sending') it.loaded = 0;
    };

    const retryLater = (it, why) => {
      it.tries += 1;
      if (it.tries > RETRY_SECONDS.length) { settle(it, 'failed', why || 'couldn’t be sent after several tries'); it.retryable = true; return; }
      settle(it, 'waiting');
      setTimeout(() => { if (it.state === 'waiting') { it.state = 'queued'; pump(); } }, RETRY_SECONDS[it.tries - 1] * 1000);
    };

    const send = (it) => {
      it.state = 'sending';
      it.loaded = 0;
      const xhr = new XMLHttpRequest();
      it.xhr = xhr;
      xhr.open('POST', job.album.photosUrl);
      xhr.setRequestHeader('X-CSRF-Token', csrf);
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.timeout = 10 * 60 * 1000;
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) it.loaded = (e.loaded / e.total) * it.file.size; };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch { /* an HTML page: signed out or the session expired */ }
        if (xhr.status === 200 && data && data.id) settle(it, 'done');
        else if (xhr.status === 403 || (xhr.status === 200 && !data)) return fatal('You were signed out, so the upload stopped. Sign in again and upload the remaining photos. The ones already done are in the album.');
        else if (xhr.status === 404) return fatal('This album was removed, so the upload stopped.');
        else if ([408, 425, 429].includes(xhr.status) || xhr.status >= 500 || xhr.status === 0) retryLater(it);
        else settle(it, 'failed', (data && data.error) || 'couldn’t be uploaded');
        pump();
      };
      xhr.onerror = () => { retryLater(it); pump(); };
      xhr.ontimeout = xhr.onerror;
      xhr.onabort = () => { if (it.state === 'sending') settle(it, 'queued'); };
      const body = new FormData();
      body.append('key', it.key);
      body.append('photo', it.file, it.file.name);
      xhr.send(body);
    };

    const pump = () => {
      if (!job || job.finished) return;
      if (!job.paused && navigator.onLine) {
        let active = job.items.filter((it) => it.state === 'sending').length;
        for (const it of job.items) {
          if (active >= PARALLEL) break;
          if (it.state === 'queued') { send(it); active += 1; }
        }
      }
      const { settled } = render();
      if (settled === job.items.length) complete();
    };

    const abortAll = () => job.items.forEach((it) => { if (it.xhr) it.xhr.abort(); });

    const showEnd = ({ eyebrow, title, note }) => {
      job.finished = true;
      clearInterval(job.timer);
      stopGuard();
      wake.off();
      render();
      ui.eyebrow.textContent = eyebrow;
      ui.title.textContent = title;
      ui.note.textContent = note || '';
      ui.note.hidden = !note;
      ui.actions.hidden = true;
      panel.classList.add('is-finished');
    };

    const finishAlbum = async () => {
      const failed = job.items.filter((it) => it.state === 'failed').length + job.items.filter((it) => ['queued', 'waiting'].includes(it.state)).length;
      ui.open.disabled = true;
      try {
        const res = await fetch(job.album.doneUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({
          _csrf: csrf,
          failed: String(failed),
          added: String(job.items.filter((it) => it.state === 'done').length),
          mode: bulkForm.dataset.albumMore ? 'more' : 'new',
        }),
        });
        const data = await res.json();
        location.href = data.next || `/studio/albums/${job.album.id}`;
      } catch {
        location.href = `/studio/albums/${job.album.id}`;
      }
    };

    const complete = () => {
      const failed = job.items.filter((it) => it.state === 'failed');
      const done = job.items.length - failed.length;
      if (!failed.length) {
        showEnd({ eyebrow: 'Done', title: `All ${plural(done, 'photo')} uploaded` });
        ui.bar.classList.add('ok');
        finishAlbum();
        return;
      }
      const canRetry = failed.some((it) => it.retryable);
      showEnd({
        eyebrow: done ? 'Almost done' : 'Upload failed',
        title: done ? `${plural(done, 'photo')} uploaded, ${failed.length.toLocaleString()} couldn’t be` : 'None of the photos could be uploaded',
        note: `The list below says why. ${canRetry ? 'You can try those again' : 'Fix those files and upload them again later'}${done ? ', or open the album now and share what’s there.' : '.'}`,
      });
      ui.done.hidden = false;
      ui.open.hidden = done === 0;
      ui.retry.hidden = !canRetry;
    };

    function fatal(message) {
      if (!job || job.finished) return;
      abortAll();
      const done = job.items.filter((it) => it.state === 'done').length;
      showEnd({ eyebrow: 'Stopped', title: done ? `${plural(done, 'photo')} uploaded before it stopped` : 'The upload stopped', note: message });
      ui.done.hidden = false;
      ui.open.hidden = done === 0;
      ui.retry.hidden = true;
    }

    ui.pause.addEventListener('click', () => {
      job.paused = !job.paused;
      ui.pause.textContent = job.paused ? 'Resume' : 'Pause';
      panel.classList.toggle('is-paused', job.paused);
      if (job.paused) { abortAll(); wake.off(); } else { job.samples = []; wake.on(); }
      pump();
    });

    ui.cancel.addEventListener('click', () => {
      const done = job.items.filter((it) => it.state === 'done').length;
      showPopup({
        message: `Stop uploading? ${done ? `The ${plural(done, 'photo')} already uploaded stay in the album.` : 'Nothing has been uploaded yet.'}`,
        ok: 'Stop upload', cancel: 'Keep uploading', danger: true,
      }).then((yes) => {
        if (!yes || job.finished) return;
        abortAll();
        job.items.forEach((it) => { if (it.state !== 'done' && it.state !== 'failed') settle(it, 'failed', 'wasn’t uploaded (stopped)'); });
        if (!done) { showEnd({ eyebrow: 'Stopped', title: 'Upload stopped' }); finishAlbum(); return; }
        showEnd({ eyebrow: 'Stopped', title: `${plural(done, 'photo')} uploaded`, note: 'The rest weren’t uploaded. You can open the album and share what’s there.' });
        ui.done.hidden = false;
        ui.open.hidden = false;
        ui.retry.hidden = true;
      });
    });

    ui.open.addEventListener('click', finishAlbum);

    ui.retry.addEventListener('click', () => {
      job.items.forEach((it) => { if (it.state === 'failed' && it.retryable) { it.tries = 0; it.retryable = false; settle(it, 'queued'); } });
      job.finished = false;
      job.eta = null;
      job.samples = [];
      panel.classList.remove('is-finished');
      ui.done.hidden = true;
      ui.actions.hidden = false;
      ui.eyebrow.textContent = 'Uploading';
      ui.title.textContent = job.album.title ? `Adding to “${job.album.title}”` : `Uploading to ${job.album.family}`;
      ui.note.hidden = false;
      startGuard();
      wake.on();
      job.timer = setInterval(tick, 1000);
      pump();
    });

    window.addEventListener('online', () => pump());
    window.addEventListener('offline', () => { if (job) render(); });

    bulkForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const files = [...input.files];
      if (!files.length) {
        showPopup({ message: 'Choose some photos first. Click the box or drag photos onto it.', alertOnly: true, ok: 'Got it' });
        return;
      }
      const btn = $('[data-submit]', bulkForm);
      const btnLabel = btn.textContent;
      const batch = Date.now().toString(36); // keeps retries of this upload apart from earlier uploads to the album
      btn.disabled = true;
      btn.textContent = 'Starting…';
      const fields = new URLSearchParams();
      for (const [k, v] of new FormData(bulkForm)) if (typeof v === 'string') fields.append(k, v);
      let album;
      try {
        const res = await fetch(bulkForm.dataset.albumMore || '/studio/albums', { method: 'POST', body: fields, headers: { Accept: 'application/json' } });
        album = await res.json().catch(() => ({ error: 'You were signed out. Please sign in again.' }));
        if (!res.ok || album.error) throw new Error(album.error || 'The upload couldn’t start.');
      } catch (err) {
        btn.disabled = false;
        btn.textContent = btnLabel;
        showPopup({ message: `${err.message.includes('fetch') ? 'Couldn’t reach the server. Check the internet connection and try again.' : err.message}`, alertOnly: true, ok: 'OK' });
        return;
      }

      const items = files.map((file, i) => ({
        file, key: `${batch}:${i}:${file.name}:${file.size}:${file.lastModified}`, state: 'queued', loaded: 0, tries: 0, error: null, xhr: null,
      }));
      items.forEach((it) => {
        if (it.file.size > maxBytes) settle(it, 'failed', `is larger than ${bulkForm.dataset.maxMb} MB`);
        else if (it.file.type && !it.file.type.startsWith('image/')) settle(it, 'failed', 'isn’t a photo');
      });
      job = { album, items, total: items.reduce((n, it) => n + (it.state === 'failed' ? 0 : it.file.size), 0), samples: [], speed: 0, eta: null, paused: false, finished: false };

      bulkForm.hidden = true;
      $$('.notice').forEach((n) => { n.hidden = true; });
      panel.hidden = false;
      ui.eyebrow.textContent = 'Uploading';
      ui.title.textContent = album.title ? `Adding to “${album.title}”` : `Uploading to ${album.family}`;
      panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      startGuard();
      wake.on();
      job.timer = setInterval(tick, 1000);
      pump();
    });
  }

  // ----- Photo viewer: click a photo in an album to see it full screen, then move with arrows, keys or a swipe -----
  const galleries = $$('[data-lightbox]');
  if (galleries.length && window.HTMLDialogElement) {
    const ico = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
    const box = document.createElement('dialog');
    box.className = 'lightbox';
    box.setAttribute('aria-label', 'Photo viewer');
    box.innerHTML = `
      <div class="lb-top">
        <span class="lb-count" aria-live="polite"></span>
        <div class="lb-tools">
          <a class="lb-btn lb-download" download title="Download the original" aria-label="Download the original">${ico('<path d="M12 4v11m0 0 4.5-4.5M12 15l-4.5-4.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>')}</a>
          <button type="button" class="lb-btn lb-close" title="Close (Esc)" aria-label="Close">${ico('<path d="M6 6l12 12M18 6L6 18"/>')}</button>
        </div>
      </div>
      <div class="lb-stage">
        <button type="button" class="lb-nav lb-prev" aria-label="Previous photo">${ico('<path d="M15 5l-7 7 7 7"/>')}</button>
        <img class="lb-img" alt="">
        <span class="lb-spinner" aria-hidden="true"></span>
        <button type="button" class="lb-nav lb-next" aria-label="Next photo">${ico('<path d="M9 5l7 7-7 7"/>')}</button>
      </div>
      <p class="lb-caption"></p>`;
    document.body.append(box);
    const img = $('.lb-img', box);
    const count = $('.lb-count', box);
    const caption = $('.lb-caption', box);
    const download = $('.lb-download', box);
    const prev = $('.lb-prev', box);
    const next = $('.lb-next', box);
    let items = [];
    let index = 0;

    const preload = (i) => { if (items[i]) { const im = new Image(); im.src = items[i].dataset.full; } };
    const show = (i) => {
      index = (i + items.length) % items.length;
      const link = items[index];
      const thumb = $('img', link);
      box.classList.add('loading');
      img.onload = () => box.classList.remove('loading');
      img.onerror = () => box.classList.remove('loading');
      img.alt = thumb ? thumb.alt : 'Photo';
      img.src = link.dataset.full;
      count.textContent = items.length > 1 ? `${index + 1} of ${items.length}` : '';
      caption.textContent = link.dataset.caption || '';
      caption.hidden = !link.dataset.caption;
      download.hidden = !link.dataset.download;
      if (link.dataset.download) download.href = link.dataset.download;
      prev.hidden = next.hidden = items.length < 2;
      preload(index + 1);
      preload(index - 1);
    };
    const close = () => { if (box.open) box.close(); };
    box.addEventListener('close', () => { document.documentElement.classList.remove('lb-open'); img.removeAttribute('src'); });

    galleries.forEach((gallery) => gallery.addEventListener('click', (e) => {
      const link = e.target.closest('[data-full]');
      if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      if (gallery.closest('.is-selecting')) return; // choosing photos, not viewing them
      e.preventDefault();
      items = $$('[data-full]', gallery);
      document.documentElement.classList.add('lb-open');
      box.showModal();
      show(items.indexOf(link));
      $('.lb-close', box).focus({ preventScroll: true });
    }));

    prev.addEventListener('click', () => show(index - 1));
    next.addEventListener('click', () => show(index + 1));
    $('.lb-close', box).addEventListener('click', close);
    // A click on the dark area around the photo closes it.
    box.addEventListener('click', (e) => { if (e.target === box || e.target.classList.contains('lb-stage')) close(); });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); show(index - 1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); show(index + 1); }
    });

    // Swipe left or right on a phone or tablet.
    let touch = null;
    box.addEventListener('touchstart', (e) => { if (e.touches.length === 1) touch = { x: e.touches[0].clientX, y: e.touches[0].clientY }; }, { passive: true });
    box.addEventListener('touchend', (e) => {
      if (!touch || items.length < 2) return;
      const dx = e.changedTouches[0].clientX - touch.x;
      const dy = e.changedTouches[0].clientY - touch.y;
      touch = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) show(index + (dx < 0 ? 1 : -1));
    }, { passive: true });
  }

  // Copy-to-clipboard buttons (e.g. sign-in details for a new account).
  $$('[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
    const target = $(btn.dataset.copy);
    const text = target.value ?? target.textContent;
    try { await navigator.clipboard.writeText(text); } catch { target.select && target.select(); document.execCommand('copy'); }
    const label = btn.textContent;
    btn.textContent = 'Copied ✓';
    setTimeout(() => { btn.textContent = label; }, 1800);
  }));

  // Admin storage settings: only show R2 fields when R2 is chosen.
  const storageForm = $('[data-storage-form]');
  if (storageForm) {
    const fields = $('[data-r2-fields]', storageForm);
    const sync = () => { fields.hidden = !$('input[name=driver][value=r2]', storageForm).checked; };
    storageForm.addEventListener('change', sync);
    sync();
  }

  // Character counters for long text boxes (Contact us).
  $$('[data-count-to]').forEach((box) => {
    const out = $(box.dataset.countTo);
    if (!out) return;
    const sync = () => { out.textContent = `${box.value.length} / ${box.maxLength}`; };
    box.addEventListener('input', sync);
    sync();
  });

  // Admin AI settings: only show the key/model fields of the chosen provider.
  const aiSettings = $('[data-ai-settings]');
  if (aiSettings) {
    const sync = () => {
      const chosen = ($('input[name=provider]:checked', aiSettings) || {}).value || '';
      $$('[data-ai-fields]', aiSettings).forEach((el) => { el.hidden = el.dataset.aiFields !== chosen; });
    };
    aiSettings.addEventListener('change', sync);
    sync();
  }

  // Create with AI: "only this child" follows the chosen child; a calm progress screen while writing.
  const aiForm = $('[data-ai-form]');
  if (aiForm) {
    const childSelect = $('[data-ai-child]', aiForm);
    const onlyChild = $('[data-ai-only-child]', aiForm);
    if (childSelect && onlyChild) {
      const syncChild = () => {
        onlyChild.dataset.pickerFilter = childSelect.value;
        onlyChild.disabled = !childSelect.value;
        if (!childSelect.value) onlyChild.checked = false;
        onlyChild.dispatchEvent(new Event('change', { bubbles: true }));
      };
      childSelect.addEventListener('change', () => { if (childSelect.value) onlyChild.checked = true; syncChild(); });
      syncChild();
    }
    aiForm.addEventListener('submit', (e) => {
      if (!$$('input[name=photo_ids]:checked', aiForm).length) {
        e.preventDefault();
        showPopup({ message: 'Choose at least one photo for your book. Tap the photos you want, then try again.', alertOnly: true, ok: 'Got it' });
        return;
      }
      const btn = $('[data-submit]', aiForm);
      btn.disabled = true;
      const overlay = $('[data-ai-writing]');
      const step = $('[data-ai-writing-step]');
      overlay.hidden = false;
      const steps = ['Looking at your photos', 'Putting the moments in order', 'Working out the ages', 'Writing each page', 'Choosing a title', 'Almost there'];
      let n = 0;
      setInterval(() => { n = Math.min(n + 1, steps.length - 1); step.textContent = steps[n]; }, 6000);
    });
  }

  // Make a journal (studio): AI fields only when AI is chosen; a writing overlay while AI works.
  const makeJournal = $('[data-make-journal]');
  if (makeJournal) {
    const sync = () => {
      const start = ($('input[name=start]:checked', makeJournal) || {}).value;
      $$('[data-ai-only]', makeJournal).forEach((el) => { el.hidden = start !== 'ai'; });
      $('[data-submit]', makeJournal).textContent = start === 'ai' ? 'Write the journal' : 'Make the journal';
    };
    makeJournal.addEventListener('change', (e) => { if (e.target.name === 'start') sync(); });
    sync();
    makeJournal.addEventListener('submit', () => {
      $('[data-submit]', makeJournal).disabled = true;
      if (($('input[name=start]:checked', makeJournal) || {}).value !== 'ai') return;
      const overlay = $('[data-ai-writing]');
      const step = $('[data-ai-writing-step]');
      overlay.hidden = false;
      const steps = ['Looking at the photos', 'Putting the moments in order', 'Working out the ages', 'Writing each page', 'Choosing a title', 'Almost there'];
      let n = 0;
      setInterval(() => { n = Math.min(n + 1, steps.length - 1); step.textContent = steps[n]; }, 6000);
    });
  }

  // Journal page photo picker: count, limit, and "only this child" filter.
  $$('[data-picker]').forEach((picker) => {
    const max = Number(picker.dataset.max) || 6;
    const count = $('[data-picker-count]', picker);
    const boxes = $$('input[name=photo_ids]', picker);
    const update = () => {
      const n = boxes.filter((b) => b.checked).length;
      count.textContent = n;
      boxes.forEach((b) => {
        b.disabled = !b.checked && n >= max;
        b.closest('.pick').classList.toggle('disabled', b.disabled);
      });
    };
    picker.addEventListener('change', (e) => { if (e.target.name === 'photo_ids') update(); });
    update();

    const filter = $('[data-picker-filter]', picker);
    if (filter) {
      const apply = () => $$('.pick', picker).forEach((el) => {
        el.hidden = filter.checked && el.dataset.child !== filter.dataset.pickerFilter && !$('input', el).checked;
      });
      filter.addEventListener('change', apply);
      apply();
    }
  });

  // Arrow keys on the photo viewer.
  const typing = (e) => e.target.closest && e.target.closest('input, textarea, select, [contenteditable]');
  if ($('[data-key]')) {
    document.addEventListener('keydown', (e) => {
      if (typing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      const link = $(`[data-key="${e.key}"]`);
      if (link) window.location.href = link.href;
    });
  }

  // Memory book reader: one page at a time, arrows / swipe / keyboard.
  const book = $('[data-book]');
  if (book) {
    const leaves = $$('.leaf', book);
    const count = $('[data-reader-count]');
    const [prevBtn, nextBtn] = $$('[data-turn]');
    let i = Math.min(Number.parseInt(window.location.hash.slice(1), 10) || 0, leaves.length - 1);
    document.body.classList.add('js-reader');

    const show = (n) => {
      i = Math.max(0, Math.min(leaves.length - 1, n));
      leaves.forEach((leaf, k) => {
        leaf.classList.toggle('current', k === i);
        leaf.classList.toggle('before', k < i);
        leaf.setAttribute('aria-hidden', String(k !== i));
      });
      const pages = leaves.length - 2;
      count.textContent = i === 0 ? 'Cover' : i === leaves.length - 1 ? 'The end' : `Page ${i} of ${pages}`;
      prevBtn.disabled = i === 0;
      nextBtn.disabled = i === leaves.length - 1;
      window.history.replaceState(null, '', i ? `#${i}` : window.location.pathname);
    };

    $$('[data-turn]').forEach((b) => b.addEventListener('click', () => show(i + Number(b.dataset.turn))));
    document.addEventListener('keydown', (e) => {
      if (typing(e)) return;
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') { e.preventDefault(); show(i + 1); }
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); show(i - 1); }
      if (e.key === 'Home') show(0);
      if (e.key === 'End') show(leaves.length - 1);
    });
    let startX = null;
    book.addEventListener('touchstart', (e) => { startX = e.touches[0].clientX; }, { passive: true });
    book.addEventListener('touchend', (e) => {
      if (startX === null) return;
      const dx = e.changedTouches[0].clientX - startX;
      if (Math.abs(dx) > 50) show(i + (dx < 0 ? 1 : -1));
      startX = null;
    });
    window.addEventListener('hashchange', () => show(Number.parseInt(window.location.hash.slice(1), 10) || 0));
    const printBtn = $('[data-print]');
    if (printBtn) printBtn.addEventListener('click', () => window.print());
    show(i);
  }

  // ----- Landing: sections fade up as they scroll into view -----
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const reveals = $$('.reveal');
  if (reveals.length && 'IntersectionObserver' in window && !reduceMotion) {
    document.documentElement.classList.add('js-reveal');
    const io = new IntersectionObserver((entries) => entries.forEach((e) => {
      if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
    }), { rootMargin: '0px 0px -8% 0px', threshold: 0.12 });
    reveals.forEach((el) => io.observe(el));
  }

  // ----- Pop-up forms (e.g. "Add a photographer") -----
  $$('[data-open-dialog]').forEach((btn) => btn.addEventListener('click', (e) => {
    const d = $(btn.dataset.openDialog);
    if (!d || typeof d.showModal !== 'function') return; // no <dialog> support: follow the link instead
    e.preventDefault();
    d.showModal();
  }));
  $$('dialog.dialog').forEach((d) => {
    $$('[data-close-dialog]', d).forEach((b) => b.addEventListener('click', () => d.close()));
    // A click on the dimmed backdrop (outside the box) closes it.
    d.addEventListener('mousedown', (e) => {
      if (e.target !== d) return;
      const r = d.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
    });
    d.addEventListener('close', () => {
      if (/[?&](add|edit|rename)=/.test(location.search)) history.replaceState(null, '', location.pathname + location.hash);
    });
    if (d.hasAttribute('data-open-on-load') && typeof d.showModal === 'function') d.showModal();
  });

  // ----- Photographer: one Edit photo pop-up, filled in from the photo whose Edit button was clicked -----
  const photoDialog = $('#edit-photo');
  if (photoDialog && typeof photoDialog.showModal === 'function') {
    const form = $('[data-edit-form]', photoDialog);
    const del = $('[data-delete-form]', photoDialog);
    const img = $('[data-edit-img]', photoDialog);
    $$('[data-edit-photo]').forEach((btn) => btn.addEventListener('click', (e) => {
      e.preventDefault();
      const { id, caption, child, taken, deliver } = btn.dataset;
      form.action = `/studio/photos/${id}`;
      del.action = `/studio/photos/${id}/delete`;
      img.src = `/media/${id}/thumb`;
      form.elements.caption.value = caption || '';
      if (form.elements.child_id) form.elements.child_id.value = child || '';
      form.elements.taken_on.value = taken || '';
      form.elements.deliver_to.value = deliver || '';
      photoDialog.showModal();
      form.elements.caption.focus();
    }));
  }

  // ----- Album: select several photos, then tag who is in them or delete them -----
  const picker = $('[data-photo-select]');
  if (picker) {
    const boxes = $$('.tile-check', picker);
    const bar = $('[data-select-bar]', picker);
    const countEl = $('[data-select-count]', picker);
    const tagSelect = $('[data-tag-select]', picker);
    const newChild = $('[data-new-child]', picker);
    const startBtn = $('[data-select-start]', picker);
    const allBtn = $('[data-select-all]', picker);
    const doneBtn = $('[data-select-done]', picker);
    const hint = $('[data-select-hint]', picker);
    const update = () => {
      const n = boxes.filter((b) => b.checked).length;
      countEl.textContent = n ? `${n} photo${n === 1 ? '' : 's'} selected` : 'No photos selected';
      $$('[data-needs-selection]', picker).forEach((b) => { b.disabled = n === 0; });
      boxes.forEach((b) => b.closest('.album-tile').classList.toggle('is-picked', b.checked));
      allBtn.textContent = n === boxes.length ? 'Clear selection' : 'Select all';
    };
    const setMode = (on) => {
      picker.classList.toggle('is-selecting', on);
      bar.hidden = !on;
      hint.hidden = !on;
      startBtn.hidden = on;
      allBtn.hidden = !on;
      doneBtn.hidden = !on;
      if (!on) boxes.forEach((b) => { b.checked = false; });
      update();
    };
    startBtn.addEventListener('click', () => setMode(true));
    doneBtn.addEventListener('click', () => setMode(false));
    allBtn.addEventListener('click', () => {
      const all = boxes.every((b) => b.checked);
      boxes.forEach((b) => { b.checked = !all; });
      update();
    });
    // While selecting, a click anywhere on a photo picks it.
    $('.album-grid', picker).addEventListener('click', (e) => {
      if (!picker.classList.contains('is-selecting')) return;
      const tile = e.target.closest('.album-tile');
      if (!tile) return;
      const box = $('.tile-check', tile);
      if (e.target !== box) { e.preventDefault(); box.checked = !box.checked; }
      update();
    });
    if (tagSelect) {
      tagSelect.addEventListener('change', () => {
        const adding = tagSelect.value === '__new';
        newChild.hidden = !adding;
        newChild.required = adding;
        if (adding) newChild.focus();
      });
    }
    // Deleting asks first, in the app's own pop-up.
    picker.addEventListener('submit', (e) => {
      if (picker.dataset.confirmed) { delete picker.dataset.confirmed; return; }
      const submitter = e.submitter;
      if (!submitter || submitter.value !== 'delete') return;
      e.preventDefault();
      const n = boxes.filter((b) => b.checked).length;
      showPopup({
        message: `Delete ${n} photo${n === 1 ? '' : 's'}? The family will no longer see ${n === 1 ? 'it' : 'them'}. This can’t be undone.`,
        ok: `Delete ${n === 1 ? 'photo' : `${n} photos`}`, danger: true,
      }).then((yes) => {
        if (!yes) return;
        picker.dataset.confirmed = '1';
        picker.requestSubmit(submitter);
      });
    });
    update();
  }

  // ----- Landing: the memory book turns its own pages -----
  const fb = $('[data-flipbook]');
  if (fb) {
    const leaves = $$('.fb-leaf', fb);
    const last = leaves.length; // spreads are 0..last
    const dots = $$('[data-fb-go]');
    const playBtn = $('[data-fb-play]');
    const prevHit = $('[data-fb-prev]');
    const nextHit = $('[data-fb-next]');
    const TURN = reduceMotion ? 20 : 1250;
    const STAGGER = reduceMotion ? 0 : 170;
    const turning = new Map();
    let seq = 0;
    let spread = 0;
    let busyUntil = 0;
    let playing = !reduceMotion;
    let onScreen = true;
    let hovering = false;
    let timer = null;

    // Turned leaves stack on the left (latest on top), the rest on the right (next one on top).
    const restack = () => leaves.forEach((leaf, k) => {
      leaf.style.zIndex = turning.has(leaf) ? 50 + turning.get(leaf) : (leaf.classList.contains('turned') ? k + 1 : 2 * last - k + 1);
    });
    const flip = (leaf, forward) => {
      const id = ++seq;
      turning.set(leaf, id);
      leaf.classList.remove('turning');
      void leaf.offsetWidth; // restart the shading animation
      leaf.classList.add('turning');
      leaf.classList.toggle('turned', forward);
      restack();
      // Keep the leaf on top until its turn has really finished.
      const done = (e) => {
        if (e && (e.target !== leaf || e.propertyName !== 'transform')) return;
        leaf.removeEventListener('transitionend', done);
        if (turning.get(leaf) !== id) return;
        turning.delete(leaf);
        leaf.classList.remove('turning');
        restack();
      };
      leaf.addEventListener('transitionend', done);
      const ms = (parseFloat(getComputedStyle(leaf).transitionDuration) || 0) * 1000;
      setTimeout(done, Math.max(ms, TURN) + 400);
    };
    const themeName = $('[data-fb-theme-name]');
    const chip = $('[data-fb-chip]');
    const updateUI = () => {
      dots.forEach((d, i) => { d.classList.toggle('on', i === spread); d.setAttribute('aria-current', String(i === spread)); });
      const now = dots[spread];
      if (now && themeName && themeName.textContent !== now.dataset.themeName) {
        themeName.classList.add('swap');
        setTimeout(() => { themeName.textContent = now.dataset.themeName; themeName.classList.remove('swap'); }, reduceMotion ? 0 : 220);
        if (chip) chip.className = 'fb-chip ' + now.dataset.style;
      }
      prevHit.disabled = spread === 0;
    };
    const go = (target) => {
      target = Math.max(0, Math.min(last, target));
      if (target === spread) return;
      const dir = Math.sign(target - spread);
      let delay = 0;
      while (spread !== target) {
        const leaf = leaves[dir > 0 ? spread : spread - 1];
        setTimeout(() => flip(leaf, dir > 0), delay);
        delay += STAGGER;
        spread += dir;
      }
      busyUntil = Date.now() + delay + TURN;
      updateUI();
    };
    // After the last page: fade out, close the book, fade back in at the start.
    const restart = () => {
      fb.classList.add('resetting');
      setTimeout(() => {
        fb.classList.add('no-anim');
        turning.clear();
        leaves.forEach((leaf) => leaf.classList.remove('turned', 'turning'));
        spread = 0;
        restack();
        updateUI();
        void fb.offsetWidth;
        fb.classList.remove('no-anim', 'resetting');
        schedule();
      }, reduceMotion ? 0 : 650);
    };
    const schedule = () => {
      clearTimeout(timer);
      if (!playing || !onScreen || hovering || document.hidden) return;
      const wait = Math.max(0, busyUntil - Date.now()) + (spread === last ? 4200 : 3400);
      timer = setTimeout(() => {
        if (spread === last) restart();
        else { go(spread + 1); schedule(); }
      }, wait);
    };
    const userGo = (target) => {
      if (target > last) restart();
      else go(target);
      schedule();
    };

    prevHit.addEventListener('click', () => userGo(spread - 1));
    nextHit.addEventListener('click', () => userGo(spread + 1));
    dots.forEach((d) => d.addEventListener('click', () => userGo(Number(d.dataset.fbGo))));
    fb.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') { e.preventDefault(); userGo(spread + 1); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); userGo(spread - 1); }
    });
    let touchX = null;
    fb.addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
    fb.addEventListener('touchend', (e) => {
      if (touchX === null) return;
      const dx = e.changedTouches[0].clientX - touchX;
      touchX = null;
      if (Math.abs(dx) > 40) { e.preventDefault(); userGo(spread + (dx < 0 ? 1 : -1)); }
    });
    fb.addEventListener('mouseenter', () => { hovering = true; schedule(); });
    fb.addEventListener('mouseleave', () => { hovering = false; schedule(); });
    const setPlaying = (on) => {
      playing = on;
      playBtn.classList.toggle('paused', !on);
      playBtn.setAttribute('aria-label', on ? 'Pause' : 'Play');
      schedule();
    };
    playBtn.addEventListener('click', () => setPlaying(!playing));
    document.addEventListener('visibilitychange', schedule);
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; schedule(); }, { threshold: 0.35 }).observe(fb);
    }

    $('[data-fb-controls]').hidden = false;
    prevHit.hidden = false;
    nextHit.hidden = false;
    restack();
    updateUI();
    setPlaying(playing);
  }

  // ----- Landing: the AI demo picks a photo and "writes" its page -----
  const ai = $('[data-ai-demo]');
  if (ai) {
    const stories = JSON.parse(ai.dataset.stories || '[]');
    const statusWrap = $('[data-ai-status-wrap]', ai);
    const status = $('[data-ai-status]', ai);
    const photo = $('[data-ai-photo]', ai);
    const age = $('[data-ai-age]', ai);
    const heading = $('[data-ai-heading]', ai);
    const text = $('[data-ai-text]', ai);
    const date = $('[data-ai-date]', ai);
    const picks = $$('[data-ai-pick]', ai);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    let visible = false;
    let running = false;
    let idx = 0;

    const writeStory = async (s) => {
      picks.forEach((p) => p.classList.toggle('on', p.dataset.aiPick === s.photo));
      statusWrap.classList.add('writing');
      status.textContent = 'Writing your page…';
      [age, heading, date].forEach((el) => el.classList.add('hide'));
      photo.classList.add('swap');
      text.textContent = '';
      ai.classList.add('typing');
      await wait(reduceMotion ? 0 : 450);
      photo.src = `/static/img/landing/${s.photo}.jpg`;
      photo.classList.remove('swap');
      await wait(reduceMotion ? 0 : 500);
      age.textContent = s.age;
      heading.textContent = s.heading;
      age.classList.remove('hide');
      heading.classList.remove('hide');
      if (reduceMotion) text.textContent = s.text;
      else {
        for (let i = 1; i <= s.text.length; i++) {
          text.textContent = s.text.slice(0, i);
          await wait(s.text[i - 1] === ',' || s.text[i - 1] === '.' ? 160 : 22 + Math.random() * 18);
        }
      }
      date.textContent = s.date;
      date.classList.remove('hide');
      ai.classList.remove('typing');
      statusWrap.classList.remove('writing');
      status.textContent = 'Page written';
    };
    const loop = async () => {
      if (running) return;
      running = true;
      while (visible && !document.hidden) {
        idx = (idx + 1) % stories.length;
        await writeStory(stories[idx]);
        await wait(3200);
      }
      running = false;
    };
    if (stories.length > 1 && 'IntersectionObserver' in window) {
      new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; if (visible) loop(); }, { threshold: 0.4 }).observe(ai);
      document.addEventListener('visibilitychange', () => { if (!document.hidden && visible) loop(); });
    }
  }

  // ----- Superadmin sidebar on small screens -----
  const toggle = document.querySelector('[data-nav-toggle]');
  if (toggle) {
    const setOpen = (open) => {
      document.body.classList.toggle('nav-open', open);
      toggle.setAttribute('aria-expanded', String(open));
      if (open) document.querySelector('.sidebar .side-link')?.focus();
    };
    toggle.addEventListener('click', () => setOpen(!document.body.classList.contains('nav-open')));
    document.querySelectorAll('[data-nav-close]').forEach((el) => el.addEventListener('click', () => { setOpen(false); toggle.focus(); }));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('nav-open')) { setOpen(false); toggle.focus(); } });
  }
})();
