/* Title dock: the big name in a home page's hero shrinks up into the header's
   name as you scroll, then crossfades into it. See README.md before changing
   anything; every rule here was paid for.

   The script only MEASURES. It writes the journey of each line of the big name
   as @keyframes td-dock-N and the browser plays them against the page's scroll
   (animation-timeline: scroll(root)) over --td-d, so the name stays in step
   however fast you flick.

   Usage (after title-dock.css, and the head snippet in the README):
     TitleDock({ scroller: document.getElementById('login-screen') });

   PHOLIA'S COPY of ~/Claude_Code/title-dock (dc9c031), with the
   `scroller` option added and the phone menu part left out. #app is fixed and the landing page scrolls inside
   #login-screen, so the journey is read from that element, and the CSS half
   (in style.css) uses scroll(nearest) instead of scroll(root). */
(function () {
  'use strict';

  function TitleDock(opts) {
    opts = opts || {};
    var root = document.documentElement;
    var scroller = opts.scroller || root;   // Pholia: what scrolls
    var scrolled = function () { return scroller === root ? window.scrollY : scroller.scrollTop; };
    // Degrees of lean the name gains on the way, to meet an italic header name
    // (EB Garamond's italic is drawn at 17; 15 reads right). 0 for upright.
    var slant = opts.slant || 0;
    // Px of scroll over which the two names crossfade at the end.
    var fade = opts.fade == null ? 6 : opts.fade;
    var minDistance = opts.minDistance == null ? 90 : opts.minDistance;
    // A name that stands far across the page from the header's (right-aligned
    // over a photo) rises first and crosses late, near the header, rather than
    // dragging across the photo on a diagonal. 'auto' (the default) does that
    // when it has more than a quarter of the screen's width to cross.
    var crossLate = opts.crossLate == null ? 'auto' : opts.crossLate;
    var supported = !!(window.CSS && CSS.supports('animation-timeline: scroll()') && CSS.supports('animation-range: 0px 100px'));
    var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var sheet = document.createElement('style');
    document.head.appendChild(sheet);

    // Every non-space character under el, in order, with the text node it is in.
    // Matching on these, rather than on markup, lets the header wrap its words in
    // whatever spans it likes.
    function chars(el, skipFaded) {
      var out = [];
      var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (var n = walker.nextNode(); n; n = walker.nextNode()) {
        if (skipFaded && n.parentElement.closest('.td-skip')) continue;
        for (var i = 0; i < n.data.length; i++) if (!/\s/.test(n.data[i])) out.push({ node: n, i: i, c: n.data[i] });
      }
      return out;
    }
    function rangeOf(list, a, b) {
      var r = document.createRange();
      r.setStart(list[a].node, list[a].i);
      r.setEnd(list[b - 1].node, list[b - 1].i + 1);
      return r;
    }
    function text(list) { return list.map(function (c) { return c.c; }).join(''); }
    // A run of text broken over two lines can't be docked as one piece.
    function oneLine(r) {
      var rs = r.getClientRects();
      if (!rs.length) return false;
      var mid = rs[0].top + rs[0].height / 2;
      for (var i = 1; i < rs.length; i++) if (Math.abs(rs[i].top + rs[i].height / 2 - mid) > rs[0].height / 2) return false;
      return true;
    }
    // The baseline of an element's first line, off a zero-size probe sitting on it.
    // ⚠ A made-up tag, so no site rule (".hero-name span { margin… }") reaches it:
    // on one site that put the name 3-4px high.
    function baseline(el) {
      var probe = document.createElement('td-probe');
      probe.style.cssText = 'display:inline-block;width:0;height:0;margin:0;padding:0;border:0;vertical-align:baseline';
      el.insertBefore(probe, el.firstChild);
      var y = probe.getBoundingClientRect().bottom;
      probe.remove();
      return y;
    }
    // The header's name was hidden from first paint (td-soon, set in <head>) so it
    // doesn't show and then vanish; once the dock has decided, that is lifted.
    function off() { root.classList.remove('td-soon'); }

    // A page with less scroll than the dock needs would leave the name stuck part
    // way. There the big name stays as it is, and the header's stays hidden.
    var need = 0;
    function fit() {
      if (need) root.classList.toggle('td-on', scroller.scrollHeight - scroller.clientHeight >= need);
    }

    function build() {
      need = 0;
      var name = document.querySelector('.td-name');
      var target = document.querySelector('.td-target');
      root.classList.remove('td-on', 'td-js');
      sheet.textContent = '';
      // ⚠ Not while pinch-zoomed: panning then counts as scrolling, and the name
      // would dock into a header that is off-screen at that zoom.
      var zoomed = !!window.visualViewport && window.visualViewport.scale > 1.01;
      if (!name || !target || !supported || reduce || zoomed) return off();

      // Each child of .td-name is a line; .td-skip children (and .td-skip inside
      // a line, such as a year) fade on the way instead. The lines, read in
      // order, must spell out the header's name exactly, or nothing happens.
      var lines = Array.prototype.filter.call(name.children, function (c) { return !c.classList.contains('td-skip'); });
      // Measure only once entrance animations on the name or its lines have
      // finished: their transforms count in the measurements. (The header's
      // name stays hidden meanwhile.) Endless ones are ignored.
      // Pieces mode: elements anywhere in the name that say where they land
      // (data-td-to), for a title made of pictures or masks (Lucy Wise's).
      var pieces = Array.prototype.slice.call(name.querySelectorAll('[data-td-to]'));
      var busy = [];
      [name].concat(lines, pieces).forEach(function (el) {
        (el.getAnimations ? el.getAnimations() : []).forEach(function (a) {
          if (a.timeline === document.timeline && (a.playState === 'running' || a.pending) && isFinite(a.effect.getComputedTiming().endTime)) busy.push(a.finished);
        });
      });
      if (busy.length) { Promise.all(busy).then(build, function () {}); return; }
      var y0 = scrolled();
      var head = pieces.length ? [] : chars(target, false), cursor = 0, L = [], N = [];
      name.classList.toggle('td-pieces', !!pieces.length);
      if (pieces.length) {
        // Each piece lands on the box of the element its data-td-to names, or
        // on part of it: data-td-box="left top width height" as fractions of
        // that element (two words landing on one banner image). Boxes match
        // edge to edge; bottoms stand in for baselines. Pieces inside a piece
        // (a sprig riding with its word) travel in their parent's coordinates,
        // from where they sit to where their landing spot is relative to the
        // parent's landing spot, so they ride along and settle in place.
        var spot = function (el) {
          var t = document.querySelector(el.getAttribute('data-td-to'));
          if (!t) return null;
          var r = t.getBoundingClientRect(), f = (el.getAttribute('data-td-box') || '0 0 1 1').trim().split(/\s+/).map(Number);
          return { left: r.left + f[0] * r.width, top: r.top + f[1] * r.height, width: f[2] * r.width, height: f[3] * r.height };
        };
        for (var i = 0; i < pieces.length; i++) {
          var el = pieces[i], up = el.parentElement.closest('[data-td-to]');
          var Sb = el.getBoundingClientRect(), Tb = spot(el);
          if (!Tb || !Sb.width || !Sb.height || !Tb.width || !Tb.height) return off();
          if (!up || !name.contains(up)) {
            L.push({ el: el, W: { ox: Sb.left, top: Sb.top + y0, x: Sb.left, base: Sb.bottom + y0, bh: Sb.height },
              T: { x: Tb.left, base: Tb.top + Tb.height, sx: Tb.width / Sb.width, sy: Tb.height / Sb.height } });
          } else {
            var Pb = up.getBoundingClientRect(), TPb = spot(up);
            if (!TPb) return off();
            var psx = TPb.width / Pb.width, psy = TPb.height / Pb.height;
            N.push({ el: el,
              a: { l: Sb.left - Pb.left, t: Sb.top - Pb.top, w: Sb.width, h: Sb.height },
              b: { l: (Tb.left - TPb.left) / psx, t: (Tb.top - TPb.top) / psy, w: Tb.width / psx, h: Tb.height / psy } });
          }
        }
        if (!L.length) return off();
      }
      // A logo: the header's name has no text (an <img> or <svg>), so the big
      // name's one line (also a picture) docks onto its box, edge to edge.
      var logo = !pieces.length && !head.length;
      if (logo && lines.length !== 1) return off();
      if (logo) L.push({ el: lines[0], logo: true });
      for (var j = 0; !logo && !pieces.length && j < lines.length; j++) {
        var own = chars(lines[j], true);
        if (!own.length || text(own) !== text(head.slice(cursor, cursor + own.length))) return off();
        L.push({
          el: lines[j],
          text: rangeOf(own, 0, own.length),
          head: rangeOf(head, cursor, cursor + own.length),
          fs: parseFloat(getComputedStyle(own[0].node.parentElement).fontSize),
          fs2: parseFloat(getComputedStyle(head[cursor].node.parentElement).fontSize),
        });
        cursor += own.length;
      }
      if (!L.length || (!logo && !pieces.length && cursor !== head.length)) return off();
      // A header name that wraps INSIDE one of the lines ("Celebration / Sing
      // Out!" for "Celebration Sing" + "Out!") would have words crossing on the
      // way. The header then keeps its name. Wrapping BETWEEN lines is fine.
      for (j = 0; !logo && !pieces.length && j < L.length; j++) if (!oneLine(L[j].text) || !oneLine(L[j].head)) return off();

      if (logo) {
        // Pictures have no baseline: their bottom edges stand in for one.
        var lb = L[0].el.getBoundingClientRect(), hb = target.getBoundingClientRect();
        L[0].W = { ox: lb.left, top: lb.top + y0, x: lb.left, base: lb.bottom + y0, bh: lb.height };
        L[0].T = { x: hb.left, base: hb.bottom, sx: hb.width / lb.width, sy: hb.height / lb.height };
      }
      var text_ = !logo && !pieces.length;
      var tBase = text_ ? baseline(target) : 0, tTop = text_ ? L[0].head.getBoundingClientRect().top : 0;
      if (text_) L.forEach(function (l) {
        var box = l.el.getBoundingClientRect(), tr = l.text.getBoundingClientRect(), hr = l.head.getBoundingClientRect();
        var top = box.top + y0, base = baseline(l.el) + y0;
        // ox/top: the line's box, which is where the transform pivots (origin 0 0).
        // x: where its text starts, which differs for centred or indented lines.
        l.W = { ox: box.left, top: top, x: tr.left, base: base, bh: base - top };
        // Assumes the header name is one font size: a later line's baseline is
        // the first's plus the difference in their tops.
        l.T = { x: hr.left, base: tBase + hr.top - tTop, sx: hr.width / tr.width, sy: l.fs2 / l.fs };
      });

      var A = L[0];
      // Scroll over which it docks: the distance the first line has to rise, so
      // the name rides up with the page as it shrinks and nothing below catches it.
      var D = Math.max(minDistance, A.W.base - A.T.base);
      // It arrives `fade` px early and holds while the names crossfade, so the
      // two are in register for the swap rather than one still rising.
      var arrive = (D - fade) / D;
      var far = crossLate === true || (crossLate === 'auto' && Math.abs(A.T.x - A.W.x) > window.innerWidth * 0.25);
      var frames = L.map(function () { return ''; }), nframes = N.map(function () { return ''; });
      for (var n = 0; n <= 21; n++) {
        // n = 21 is the hold: same place, scroll at the end of the range.
        var p = Math.min(n, 20) / 20, at = n > 20 ? 1 : p * arrive, e = p * p * (3 - 2 * p);
        // The lean comes in late, once the name is small.
        // (Pieces don't lean: the skew's correction below assumes text.)
        var lean = (pieces.length ? 0 : slant) * p * p, k = Math.tan((lean * Math.PI) / 180);
        var sx0 = 1 + e * (A.T.sx - 1), sy0 = 1 + e * (A.T.sy - 1);
        // ph: progress across the page, which starts at 35% when crossing late.
        var ph = far ? Math.max(0, (p - 0.35) / 0.65) : p, eh = ph * ph * (3 - 2 * ph);
        var X0 = A.W.x + eh * (A.T.x - A.W.x);
        var Y0 = A.W.base + p * (A.T.base - A.W.base);
        L.forEach(function (l, j) {
          var X = X0, Y = Y0;
          if (j) {
            // Where this line sits relative to the first, at the start (hero px)
            // and at the end (header px, in the first line's hero units). A line
            // that rises relative to the first moves across early and up late; one
            // that drops moves down early and across late; so lines never collide.
            var hx = l.W.x - A.W.x, hy = l.W.base - A.W.base;
            var tx = (l.T.x - A.T.x) / A.T.sx, ty = (l.T.base - A.T.base) / A.T.sy;
            var early = 1 - Math.pow(1 - ph, 3), late = Math.pow(ph, 2.2);
            // Squeezed into the end of a late crossing, that power curve snapped
            // the second line up beside the first (Jo found it abrupt on
            // Emily-Rose's): there it eases in and out instead.
            if (far) { var q = Math.max(0, (ph - 0.2) / 0.8); late = q * q * (3 - 2 * q); }
            var jx = ty < hy - 1 ? early : ty > hy + 1 ? late : eh;
            var jy = ty < hy - 1 ? late : ty > hy + 1 ? early : eh;
            X = X0 + sx0 * ((1 - jx) * hx + jx * tx);
            Y = Y0 + sy0 * ((1 - jy) * hy + jy * ty);
          }
          // ⚠ translate, scale and transform only: anything else (letter-spacing,
          // weight, font-size) takes the animation off the compositor, and a fast
          // flick overshoots the header and snaps back. A different letter-spacing
          // or face in the header is met by stretching each line to its header
          // width (sx); a different weight hides in the crossfade.
          var sx = 1 + e * (l.T.sx - 1), sy = 1 + e * (l.T.sy - 1);
          // The skew pivots on the top of the box, so slide back to keep the
          // baseline's start where the journey puts it.
          var tX = X - l.W.ox - sx * (l.W.x - l.W.ox - k * l.W.bh);
          var tY = Y - (l.W.top - at * D) - sy * l.W.bh;
          frames[j] += (at * 100).toFixed(3) + '%{translate:' + tX.toFixed(2) + 'px ' + tY.toFixed(2) + 'px;scale:' + sx.toFixed(4) + ' ' + sy.toFixed(4) + ';transform:skewX(' + (-lean).toFixed(2) + 'deg)}';
        });
        // Pieces inside pieces: their box in the parent's own coordinates
        // eases from where it starts to where it lands, in step with the
        // parent's shrinking.
        N.forEach(function (c, i) {
          var l = c.a.l + e * (c.b.l - c.a.l), t = c.a.t + e * (c.b.t - c.a.t);
          var w = c.a.w + e * (c.b.w - c.a.w), h = c.a.h + e * (c.b.h - c.a.h);
          nframes[i] += (at * 100).toFixed(3) + '%{translate:' + (l - c.a.l).toFixed(2) + 'px ' + (t - c.a.t).toFixed(2) + 'px;scale:' + (w / c.a.w).toFixed(4) + ' ' + (h / c.a.h).toFixed(4) + '}';
        });
      }
      sheet.textContent = frames.map(function (f, j) { return '@keyframes td-dock-' + j + '{' + f + '}'; }).join('') +
        nframes.map(function (f, i) { return '@keyframes td-dock-in-' + i + '{' + f + '}'; }).join('');
      L.forEach(function (l, j) { l.el.style.setProperty('--td-anim', 'td-dock-' + j); l.el.style.removeProperty('--td-hide'); });
      // A piece inside a piece fades with its parent, so it doesn't fade itself.
      N.forEach(function (c, i) { c.el.style.setProperty('--td-anim', 'td-dock-in-' + i); c.el.style.setProperty('--td-hide', 'none'); });
      root.style.setProperty('--td-d', D.toFixed(1) + 'px');
      root.style.setProperty('--td-fade', fade + 'px');
      root.classList.add('td-js');
      need = D;
      fit();
      off();
    }

    build();
    // ⚠ iPhone Safari plays these animations on its scrolling thread, which goes
    // on using the page's old length after the page grows (pictures arriving, a
    // section opening). The name then lands a few px out and the swap shows
    // double. Changing the range by a hair makes it measure the page again.
    if ('ResizeObserver' in window) {
      var hair = false, lastH = 0;
      new ResizeObserver(function () {
        fit();
        var h = scroller.scrollHeight, d = parseFloat(root.style.getPropertyValue('--td-d'));
        if (h === lastH || !root.classList.contains('td-on') || !d) return;
        lastH = h; hair = !hair;
        root.style.setProperty('--td-d', (Math.round(d * 10) / 10 + (hair ? 0.02 : 0)) + 'px');
      }).observe(scroller === root ? document.body : scroller.firstElementChild);
    }
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(build);
    // Zooming in turns the dock off, zooming back out turns it on again.
    if (window.visualViewport) {
      var wasZoomed = false;
      window.visualViewport.addEventListener('resize', function () {
        var z = window.visualViewport.scale > 1.01;
        if (z !== wasZoomed) { wasZoomed = z; build(); }
      });
    }
    // Width changes only: iOS resizes the height as its toolbar hides.
    var lastW = window.innerWidth;
    window.addEventListener('resize', function () { if (window.innerWidth !== lastW) { lastW = window.innerWidth; build(); } else fit(); });

    // refresh(): call after swapping page content without a full load.
    return { refresh: build };
  }

  window.TitleDock = TitleDock;
})();
