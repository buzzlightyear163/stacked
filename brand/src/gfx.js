// Shared drawing for STACKED graphics: glossy isometric slabs, an S built from
// slabs, the vault door and a halftone glow. Everything returns SVG strings.
const C = Math.cos(Math.PI / 6), S = 0.5;
let uid = 0;
const id = p => `${p}${++uid}`;
const pts = a => a.map(p => p[0].toFixed(2) + "," + p[1].toFixed(2)).join(" ");

const MAT = {
  orange: { top: ["#ffe1a8", "#ffb24a"], left: ["#ffa53a", "#d8670a"], right: ["#c25f07", "#6f3003"], edge: "#fff1d6", shade: "#2a1003" },
  cream: { top: ["#ffffff", "#f5e9da"], left: ["#fbf1e4", "#dcc4a5"], right: ["#d2b896", "#9a7a57"], edge: "#ffffff", shade: "#5a2a05" },
  graphite: { top: ["#5a4c42", "#2b231e"], left: ["#40362f", "#1a1512"], right: ["#2a221d", "#0d0a08"], edge: "#ffb547", shade: "#3a1600", glow: true },
  ember: { top: ["#ffd38f", "#f59a2c"], left: ["#f58f1f", "#b95205"], right: ["#9c4505", "#4f2102"], edge: "#ffe6bd", shade: "#1a0902" }
};

// One isometric slab. o = origin [x,y] on screen, box in iso units.
function slab(o, x0, y0, z0, w, d, h, m, opt = {}) {
  const P = (x, y, z) => [o[0] + (x - y) * C, o[1] + (x + y) * S - z];
  const zt = z0 + h, X = x0 + w, Y = y0 + d;
  const top = [P(x0, y0, zt), P(X, y0, zt), P(X, Y, zt), P(x0, Y, zt)];
  const right = [P(X, y0, zt), P(X, Y, zt), P(X, Y, z0), P(X, y0, z0)];
  const left = [P(x0, Y, zt), P(X, Y, zt), P(X, Y, z0), P(x0, Y, z0)];
  const foot = [P(x0, y0, z0), P(X, y0, z0), P(X, Y, z0), P(x0, Y, z0)];
  const gt = id("t"), gl = id("l"), gr = id("r"), gs = id("s"), gb = id("b");
  let s = `<defs>
   <linearGradient id="${gt}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${m.top[0]}"/><stop offset="1" stop-color="${m.top[1]}"/></linearGradient>
   <linearGradient id="${gl}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${m.left[0]}"/><stop offset=".55" stop-color="${m.left[1]}"/><stop offset="1" stop-color="${m.left[1]}" stop-opacity=".92"/></linearGradient>
   <linearGradient id="${gr}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${m.right[0]}"/><stop offset="1" stop-color="${m.right[1]}"/></linearGradient>
   <radialGradient id="${gs}" cx=".3" cy=".25" r=".55"><stop offset="0" stop-color="#fff" stop-opacity=".75"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
   <linearGradient id="${gb}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".32" stop-color="#fff" stop-opacity=".28"/><stop offset=".4" stop-color="#fff" stop-opacity="0"/></linearGradient>
  </defs>`;
  // contact shadow on whatever is under the slab
  if (opt.shadow !== false) s += `<polygon points="${pts(foot.map(p => [p[0] + 6, p[1] + 6]))}" fill="${m.shade}" opacity=".55" filter="url(#blur)"/>`;
  s += `<polygon points="${pts(left)}" fill="url(#${gl})"/>`;
  s += `<polygon points="${pts(left)}" fill="url(#${gb})"/>`;
  s += `<polygon points="${pts(right)}" fill="url(#${gr})"/>`;
  const band = (f, k) => [f[0], f[1], [f[1][0], f[1][1] + h * k], [f[0][0], f[0][1] + h * k]];
  s += `<polygon points="${pts(band(left, .16))}" fill="${m.edge}" fill-opacity="${m.glow ? .18 : .22}"/>`;
  s += `<polygon points="${pts(band(right, .16))}" fill="${m.edge}" fill-opacity="${m.glow ? .12 : .1}"/>`;
  s += `<polygon points="${pts(top)}" fill="url(#${gt})"/>`;
  s += `<polygon points="${pts(top)}" fill="url(#${gs})"/>`;
  // bevels: bright top edges, a soft line where faces meet
  s += `<polyline points="${pts([top[3], top[0], top[1]])}" fill="none" stroke="${m.edge}" stroke-opacity=".55" stroke-width="1.4"/>`;
  if (m.glow) s += `<polyline points="${pts([top[3], top[2], top[1]])}" fill="none" stroke="${m.edge}" stroke-width="6" stroke-opacity=".55" filter="url(#glow)"/>`;
  s += `<polyline points="${pts([top[3], top[2], top[1]])}" fill="none" stroke="${m.edge}" stroke-opacity=".95" stroke-width="2.2"/>`;
  if (m.glow) s += `<polyline points="${pts([left[3], left[2], right[2], right[3]])}" fill="none" stroke="${m.edge}" stroke-opacity=".35" stroke-width="1.4"/>`;
  s += `<line x1="${top[2][0]}" y1="${top[2][1]}" x2="${left[2][0]}" y2="${left[2][1]}" stroke="${m.edge}" stroke-opacity=".35" stroke-width="1.4"/>`;
  if (opt.label) {
    // engraved text on the left face, sheared to sit on it
    const a = left[0], b = left[1];
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI;
    const tx = a[0] + (b[0] - a[0]) * .08, ty = a[1] + (b[1] - a[1]) * .08 + h * .62;
    s += `<g transform="translate(${tx},${ty}) rotate(${ang}) skewX(${-ang})">
      <text x="0" y="1.2" font-family="Inter Tight" font-weight="800" font-size="${h * .42}" letter-spacing="${h * .05}" fill="#ffe1b8" opacity=".35">${opt.label}</text>
      <text x="0" y="0" font-family="Inter Tight" font-weight="800" font-size="${h * .42}" letter-spacing="${h * .05}" fill="#4a1e02" opacity=".8">${opt.label}</text></g>`;
  }
  return s;
}

