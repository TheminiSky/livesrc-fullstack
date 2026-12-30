/*!
 * 二维码封装：基于 qrcode.min.js（Kazuhiko Arase, MIT），提供 QRCode.svg(text, opts)。
 * 依赖顺序：先加载 qrcode.min.js，再加载本文件。
 */
(function () {
  'use strict';
  function svg(text, opts) {
    opts = opts || {};
    var level = opts.level === 'M' ? 'M' : 'L';
    var qr = window.qrcode(0, level);
    qr.addData(String(text));
    qr.make();
    var n = qr.getModuleCount();
    var quiet = opts.quiet != null ? opts.quiet : 3;
    var cell = opts.cell || 5;
    var size = (n + quiet * 2) * cell;
    var fg = opts.fg || '#111111';
    var bg = opts.bg || '#ffffff';
    var parts = [];
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (qr.isDark(r, c)) {
          parts.push('M' + ((c + quiet) * cell) + ' ' + ((r + quiet) * cell) + 'h' + cell + 'v' + cell + 'h-' + cell + 'z');
        }
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size +
      '" viewBox="0 0 ' + size + ' ' + size + '" shape-rendering="crispEdges">' +
      '<rect width="100%" height="100%" fill="' + bg + '"/>' +
      '<path d="' + parts.join('') + '" fill="' + fg + '"/></svg>';
  }
  window.QRCode = { svg: svg };
})();
