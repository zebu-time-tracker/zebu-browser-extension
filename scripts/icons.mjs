// Generates the extension icons (PNG) without any image library, both traced
// from the brand mark (Figma "Favicon", node 21:97) in its own 1022 × 1022
// space and supersampled for smooth edges. Run `npm run icons`.
//
//   icons/{16,32,48,128}.png       the app icon (board #328, #495, #622): the
//                                  pale green Z and its back line on the app's
//                                  green, lit from above
//   icons/idle-{16,32,48,128}.png  the toolbar icon while no timer runs
//                                  (board #353): the same mark hollow — a
//                                  stroked square on nothing, the Z in green,
//                                  the back line fainter — so a filled square
//                                  always means "timing"
//
// The back line is a shape cut level with the Z's two bars, never a stroke: a
// stroke's end pokes past them. At 16 and 32 px it would wash out, so those
// sizes have their own drawing: a wider, stronger back line, and bars that sit
// on whole pixels. The hollow icon draws the mark larger, since it has no
// ground to sit on, and its square is an outline rather than a fill.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const ramp = (from, to, v) => Math.min(Math.max((v - from) / (to - from), 0), 1);

const GREEN = hex('#16a34a'); // the app's green: the middle of the ground
const GROUND = [hex('#20b354'), GREEN, hex('#108d3f')]; // top, middle, bottom
const INK = [hex('#e2ffda'), hex('#b9f5ab')]; // the Z, top and bottom
const REAR_INK = hex('#d8fbcf'); // the back line, see-through
const SHADE = hex('#07592a'); // the Z's shadow on the back line

const crcTable = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});
const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
};

// The mark's geometry in its own 1022 × 1022 space, scaled to 0..1 below.
const SIDE = 1022;
const CORNER = 180 / SIDE;
// The app icon draws the mark 1.22× larger about its centre, so it still reads
// at 16 px (board #495).
const GROW = 1.22;
const unit = ([x, y]) => [x / SIDE, y / SIDE];
// The Z and the back line behind it, as closed polygons in the mark's space.
// The back line runs a hair into both bars so no seam shows between them.
const MARK_Z = [
    [300.31, 802], [300.31, 741.33], [606.327, 296.683], [309.889, 296.683], [309.889, 227.232],
    [713.823, 227.232], [713.823, 287.902], [408.267, 732.549], [720.209, 732.549], [720.209, 802],
];
// The same Z with its outer corners eased (board #622), for the sizes that can
// show it. The two inner corners and the bar ends on the back line stay sharp.
const EASE = 14;
const EASED_Z = MARK_Z.flatMap((p, i) => {
    if ([2, 3, 7, 8].includes(i)) return [p];
    const towards = (q) => {
        const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
        return [(q[0] - p[0]) / d, (q[1] - p[1]) / d];
    };
    const a = towards(MARK_Z.at(i - 1));
    const b = towards(MARK_Z[(i + 1) % MARK_Z.length]);
    const half = Math.acos(a[0] * b[0] + a[1] * b[1]) / 2;
    const middle = Math.hypot(a[0] + b[0], a[1] + b[1]);
    const centre = [0, 1].map((k) => p[k] + (((a[k] + b[k]) / middle) * EASE) / Math.sin(half));
    const angle = (d) => Math.atan2(p[1] + (d[1] * EASE) / Math.tan(half) - centre[1], p[0] + (d[0] * EASE) / Math.tan(half) - centre[0]);
    const from = angle(a);
    const turn = Math.atan2(Math.sin(angle(b) - from), Math.cos(angle(b) - from));
    return Array.from({ length: 9 }, (_, k) => {
        const t = from + (turn * k) / 8;
        return [centre[0] + EASE * Math.cos(t), centre[1] + EASE * Math.sin(t)];
    });
});
const MARK_REAR = [[310, 295], [388, 295], [388, 297], [720, 733], [720, 735], [642, 735], [642, 733], [310, 297]];
// ---- the hollow toolbar icon (board #353), from Chrome Icon - Inactive.svg
// The square is stroked, not filled: a rect inset 20 with corner radius 160,
// under a 40-wide line centred on its path. Its Z is the mark's, scaled to run
// from (249, 152) to 869.
const HOLLOW_GROW = (869 - 152) / (802 - 227.232);
const hollow = ([x, y]) => unit([249 + (x - 300.31) * HOLLOW_GROW, 152 + (y - 227.232) * HOLLOW_GROW]);
const HOLLOW = {
    inset: 20 / SIDE,
    corner: 160 / SIDE,
    halfStroke: 40 / SIDE / 2,
    // The back line, at half strength, behind the Z.
    rear: MARK_REAR.map(hollow),
    rearAlpha: 0.5,
    z: EASED_Z.map(hollow),
};

// ---- the drawings for 16 and 32 px, on a 16 × 16 grid (board #622)
const small = ({ bar, diagonal, rear, alpha }) => {
    const [l, r, t, b] = [3.5, 12.5, 2, 14];
    const lip = bar * 0.88;
    const grid = ([x, y]) => [x / 16, y / 16];
    return {
        z: [
            [l, b], [l, b - lip], [r - diagonal, t + bar], [l, t + bar], [l, t],
            [r, t], [r, t + lip], [l + diagonal, b - bar], [r, b - bar], [r, b],
        ].map(grid),
        rear: [[l, t + bar], [l + rear, t + bar], [r, b - bar], [r - rear, b - bar]].map(grid),
        alpha,
    };
};
const SMALL = {
    16: small({ bar: 2, diagonal: 2.4, rear: 2.2, alpha: 0.62 }),
    32: small({ bar: 1.5, diagonal: 2.3, rear: 2, alpha: 0.66 }),
};

