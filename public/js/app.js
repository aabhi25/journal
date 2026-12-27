/* Little Moments — progressive enhancements. Every page works without this file. */
(() => {
  'use strict';
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  // Confirm destructive actions.
  document.addEventListener('submit', (e) => {
    const form = e.target.closest('form[data-confirm]');
    if (form && !window.confirm(form.dataset.confirm)) e.preventDefault();
  });

  // Upload fields: previews + drag highlight. The file input covers the drop zone, so dropping works natively.
  $$('[data-dropzone]').forEach((zone) => {
    const input = $('input[type=file]', zone);
    const previews = $('[data-previews]', zone);
    const label = $('label strong', zone);
    const render = () => {
      previews.replaceChildren();
      const files = [...input.files];
      files.slice(0, 60).forEach((f) => {
        if (!f.type.startsWith('image/')) return;
        const img = document.createElement('img');
        img.alt = '';
        img.src = URL.createObjectURL(f);
        img.onload = () => URL.revokeObjectURL(img.src);
        previews.append(img);
      });
      zone.classList.toggle('has-files', files.length > 0);
      label.textContent = files.length ? `${files.length} photo${files.length === 1 ? '' : 's'} selected` : 'Choose photos';
    };
    input.addEventListener('change', render);
    input.addEventListener('dragenter', () => zone.classList.add('drag'));
    ['dragleave', 'drop'].forEach((ev) => input.addEventListener(ev, () => zone.classList.remove('drag')));
  });

  $$('[data-upload-form]').forEach((form) => form.addEventListener('submit', () => {
    const btn = $('[data-submit]', form);
    if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
  }));

  // Photographer: look up the parent by mobile number / e-mail and offer their children.
  const clientInput = $('[data-client]');
  if (clientInput) {
    const status = $('[data-lookup]');
    const select = $('[data-child-select]');
    const initial = status.textContent;
    let last = null;
    let timer;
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
    const lookup = async () => {
      const value = clientInput.value.trim();
      if (value === last) return;
      last = value;
      select.replaceChildren(new Option('Not tagged', ''));
      select.disabled = true;
      if (!value) { setStatus('muted', initial); return; }
      try {
        const res = await fetch(`/studio/lookup?q=${encodeURIComponent(value)}`, { headers: { Accept: 'application/json' } });
        const data = await res.json();
        if (clientInput.value.trim() !== value) return;
        if (data.status === 'parent') {
          data.children.forEach((c) => select.add(new Option(c.name, c.id)));
          select.disabled = data.children.length === 0;
          setStatus('ok', `✓ ${data.name}${data.children.length ? '' : ' (no children added yet)'}`);
        } else if (data.status === 'new') {
          setStatus('muted', `No account for ${data.identifier} yet — photos will wait for them.`,
            { href: `/studio/families/new?for=${encodeURIComponent(data.identifier)}`, label: 'Create their account' });
        } else if (data.status === 'not-parent') {
          setStatus('warn', 'This belongs to a staff account, not a parent.');
        } else {
          setStatus('muted', 'Keep typing a mobile number or e-mail…');
        }
      } catch { setStatus('muted', initial); }
    };
    clientInput.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(lookup, 450); });
    clientInput.addEventListener('change', lookup);
    if (clientInput.value) lookup();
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
