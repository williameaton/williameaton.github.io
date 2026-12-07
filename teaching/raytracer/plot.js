/*
 * plot.js: a small SVG plotting helper for the ray-tracer page (no dependencies).
 *
 * Traces use the same shape as Plotly.js traces, so the page can move to
 * Plotly later without rewriting app.js:
 *   {x: [...], y: [...], mode: 'lines' | 'markers' | 'lines+markers',
 *    line: {color, width, dash: 'solid'|'dash'|'dot'},
 *    marker: {symbol: 'circle'|'circle-open'|'triangle-down'|'star'|'line-ns', size, color},
 *    opacity}
 * Layout: {annotations: [{x, y, text, color, size, xanchor, yanchor, dx, dy}]}.
 * A null/NaN value breaks a line.
 *
 * Interaction: hover readout, click (when mode = 'click'), drag-to-zoom and
 * double-click to reset (when zoom is enabled and mode = 'zoom').
 */
(function (root) {
  'use strict';

  var NS = 'http://www.w3.org/2000/svg';
  var uid = 0;

  function el(name, attrs, parent) {
    var e = document.createElementNS(NS, name);
    if (attrs) {
      for (var k in attrs) {
        if (attrs[k] !== undefined && attrs[k] !== null) e.setAttribute(k, attrs[k]);
      }
    }
    if (parent) parent.appendChild(e);
    return e;
  }

  /** A "nice" step (1, 2 or 5 times a power of ten) close to raw. */
  function niceStep(raw) {
    if (!(raw > 0) || !isFinite(raw)) return 1;
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var r = raw / mag;
    return (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10) * mag;
  }

  function decimalsFor(step) {
    return Math.max(0, Math.min(6, -Math.floor(Math.log10(step) + 1e-9)));
  }

  /** Multiples of step in [lo, hi]. */
  function multiples(lo, hi, step) {
    var out = [], k = Math.ceil(lo / step - 1e-9);
    for (var v = k * step; v <= hi + 1e-9 * step; v = (++k) * step) out.push(v);
    return out;
  }

  function dashArray(dash, width) {
    var w = width || 1.5;
    if (dash === 'dash') return (4 * w) + ' ' + (3 * w);
    if (dash === 'dot') return w + ' ' + (2 * w);
    return null;
  }

  /**
   * new SvgPlot(container, options)
   * options: {xrange, yrange, xlabel, ylabel, yreverse, zoom, margin: {l, r, t, b},
   *           xTickPx, yTickPx (target pixels between labelled ticks)}
   */
  function SvgPlot(container, opt) {
    this.id = 'svgplot' + (++uid);
    this.box = container;
    this.opt = {
      margin: {l: 58, r: 14, t: 10, b: 46}, xTickPx: 90, yTickPx: 45,
      yreverse: false, zoom: false, xlabel: '', ylabel: ''
    };
    for (var k in opt) this.opt[k] = opt[k];
    this.xr = this.opt.xrange.slice();
    this.yr = this.opt.yrange.slice();
    this.home = {x: this.xr.slice(), y: this.yr.slice()};
    this.traces = [];
    this.layout = {};
    this.overlayTraces = [];
    this.mode = 'zoom';
    this.handlers = {};
    this.g = null;
    this.svg = el('svg', {'class': 'plot-svg'}, container);
    this._bind();
    var self = this;
    if (typeof ResizeObserver !== 'undefined') {
      var pending = false;
      new ResizeObserver(function () {
        if (pending) return;
        pending = true;
        requestAnimationFrame(function () { pending = false; self.draw(); });
      }).observe(container);
    } else {
      window.addEventListener('resize', function () { self.draw(); });
    }
  }

  SvgPlot.prototype.on = function (name, fn) { this.handlers[name] = fn; return this; };

  SvgPlot.prototype.setHome = function (xr, yr) {
    if (xr) this.home.x = xr.slice();
    if (yr) this.home.y = yr.slice();
  };

  SvgPlot.prototype.setRange = function (xr, yr) {
    if (xr) this.xr = xr.slice();
    if (yr) this.yr = yr.slice();
  };

  SvgPlot.prototype.resetRange = function () {
    this.xr = this.home.x.slice();
    this.yr = this.home.y.slice();
  };

  SvgPlot.prototype.isZoomed = function () {
    return this.xr[0] !== this.home.x[0] || this.xr[1] !== this.home.x[1] ||
           this.yr[0] !== this.home.y[0] || this.yr[1] !== this.home.y[1];
  };

  SvgPlot.prototype.setMode = function (mode) {
    this.mode = mode;
    this.svg.classList.toggle('mode-click', mode === 'click');
  };

  SvgPlot.prototype._geometry = function () {
    var W = this.box.clientWidth, H = this.box.clientHeight, m = this.opt.margin;
    return {W: W, H: H, l: m.l, t: m.t, w: Math.max(10, W - m.l - m.r), h: Math.max(10, H - m.t - m.b)};
  };

  /** Data -> pixel coordinates (relative to the svg). */
  SvgPlot.prototype.toPx = function (x, y) {
    var g = this.g || this._geometry();
    var px = g.l + (x - this.xr[0]) / (this.xr[1] - this.xr[0]) * g.w;
    var fy = (y - this.yr[0]) / (this.yr[1] - this.yr[0]);
    var py = this.opt.yreverse ? g.t + fy * g.h : g.t + g.h - fy * g.h;
    return [px, py];
  };

  /** Pixel -> data coordinates. */
  SvgPlot.prototype.toData = function (px, py) {
    var g = this.g || this._geometry();
    var x = this.xr[0] + (px - g.l) / g.w * (this.xr[1] - this.xr[0]);
    var fy = this.opt.yreverse ? (py - g.t) / g.h : (g.t + g.h - py) / g.h;
    return [x, this.yr[0] + fy * (this.yr[1] - this.yr[0])];
  };

  /** Pixels per data unit in x and y. */
  SvgPlot.prototype.scale = function () {
    var g = this.g || this._geometry();
    return {x: g.w / (this.xr[1] - this.xr[0]), y: g.h / (this.yr[1] - this.yr[0])};
  };

  SvgPlot.prototype.render = function (traces, layout) {
    this.traces = traces || [];
    this.layout = layout || {};
    this.draw();
  };

  /** Draw temporary traces on top (e.g. a rubber-band line) without redrawing the rest. */
  SvgPlot.prototype.drawOverlay = function (traces) {
    this.overlayTraces = traces || [];
    if (!this.overlay) return;
    while (this.overlay.firstChild) this.overlay.removeChild(this.overlay.firstChild);
    this.overlayTraces.forEach(function (tr) { this._trace(tr, this.overlay); }, this);
  };

  SvgPlot.prototype.draw = function () {
    var g = this._geometry();
    if (g.W < 30 || g.H < 30) return;
    this.g = g;
    var svg = this.svg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    svg.setAttribute('width', g.W);
    svg.setAttribute('height', g.H);
    svg.setAttribute('viewBox', '0 0 ' + g.W + ' ' + g.H);
    var defs = el('defs', null, svg);
    var clip = el('clipPath', {id: this.id + '-clip'}, defs);
    el('rect', {x: g.l, y: g.t, width: g.w, height: g.h}, clip);
    el('rect', {x: g.l, y: g.t, width: g.w, height: g.h, 'class': 'plot-bg'}, svg);
    this._grid(g, svg);
    var clipRef = 'url(#' + this.id + '-clip)';
    var data = el('g', {'clip-path': clipRef}, svg);
    this.traces.forEach(function (tr) { this._trace(tr, data); }, this);
    var notes = el('g', {'clip-path': clipRef}, svg);
    (this.layout.annotations || []).forEach(function (a) { this._annotation(a, notes); }, this);
    el('rect', {x: g.l, y: g.t, width: g.w, height: g.h, 'class': 'plot-frame'}, svg);
    this.overlay = el('g', {'clip-path': clipRef}, svg);
    this.drawOverlay(this.overlayTraces);
    this.zoomLayer = el('g', null, svg);
  };

  SvgPlot.prototype._grid = function (g, svg) {
    var o = this.opt, self = this;
    var xs = niceStep(Math.abs(this.xr[1] - this.xr[0]) * o.xTickPx / g.w);
    var ys = niceStep(Math.abs(this.yr[1] - this.yr[0]) * o.yTickPx / g.h);
    function minorOf(step) {
      var lead = Math.round(step / Math.pow(10, Math.floor(Math.log10(step) + 1e-9)));
      return step / (lead === 2 ? 4 : 5);
    }
    var gridG = el('g', null, svg);
    var xlo = Math.min(this.xr[0], this.xr[1]), xhi = Math.max(this.xr[0], this.xr[1]);
    var ylo = Math.min(this.yr[0], this.yr[1]), yhi = Math.max(this.yr[0], this.yr[1]);
    function vline(x, cls) {
      var px = self.toPx(x, ylo)[0];
      el('line', {x1: px, x2: px, y1: g.t, y2: g.t + g.h, 'class': cls}, gridG);
    }
    function hline(y, cls) {
      var py = self.toPx(xlo, y)[1];
      el('line', {x1: g.l, x2: g.l + g.w, y1: py, y2: py, 'class': cls}, gridG);
    }
    multiples(xlo, xhi, minorOf(xs)).forEach(function (x) { vline(x, 'plot-grid-minor'); });
    multiples(ylo, yhi, minorOf(ys)).forEach(function (y) { hline(y, 'plot-grid-minor'); });
    var xt = multiples(xlo, xhi, xs), yt = multiples(ylo, yhi, ys);
    xt.forEach(function (x) { vline(x, 'plot-grid-major'); });
    yt.forEach(function (y) { hline(y, 'plot-grid-major'); });
    var labels = el('g', {'class': 'plot-ticklabels'}, svg);
    var dx = decimalsFor(xs), dy = decimalsFor(ys);
    xt.forEach(function (x) {
      var px = self.toPx(x, ylo)[0];
      el('text', {x: px, y: g.t + g.h + 16, 'text-anchor': 'middle'}, labels).textContent = x.toFixed(dx);
    });
    yt.forEach(function (y) {
      var py = self.toPx(xlo, y)[1];
      el('text', {x: g.l - 6, y: py + 4, 'text-anchor': 'end'}, labels).textContent = y.toFixed(dy);
    });
    if (o.xlabel) {
      el('text', {x: g.l + g.w / 2, y: g.t + g.h + 36, 'text-anchor': 'middle', 'class': 'plot-axislabel'}, svg)
        .textContent = o.xlabel;
    }
    if (o.ylabel) {
      var yl = g.t + g.h / 2, xl = 16;
      el('text', {x: xl, y: yl, 'text-anchor': 'middle', 'class': 'plot-axislabel',
                  transform: 'rotate(-90 ' + xl + ' ' + yl + ')'}, svg).textContent = o.ylabel;
    }
  };

  SvgPlot.prototype._trace = function (tr, parent) {
    var mode = tr.mode || 'lines';
    var op = tr.opacity === undefined ? 1 : tr.opacity;
    var i, p;
    if (tr.fill === 'toself') {              // filled polygon (Plotly: fill 'toself')
      var poly = [];
      for (i = 0; i < tr.x.length; i++) {
        p = this.toPx(tr.x[i], tr.y[i]);
        poly.push((i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1));
      }
      if (poly.length) el('path', {d: poly.join('') + 'Z', fill: tr.fillcolor || '#eee', stroke: 'none', opacity: op}, parent);
    }
    if (mode.indexOf('lines') >= 0) {
      var line = tr.line || {}, d = [], pen = false;
      for (i = 0; i < tr.x.length; i++) {
        var x = tr.x[i], y = tr.y[i];
        if (x === null || y === null || !isFinite(x) || !isFinite(y)) { pen = false; continue; }
        p = this.toPx(x, y);
        d.push((pen ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1));
        pen = true;
      }
      if (d.length) {
        el('path', {
          d: d.join(''), fill: 'none', stroke: line.color || '#000',
          'stroke-width': line.width || 1.5, 'stroke-dasharray': dashArray(line.dash, line.width),
          'stroke-linejoin': 'round', 'stroke-linecap': 'round', opacity: op
        }, parent);
      }
    }
    if (mode.indexOf('markers') >= 0) {
      var mk = tr.marker || {}, size = mk.size || 6, col = mk.color || '#000';
      var sym = mk.symbol || 'circle', gm = el('g', {opacity: op}, parent);
      for (i = 0; i < tr.x.length; i++) {
        if (!isFinite(tr.x[i]) || !isFinite(tr.y[i])) continue;
        p = this.toPx(tr.x[i], tr.y[i]);
        this._marker(sym, p[0], p[1], size, col, mk.line, gm);
      }
    }
  };

  SvgPlot.prototype._marker = function (sym, x, y, size, col, mline, parent) {
    var r = size / 2, lw = (mline && mline.width) || 1.4;
    if (sym === 'circle') {
      el('circle', {cx: x, cy: y, r: r, fill: col, stroke: (mline && mline.color) || 'none',
                    'stroke-width': lw}, parent);
    } else if (sym === 'circle-open') {
      el('circle', {cx: x, cy: y, r: r, fill: '#fff', stroke: col, 'stroke-width': lw}, parent);
    } else if (sym === 'triangle-down') {
      el('path', {d: 'M' + (x - r) + ' ' + (y - r) + 'L' + (x + r) + ' ' + (y - r) + 'L' + x + ' ' + (y + r * 0.8) + 'Z',
                  fill: col}, parent);
    } else if (sym === 'line-ns') {          // vertical tick, size px long
      el('line', {x1: x, x2: x, y1: y - r, y2: y + r, stroke: col, 'stroke-width': lw}, parent);
    } else if (sym === 'star') {
      var pts = [];
      for (var k = 0; k < 10; k++) {
        var a = -Math.PI / 2 + k * Math.PI / 5, rr = k % 2 ? r * 0.45 : r;
        pts.push((x + rr * Math.cos(a)).toFixed(1) + ',' + (y + rr * Math.sin(a)).toFixed(1));
      }
      el('polygon', {points: pts.join(' '), fill: col, stroke: '#000', 'stroke-width': 0.6}, parent);
    } else {
      el('rect', {x: x - r, y: y - r, width: size, height: size, fill: col}, parent);
    }
  };

  SvgPlot.prototype._annotation = function (a, parent) {
    var p = this.toPx(a.x, a.y);
    var t = el('text', {
      x: p[0] + (a.dx || 0), y: p[1] + (a.dy || 0),
      'text-anchor': a.xanchor === 'left' ? 'start' : a.xanchor === 'right' ? 'end' : 'middle',
      'dominant-baseline': a.yanchor === 'top' ? 'hanging' : a.yanchor === 'middle' ? 'central' : 'auto',
      fill: a.color || '#222', 'font-size': a.size || 13, 'class': 'plot-annotation' + (a.halo ? ' halo' : ''),
      opacity: a.opacity === undefined ? 1 : a.opacity
    }, parent);
    t.textContent = a.text;
  };

  SvgPlot.prototype._bind = function () {
    var self = this, svg = this.svg, drag = null, box = null;
    function local(e) {
      var r = svg.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    }
    function inside(p) {
      var g = self.g;
      return g && p[0] >= g.l && p[0] <= g.l + g.w && p[1] >= g.t && p[1] <= g.t + g.h;
    }
    function clampToPlot(p) {
      var g = self.g;
      return [Math.min(g.l + g.w, Math.max(g.l, p[0])), Math.min(g.t + g.h, Math.max(g.t, p[1]))];
    }
    svg.addEventListener('pointermove', function (e) {
      var p = local(e);
      if (drag) {
        drag.p1 = clampToPlot(p);
        var x = Math.min(drag.p0[0], drag.p1[0]), y = Math.min(drag.p0[1], drag.p1[1]);
        box.setAttribute('x', x);
        box.setAttribute('y', y);
        box.setAttribute('width', Math.abs(drag.p1[0] - drag.p0[0]));
        box.setAttribute('height', Math.abs(drag.p1[1] - drag.p0[1]));
        return;
      }
      if (!self.handlers.hover) return;
      if (inside(p)) {
        var d = self.toData(p[0], p[1]);
        self.handlers.hover(d[0], d[1], p);
      } else {
        self.handlers.hover(null, null, p);
      }
    });
    svg.addEventListener('pointerleave', function () {
      if (self.handlers.hover && !drag) self.handlers.hover(null, null, null);
    });
    svg.addEventListener('pointerdown', function (e) {
      var p = local(e);
      if (!inside(p) || e.button !== 0) return;
      if (self.mode === 'click') {
        if (self.handlers.click) {
          var d = self.toData(p[0], p[1]);
          self.handlers.click(d[0], d[1], p, e);
        }
        e.preventDefault();
        return;
      }
      if (!self.opt.zoom) return;
      drag = {p0: p, p1: p};
      box = el('rect', {x: p[0], y: p[1], width: 0, height: 0, 'class': 'plot-zoombox'}, self.zoomLayer);
      try { if (svg.setPointerCapture) svg.setPointerCapture(e.pointerId); } catch (err) { /* no active pointer */ }
      e.preventDefault();
    });
    function endDrag() {
      if (!drag) return;
      var a = drag.p0, b = drag.p1;
      drag = null;
      if (box && box.parentNode) box.parentNode.removeChild(box);
      box = null;
      if (Math.abs(b[0] - a[0]) > 8 && Math.abs(b[1] - a[1]) > 8) {
        var d0 = self.toData(a[0], a[1]), d1 = self.toData(b[0], b[1]);
        self.xr = [Math.min(d0[0], d1[0]), Math.max(d0[0], d1[0])];
        self.yr = [Math.min(d0[1], d1[1]), Math.max(d0[1], d1[1])];
        self.draw();
        if (self.handlers.zoom) self.handlers.zoom(self.xr, self.yr);
      }
    }
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
    svg.addEventListener('dblclick', function (e) {
      if (!self.opt.zoom || self.mode === 'click') return;
      self.resetRange();
      self.draw();
      if (self.handlers.zoom) self.handlers.zoom(self.xr, self.yr);
      e.preventDefault();
    });
  };

  root.SvgPlot = SvgPlot;
}(typeof self !== 'undefined' ? self : this));
