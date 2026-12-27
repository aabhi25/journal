// Live mode only (npm run live): reload the page when the app restarts after an update.
(function () {
  let first = null;
  async function check() {
    try {
      const res = await fetch('/__live', { cache: 'no-store' });
      const { id } = await res.json();
      if (first === null) first = id;
      else if (id !== first) {
        // Don't throw away something the person is typing.
        const typing = document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)
          && document.activeElement.value;
        if (!typing) return location.reload();
      }
    } catch (e) { /* app is restarting; try again shortly */ }
    setTimeout(check, 2000);
  }
  check();
})();
