// Dipasang sinkron di <head> agar tema tersimpan langsung dipakai sebelum halaman digambar (tanpa kedip putih).
// Berkas luar (bukan inline) karena CSP panel hanya mengizinkan script dari origin sendiri.
/* global window, document, localStorage */
(function () {
  try {
    var pref = localStorage.getItem('panelvm-theme');
    var dark =
      pref === 'dark' ||
      ((pref === null || pref === 'system') &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
  } catch {
    /* penyimpanan diblokir: tetap mode terang */
  }
})();