// A stack of slabs, bottom first. Returns svg and the screen bounds.
function stack(o, list, m) {
  let s = "";
  let z = 0;
  for (const it of list) { s += slab(o, it.x || 0, it.y || 0, z, it.w, it.d, it.h, it.m || m, { label: it.label, shadow: z > 0 }); z += it.h + (it.gap || 0) }
  return s;
}

// The S: three slabs extruded toward the upper right, cut apart horizontally.
function sMark(ox, oy, u, m, depth = .2) {
  const DX = 20 * depth * u / 4, DY = -14 * depth * u / 4; // extrusion vector
  const g = 3.2; // the cut
  const pieces = [
    [[0, 0], [80, 0], [80, 20], [20, 20], [20, 40 - g / 2], [0, 40 - g / 2]],
    [[0, 40 + g / 2], [80, 40 + g / 2], [80, 60 - g / 2], [0, 60 - g / 2]],
    [[60, 60 + g / 2], [80, 60 + g / 2], [80, 100], [0, 100], [0, 80], [60, 80]]
  ];
  const T = p => [ox + p[0] * u, oy + p[1] * u];
  const gf = id("f"), gt = id("t"), gr = id("r"), gb = id("b");
  let defs = `<defs>
   <linearGradient id="${gf}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${m.left[0]}"/><stop offset="1" stop-color="${m.left[1]}"/></linearGradient>
   <linearGradient id="${gt}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${m.top[0]}"/><stop offset="1" stop-color="${m.top[1]}"/></linearGradient>
   <linearGradient id="${gr}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${m.right[0]}"/><stop offset="1" stop-color="${m.right[1]}"/></linearGradient>
   <linearGradient id="${gb}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".0"/><stop offset=".28" stop-color="#fff" stop-opacity=".32"/><stop offset=".36" stop-color="#fff" stop-opacity="0"/></linearGradient></defs>`;
  let sides = "", fronts = "";
  for (const pc of pieces) {
    const q = pc.map(T);
    for (let i = 0; i < q.length; i++) {
      const a = q[i], b = q[(i + 1) % q.length];
      const horiz = Math.abs(a[1] - b[1]) < .01, vert = Math.abs(a[0] - b[0]) < .01;
      // top-facing edges run left to right along the top of the shape; right-facing edges run downwards
      if (horiz && b[0] > a[0]) sides += `<polygon points="${pts([a, b, [b[0] + DX, b[1] + DY], [a[0] + DX, a[1] + DY]])}" fill="url(#${gt})"/>`;
      if (vert && b[1] > a[1]) sides += `<polygon points="${pts([a, b, [b[0] + DX, b[1] + DY], [a[0] + DX, a[1] + DY]])}" fill="url(#${gr})"/>`;
    }
    fronts += `<polygon points="${pts(q)}" fill="url(#${gf})"/><polygon points="${pts(q)}" fill="url(#${gb})"/>`;
    fronts += `<polygon points="${pts(q)}" fill="none" stroke="${m.edge}" stroke-opacity=".6" stroke-width="${u * .45}" stroke-linejoin="round" style="mix-blend-mode:soft-light"/>`;
    // bright bevel along the top edge of every piece
    const tops = []; for (let i = 0; i < q.length; i++) { const a = q[i], b = q[(i + 1) % q.length]; if (Math.abs(a[1] - b[1]) < .01 && b[0] > a[0]) tops.push(`M${a[0]} ${a[1]}H${b[0]}`) }
    fronts += `<path d="${tops.join("")}" stroke="${m.edge}" stroke-width="${u * .55}" stroke-opacity=".9"/>`;
  }
  return defs + `<g filter="url(#soft)">` + sides + `</g>` + fronts;
}

