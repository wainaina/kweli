/*
 * Kweli embed loader. Paste on any page of the client's website:
 *
 *   <div id="plotview"></div>
 *   <script src="https://YOUR-PLOTVIEW-HOST/embed.js" data-project="acacia-ridge" data-height="720"></script>
 *
 * data-project is optional (omit it to list every estate). The client's site must be
 * listed in EMBED_ALLOWED_ORIGINS on the Kweli server, or the browser blocks the frame.
 */
(function () {
  var script = document.currentScript;
  var origin = new URL(script.src).origin;
  var params = new URLSearchParams({ embed: '1' });
  if (script.dataset.project) params.set('project', script.dataset.project);
  var frame = document.createElement('iframe');
  frame.src = origin + '/?' + params.toString();
  frame.title = script.dataset.title || 'Homes and land for sale';
  frame.loading = 'lazy';
  frame.allow = 'fullscreen';
  frame.style.cssText = 'width:100%;border:0;border-radius:12px;display:block;height:' + (script.dataset.height || '720') + 'px';
  var target = document.getElementById(script.dataset.target || 'plotview');
  (target || script.parentNode).insertBefore(frame, target ? null : script);
})();
