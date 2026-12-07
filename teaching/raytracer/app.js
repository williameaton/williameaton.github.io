/*
 * app.js: user interface of the ray-tracer page.
 *
 * Physics: raytracer.js (window.RayTracer). Plots: plot.js (window.SvgPlot).
 * Observed picks: one data set per worksheet question. data/questions.js
 * (window.RAYTRACER_QUESTIONS = [{id, label, file}]) fills the Question menu;
 * the chosen question's file (e.g. data/q1.js, picks only, no model) is loaded
 * when it is selected and stores itself in window.RAYTRACER_DATASETS[id].
 * A page that still loads a single data.js (window.RAYTRACER_DATA) also works.
 *
 * The chosen question is kept in the address (#q=q2), so a reload keeps it.
 * Optional URL parameter for demos and testing:
 *   ?state={"q":"q1","layers":[{"on":1,"h":10,"v":5,"g":0.05,"cont":0},...],"calc":1,
 *           "live":0,"heads":1,"slopes":[[x1,t1,x2,t2],...],"zoom":[x0,x1,t0,t1]}
 * (Live is on by default; "live":0 turns it off.)
 */
(function () {
  'use strict';

  var RT = window.RayTracer;
  var SvgPlot = window.SvgPlot;
  var DATA = null;               // picks of the selected question (set by setData)
  var QUESTIONS = [];            // [{id, label, file}] from data/questions.js

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  var COL = {blue: '#004488', red: '#BB5566', yellow: '#DDAA33', green: '#228833'};
  var CFG = {
    h: {min: 5, max: 50, step: 5, dec: 0},
    v: {min: 2.0, max: 9.0, step: 0.1, dec: 1},
    g: {min: -0.10, max: 0.10, step: 0.005, dec: 3},   // 0 in the middle: negative = velocity decreases with depth
    xmax: 300,         // km: distance range; each data set may set its own
    dxDive: 15,        // km between the landing points of the drawn diving rays
    dxRefl: 30         // km between the landing points of the drawn reflected rays
  };
  // Starting model for students (deliberately generic, not the answer): one layer, a half-space
  var DEFAULT_LAYERS = [
    {on: true,  h: 15, v: 4.5, g: 0.02,  cont: false},
    {on: false, h: 15, v: 6.5, g: 0.01,  cont: false},
    {on: false, h: 10, v: 7.0, g: 0.01,  cont: false},
    {on: false, h: 10, v: 7.5, g: 0.01,  cont: false},
    {on: false, h: 10, v: 8.4, g: 0.01,  cont: false}
  ];
  var PICK_SIZE = 3.6;   // px: diameter of the observed picks

  var state = {
    layers: clone(DEFAULT_LAYERS),
    live: true,          // recalculate while the sliders move
    showDive: true,
    showRefl: true,
    showHead: false,     // head waves: drawn only when ticked; never in the misfit
    keepHidden: false,
    hidePred: false,     // 'hide all predictions': no predicted line, head wave or shadow zone on the travel-time plot
    txExpanded: false,   // the travel-time plot fills the plot area   // false: the predicted items are all ticked again whenever the model changes
    show: {first: true, later: true, refl: true,       // travel-time legend tick boxes: picks ...
           pfirst: true, plater: true, prefl: true, shadow: true},   // ... and predictions, which are
                         // all ticked again whenever the model changes (head waves: showHead)
    qid: null,           // selected question
    loading: false,      // its picks are still loading
    loadError: null,
    slopesByQ: {},       // the slopes measured on each question's picks
    slopes: [],          // those of the selected question: {x1, t1, x2, t2, grad}
    slopeMode: false,
    pending: null,       // first point of a slope being measured
    calcKey: null,       // model key at the last Calculate
    calcLayers: null,    // the model of the last Calculate
    pred: null, fan: null, env: null, mis: null
  };
  var plots = {};
  var liveQueued = false;

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function $(id) { return document.getElementById(id); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function snapValue(x, c) {
    if (!isFinite(x)) return c.min;
    var v = Math.round((x - c.min) / c.step) * c.step + c.min;
    v = Math.min(c.max, Math.max(c.min, v));
    return parseFloat(v.toFixed(c.dec));
  }
  function fmt(x, d) { return isFinite(x) ? x.toFixed(d) : '–'; }
  function fmtKm(x) { return Math.abs(x - Math.round(x)) < 0.05 ? String(Math.round(x)) : x.toFixed(1); }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c];
    });
  }

  /** The model as RayTracer expects it, with the 'continuous' locks applied. */
  function activeModel() {
    var layers = [], rows = [], prevBase = null;
    state.layers.forEach(function (L, i) {
      if (!L.on) return;
      var v = (L.cont && prevBase !== null) ? prevBase : L.v;
      layers.push({h: L.h, v: v, g: L.g});
      rows.push(i);
      prevBase = v + L.g * L.h;
    });
    return {layers: layers, rows: rows};
  }

  function modelKey(am) {
    return JSON.stringify(am.layers.map(function (L, j) {
      return j === am.layers.length - 1 ? [L.v, L.g] : [L.h, L.v, L.g];
    }));
  }

  function isStale() {
    return state.calcKey !== null && state.calcKey !== modelKey(activeModel());
  }

  // ---------------------------------------------------------------------------
  // Layer controls
  // ---------------------------------------------------------------------------
  function sliderRow(key, label, unit) {
    var c = CFG[key];
    return '<div class="ctl-row ' + key + '-row">' +
      '<span class="ctl-label">' + label + '</span>' +
      '<input type="range" class="' + key + '" min="' + c.min + '" max="' + c.max + '" step="' + c.step +
        '" aria-label="' + label + '">' +
      '<input type="number" class="' + key + '-num" min="' + c.min + '" max="' + c.max + '" step="' + c.step +
        '" aria-label="' + label + ' value">' +
      '<span class="ctl-unit">' + unit + '</span></div>';
  }

  function buildControls() {
    var host = $('layers');
    host.innerHTML = '';
    state.layers.forEach(function (L, i) {
      var div = document.createElement('div');
      div.className = 'layer';
      div.innerHTML =
        '<div class="layer-head">' +
          '<label class="layer-on"><input type="checkbox" class="on"' + (i === 0 ? ' disabled' : '') + '>' +
          ' <span class="layer-name">Layer ' + (i + 1) + '</span></label>' +
          '<span class="layer-role"></span>' +
        '</div>' +
        '<div class="layer-body">' +
          sliderRow('h', 'Thickness', 'km') +
          sliderRow('v', 'Top velocity', 'km/s') +
          '<div class="ctl-row cont-row"><label><input type="checkbox" class="cont">' +
            ' continuous with the layer above</label></div>' +
          sliderRow('g', 'Gradient', 'km/s per km') +
          '<div class="layer-info"></div>' +
        '</div>';
      host.appendChild(div);
      ['h', 'v', 'g'].forEach(function (key) {
        var range = div.querySelector('input.' + key), num = div.querySelector('input.' + key + '-num');
        range.addEventListener('input', function () {
          state.layers[i][key] = snapValue(parseFloat(range.value), CFG[key]);
          onModelChange();
        });
        num.addEventListener('change', function () {
          state.layers[i][key] = snapValue(parseFloat(num.value), CFG[key]);
          onModelChange();
        });
      });
      div.querySelector('input.on').addEventListener('change', function (e) {
        state.layers[i].on = i === 0 ? true : e.target.checked;
        onModelChange();
      });
      div.querySelector('input.cont').addEventListener('change', function (e) {
        state.layers[i].cont = e.target.checked;
        onModelChange();
      });
    });
    updateControls();
  }

  /** Refresh the values, locks and read-outs of the layer controls. */
  function updateControls() {
    var am = activeModel();
    var host = $('layers'), divs = host.children;
    var lastRow = am.rows[am.rows.length - 1];
    state.layers.forEach(function (L, i) {
      var div = divs[i], pos = am.rows.indexOf(i);
      var M = pos >= 0 ? am.layers[pos] : null;
      var isHalf = i === lastRow, hasAbove = pos > 0;
      var locked = L.cont && hasAbove;
      div.classList.toggle('off', !L.on);
      div.classList.toggle('half', isHalf);
      div.querySelector('input.on').checked = L.on;
      div.querySelector('.layer-role').textContent = !L.on ? 'off' : isHalf ? 'half-space (no base)' : '';
      div.querySelector('.h-row').style.display = isHalf ? 'none' : '';
      div.querySelector('.cont-row').style.display = hasAbove ? '' : 'none';
      div.querySelector('input.cont').checked = L.cont;
      setPair(div, 'h', L.h, false, CFG.h.dec);
      setPair(div, 'v', locked && M ? M.v : L.v, locked, locked ? 2 : CFG.v.dec);
      setPair(div, 'g', L.g, false, CFG.g.dec);
      var info = [];
      if (M) {
        if (hasAbove) {
          var above = am.layers[pos - 1], jump = M.v - (above.v + above.g * above.h);
          info.push(Math.abs(jump) < RT.JUMP_ZERO ?
            '<span class="nojump">No velocity jump at its top: no reflection</span>' :
            'Jump at its top: <b>' + (jump > 0 ? '+' : '−') + fmt(Math.abs(jump), 2) + ' km/s</b> (reflects)');
        }
        if (isHalf) {
          info.push(M.g > 0 ? 'Velocity keeps increasing downwards' : M.g < 0 ?
            '<span class="warn">Velocity decreases downwards: no rays turn here</span>' :
            '<span class="warn">Constant velocity: no rays turn here</span>');
        } else {
          info.push('Velocity at its base: <b>' + fmt(M.v + M.g * M.h, 2) + ' km/s</b>');
        }
      }
      div.querySelector('.layer-info').innerHTML = info.join('<br>');
    });
  }

  function setPair(div, key, value, disabled, dec) {
    var range = div.querySelector('input.' + key), num = div.querySelector('input.' + key + '-num');
    range.value = value;
    range.disabled = disabled;
    if (document.activeElement !== num) num.value = Number(value).toFixed(dec);
    num.disabled = disabled;
  }

  function onModelChange() {
    updateControls();
    drawProfile();
    if (state.live) {
      scheduleLive();
    } else {
      drawRays();
      drawTX();
      renderMisfit();
      renderStatus();
    }
  }

  function scheduleLive() {
    if (liveQueued) return;
    liveQueued = true;
    requestAnimationFrame(function () { liveQueued = false; calculate(); });
  }

  // ---------------------------------------------------------------------------
  // Calculation
  // ---------------------------------------------------------------------------
  function calculate() {
    var am = activeModel();
    runPrediction(am.layers, am.rows, modelKey(am));
  }

  /** Predict for a model (layers as RayTracer expects them) and compare it with the picks. */
  function runPrediction(layers, rows, key) {
    var pred = RT.predict(layers, {xmax: CFG.xmax});
    if (key !== state.calcKey && !state.keepHidden) {   // a new model: show every predicted item again
      PRED_ITEMS.forEach(function (k) { state.show[k] = true; });
      state.hidePred = false;
      syncLegend();
    }
    state.pred = pred;
    state.calcKey = key;
    state.calcRows = rows.slice();
    state.calcLayers = layers;
    if (pred.errors.length) {
      state.fan = state.env = state.mis = null;
    } else {
      state.fan = RT.rayFan(pred, {dxDive: CFG.dxDive, dxRefl: CFG.dxRefl});
      state.env = RT.envelope(pred, 0.5);
      state.mis = DATA ? RT.misfit(pred, DATA, 'rms') : null;
    }
    drawAll();
  }

  // ---------------------------------------------------------------------------
  // Plots
  // ---------------------------------------------------------------------------
  function tMax() {
    var m = 0;
    if (DATA) DATA.picks.forEach(function (p) { m = Math.max(m, p.t); });
    return Math.max(10, Math.ceil((m + 1.5) / 5) * 5);
  }

  /** Depth range shared by the velocity and ray panels. */
  function depthRange() {
    var z = 0;
    var am = activeModel();
    am.layers.slice(0, -1).forEach(function (L) { z += L.h; });
    var zmax = z + 15;
    if (state.pred && !state.pred.errors.length) {
      var zc = 0;
      state.pred.model.layers.forEach(function (lay) { if (!lay.half) zc += lay.h; });
      zmax = Math.max(zmax, zc + 15);
      (state.fan || []).forEach(function (r) {
        if (!showRay(r)) return;
        for (var k = 0; k < r.path.z.length; k++) zmax = Math.max(zmax, r.path.z[k] + 5);
      });
    }
    zmax = Math.max(40, Math.ceil(zmax / 10) * 10);
    return [-0.04 * zmax, zmax];
  }

  /** Distance range of the ray and travel-time plots (a little padding so the source shows). */
  function xRange() { return [-0.017 * CFG.xmax, 1.017 * CFG.xmax]; }

  function showRay(r) { return r.kind === 'dive' ? state.showDive : state.showRefl; }

  function initPlots() {
    var tm = tMax();
    plots.prof = new SvgPlot($('plot-prof'), {
      xrange: [CFG.v.min, CFG.v.max], yrange: [0, 50], yreverse: true,
      xlabel: 'Velocity (km/s)', ylabel: 'Depth (km)',
      margin: {l: 52, r: 10, t: 8, b: 44}, xTickPx: 40, yTickPx: 34
    });
    plots.rays = new SvgPlot($('plot-rays'), {
      xrange: xRange(), yrange: [0, 50], yreverse: true,
      xlabel: 'Distance X (km)', ylabel: 'Depth (km)',
      margin: {l: 58, r: 14, t: 8, b: 44}, xTickPx: 90, yTickPx: 34
    });
    plots.tx = new SvgPlot($('plot-tx'), {
      xrange: xRange(), yrange: [0, tm], zoom: true,
      xlabel: 'Distance X (km)', ylabel: 'Travel time T (s)',
      margin: {l: 58, r: 14, t: 8, b: 44}, xTickPx: 90, yTickPx: 42
    });
    plots.prof.on('hover', function (v, z) {
      $('ro-prof').textContent = v === null ? '' : 'v ' + fmt(v, 2) + ' km/s, z ' + fmt(Math.max(0, z), 1) + ' km';
    });
    plots.rays.on('hover', function (x, z) {
      $('ro-rays').textContent = x === null ? '' : 'X ' + fmt(x, 1) + ' km, z ' + fmt(Math.max(0, z), 1) + ' km';
    });
    plots.tx.on('hover', onTxHover);
    plots.tx.on('click', onTxClick);
    plots.tx.on('zoom', function (xr) {
      drawTX();                           // re-place the labels (shadow zone) for the new range
      plots.rays.setRange(xr, null);
      plots.rays.draw();
      updateVE();
      $('zoom-reset').disabled = !plots.tx.isZoomed();
    });
  }

  function drawAll() {
    drawProfile();
    drawRays();
    drawTX();
    renderMisfit();
    renderStatus();
  }

  function drawProfile() {
    var am = activeModel(), model = RT.buildModel(am.layers);
    var zr = depthRange();
    var prof = RT.profile(model, zr[1]);
    var vmax = CFG.v.max, vmin = CFG.v.min;
    prof.v.forEach(function (v) { vmax = Math.max(vmax, Math.ceil(v)); vmin = Math.max(0, Math.min(vmin, Math.floor(v))); });
    // a background band for each layer, as in the ray panel
    var traces = [];
    model.layers.forEach(function (lay, j) {
      var z1 = Math.min(lay.zbot, zr[1] + 1000);
      traces.push({x: [-100, 100, 100, -100], y: [lay.ztop, lay.ztop, z1, z1], fill: 'toself',
                   fillcolor: j % 2 ? '#eef2f7' : '#fafbfc', mode: 'none'});
    });
    traces.push({x: prof.v, y: prof.z, mode: 'lines', line: {color: COL.blue, width: 2.6}});
    plots.prof.setRange([vmin, vmax], zr);
    plots.prof.render(traces);
  }

  function drawRays() {
    var traces = [], ann = [];
    var zr = depthRange();
    var hasPred = state.pred && !state.pred.errors.length;
    var model = hasPred ? state.pred.model : RT.buildModel(activeModel().layers);
    var fade = isStale() ? 0.3 : 1;
    var rows = hasPred ? state.calcRows : activeModel().rows;
    var X0 = -1e4, X1 = 1e5;
    model.layers.forEach(function (lay, j) {
      var z1 = Math.min(lay.zbot, zr[1] + 1000);
      traces.push({x: [X0, X1, X1, X0], y: [lay.ztop, lay.ztop, z1, z1], fill: 'toself',
                   fillcolor: j % 2 ? '#eef2f7' : '#fafbfc', mode: 'none'});
    });
    model.layers.forEach(function (lay, j) {
      if (j === 0) return;
      var jump = Math.abs(lay.vtop - model.layers[j - 1].vbot) >= RT.JUMP_ZERO;
      traces.push({x: [X0, X1], y: [lay.ztop, lay.ztop], mode: 'lines',
                   line: jump ? {color: '#555', width: 1.3} : {color: '#999', width: 1.2, dash: 'dot'}});
    });
    traces.push({x: [X0, X1], y: [0, 0], mode: 'lines', line: {color: '#333', width: 1.5}});
    (state.fan || []).forEach(function (r) {
      if (!showRay(r)) return;
      traces.push({x: r.path.x, y: r.path.z, mode: 'lines',
                   line: {color: r.kind === 'dive' ? COL.blue : COL.red, width: 1.15},
                   opacity: (r.kind === 'dive' ? 0.6 : 0.55) * fade});
    });
    if (hasPred && state.showHead) {
      // head-wave rays: down at the critical angle, along the interface, back up
      state.pred.heads.forEach(function (h) {
        var crit = RT.rayPath(model, h.p, 'refl', h.iface), mid = (crit.x.length - 1) / 2;
        for (var X = h.xc; X <= state.pred.xmax + 1e-9; X += 2 * CFG.dxRefl) {
          var shift = X - h.xc;
          var xs = crit.x.slice(0, mid + 1).concat(crit.x.slice(mid).map(function (x) { return x + shift; }));
          var zs = crit.z.slice(0, mid + 1).concat(crit.z.slice(mid));
          traces.push({x: xs, y: zs, mode: 'lines', line: {color: COL.green, width: 1.15}, opacity: 0.7 * fade});
        }
      });
    }
    if (DATA) {
      var xs = [];
      DATA.picks.forEach(function (p) { if (p.kind === 'first') xs.push(p.x); });
      traces.push({x: xs, y: xs.map(function () { return 0; }), mode: 'markers',
                   marker: {symbol: 'line-ns', size: 7, color: '#555', line: {width: 1}}});
    }
    traces.push({x: [0], y: [0], mode: 'markers', marker: {symbol: 'star', size: 16, color: COL.yellow}});
    // layer names
    var xr = plots.rays.xr, xl = xr[0] + 0.01 * (xr[1] - xr[0]);
    var pxPerKm = plots.rays.g ? plots.rays.g.h / (zr[1] - zr[0]) : 4;
    model.layers.forEach(function (lay, j) {
      var thick = lay.half ? Math.max(0, zr[1] - lay.ztop) : lay.h;
      if (thick * pxPerKm < 15) return;
      var name = 'Layer ' + ((rows && rows[j] !== undefined ? rows[j] : j) + 1) + (lay.half ? ' (half-space)' : '');
      var zm = lay.half ? lay.ztop + Math.min(thick / 2, 8 / pxPerKm + 4) : lay.ztop + lay.h / 2;
      ann.push({x: xl, y: zm, text: name, xanchor: 'left', yanchor: 'middle', color: '#666', size: 12, halo: true});
    });
    if (isStale()) {
      ann.push({x: xr[0] + 0.5 * (xr[1] - xr[0]), y: zr[0] + 0.55 * (zr[1] - zr[0]),
                text: 'Model changed: press Calculate', color: '#444', size: 15, halo: true});
    }
    plots.rays.setRange(plots.tx.xr, zr);
    plots.rays.render(traces, {annotations: ann});
    updateVE();
  }

  function updateVE() {
    var s = plots.rays.scale();
    var ve = s.y / s.x;
    $('ve').textContent = isFinite(ve) && ve > 0 ? 'vertical exaggeration ×' + ve.toFixed(1) : '';
  }

  function drawTX() {
    var traces = [], ann = [];
    var fade = isStale() ? 0.3 : 1, P = state.pred;
    // predicted shadow zones (no diving or direct wave arrives): grey bands over all times, under everything
    var zones = P && !P.errors.length ? RT.shadowZones(P) : [];
    if (state.show.shadow && !state.hidePred) zones.forEach(function (zn) {
      traces.push({x: [zn.x0, zn.x1, zn.x1, zn.x0], y: [-1e4, -1e4, 1e4, 1e4], fill: 'toself',
                   fillcolor: '#888888', opacity: 0.3 * fade, mode: 'none'});
      var xr0 = plots.tx.xr, yr0 = plots.tx.yr, a = Math.max(zn.x0, xr0[0]), b = Math.min(zn.x1, xr0[1]);
      if (b > a && (b - a) / (xr0[1] - xr0[0]) > 0.06) {
        ann.push({x: 0.5 * (a + b), y: yr0[0] + 0.96 * (yr0[1] - yr0[0]), text: zn.edge ? 'no arrivals' : 'shadow zone',
                  color: '#555', size: 12, halo: true});
      }
    });
    // observed picks first, so the predictions are drawn on top of them
    if (DATA) {
      [['refl', COL.red], ['later', COL.yellow], ['first', COL.blue]].forEach(function (k) {
        if (!state.show[k[0]]) return;
        var sel = DATA.picks.filter(function (p) { return p.kind === k[0]; });
        if (sel.length) traces.push({x: sel.map(function (p) { return p.x; }), y: sel.map(function (p) { return p.t; }),
                                     mode: 'markers', marker: {symbol: 'circle', size: PICK_SIZE, color: k[1]}});
      });
    }
    if (P && !P.errors.length && !state.hidePred) {
      // thin lines, so the picks of the same colour still show either side of a good fit
      var curve = function (x, t, color, width, opacity) {
        traces.push({x: x, y: t, mode: 'lines', line: {color: color, width: width}, opacity: opacity});
      };
      var xsOf = function (br) { return br.samples.map(function (s) { return s.x; }); };
      var tsOf = function (br) { return br.samples.map(function (s) { return s.t; }); };
      // whole diving branches (later arrivals included), then the first-arrival curve over them
      if (state.show.plater) {
        P.diving.forEach(function (br) { curve(xsOf(br), tsOf(br), COL.yellow, 1.4, fade); });
        if (P.direct) curve([0, 1.5 * P.xmax], [0, 1.5 * P.xmax / P.direct.v], COL.yellow, 1.4, fade);
      }
      if (state.env && state.show.pfirst) curve(state.env.x, state.env.t, COL.blue, 1.6, fade);
      if (state.show.prefl) P.reflections.forEach(function (br) { curve(xsOf(br), tsOf(br), COL.red, 1.4, fade); });
      if (state.showHead) {
        P.heads.forEach(function (h) {
          var x1 = Math.max(h.xc, 1.5 * P.xmax);
          traces.push({x: [h.xc, x1], y: [h.tc, h.tc + (x1 - h.xc) / h.v], mode: 'lines',
                       line: {color: COL.green, width: 1.6, dash: 'dash'}, opacity: fade});
        });
      }
    }
    state.slopes.forEach(function (s, k) {
      traces.push({x: [s.x1, s.x2], y: [s.t1, s.t2], mode: 'lines+markers', line: {color: COL.yellow, width: 3.2},
                   marker: {symbol: 'circle', size: 9, color: COL.yellow, line: {color: '#5a4a10', width: 1}}});
      ann.push({x: 0.5 * (s.x1 + s.x2), y: 0.5 * (s.t1 + s.t2), text: String(k + 1), dx: -9, dy: -9,
                color: '#7a5c00', size: 15, halo: true});
    });
    if (isStale()) {
      var xr = plots.tx.xr, yr = plots.tx.yr;
      ann.push({x: xr[0] + 0.5 * (xr[1] - xr[0]), y: yr[0] + 0.92 * (yr[1] - yr[0]),
                text: 'Model changed: press Calculate', color: '#444', size: 15, halo: true});
    }
    plots.tx.render(traces, {annotations: ann});
    $('zoom-reset').disabled = !plots.tx.isZoomed();
    ['first', 'later', 'refl'].forEach(function (kind) {
      var el = document.querySelector('.legend [data-kind="' + kind + '"]');
      if (el) el.hidden = !DATA || !DATA.picks.some(function (p) { return p.kind === kind; });
    });
    document.querySelector('.legend [data-kind="shadow"]').hidden = !zones.length;
    updateOverlay(null, null);
  }

  // ---------------------------------------------------------------------------
  // Gradient tool (the slope of a line between two clicked points; no snapping to the picks)
  // ---------------------------------------------------------------------------
  function slopeOf(a, b) { return (b.t - a.t) / (b.x - a.x); }

  function onTxHover(x, t) {
    var ro = $('ro-tx');
    if (x === null) {
      ro.textContent = '';
      updateOverlay(null, null);
      return;
    }
    var txt = 'X ' + fmt(x, 1) + ' km, T ' + fmt(t, 2) + ' s';
    if (state.slopeMode && state.pending) {
      var s = {x: x, t: t};
      if (Math.abs(s.x - state.pending.x) > 1e-9) txt += ' | gradient ' + fmt(slopeOf(state.pending, s), 4) + ' s/km';
    }
    ro.textContent = txt;
    updateOverlay(x, t);
  }

  function updateOverlay(x, t) {
    var tr = [];
    if (state.slopeMode) {
      var s = x === null ? null : {x: x, t: t};
      if (state.pending) {
        tr.push({x: [state.pending.x], y: [state.pending.t], mode: 'markers',
                 marker: {symbol: 'circle', size: 10, color: COL.yellow, line: {color: '#5a4a10', width: 1}}});
        if (s) {
          tr.push({x: [state.pending.x, s.x], y: [state.pending.t, s.t], mode: 'lines',
                   line: {color: COL.yellow, width: 2.2, dash: 'dash'}});
        }
      }
    }
    plots.tx.drawOverlay(tr);
  }

  function onTxClick(x, t) {
    if (!state.slopeMode) return;
    var s = {x: x, t: t};
    if (!state.pending) {
      state.pending = s;
      renderSlopes();
      updateOverlay(x, t);
      return;
    }
    var a = state.pending, b = s;
    state.pending = null;
    if (Math.abs(b.x - a.x) < 1e-9) {
      renderSlopes('Choose two points at different distances.');
      updateOverlay(x, t);
      return;
    }
    if (b.x < a.x) { var tmp = a; a = b; b = tmp; }
    state.slopes.push({x1: a.x, t1: a.t, x2: b.x, t2: b.t, grad: slopeOf(a, b)});
    renderSlopes();
    drawTX();
  }

  /** Let the travel-time plot fill the whole plot area (the layer controls stay). */
  function setTxExpanded(on) {
    state.txExpanded = on;
    $('plots').classList.toggle('tx-expanded', on);
    var b = $('tx-expand');
    b.textContent = on ? '⤡ Shrink' : '⤢ Expand';
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.title = on ? 'Show the other panels again (Esc)' : 'Make the travel-time plot fill the page (Esc to go back)';
    if (on && window.matchMedia && window.matchMedia('(max-width: 1180px)').matches) {
      $('tx-panel').scrollIntoView({block: 'start'});
    }
    if (!on) { drawRays(); drawProfile(); }
  }

  function setSlopeMode(on) {
    state.slopeMode = on;
    state.pending = null;
    plots.tx.setMode(on ? 'click' : 'zoom');
    $('slope-btn').textContent = on ? 'Stop measuring' : 'Measure Gradient';
    $('slope-btn').classList.toggle('active', on);
    $('tx-hint').innerHTML = on ?
      'Click two points on the travel-time plot. Press Esc to cancel.' :
      'Drag a box to zoom in; double-click (or <i>Reset zoom</i>) to zoom out.';
    renderSlopes();
    updateOverlay(null, null);
  }

  function renderSlopes(message) {
    var box = $('slopes'), html = '';
    if (state.slopes.length) {
      html += '<ol class="slope-list">';
      state.slopes.forEach(function (s, k) {
        html += '<li><span class="slope-num">' + (k + 1) + '</span>' +
          '<span>X ' + fmtKm(s.x1) + ' → ' + fmtKm(s.x2) + ' km<br>T ' + fmt(s.t1, 2) + ' → ' + fmt(s.t2, 2) +
          ' s<br>gradient <b>' + fmt(s.grad, 4) + ' s/km</b></span>' +
          '<button class="slope-del" data-k="' + k + '" title="Remove this gradient" aria-label="Remove gradient ' +
          (k + 1) + '">×</button></li>';
      });
      html += '</ol>';
    } else if (!state.slopeMode) {
      html += '<p class="muted">No gradients yet. Press <b>Measure Gradient</b>, then click two points on the travel-time plot.</p>';
    }
    if (state.slopeMode) {
      html += '<p class="slope-hint">' + (state.pending ? 'Now click the second point.' : 'Click the first point.') + '</p>';
    }
    if (message) html += '<p class="warn">' + escapeHtml(message) + '</p>';
    box.innerHTML = html;
    $('slope-clear').disabled = !state.slopes.length;
    Array.prototype.forEach.call(box.querySelectorAll('.slope-del'), function (b) {
      b.addEventListener('click', function () {
        state.slopes.splice(Number(b.dataset.k), 1);
        renderSlopes();
        drawTX();
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Tick boxes in the travel-time legend: show or hide each kind of pick and prediction
  // ---------------------------------------------------------------------------
  var PRED_ITEMS = ['pfirst', 'plater', 'prefl', 'shadow'];   // re-ticked when the model changes

  /** Set the legend tick boxes from the state. */
  function syncLegend() {
    [].forEach.call(document.querySelectorAll('#tx-legend input[data-show]'), function (box) {
      var k = box.getAttribute('data-show');
      box.checked = k === 'head' ? state.showHead : state.show[k] !== false;
    });
    $('hide-pred').checked = state.hidePred;
    $('tx-legend').classList.toggle('pred-off', state.hidePred);
  }

  // ---------------------------------------------------------------------------
  // Misfit, warnings, summary
  // ---------------------------------------------------------------------------
  function renderMisfit() {
    var box = $('misfit');
    if (!DATA) {
      box.innerHTML = state.loading ? '<p class="muted">Loading the picks…</p>' :
        '<p class="warn">' + escapeHtml(state.loadError || 'No picks loaded.') + '</p>';
      return;
    }
    var m = state.mis;
    if (!m) {
      box.innerHTML = '<p class="muted">Press <b>Calculate</b> to compare your model with the picks.</p>';
      return;
    }
    var unit = ' s', d = 3;
    var parts = [['First arrivals', m.first], ['Later arrivals', m.later], ['Reflections', m.refl]]
      .filter(function (k) { return k[1] && k[1].n; })
      .map(function (k) { return k[0] + ': ' + fmt(k[1].value, d) + unit + ' (' + k[1].n + ' picks)'; });
    var html = '<div class="mis-main' + (isStale() ? ' stale' : '') + '"><span class="mis-val">' +
      fmt(m.value, d) + '</span>' + unit + '</div>' +
      '<div class="mis-sub">' + parts.join('<br>') + '</div>';
    if (m.nMiss) {
      html += '<div class="mis-miss">' + m.nMiss + (m.nMiss > 1 ? ' picks have' : ' pick has') +
        ' no predicted arrival; each counts as a ' + RT.MISS_RESIDUAL + ' s residual.</div>';
    }
    if (m.nPhantom) {
      var what = [['first', m.first], ['later', m.later], ['reflected', m.refl]]
        .filter(function (k) { return k[1] && k[1].nPhantom; })
        .map(function (k) { return k[1].nPhantom + ' ' + k[0]; });
      html += '<div class="mis-miss">' + m.nPhantom + (m.nPhantom > 1 ? ' predicted arrivals have' : ' predicted arrival has') +
        ' no pick (' + what.join(', ') + '); each counts as a ' + RT.MISS_RESIDUAL + ' s residual.</div>';
    }
    html += '<div class="mis-note">Root-mean-square of the differences between the picks and your predictions.</div>';
    if (isStale()) html += '<div class="mis-stale">This is for the model you last calculated.</div>';
    box.innerHTML = html;
  }

  function renderStatus() {
    var box = $('warnings'), items = [];
    var P = state.pred;
    if (P) {
      P.errors.forEach(function (e) { items.push('<li class="err">' + escapeHtml(e) + '</li>'); });
      if (!isStale()) P.warnings.forEach(function (w) { items.push('<li>' + escapeHtml(w) + '</li>'); });
    }
    box.innerHTML = items.length ? '<ul>' + items.join('') + '</ul>' : '';
    $('calc').classList.toggle('pulse', isStale() || state.calcKey === null);
  }

  function summaryText() {
    var q = findQuestion(state.qid);
    var am = activeModel(), lines = ['Ray tracer: my velocity model' + (q ? ' (' + q.label + ')' : ''), ''], z = 0;
    am.layers.forEach(function (L, j) {
      var half = j === am.layers.length - 1;
      var name = 'Layer ' + (am.rows[j] + 1);
      if (half) {
        lines.push(name + ' (half-space, below ' + fmtKm(z) + ' km): top velocity ' + fmt(L.v, 2) +
          ' km/s, gradient ' + fmt(L.g, 3) + ' km/s per km');
      } else {
        lines.push(name + ' (' + fmtKm(z) + '–' + fmtKm(z + L.h) + ' km): top velocity ' + fmt(L.v, 2) +
          ' km/s, gradient ' + fmt(L.g, 3) + ' km/s per km, velocity at base ' + fmt(L.v + L.g * L.h, 2) + ' km/s');
      }
      z += half ? 0 : L.h;
    });
    var pred = RT.predict(am.layers, {xmax: CFG.xmax});
    if (!pred.errors.length) {
      var refl = pred.reflections.map(function (br) {
        return fmtKm(br.depth) + ' km (' + (br.jump > 0 ? '+' : '−') + fmt(Math.abs(br.jump), 2) + ' km/s)';
      });
      lines.push('Velocity jumps (reflectors): ' + (refl.length ? refl.join(', ') : 'none'));
      if (DATA) {
        var ms = RT.misfit(pred, DATA, 'rms');
        lines.push('Misfit (RMS): ' + fmt(ms.value, 3) + ' s (' + ms.n + ' picks, ' + ms.nMiss +
          ' with no predicted arrival, ' + ms.nPhantom +
          ' predicted arrivals with no pick)');
      }
    }
    if (state.slopes.length) {
      lines.push('', 'Gradients measured on the travel-time plot:');
      state.slopes.forEach(function (s, k) {
        lines.push('  ' + (k + 1) + ': X ' + fmtKm(s.x1) + ' to ' + fmtKm(s.x2) + ' km, T ' + fmt(s.t1, 2) + ' to ' +
          fmt(s.t2, 2) + ' s, gradient ' + fmt(s.grad, 4) + ' s/km');
      });
    }
    return lines.join('\n');
  }

  function copySummary() {
    var text = summaryText(), settled = false;
    function done() { if (!settled) { settled = true; flashButton($('copy'), 'Copied!'); } }
    function fallback() { if (!settled) { settled = true; showCopyDialog(text); } }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, fallback);
      setTimeout(fallback, 1500);     // some browsers never settle the promise: show the text instead
    } else {
      fallback();
    }
  }

  function showCopyDialog(text) {
    var dlg = $('copy-dialog'), ta = $('copy-text');
    ta.value = text;
    dlg.hidden = false;
    ta.focus();
    ta.select();
    try { if (document.execCommand('copy')) $('copy-status').textContent = 'Copied to the clipboard.'; } catch (e) { /* ignore */ }
  }

  function flashButton(btn, text) {
    var old = btn.textContent;
    btn.textContent = text;
    setTimeout(function () { btn.textContent = old; }, 1400);
  }

  // ---------------------------------------------------------------------------
  // Questions (one data set of picks each)
  // ---------------------------------------------------------------------------
  function findQuestion(id) {
    for (var i = 0; i < QUESTIONS.length; i++) if (QUESTIONS[i].id === id) return QUESTIONS[i];
    return null;
  }

  function questionList() {
    var list = window.RAYTRACER_QUESTIONS;
    if (Array.isArray(list) && list.length) {
      return list.filter(function (q) { return q && q.id; }).map(function (q) {
        return {id: String(q.id), label: String(q.label || q.id), file: String(q.file || 'data/' + q.id + '.js')};
      });
    }
    if (window.RAYTRACER_DATA) return [{id: 'data', label: 'Data', data: window.RAYTRACER_DATA}];
    return [];
  }

  function buildQuestionMenu() {
    var sel = $('question');
    sel.innerHTML = '';
    QUESTIONS.forEach(function (q) {
      var o = document.createElement('option');
      o.value = q.id;
      o.textContent = q.label;
      sel.appendChild(o);
    });
    sel.disabled = QUESTIONS.length < 2;
    sel.addEventListener('change', function () { selectQuestion(sel.value); });
  }

  var loaders = {};      // question id -> callbacks waiting for its data file
  /**
   * Load a question's picks, then call done(data) (null if the file is missing).
   * The file is a script that stores the picks in window.RAYTRACER_DATASETS[id];
   * a script (unlike fetch) also works when the page is opened from disk.
   */
  function loadDataset(q, done) {
    var store = window.RAYTRACER_DATASETS = window.RAYTRACER_DATASETS || {};
    if (q.data) { done(q.data); return; }
    if (store[q.id]) { done(store[q.id]); return; }
    if (loaders[q.id]) { loaders[q.id].push(done); return; }
    loaders[q.id] = [done];
    var el = document.createElement('script');
    function finish() {
      var waiting = loaders[q.id] || [];
      delete loaders[q.id];
      waiting.forEach(function (cb) { cb(store[q.id] || null); });
    }
    el.src = q.file;
    el.onload = finish;
    el.onerror = function () { if (el.parentNode) el.parentNode.removeChild(el); finish(); };
    document.head.appendChild(el);
  }

  /** Switch to a question: its picks, its slopes, and the misfit of the last calculated model. */
  function selectQuestion(id, then) {
    var q = findQuestion(id) || QUESTIONS[0];
    if (!q) return;
    state.qid = q.id;
    $('question').value = q.id;
    state.slopes = state.slopesByQ[q.id] || (state.slopesByQ[q.id] = []);
    state.pending = null;
    state.loading = true;
    state.loadError = null;
    DATA = null;
    rememberQuestion(q.id);
    renderSlopes();
    loadDataset(q, function (data) {
      if (state.qid !== q.id) return;          // another question was chosen meanwhile
      state.loading = false;
      if (!data) state.loadError = 'Could not load the picks for ' + q.label + ' (' + q.file + ').';
      setData(data);
      if (then) then();
    });
  }

  function setData(data) {
    DATA = data;
    CFG.xmax = (data && data.xmax) || 300;
    plots.tx.setHome(xRange(), [0, tMax()]);
    plots.tx.resetRange();
    plots.rays.setRange(plots.tx.xr, null);
    if (state.calcLayers) runPrediction(state.calcLayers, state.calcRows, state.calcKey);  // redraws
    else drawAll();
  }

  /** Keep the chosen question in the address (#q=...), so reloading the page keeps it. */
  function rememberQuestion(id) {
    var h = '#q=' + encodeURIComponent(id), cur = window.location.hash;
    if (cur === h || (!cur && QUESTIONS[0] && QUESTIONS[0].id === id)) return;
    // an absolute URL: a bare '#...' would be resolved against a <base> element, if the page had one
    try { history.replaceState(null, '', window.location.href.replace(/#.*$/, '') + h); } catch (e) {
      try { window.location.hash = h; } catch (e2) { /* ignore */ }
    }
  }

  function questionFromUrl(s) {
    var m = /(?:^#|&)q=([^&]+)/.exec(window.location.hash);
    if (m) { try { return decodeURIComponent(m[1]); } catch (e) { /* malformed: ignore */ } }
    if (s && s.q) return String(s.q);
    try { return new URLSearchParams(window.location.search).get('q'); } catch (e) { return null; }
  }

  // ---------------------------------------------------------------------------
  // Start-up
  // ---------------------------------------------------------------------------
  function readUrlState() {
    var raw = null;
    try { raw = new URLSearchParams(window.location.search).get('state'); } catch (e) { return null; }
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  function applyUrlState(s) {
    if (!s) return;
    if (Array.isArray(s.layers)) {
      s.layers.slice(0, state.layers.length).forEach(function (L, i) {
        var T = state.layers[i];
        if ('on' in L) T.on = i === 0 ? true : !!L.on;
        ['h', 'v', 'g'].forEach(function (k) { if (k in L) T[k] = snapValue(Number(L[k]), CFG[k]); });
        if ('cont' in L) T.cont = !!L.cont;
      });
    }
    if ('live' in s) state.live = !!s.live;
    if ('heads' in s) state.showHead = !!s.heads;
    if (Array.isArray(s.slopes)) {
      s.slopes.forEach(function (q) {
        if (q.length === 4 && q[2] !== q[0]) {
          var a = {x: q[0], t: q[1]}, b = {x: q[2], t: q[3]};
          if (b.x < a.x) { var tmp = a; a = b; b = tmp; }
          state.slopes.push({x1: a.x, t1: a.t, x2: b.x, t2: b.t, grad: slopeOf(a, b)});
        }
      });
    }
  }

  function init() {
    if (!RT || !SvgPlot) {
      document.body.insertAdjacentHTML('afterbegin',
        '<p class="fatal">The page could not load raytracer.js or plot.js.</p>');
      return;
    }
    initPlots();
    QUESTIONS = questionList();
    buildQuestionMenu();
    var s = readUrlState();
    var q = findQuestion(questionFromUrl(s)) || QUESTIONS[0] || null;
    if (q) { state.qid = q.id; state.slopes = state.slopesByQ[q.id] = []; }
    applyUrlState(s);
    buildControls();
    $('calc').addEventListener('click', calculate);
    $('live').checked = state.live;
    syncLegend();
    $('keep-hidden').checked = state.keepHidden;
    $('keep-hidden').addEventListener('change', function () { state.keepHidden = $('keep-hidden').checked; });
    $('hide-pred').addEventListener('change', function () {
      state.hidePred = $('hide-pred').checked;
      syncLegend();
      drawTX();
    });
    $('tx-legend').addEventListener('change', function (e) {
      var k = e.target && e.target.getAttribute('data-show');
      if (!k) return;
      if (k === 'head') { state.showHead = e.target.checked; drawRays(); }
      else state.show[k] = e.target.checked;
      // ticking a prediction while 'hide all predictions' is on: show the predictions again
      if (e.target.checked && state.hidePred && e.target.parentNode.hasAttribute('data-pred')) {
        state.hidePred = false;
        syncLegend();
      }
      drawTX();
    });
    $('live').addEventListener('change', function () {
      state.live = $('live').checked;
      if (state.live) calculate();
    });
    $('reset').addEventListener('click', function () {
      state.layers = clone(DEFAULT_LAYERS);
      updateControls();
      onModelChange();
    });
    $('show-dive').addEventListener('change', function () { state.showDive = $('show-dive').checked; drawAll(); });
    $('show-refl').addEventListener('change', function () { state.showRefl = $('show-refl').checked; drawAll(); });
    $('slope-btn').addEventListener('click', function () { setSlopeMode(!state.slopeMode); });
    $('slope-clear').addEventListener('click', function () {
      state.slopes.length = 0;           // the list is shared with state.slopesByQ
      state.pending = null;
      renderSlopes();
      drawTX();
    });
    $('zoom-reset').addEventListener('click', function () {
      plots.tx.resetRange();
      plots.tx.draw();
      plots.rays.setRange(plots.tx.xr, null);
      drawRays();
      $('zoom-reset').disabled = true;
    });
    $('copy').addEventListener('click', copySummary);
    $('copy-close').addEventListener('click', function () {
      $('copy-dialog').hidden = true;
      $('copy-status').textContent = '';
    });
    $('tx-expand').addEventListener('click', function () { setTxExpanded(!state.txExpanded); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (!$('copy-dialog').hidden) { $('copy-dialog').hidden = true; return; }
        if (state.slopeMode) {
          if (state.pending) { state.pending = null; renderSlopes(); updateOverlay(null, null); }
          else setSlopeMode(false);
        } else if (state.txExpanded) setTxExpanded(false);
      }
    });
    renderSlopes();
    if (s && s.slopeMode) setSlopeMode(true);
    window.RayTracerApp = {state: state, calculate: calculate, summaryText: summaryText, plots: plots,
                           selectQuestion: selectQuestion};
    function start() {
      if (s && Array.isArray(s.zoom) && s.zoom.length === 4) {
        plots.tx.setRange([s.zoom[0], s.zoom[1]], [s.zoom[2], s.zoom[3]]);
        plots.rays.setRange(plots.tx.xr, null);
      }
      if ((s && s.calc) || state.live) calculate(); else drawAll();
    }
    if (q) {
      selectQuestion(q.id, start);
    } else {
      state.loadError = 'No picks loaded: data/questions.js is missing.';
      start();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}());
