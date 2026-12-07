/*
 * raytracer.js: rays and travel times in a flat, layered Earth.
 *
 * Each layer has a velocity that changes linearly with depth,
 *     v(z) = v_top + g (z - z_top),
 * so a ray inside it is an arc of a circle, and the distance X and time T it
 * covers have closed forms (no numerical integration). With the ray parameter
 * p = sin(i) / v (s/km), constant along the ray, and c = cos(i):
 *     X = p dz (v1 + v2) / (c1 + c2)                    (any g)
 *     T = ln[ v2 (1 + c1) / (v1 (1 + c2)) ] / g         (g != 0)
 *     T = dz / (v c)                                    (g == 0)
 * A ray turns where v = 1/p, which needs g > 0. (The code evaluates the
 * logarithms as log1p of an exact rearrangement, so T stays accurate however
 * small g is.)
 *
 * Phases for a source and receivers at the surface (ray theory):
 *   - diving waves: rays that turn inside a layer with g > 0. The shallowest
 *     ones form the direct wave; in a constant-velocity top layer the direct
 *     wave is the straight line T = X / v_top instead.
 *   - reflections off each interface where the velocity jumps (below and
 *     beyond the critical distance). No jump, no reflection.
 *   - head waves (optional, for display): along the top of each layer whose
 *     top velocity is faster than every velocity above it, at that velocity,
 *     from the critical distance of the reflection off that interface:
 *     T = Tc + (X - Xc) / v. They are not used in the misfit.
 *
 * Runs in the browser (window.RayTracer) and in Node (require), so the numbers
 * can be checked against the Python reference implementation.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RayTracer = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------
  var G_ZERO = 1e-12;       // |gradient| (1/s) below this counts as constant velocity
  var JUMP_ZERO = 1e-9;     // velocity jump (km/s) below this: continuous, no reflection
  var MISS_RESIDUAL = 1.0;  // s: residual counted for a pick with no predicted arrival, and for a
                            // predicted arrival with no pick (a 'phantom')
  // How the picks were made (make_data.py uses the same rules), so that a predicted arrival the
  // picker would have skipped is not counted as a phantom:
  var LATER_SEPARATION = 0.1;  // s: a later arrival is picked only this long after the previous one
  var REFL_SEPARATION = 0.3;   // s: a reflection is picked only this long after the first arrival
  var REFL_END_MARGIN = 2.0;   // km: ... and only this far short of the end of its branch
  var EDGE = 1e-12;         // relative step inside qLo, for a branch whose first ray lands at infinity
  var REFL_EDGE = 1e-15;    // the same at the grazing end of a reflection branch, where
                            // X(p) has a square-root singularity (1e-15 -> ~1e-5 km short)

  // ---------------------------------------------------------------------------
  // Model
  // ---------------------------------------------------------------------------

  /**
   * Build the internal model from a list of layers, top to bottom.
   * Each layer is {h, v, g}: thickness (km), velocity at its top (km/s) and
   * gradient dv/dz (1/s). The last layer is a half-space; its h is ignored.
   * A top velocity within JUMP_ZERO of the velocity at the base of the layer
   * above is set equal to it: such an interface is continuous (no reflection,
   * and no rounding-sized low-velocity sliver for the diving rays).
   * Returns {layers: [...], errors: [...]}; errors is empty for a valid model.
   */
  function buildModel(input) {
    var layers = [], errors = [], z = 0, vmax = 0, vbotAbove = null;
    if (!input || !input.length) {
      return {layers: layers, errors: ['The model needs at least one layer.']};
    }
    for (var i = 0; i < input.length; i++) {
      var half = i === input.length - 1;
      var h = half ? Infinity : Number(input[i].h);
      var v = Number(input[i].v);
      var g = Number(input[i].g) || 0;
      if (Math.abs(g) < G_ZERO) g = 0;
      if (vbotAbove !== null && isFinite(vbotAbove) && Math.abs(v - vbotAbove) < JUMP_ZERO) v = vbotAbove;
      var vbot = half ? (g > 0 ? Infinity : v) : v + g * h;
      var name = half ? 'The half-space' : 'Layer ' + (i + 1);
      if (!(v > 0) || !isFinite(v)) errors.push(name + ': the velocity must be positive.');
      if (!half && (!(h > 0) || !isFinite(h))) errors.push(name + ': the thickness must be positive.');
      if (!half && !(vbot > 0)) errors.push(name + ': the velocity at its base must be positive.');
      layers.push({
        index: i, half: half, h: h, ztop: z, zbot: z + h,
        vtop: v, vbot: vbot, g: g,
        vmaxAbove: vmax      // fastest velocity anywhere above this layer (0 for the top)
      });
      vmax = Math.max(vmax, v, half ? v : vbot);
      vbotAbove = vbot;
      z += h;
    }
    return {layers: layers, errors: errors};
  }

  /** Velocity (km/s) at depth z (km). */
  function velocityAt(model, z) {
    var L = model.layers;
    for (var i = 0; i < L.length; i++) {
      if (z < L[i].zbot || L[i].half) return L[i].vtop + L[i].g * (z - L[i].ztop);
    }
    return NaN;
  }

  /** Velocity-depth profile down to zmax, as {v: [...], z: [...]} (jumps included). */
  function profile(model, zmax) {
    var v = [], z = [], L = model.layers;
    for (var i = 0; i < L.length; i++) {
      var lay = L[i];
      if (lay.ztop >= zmax) break;
      var zb = Math.min(lay.zbot, zmax);
      if (lay.g < 0) zb = Math.min(zb, lay.ztop + lay.vtop / -lay.g);   // stop where v reaches 0
      v.push(lay.vtop, lay.vtop + lay.g * (zb - lay.ztop));
      z.push(lay.ztop, zb);
      if (zb < Math.min(lay.zbot, zmax)) break;
    }
    return {v: v, z: z};
  }

  // ---------------------------------------------------------------------------
  // One layer
  // ---------------------------------------------------------------------------

  /**
   * Down-going leg of a ray with parameter p through one layer, from its top.
   * The caller makes sure the ray can enter the layer (p * vtop < 1).
   * Returns {x, t, turns, zturn}: the one-way distance and time in this layer,
   * and whether the ray turns inside it; null if it goes down for ever.
   */
  function leg(lay, p) {
    var a = lay.vtop, g = lay.g;
    if (g > 0 && (lay.half || p * lay.vbot >= 1)) {
      if (!(p > 0)) return null;                       // vertical ray never turns
      return turningLeg(lay, p);
    }
    if (lay.half) return null;                         // no turning: goes down for ever
    return passLeg(lay, p);
  }

  /**
   * Leg through a whole finite layer, top to base, without turning (see leg).
   * ca, cb (optional): cos(i) at the top and base, if the caller has them
   * more accurately than 1 - p^2 v^2 gives them.
   */
  function passLeg(lay, p, ca, cb) {
    var a = lay.vtop, g = lay.g, b = lay.vbot, h = lay.h;
    if (ca === undefined) ca = Math.sqrt(Math.max(0, 1 - p * p * a * a));
    if (cb === undefined) cb = Math.sqrt(Math.max(0, 1 - p * p * b * b));
    var x = ca + cb > 0 ? p * h * (a + b) / (ca + cb) : Infinity;
    var t;
    if (g === 0) t = ca > 0 ? h / (a * ca) : Infinity;
    else if (!(ca + cb > 0)) t = Infinity;
    else {
      // ln[b (1 + ca) / (a (1 + cb))] / g, using b - a = g h and
      // ca - cb = p^2 (b - a)(a + b) / (ca + cb), so no digits cancel as g -> 0.
      var A = 1 + ca + p * p * a * (a + b) / (ca + cb);
      t = Math.log1p(g * h * A / (a * (1 + cb))) / g;
    }
    return {x: x, t: t, turns: false};
  }

  /**
   * Turning leg in layer j, forced: the ray is taken to turn inside the layer
   * (used on a diving branch, where that is known to be true).
   * dv (optional): 1/p - vtop, the velocity increase from the layer top to the
   * turning point, when the caller knows it exactly (dv = g q on a diving
   * branch); cos(i) at the top is then computed without cancellation, which
   * matters for rays that turn just below the top (near the critical point).
   */
  function turningLeg(lay, p, dv) {
    var a = lay.vtop, g = lay.g, pa, ca;
    if (dv === undefined) {
      pa = p * a;
      ca = Math.sqrt(Math.max(0, 1 - pa * pa));
      dv = 1 / p - a;
    } else {
      var V = a + dv;                                  // = 1/p
      pa = a / V;
      ca = Math.sqrt(Math.max(0, dv * (2 * a + dv))) / V;
    }
    return {
      x: ca / (p * g),
      // ln[(1 + ca) / (p a)] / g, written with 1 - p a = ca^2 / (1 + p a)
      t: Math.log1p(ca * (1 + ca / (1 + pa)) / pa) / g,
      turns: true,
      zturn: lay.ztop + dv / g
    };
  }

  // ---------------------------------------------------------------------------
  // Whole rays
  // ---------------------------------------------------------------------------

  /**
   * Follow the down-going ray with parameter p from the surface until it
   * turns, is totally reflected, or is lost downwards.
   * Returns {kind: 'turn'|'reflect'|'lost', layer, X, T}, with X and T for the
   * whole surface-to-surface ray when it comes back (kind turn or reflect).
   */
  function trace(model, p) {
    var L = model.layers, x = 0, t = 0;
    for (var i = 0; i < L.length; i++) {
      var lay = L[i];
      if (p * lay.vtop >= 1) {
        if (i === 0) return {kind: 'lost', layer: 0, X: NaN, T: NaN};
        return {kind: 'reflect', layer: i, X: 2 * x, T: 2 * t};   // total reflection off the top of layer i
      }
      var s = leg(lay, p);
      if (!s) return {kind: 'lost', layer: i, X: NaN, T: NaN};
      x += s.x;
      t += s.t;
      if (s.turns) return {kind: 'turn', layer: i, X: 2 * x, T: 2 * t, zturn: s.zturn};
    }
    return {kind: 'lost', layer: L.length - 1, X: NaN, T: NaN};
  }

  /**
   * Diving ray that turns in layer j at depth ztop_j + q.
   * Returns {x, t, p, q, zturn} (surface to surface), or null if the ray
   * cannot reach that depth (it turns higher up, or crosses a constant-velocity
   * layer horizontally).
   *
   * The ray's velocity at the turning point is V = vtop_j + g q = 1/p. In each
   * layer above, cos(i) = sqrt((V - v)(V + v)) / V is computed with
   * V - v = (vtop_j - v) + g q, so it does not lose digits when the ray grazes
   * the base of a layer above (V - v -> 0). That makes the first ray of a
   * branch (q = qLo) exact, so a branch starts exactly where the branch of the
   * layer above ends when the velocity is continuous between them.
   */
  function divingAt(model, j, q) {
    var L = model.layers, lay = L[j];
    var dv = lay.g * q, V = lay.vtop + dv, p = 1 / V;
    function cosAt(v) {
      var d = (lay.vtop - v) + dv;                     // V - v
      if (d < 0 && d > -1e-12 * V) d = 0;              // grazing, up to rounding
      return d >= 0 ? Math.sqrt(d * (V + v)) / V : NaN;
    }
    var x = 0, t = 0;
    for (var i = 0; i < j; i++) {
      var ca = cosAt(L[i].vtop), cb = cosAt(L[i].vbot);
      if (!(ca >= 0 && cb >= 0)) return null;         // faster than V above: the ray turns there
      var s = passLeg(L[i], p, ca, cb);
      if (!isFinite(s.x) || !isFinite(s.t)) return null;
      x += s.x;
      t += s.t;
    }
    var tl = turningLeg(lay, p, dv);
    return {x: 2 * (x + tl.x), t: 2 * (t + tl.t), p: p, q: q, zturn: lay.ztop + q};
  }

  /**
   * Ray reflected off the top of layer k (k >= 1) with parameter p.
   * Returns {x, t, p} (surface to surface), or null if the ray cannot reach it.
   */
  function reflectionXT(model, k, p) {
    var L = model.layers, x = 0, t = 0;
    for (var i = 0; i < k; i++) {
      if (p * L[i].vtop >= 1) return null;
      var s = leg(L[i], p);
      if (!s || s.turns) return null;
      x += s.x;
      t += s.t;
    }
    return {x: 2 * x, t: 2 * t, p: p};
  }

  // ---------------------------------------------------------------------------
  // Branches
  // ---------------------------------------------------------------------------

  /**
   * Range of turning depths q (below the top of layer j) of the diving rays
   * that turn in layer j, or null if no ray turns there.
   * qLo is where the ray enters the layer horizontally or grazes a faster
   * layer above; qHi is the base of the layer (Infinity for the half-space).
   * A finite layer whose base is not faster than the fastest velocity above it
   * by more than JUMP_ZERO has no branch (this also stops rounding errors from
   * creating a branch of zero width).
   */
  function divingRange(model, j) {
    var lay = model.layers[j];
    if (!(lay.g > 0)) return null;
    var vEntry = Math.max(lay.vtop, lay.vmaxAbove);
    if (!lay.half && !(lay.vbot - vEntry > JUMP_ZERO)) return null;
    var qLo = (vEntry - lay.vtop) / lay.g;
    var qHi = lay.half ? Infinity : lay.h;
    if (!(qLo < qHi)) return null;
    return {qLo: qLo, qHi: qHi, pHi: 1 / vEntry, pLo: lay.half ? 0 : 1 / lay.vbot};
  }

  /**
   * End of the reflection branch off the top of layer k: the limit of X and T
   * as p -> pMax = 1 / vmaxAbove (the grazing ray). {x, t}; both Infinity when
   * the fastest velocity above is in a constant-velocity layer (the branch
   * goes on for ever).
   */
  function reflectionLimit(model, k) {
    var L = model.layers, V = L[k].vmaxAbove, p = 1 / V, x = 0, t = 0;
    // cos(i) = sqrt((V - v)(V + v)) / V: exactly 0 where v = V (no cancellation)
    function cosAt(v) { return Math.sqrt(Math.max(0, (V - v) * (V + v))) / V; }
    for (var i = 0; i < k; i++) {
      // p <= 1/v everywhere above, so the ray passes every layer (grazing at most)
      var s = passLeg(L[i], p, cosAt(L[i].vtop), cosAt(L[i].vbot));
      x += s.x;
      t += s.t;
    }
    return {x: 2 * x, t: 2 * t};
  }

  /**
   * Range of ray parameters reaching the top of layer k, or null if the
   * velocity is continuous there (no reflection in ray theory).
   */
  function reflectionRange(model, k) {
    var lay = model.layers[k], above = model.layers[k - 1];
    var jump = lay.vtop - above.vbot;
    if (Math.abs(jump) < JUMP_ZERO) return null;
    var pMax = 1 / lay.vmaxAbove;
    return {
      pMax: pMax,
      pEnd: pMax * (1 - REFL_EDGE),
      pCrit: lay.vtop > lay.vmaxAbove ? 1 / lay.vtop : null,
      jump: jump
    };
  }

  /**
   * Sample f(u) for u from u0 to u1, adding points until neighbours are
   * closer than dx (km) in distance and dt (s) in time. Points beyond xClip on
   * both sides of an interval are not refined further.
   */
  function adaptiveSample(f, u0, u1, opt) {
    var dx = opt.dx, dt = opt.dt, xClip = opt.xClip, maxDepth = opt.maxDepth || 14;
    var n0 = opt.n0 || 48;
    var grid = [];
    for (var k = 0; k <= n0; k++) {
      var s = 0.5 - 0.5 * Math.cos(Math.PI * k / n0);   // cluster near both ends
      var u = k === n0 ? u1 : u0 + (u1 - u0) * s;
      var r = f(u);
      if (r) { r.u = u; grid.push(r); }
    }
    if (!grid.length) return [];
    var out = [grid[0]];
    function refine(a, b, depth) {
      var need = depth < maxDepth &&
        !(a.x > xClip && b.x > xClip) &&
        (Math.abs(b.x - a.x) > dx || Math.abs(b.t - a.t) > dt);
      if (need) {
        var m = f(0.5 * (a.u + b.u));
        if (m) {
          m.u = 0.5 * (a.u + b.u);
          refine(a, m, depth + 1);
          refine(m, b, depth + 1);
          return;
        }
      }
      out.push(b);
    }
    for (k = 0; k < grid.length - 1; k++) refine(grid[k], grid[k + 1], 0);
    return out;
  }

  /** Insert the exact distance extrema (caustics) so X is monotonic between samples. */
  function insertExtrema(samples, f) {
    var extra = [];
    for (var i = 1; i < samples.length - 1; i++) {
      var d1 = samples[i].x - samples[i - 1].x, d2 = samples[i + 1].x - samples[i].x;
      if (d1 * d2 < 0) {
        var sign = d1 > 0 ? 1 : -1;   // +1: maximum of x, -1: minimum
        var lo = samples[i - 1].u, hi = samples[i + 1].u;
        var gr = 0.5 * (Math.sqrt(5) - 1);
        var c = hi - gr * (hi - lo), d = lo + gr * (hi - lo);
        var fc = f(c), fd = f(d);
        for (var it = 0; it < 80 && fc && fd; it++) {
          if (sign * fc.x > sign * fd.x) { hi = d; d = c; fd = fc; c = hi - gr * (hi - lo); fc = f(c); }
          else { lo = c; c = d; fc = fd; d = lo + gr * (hi - lo); fd = f(d); }
        }
        var um = 0.5 * (lo + hi), m = f(um);
        if (m) { m.u = um; extra.push(m); }
      }
    }
    if (!extra.length) return samples;
    var all = samples.concat(extra);
    var up = samples[samples.length - 1].u > samples[0].u;
    all.sort(function (a, b) { return up ? a.u - b.u : b.u - a.u; });
    return all;
  }

  /**
   * Compute every phase for a model.
   * layers: [{h, v, g}, ...] (see buildModel). opt: {xmax (km), dx, dt}.
   * Returns {model, errors, warnings, diving: [...], direct, reflections: [...], xmax}.
   */
  function predict(layers, opt) {
    opt = opt || {};
    var xmax = opt.xmax || 300;
    var so = {dx: opt.dx || 1, dt: opt.dt || 0.1, xClip: 1.5 * xmax};
    var model = buildModel(layers);
    var out = {model: model, errors: model.errors, warnings: [], diving: [], direct: null,
               reflections: [], heads: [], xmax: xmax};
    if (model.errors.length) return out;
    var L = model.layers;

    // Diving waves, one branch per layer they turn in
    L.forEach(function (lay, j) {
      var rg = divingRange(model, j);
      if (!rg) return;
      var f = function (q) { return divingAt(model, j, q); };
      // The branch starts with the ray that turns at qLo. It is traced exactly
      // (see divingAt) unless it lands infinitely far away, which happens when
      // it grazes a constant-velocity layer above; then start just inside.
      var q0 = rg.qLo;
      if (!f(q0)) q0 = rg.qLo + EDGE * Math.max(1, rg.qLo) + 1e-9;
      var q1 = rg.qHi, sj = so;
      if (!isFinite(q1)) {
        // Half-space: the turning part of the ray alone covers
        // X = 2 sqrt(V^2 - vtop^2) / g, with V = vtop + g q the velocity where it
        // turns. That grows with q, so every ray turning deeper than q1 lands
        // beyond xClip. (X need not grow with q before that: under a thick
        // constant-velocity layer the branch comes in from far away, so the
        // search for q1 cannot simply stop at the first ray beyond xClip.)
        var V = Math.sqrt(lay.vtop * lay.vtop + 0.25 * lay.g * lay.g * so.xClip * so.xClip);
        q1 = Math.max((V - lay.vtop) / lay.g, q0 + 1);
        sj = {dx: so.dx, dt: so.dt, xClip: so.xClip, n0: 96};
      }
      var s = insertExtrema(adaptiveSample(f, q0, q1, sj), f);
      if (s.length < 2) return;
      out.diving.push({layer: j, label: 'D' + (j + 1), qLo: rg.qLo, qHi: rg.qHi,
                       pLo: rg.pLo, pHi: rg.pHi, samples: s});
    });

    // Direct wave along the surface of a constant-velocity top layer
    if (L[0].g === 0) out.direct = {v: L[0].vtop, p: 1 / L[0].vtop};

    // Reflections
    for (var k = 1; k < L.length; k++) {
      var rr = reflectionRange(model, k);
      if (!rr) continue;
      var fr = (function (kk) { return function (p) { return reflectionXT(model, kk, p); }; })(k);
      var end = fr(rr.pEnd);
      if (!end) continue;
      var lim = reflectionLimit(model, k);
      var pTop = rr.pEnd;
      if (end.x > so.xClip) pTop = solveMonotonic(function (p) { var r = fr(p); return r ? r.x : Infinity; },
                                                   so.xClip, 0, rr.pEnd);
      var sr = adaptiveSample(fr, 0, pTop, so);
      out.reflections.push({iface: k, label: 'R' + k, depth: L[k].ztop, jump: rr.jump,
                            pMax: rr.pMax, pEnd: rr.pEnd, pCrit: rr.pCrit,
                            xEnd: lim.x, tEnd: lim.t, samples: sr});
    }

    // Head waves: along the top of each layer faster than everything above it.
    // They leave the reflection off that interface at its critical point.
    for (var kh = 1; kh < L.length; kh++) {
      var hl = L[kh];
      if (!(hl.vtop - hl.vmaxAbove > JUMP_ZERO)) continue;
      var pc = 1 / hl.vtop, c = reflectionXT(model, kh, pc);
      if (!c || !isFinite(c.x) || !isFinite(c.t)) continue;
      out.heads.push({iface: kh, label: 'H' + kh, depth: hl.ztop, v: hl.vtop, p: pc, xc: c.x, tc: c.t});
    }

    // Warnings about layers that send no diving waves back
    L.forEach(function (lay, j) {
      var name = lay.half ? 'the half-space' : 'layer ' + (j + 1);
      if (lay.g <= 0) {
        var why = lay.g === 0 ? 'its velocity is constant' : 'its velocity decreases with depth';
        if (lay.half) out.warnings.push('No rays turn in the half-space (' + why + '), so no ' +
          'diving waves come back from it. Head waves are not used in the misfit.');
        else if (j > 0) out.warnings.push('No rays turn in layer ' + (j + 1) + ' (' + why + ').');
        else if (lay.g < 0) out.warnings.push('No rays turn in layer 1 (' + why + '), so there is ' +
          'no direct wave.');
      } else if (!divingRange(model, j)) {
        out.warnings.push('No rays turn in ' + name + ': it is nowhere faster than the ' +
          'fastest layer above it (a low-velocity zone gives a shadow zone).');
      }
    });
    return out;
  }

  /** Solve g(u) = target for u in [lo, hi], g increasing (bisection). */
  function solveMonotonic(g, target, lo, hi) {
    for (var it = 0; it < 200 && hi - lo > 1e-15 * Math.max(1, Math.abs(hi)); it++) {
      var m = 0.5 * (lo + hi);
      if (g(m) < target) lo = m; else hi = m;
    }
    return 0.5 * (lo + hi);
  }

  // ---------------------------------------------------------------------------
  // Arrival times at a given distance
  // ---------------------------------------------------------------------------

  /** All rays of one diving branch that land at distance X: [{t, p, zturn}]. */
  function divingSolutions(pred, br, X) {
    var s = br.samples, sols = [], model = pred.model;
    for (var i = 0; i < s.length - 1; i++) {
      var a = s[i], b = s[i + 1];
      if ((a.x - X) * (b.x - X) > 0 || a.x === b.x) continue;
      if (b.x === X && i < s.length - 2) continue;          // counted in the next interval
      var lo = a.u, hi = b.u, up = b.x > a.x, r = null;
      for (var it = 0; it < 100; it++) {
        var m = 0.5 * (lo + hi);
        r = divingAt(model, br.layer, m);
        if (!r) break;
        if ((r.x < X) === up) lo = m; else hi = m;
        if (Math.abs(hi - lo) <= 1e-14 * Math.max(1, Math.abs(m))) break;
      }
      r = divingAt(model, br.layer, 0.5 * (lo + hi));
      if (r) sols.push({t: r.t, p: r.p, zturn: r.zturn, layer: br.layer, label: br.label});
    }
    return sols;
  }

  /**
   * Earliest predicted arrival at distance X (km): {t, p, label} or null if
   * no diving wave (or direct wave) reaches X.
   */
  function firstArrivalAt(pred, X) {
    var best = null;
    if (X <= 0) return {t: 0, p: NaN, label: 'source'};
    pred.diving.forEach(function (br) {
      divingSolutions(pred, br, X).forEach(function (sol) {
        if (!best || sol.t < best.t) best = sol;
      });
    });
    if (pred.direct) {
      var t = X / pred.direct.v;
      if (!best || t < best.t) best = {t: t, p: pred.direct.p, label: 'direct'};
    }
    return best;
  }

  /** Every predicted diving/direct arrival at distance X, sorted by time. */
  function allArrivalsAt(pred, X) {
    var list = [];
    pred.diving.forEach(function (br) { list = list.concat(divingSolutions(pred, br, X)); });
    if (pred.direct && X >= 0) list.push({t: X / pred.direct.v, p: pred.direct.p, label: 'direct'});
    list.sort(function (a, b) { return a.t - b.t; });
    // At a continuous interface the last ray of one branch is the first ray of
    // the next; when X is where it lands, both branches find it. Keep it once.
    return list.filter(function (a, i) {
      var b = list[i - 1];
      return !(b && Math.abs(a.layer - b.layer) === 1 && Math.abs(a.t - b.t) <= 1e-6 &&
               Math.abs(a.p - b.p) <= 1e-9 * a.p);
    });
  }

  /**
   * Distance ranges in [0, xmax] that no diving or direct wave reaches: the
   * shadow zones (and the range beyond the last arrival, if any).
   * [{x0, x1, edge}] with edge true when the range runs to xmax. X changes
   * continuously along a diving branch, so a branch covers every distance
   * between its smallest and largest X; the branch samples include both ends
   * and every caustic, so those are exact. Head waves are not counted.
   */
  function shadowZones(pred) {
    if (pred.errors && pred.errors.length) return [];
    if (pred.direct) return [];                       // the direct wave reaches every distance
    var xmax = pred.xmax, out = [], x = 0;
    var iv = pred.diving.map(function (br) {
      var lo = Infinity, hi = -Infinity;
      br.samples.forEach(function (sm) { if (sm.x < lo) lo = sm.x; if (sm.x > hi) hi = sm.x; });
      return [lo, hi];
    }).sort(function (a, b) { return a[0] - b[0]; });
    var tol = 1e-9 * Math.max(1, xmax);               // junctions of continuous branches meet to ~1e-13 km
    iv.forEach(function (r) {
      if (r[0] > x + tol && x < xmax) out.push({x0: x, x1: Math.min(r[0], xmax), edge: r[0] >= xmax});
      x = Math.max(x, r[1]);
    });
    if (x < xmax - tol) out.push({x0: x, x1: xmax, edge: true});
    return out;
  }

  /** Head wave h (an element of pred.heads) at distance X: {t, p}, or null before its critical distance. */
  function headWaveAt(pred, h, X) {
    return X >= h.xc ? {t: h.tc + (X - h.xc) / h.v, p: h.p} : null;
  }

  /**
   * Reflection off branch br (an element of pred.reflections) at distance X:
   * {t, p} or null if the branch does not reach X.
   */
  function reflectionAt(pred, br, X) {
    var model = pred.model, k = br.iface;
    if (X < 0) return null;
    var end = reflectionXT(model, k, br.pEnd);
    if (!end || X > end.x) return null;
    if (X === 0) return {t: reflectionXT(model, k, 0).t, p: 0};
    var p = solveMonotonic(function (q) { var r = reflectionXT(model, k, q); return r ? r.x : Infinity; },
                           X, 0, br.pEnd);
    var r = reflectionXT(model, k, p);
    return r ? {t: r.t, p: p} : null;
  }

  /**
   * First-arrival curve on a regular grid of distances, for plotting:
   * {x: [...], t: [...], src: [...]} with t = NaN where nothing arrives, and
   * src the label of the branch ('D1', ..., 'direct') that arrives first.
   * Uses linear interpolation between the (dense) branch samples.
   */
  function envelope(pred, step) {
    step = step || 0.5;
    var n = Math.round(pred.xmax / step), xs = [], ts = [], src = [];
    for (var i = 0; i <= n; i++) { xs.push(i * step); ts.push(Infinity); src.push(null); }
    pred.diving.forEach(function (br) {
      var s = br.samples;
      for (var k = 0; k < s.length - 1; k++) {
        var a = s[k], b = s[k + 1];
        var x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x);
        if (!(x1 > x0)) continue;
        var i0 = Math.max(0, Math.ceil(x0 / step)), i1 = Math.min(n, Math.floor(x1 / step));
        for (var m = i0; m <= i1; m++) {
          var w = (xs[m] - a.x) / (b.x - a.x);
          var t = a.t + w * (b.t - a.t);
          if (t < ts[m]) { ts[m] = t; src[m] = br.label; }
        }
      }
    });
    if (pred.direct) {
      for (i = 0; i <= n; i++) if (xs[i] / pred.direct.v < ts[i]) { ts[i] = xs[i] / pred.direct.v; src[i] = 'direct'; }
    }
    ts[0] = 0;
    if (src[0] === null && n > 0) src[0] = src[1];
    for (i = 0; i <= n; i++) if (!isFinite(ts[i])) ts[i] = NaN;
    return {x: xs, t: ts, src: src};
  }

  // ---------------------------------------------------------------------------
  // Ray paths
  // ---------------------------------------------------------------------------

  /**
   * Path of the ray with parameter p, for drawing: {x: [...], z: [...]} from
   * the source to the receiver. kind 'dive' (idx = layer it turns in) or
   * 'refl' (idx = layer whose top reflects it).
   */
  function rayPath(model, p, kind, idx) {
    var L = model.layers, xs = [0], zs = [0], x0 = 0;
    var last = kind === 'dive' ? idx : idx - 1;
    for (var i = 0; i <= last; i++) {
      var lay = L[i], a = lay.vtop, g = lay.g;
      var turnHere = kind === 'dive' && i === last;
      var ca = Math.sqrt(Math.max(0, 1 - p * p * a * a));
      var zEnd = turnHere ? lay.ztop + (1 / p - a) / g : lay.zbot;
      if (g === 0 || p < 1e-12) {
        var x1 = x0 + (zEnd - lay.ztop) * p * a / Math.max(ca, 1e-300);
        xs.push(x1);
        zs.push(zEnd);
        x0 = x1;
        continue;
      }
      var vEnd = turnHere ? 1 / p : lay.vbot;
      var ia = Math.asin(Math.min(1, p * a)), ib = Math.asin(Math.min(1, p * vEnd));
      var n = Math.min(400, 2 + Math.ceil(Math.abs(ib - ia) / 0.015));
      for (var k = 1; k <= n; k++) {
        var ik = ia + (ib - ia) * k / n;
        var vk = Math.sin(ik) / p, ck = Math.cos(ik);
        var zk = k === n ? zEnd : lay.ztop + (vk - a) / g;
        var xk = x0 + p * (zk - lay.ztop) * (a + vk) / (ca + ck);
        if (k === n) xk = x0 + (turnHere ? turningLeg(lay, p).x : leg(lay, p).x);   // exact end point
        xs.push(xk);
        zs.push(zk);
      }
      x0 = xs[xs.length - 1];
    }
    var X = 2 * x0, n2 = xs.length;
    for (var m = n2 - 2; m >= 0; m--) { xs.push(X - xs[m]); zs.push(zs[m]); }
    return {x: xs, z: zs, X: X};
  }

  /**
   * A fan of rays for display: diving rays landing every dxDive km along each
   * branch and reflected rays every dxRefl km, up to xmax.
   * Returns [{kind, idx, label, p, X, path}].
   */
  function rayFan(pred, opt) {
    opt = opt || {};
    var xmax = pred.xmax, dxD = opt.dxDive || xmax / 30, dxR = opt.dxRefl || xmax / 15;
    var rays = [], model = pred.model;
    pred.diving.forEach(function (br) {
      for (var X = dxD; X <= xmax + 1e-9; X += dxD) {
        divingSolutions(pred, br, X).forEach(function (sol) {
          rays.push({kind: 'dive', idx: br.layer, label: br.label, p: sol.p, X: X,
                     path: rayPath(model, sol.p, 'dive', br.layer)});
        });
      }
    });
    pred.reflections.forEach(function (br) {
      for (var X = dxR; X <= xmax + 1e-9; X += dxR) {
        var r = reflectionAt(pred, br, X);
        if (r) rays.push({kind: 'refl', idx: br.iface, label: br.label, p: r.p, X: X,
                          path: rayPath(model, r.p, 'refl', br.iface)});
      }
    });
    return rays;
  }

  // ---------------------------------------------------------------------------
  // Misfit
  // ---------------------------------------------------------------------------

  /**
   * Misfit between a prediction and the observed picks.
   * data: {sigma, later, picks: [{x, t, kind: 'first'|'later'|'refl', ev, s}]}; s
   * (optional) is a pick's own uncertainty (s), otherwise data.sigma is used.
   * norm: 'rms' (L2), 'l1' (mean absolute) or 'chi2' (chi-squared / N).
   *
   * First-arrival picks are compared with the earliest predicted arrival at
   * their distance. Later-arrival picks (diving waves behind the first
   * arrival, e.g. in a triplication) are compared, station by station (picks
   * with the same x), with the predicted diving/direct arrivals after the
   * earliest one: paired one to one, as many as possible, with the smallest
   * total misfit. The picks of each observed reflection event are compared
   * with one predicted reflection branch; events and branches are paired one
   * to one, pairing as many as possible, so that the total misfit is smallest.
   * A pick with no predicted arrival counts as a residual of MISS_RESIDUAL s.
   *
   * Phantoms: a predicted arrival with no pick also counts as a residual of
   * MISS_RESIDUAL s. At every station (distinct pick distance x):
   *  - a predicted first arrival where there is no first-arrival pick;
   *  - if later arrivals were picked (data.later), each pickable later arrival
   *    (diving/direct, at least LATER_SEPARATION after the previous pickable
   *    arrival) beyond the number of later picks;
   *  - for each predicted reflection branch paired with no observed event: one
   *    where X < xEnd - REFL_END_MARGIN and the reflection comes at least
   *    REFL_SEPARATION after the predicted first arrival (or there is none).
   * The event-branch pairing counts the phantoms of the branches it leaves
   * unpaired. value is over the picks and the phantoms; n counts the picks.
   */
  function misfit(pred, data, norm) {
    norm = norm || 'rms';
    var picks = data.picks, sig0 = data.sigma || 0.05;
    function sigma(pk) { return pk.s || sig0; }
    function loss(r, pk) {
      if (norm === 'l1') return Math.abs(r);
      if (norm === 'chi2') return (r / sigma(pk)) * (r / sigma(pk));
      return r * r;
    }
    var res = new Array(picks.length);

    // the predicted diving/direct arrivals at every station, once
    var arrAt = Object.create(null), stx = [], nFirstAt = Object.create(null), nLaterAt = Object.create(null);
    picks.forEach(function (pk) {
      var key = String(pk.x);
      if (!(key in arrAt)) { arrAt[key] = allArrivalsAt(pred, pk.x); stx.push(key); }
      if (pk.kind === 'first') nFirstAt[key] = (nFirstAt[key] || 0) + 1;
      if (pk.kind === 'later') nLaterAt[key] = (nLaterAt[key] || 0) + 1;
    });

    picks.forEach(function (pk, i) {
      if (pk.kind !== 'first') return;
      var fa = arrAt[String(pk.x)][0];
      res[i] = fa ? {r: pk.t - fa.t, miss: false, phase: fa.label, tPred: fa.t}
                  : {r: MISS_RESIDUAL, miss: true, phase: null, tPred: NaN};
    });

    // phantom first and later arrivals
    var phFirst = 0, phLater = 0;
    stx.forEach(function (key) {
      var arr = arrAt[key];
      if (!arr.length) return;
      if (!nFirstAt[key]) phFirst++;
      if (!data.later) return;
      var kept = 0, last = arr[0].t;
      for (var j = 1; j < arr.length; j++) {
        if (arr[j].t - last >= LATER_SEPARATION) { kept++; last = arr[j].t; }
      }
      phLater += Math.max(0, kept - (nLaterAt[key] || 0));
    });

    // Later arrivals, station by station
    var stations = Object.create(null), sxs = [];
    picks.forEach(function (pk, i) {
      if (pk.kind !== 'later') return;
      var key = String(pk.x);
      if (!stations[key]) { stations[key] = []; sxs.push(key); }
      stations[key].push(i);
    });
    sxs.forEach(function (key) {
      var ii = stations[key], cand = arrAt[key].slice(1);
      var nP = Math.min(ii.length, cand.length), bestL = {cost: Infinity, pick: null};
      var taken = cand.map(function () { return false; });
      (function search(m, paired, cost, pick) {
        if (cost >= bestL.cost) return;
        if (m === ii.length) { if (paired === nP) bestL = {cost: cost, pick: pick.slice()}; return; }
        var pk = picks[ii[m]];
        for (var c = 0; c < cand.length; c++) {
          if (taken[c]) continue;
          taken[c] = true; pick.push(c);
          search(m + 1, paired + 1, cost + loss(pk.t - cand[c].t, pk), pick);
          pick.pop(); taken[c] = false;
        }
        if (nP - paired <= ii.length - m - 1) {          // leaving this pick unpaired still allows nP pairs
          pick.push(-1);
          search(m + 1, paired, cost + loss(MISS_RESIDUAL, pk), pick);
          pick.pop();
        }
      })(0, 0, 0, []);
      ii.forEach(function (i, m) {
        var c = bestL.pick[m];
        res[i] = c >= 0 ? {r: picks[i].t - cand[c].t, miss: false, phase: cand[c].label, tPred: cand[c].t}
                        : {r: MISS_RESIDUAL, miss: true, phase: null, tPred: NaN};
      });
    });

    var events = Object.create(null), order = [];  // no prototype: any event id is safe
    picks.forEach(function (pk, i) {
      if (pk.kind !== 'refl') return;
      if (!events[pk.ev]) { events[pk.ev] = []; order.push(pk.ev); }
      events[pk.ev].push(i);
    });
    var B = pred.reflections;
    var table = order.map(function (ev) {          // table[e][b] = {res, cost}
      return B.map(function (br) {
        var list = events[ev].map(function (i) {
          var a = reflectionAt(pred, br, picks[i].x);
          return a ? {r: picks[i].t - a.t, miss: false, phase: br.label, tPred: a.t}
                   : {r: MISS_RESIDUAL, miss: true, phase: null, tPred: NaN};
        });
        var cost = 0;
        list.forEach(function (q, m) { cost += loss(q.r, picks[events[ev][m]]); });
        return {res: list, cost: cost};
      });
    });
    var missCost = order.map(function (ev) {
      var c = 0;
      events[ev].forEach(function (i) { c += loss(MISS_RESIDUAL, picks[i]); });
      return c;
    });
    // phantom count of each branch, should it be left unpaired (only possible with more branches than events)
    var phantomOf = B.map(function (br) {
      if (B.length <= order.length) return 0;
      var n = 0;
      stx.forEach(function (key) {
        var X = Number(key);
        if (!(X < br.xEnd - REFL_END_MARGIN)) return;
        var a = reflectionAt(pred, br, X), fa = arrAt[key][0];
        if (a && (!fa || a.t - fa.t >= REFL_SEPARATION)) n++;
      });
      return n;
    });
    var phLoss = loss(MISS_RESIDUAL, {});
    // One-to-one pairing of events with branches (-1: no branch). As many events
    // as possible are paired (min of the two counts), so a predicted reflection
    // always counts against the observed event it is closest to; among those
    // pairings the one with the smallest total loss is used.
    var nPair = Math.min(order.length, B.length);
    var best = {cost: Infinity, pick: []}, used = B.map(function () { return false; });
    (function search(e, paired, cost, pick) {
      if (cost >= best.cost) return;
      if (e === order.length) {
        for (var u = 0; u < B.length; u++) if (!used[u]) cost += phantomOf[u] * phLoss;
        if (cost < best.cost) best = {cost: cost, pick: pick.slice()};
        return;
      }
      for (var b = 0; b < B.length; b++) {
        if (used[b]) continue;
        used[b] = true; pick.push(b);
        search(e + 1, paired + 1, cost + table[e][b].cost, pick);
        pick.pop(); used[b] = false;
      }
      if (nPair - paired <= order.length - e - 1) {     // leaving e unpaired still allows nPair pairs
        pick.push(-1);
        search(e + 1, paired, cost + missCost[e], pick);
        pick.pop();
      }
    })(0, 0, 0, []);

    var assignment = Object.create(null), pairedB = B.map(function () { return false; });
    best.pick.forEach(function (b) { if (b >= 0) pairedB[b] = true; });
    var phRefl = 0;
    B.forEach(function (br, b) { if (!pairedB[b]) phRefl += phantomOf[b]; });
    order.forEach(function (ev, e) {
      var b = best.pick[e];
      assignment[ev] = b >= 0 ? B[b].label : null;
      events[ev].forEach(function (i, m) {
        res[i] = b >= 0 ? table[e][b].res[m]
                        : {r: MISS_RESIDUAL, miss: true, phase: null, tPred: NaN};
      });
    });

    function summarise(filter, nPh) {
      var n = 0, sum = 0, miss = 0;
      picks.forEach(function (pk, i) {
        if (!filter(pk) || !res[i]) return;
        n++;
        if (res[i].miss) miss++;
        sum += loss(res[i].r, pk);
      });
      sum += nPh * phLoss;
      var value = NaN;
      if (n + nPh > 0) value = norm === 'rms' ? Math.sqrt(sum / (n + nPh)) : sum / (n + nPh);
      return {value: value, n: n, nMiss: miss, nPhantom: nPh};
    }
    var all = summarise(function () { return true; }, phFirst + phLater + phRefl);
    return {
      norm: norm,
      value: all.value, n: all.n, nMiss: all.nMiss, nPhantom: all.nPhantom,
      first: summarise(function (pk) { return pk.kind === 'first'; }, phFirst),
      later: summarise(function (pk) { return pk.kind === 'later'; }, phLater),
      refl: summarise(function (pk) { return pk.kind === 'refl'; }, phRefl),
      residuals: res,
      assignment: assignment
    };
  }

  return {
    buildModel: buildModel,
    velocityAt: velocityAt,
    profile: profile,
    leg: leg,
    trace: trace,
    divingAt: divingAt,
    divingRange: divingRange,
    reflectionXT: reflectionXT,
    reflectionRange: reflectionRange,
    reflectionLimit: reflectionLimit,
    predict: predict,
    firstArrivalAt: firstArrivalAt,
    allArrivalsAt: allArrivalsAt,
    reflectionAt: reflectionAt,
    headWaveAt: headWaveAt,
    shadowZones: shadowZones,
    envelope: envelope,
    rayPath: rayPath,
    rayFan: rayFan,
    misfit: misfit,
    MISS_RESIDUAL: MISS_RESIDUAL,
    LATER_SEPARATION: LATER_SEPARATION,
    REFL_SEPARATION: REFL_SEPARATION,
    REFL_END_MARGIN: REFL_END_MARGIN,
    JUMP_ZERO: JUMP_ZERO
  };
}));
