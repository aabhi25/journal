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

  // Photographer: look up the parent by e-mail and offer their children.
  const emailInput = $('[data-client-email]');
  if (emailInput) {
    const status = $('[data-lookup]');
    const select = $('[data-child-select]');
    const initial = status.textContent;
    let last = null;
    let timer;
    const lookup = async () => {
      const email = emailInput.value.trim();
      if (email === last) return;
      last = email;
      select.replaceChildren(new Option('Not tagged', ''));
      select.disabled = true;
      status.className = 'lookup small muted';
      if (!email || !emailInput.checkValidity()) { status.textContent = initial; return; }
      try {
        const res = await fetch(`/studio/lookup?email=${encodeURIComponent(email)}`, { headers: { Accept: 'application/json' } });
        const data = await res.json();
        if (emailInput.value.trim() !== email) return;
        if (data.status === 'parent') {
          data.children.forEach((c) => select.add(new Option(c.name, c.id)));
          select.disabled = data.children.length === 0;
          status.textContent = `✓ ${data.name} has an account${data.children.length ? '' : ' (no children added yet)'}.`;
          status.className = 'lookup small ok';
        } else if (data.status === 'new') {
          status.textContent = 'No account with this e-mail yet. The photos will be waiting for them when they sign up.';
        } else if (data.status === 'not-parent') {
          status.textContent = 'This e-mail belongs to a photographer account, not a parent.';
          status.className = 'lookup small warn';
        }
      } catch { status.textContent = initial; }
    };
    emailInput.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(lookup, 450); });
    emailInput.addEventListener('change', lookup);
    if (emailInput.value) lookup();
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
})();
