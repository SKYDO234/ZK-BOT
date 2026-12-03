/* Boot watchdog: if the panel's module bundle fails to load, say so instead of
   leaving the splash screen spinning forever. */
(function () {
  setTimeout(function () {
    var boot = document.getElementById('boot');
    var root = document.getElementById('root');
    if (!boot || (root && !root.hidden)) return;
    boot.innerHTML = '' +
      '<div class="boot-mark">ZK</div>' +
      '<div class="boot-text" style="max-width:340px;text-align:center;line-height:1.6">' +
      'The panel interface could not start.<br>Check that the server is running and reload the page.' +
      '</div>' +
      '<button class="btn" style="margin-top:6px" type="button">Reload</button>';
    boot.querySelector('button').addEventListener('click', function () { location.reload(); });
  }, 15000);
})();