function insidePolygon(poly, u, v) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i];
        const [xj, yj] = poly[j];
        if (yi > v !== yj > v && u < ((xj - xi) * (v - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

/**
 * How far (u, v) is from the edge of the hollow icon's rounded square —
 * negative inside, positive outside. The stroke is drawn where that distance
 * is within half a stroke of zero, which is what "centred on the path" means.
 */
function edgeDistance(u, v) {
    const half = 0.5 - HOLLOW.inset - HOLLOW.corner;
    const qx = Math.abs(u - 0.5) - half;
    const qy = Math.abs(v - 0.5) - half;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - HOLLOW.corner;
}

/** The hollow icon: [r, g, b, alpha 0..1] at one sample point, alpha 0 for the empty ground. */
function sampleHollow(u, v, size) {
    const mark = SMALL[size] ?? { z: HOLLOW.z, rear: HOLLOW.rear, alpha: HOLLOW.rearAlpha };
    if (Math.abs(edgeDistance(u, v)) <= HOLLOW.halfStroke) return [...GREEN, 1];
    if (insidePolygon(mark.z, u, v)) return [...GREEN, 1];
    if (insidePolygon(mark.rear, u, v)) return [...GREEN, mark.alpha];
    return [0, 0, 0, 0];
}

const ground = (v) => (v < 0.5 ? mix(GROUND[0], GROUND[1], v * 2) : mix(GROUND[1], GROUND[2], v * 2 - 1));

/** The area under a normal curve left of x, near enough for a soft shadow's edge. */
const soft = (x) => 1 / (1 + Math.exp(-1.7 * x));

/** How much of the Z's shadow falls at (x, y) of the mark's space: a blurred band along the diagonal. */
function shadeAt(x, y) {
    // The diagonal's shadow runs from (628, 356) to (400, 688), 86 across.
    const slope = (400 - 628) / (688 - 356);
    const across = (x - (628 + (y - 356) * slope)) / Math.hypot(1, slope);
    const half = 43 / Math.hypot(1, slope);
    return 0.55 * (soft((across + half) / 13) - soft((across - half) / 13));
}

/** Colour of one sample point (u, v in 0..1), or null outside the rounded square. */
function sample(u, v, size) {
    const r = CORNER;
    const cx = Math.min(Math.max(u, r), 1 - r);
    const cy = Math.min(Math.max(v, r), 1 - r);
    if ((u - cx) ** 2 + (v - cy) ** 2 > r * r) return null;
    const tiny = SMALL[size];
    if (tiny) {
        if (insidePolygon(tiny.z, u, v)) return mix(...INK, ramp(2 / 16, 14 / 16, v));
        if (insidePolygon(tiny.rear, u, v)) return mix(ground(v), REAR_INK, tiny.alpha);
        return ground(v);
    }
    // Back into the mark's own space, where the shading is described.
    const x = 511 + (u * SIDE - 511) / GROW;
    const y = 514.6 + (v * SIDE - 511) / GROW;
    if (insidePolygon(EASED_Z, x, y)) return mix(...INK, ramp(227, 802, y));
    if (insidePolygon(MARK_REAR, x, y)) {
        // Strongest where it meets the bars, fainter as it goes behind the Z.
        const depth = Math.min(ramp(295, 462, y), 1 - ramp(568, 735, y));
        return mix(mix(ground(v), REAR_INK, 0.68 - 0.22 * depth), SHADE, shadeAt(x, y));
    }
    return ground(v);
}

function png(size, sampler = sample) {
    const ss = 4; // supersampling factor
    const raw = Buffer.alloc((size * 4 + 1) * size);
    for (let y = 0; y < size; y++) {
        raw[y * (size * 4 + 1)] = 0; // filter: none
        for (let x = 0; x < size; x++) {
            let alpha = 0, rr = 0, gg = 0, bb = 0;
            for (let sy = 0; sy < ss; sy++) {
                for (let sx = 0; sx < ss; sx++) {
                    const c = sampler((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size, size);
                    if (c === null) continue;
                    // A sampler may carry its own alpha (the hollow icon's
                    // half-strength back line); the filled one is solid.
                    const a = c.length > 3 ? c[3] : 1;
                    if (a === 0) continue;
                    alpha += a; rr += c[0] * a; gg += c[1] * a; bb += c[2] * a;
                }
            }
            const o = y * (size * 4 + 1) + 1 + x * 4;
            if (alpha === 0) continue;
            raw[o] = Math.round(rr / alpha);
            raw[o + 1] = Math.round(gg / alpha);
            raw[o + 2] = Math.round(bb / alpha);
            raw[o + 3] = Math.round((alpha / (ss * ss)) * 255);
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

mkdirSync('icons', { recursive: true });
for (const size of [16, 32, 48, 128]) {
    writeFileSync(`icons/${size}.png`, png(size));
    writeFileSync(`icons/idle-${size}.png`, png(size, sampleHollow));
}
console.log('icons/16.png … icons/128.png and icons/idle-16.png … icons/idle-128.png written');