// The vault door: rings, bolts and dial ticks.
function door(cx, cy, r, col = "#f7931a", a = 1) {
  let s = `<g opacity="${a}">`;
  s += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${col}" stroke-opacity=".28" stroke-width="${r * .008}"/>`;
  s += `<circle cx="${cx}" cy="${cy}" r="${r * .93}" fill="none" stroke="${col}" stroke-opacity=".14" stroke-width="${r * .05}"/>`;
  s += `<circle cx="${cx}" cy="${cy}" r="${r * .75}" fill="none" stroke="${col}" stroke-opacity=".2" stroke-width="${r * .004}"/>`;
  s += `<circle cx="${cx}" cy="${cy}" r="${r * .46}" fill="none" stroke="${col}" stroke-opacity=".14" stroke-width="${r * .004}"/>`;
  for (let i = 0; i < 24; i++) s += `<rect x="${cx - r * .028}" y="${cy - r * .985}" width="${r * .056}" height="${r * .085}" rx="${r * .015}" fill="${col}" fill-opacity=".22" transform="rotate(${i * 15} ${cx} ${cy})"/>`;
  for (let i = 0; i < 72; i++) s += `<line x1="${cx}" y1="${cy - r * .75}" x2="${cx}" y2="${cy - r * .75 + (i % 6 ? r * .025 : r * .055)}" stroke="${col}" stroke-opacity=".35" stroke-width="${r * .004}" transform="rotate(${i * 5} ${cx} ${cy})"/>`;
  return s + `</g>`;
}

// Halftone glow on a canvas element.
function dots(cv, gx, gy, R, sp = 9, col = [247, 147, 26], k = 1) {
  const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1;
  cv.width = r.width * d; cv.height = r.height * d;
  const g = cv.getContext("2d"); g.scale(d, d);
  for (let y = sp / 2; y < r.height; y += sp) for (let x = sp / 2; x < r.width; x += sp) {
    const v = Math.max(0, 1 - Math.hypot((x - gx) * .9, (y - gy) * 1.15) / R); if (v < .03) continue;
    const a = v * v;
    g.fillStyle = `rgba(${col[0]},${Math.round(col[1] - 20 + 50 * a)},${Math.round(col[2] + 30 * a)},${(.06 + .5 * a) * k})`;
    g.beginPath(); g.arc(x, y, .5 + sp * .22 * a, 0, 6.283); g.fill();
  }
}

const FILTERS = `<defs><filter id="blur" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="9"/></filter><filter id="glow" x="-20%" y="-50%" width="140%" height="200%"><feGaussianBlur stdDeviation="5"/></filter><filter id="soft"><feGaussianBlur stdDeviation=".35"/></filter></defs>`;
