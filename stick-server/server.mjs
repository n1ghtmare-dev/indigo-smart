import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { readFile, rename, writeFile } from "node:fs/promises";
// server/auth.ts
const MAX_AGE = 259200;
/** Validates Mini App initData: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app */
function verifyInit(init, token, now = Date.now() / 1e3) {
	if (!token) return null;
	const q = new URLSearchParams(init), got = Buffer.from(q.get("hash") ?? "", "hex");
	q.delete("hash");
	const text = [...q].map(([k, v]) => `${k}=${v}`).sort().join("\n");
	const key = createHmac("sha256", "WebAppData").update(token).digest(), want = createHmac("sha256", key).update(text).digest();
	if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
	if (!(now - Number(q.get("auth_date")) < MAX_AGE)) return null;
	try {
		const u = JSON.parse(q.get("user") ?? "");
		return Number.isSafeInteger(u.id) ? {
			...u,
			start: q.get("start_param") ?? ""
		} : null;
	} catch {
		return null;
	}
}
/** Traffic source from a startapp parameter; duel invitations, personal links and challenges count as friends. */
const sourceOf = (start = "") => /^([dr]_[A-Z0-9]{6}|c_[A-Z0-9]{8})$/.test(start) ? "friend" : /^[a-z0-9-]{1,24}$/.test(start) ? start : "app";
const cleanName = (s) => String(s).replace(/[\p{C}<>&]/gu, "").trim().slice(0, 24) || "???";
// src/core/dmath.ts
/**
* Portable math for the simulation. Browsers are free to round Math.sin, cos, exp and hypot
* differently, which would slowly tear two phones apart in a duel. Plain arithmetic and sqrt are
* exact by the standard, so these versions give identical bits everywhere.
*/
const HALF_PI_HI = 1.5707963267341256;
const HALF_PI_LO = 6077100506506192e-26;
const LN2 = .6931471805599453;
function sinK(r) {
	const z = r * r;
	return r + r * z * (-.16666666666666632 + z * (.00833333333332249 + z * (-.0001984126982985795 + z * (27557313707070068e-22 + z * (-2.5050760253406863e-8 + z * 158969099521155e-24)))));
}
function cosK(r) {
	const z = r * r;
	return 1 - .5 * z + z * z * (.0416666666666666 + z * (-.001388888888887411 + z * (2480158728947673e-20 + z * (-2.7557314351390663e-7 + z * (2.087572321298175e-9 - z * 11359647557788195e-27)))));
}
function quadrant(x, shift) {
	const k = Math.round(x / 1.5707963267948966), r = x - k * HALF_PI_HI - k * HALF_PI_LO, q = ((k + shift) % 4 + 4) % 4;
	return q === 0 ? sinK(r) : q === 1 ? cosK(r) : q === 2 ? -sinK(r) : -cosK(r);
}
const dsin = (x) => quadrant(x, 0);
const dcos = (x) => quadrant(x, 1);
function dexp(x) {
	const k = Math.round(x / LN2), r = x - k * LN2;
	let sum = 1, term = 1;
	for (let i = 1; i < 16; i++) {
		term *= r / i;
		sum += term;
	}
	for (let i = 0; i < k; i++) sum *= 2;
	for (let i = 0; i > k; i--) sum *= .5;
	return sum;
}
const hyp = (x, y) => Math.sqrt(x * x + y * y);
// src/core/math.ts
const TAU = Math.PI * 2;
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (t) => t * t * (3 - 2 * t);
/** mulberry32: tiny, fast, deterministic across devices. */
function rng(seed) {
	let s = seed >>> 0;
	return () => {
		s = s + 0x6d2b79f5 >>> 0;
		let t = s;
		t = Math.imul(t ^ t >>> 15, t | 1);
		t ^= t + Math.imul(t ^ t >>> 7, t | 61);
		return ((t ^ t >>> 14) >>> 0) / 4294967296;
	};
}
const hash2 = (x, y, s = 0) => {
	let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(s | 0, 607000170);
	h = Math.imul(h ^ h >>> 13, 0x4bf19f61);
	return (h ^ h >>> 16) >>> 0;
};
/** Smooth 2D value noise in 0..1. */
function noise2(x, y, s = 0) {
	const ix = Math.floor(x), iy = Math.floor(y);
	const fx = smooth(x - ix), fy = smooth(y - iy);
	const h = (a, b) => hash2(ix + a, iy + b, s) / 4294967296;
	return lerp(lerp(h(0, 0), h(1, 0), fx), lerp(h(0, 1), h(1, 1), fx), fy);
}
/** Goo level by round time in seconds: identical on both phones without any traffic. */
function duelGoo(t) {
	const s = Math.max(0, t), k = Math.min(s, 80);
	return 620 - (75 * k + 1.7 * k * k + (s - k) * 347);
}
/** Whether goo has covered everything a blob ever reached: such a blob is dead, even if its phone is silent. */
const drowned = (metres, t) => duelGoo(t) < -20 - (metres + 1) * 30;
// src/game/shapes.ts
/** Rounds the corners of a clockwise control polygon, resamples it evenly and makes it slightly organic. */
function outline(ctrl, round = 34, jitter = 5, step = 26, seed = 1) {
	const n = ctrl.length / 2;
	const raw = [];
	for (let i = 0; i < n; i++) {
		const p = (i + n - 1) % n, q = (i + 1) % n;
		const x = ctrl[i * 2], y = ctrl[i * 2 + 1];
		const ax = ctrl[p * 2] - x, ay = ctrl[p * 2 + 1] - y, bx = ctrl[q * 2] - x, by = ctrl[q * 2 + 1] - y;
		const la = hyp(ax, ay), lb = hyp(bx, by);
		const r = Math.min(round, la * .46, lb * .46);
		const x0 = x + ax / la * r, y0 = y + ay / la * r, x1 = x + bx / lb * r, y1 = y + by / lb * r;
		for (let k = 0; k <= 5; k++) {
			const t = k / 5, u = 1 - t;
			raw.push(u * u * x0 + 2 * u * t * x + t * t * x1, u * u * y0 + 2 * u * t * y + t * t * y1);
		}
	}
	const m = raw.length / 2;
	let per = 0;
	const len = [];
	for (let i = 0; i < m; i++) {
		const j = (i + 1) % m;
		const l = hyp(raw[j * 2] - raw[i * 2], raw[j * 2 + 1] - raw[i * 2 + 1]);
		len.push(l);
		per += l;
	}
	const count = Math.max(8, Math.round(per / step));
	const out = new Float32Array(count * 2);
	let seg = 0, acc = 0;
	for (let k = 0; k < count; k++) {
		const d = k / count * per;
		while (acc + len[seg] < d && seg < m - 1) acc += len[seg++];
		const t = len[seg] > 0 ? (d - acc) / len[seg] : 0;
		const j = (seg + 1) % m;
		out[k * 2] = raw[seg * 2] + (raw[j * 2] - raw[seg * 2]) * t;
		out[k * 2 + 1] = raw[seg * 2 + 1] + (raw[j * 2 + 1] - raw[seg * 2 + 1]) * t;
	}
	if (jitter > 0) {
		const src = out.slice();
		for (let k = 0; k < count; k++) {
			const a = (k + count - 1) % count, b = (k + 1) % count;
			const tx = src[b * 2] - src[a * 2], ty = src[b * 2 + 1] - src[a * 2 + 1], l = hyp(tx, ty) || 1;
			const o = (noise2(src[k * 2] / 70, src[k * 2 + 1] / 70, seed) - .5) * 2 * jitter;
			out[k * 2] += ty / l * o;
			out[k * 2 + 1] -= tx / l * o;
		}
	}
	return out;
}
const box = (w, h) => [
	-w / 2,
	-h / 2,
	w / 2,
	-h / 2,
	w / 2,
	h / 2,
	-w / 2,
	h / 2
];
/** Slab whose sides slant inwards towards the bottom, like the floating islands on the poster. */
function slab(w, h, seed) {
	const a = noise2(seed * 1.37, 3.1) - .5, b = noise2(seed * 2.11, 9.7) - .5;
	const c = clamp(h * .35, 6, 70), t = Math.min(14, h * .12);
	return [
		-w / 2,
		-h / 2 + a * t,
		w / 2,
		-h / 2 + b * t,
		w / 2 - c * (.35 + b * .6),
		h / 2 - b * t,
		-w / 2 + c * (.35 + a * .6),
		h / 2 + a * t
	];
}
function ngon(r, n = 24, sq = 1) {
	const p = [];
	for (let i = 0; i < n; i++) p.push(dcos(i / n * TAU) * r, dsin(i / n * TAU) * r * sq);
	return p;
}
// src/game/sim.ts
/**
* Deterministic game simulation. No DOM, no rendering: the browser, the level
* solver and the tests all run exactly this code at a fixed 120 Hz step.
*/
const STEP = 1 / 120;
const TERMINAL = 1750;
const PLAYER_KEYS = [
	"x",
	"y",
	"vx",
	"vy",
	"lx",
	"ly",
	"nx",
	"ny",
	"slide",
	"charge",
	"lock",
	"launches",
	"pcd",
	"stuckT",
	"airT"
];
/** Result registers of `closest`; reused to avoid allocations in the hot loop. */
const hit = {
	nx: 0,
	ny: 0,
	cx: 0,
	cy: 0,
	e: 0
};
/** Signed distance from a world point to the body outline; fills `hit` with world normal/contact. */
function closest(b, wx, wy) {
	const dx = wx - b.x, dy = wy - b.y;
	const px = dx * b.ca + dy * b.sa, py = -dx * b.sa + dy * b.ca;
	const p = b.pts, n = b.n;
	let best = 1e18, bx = 0, by = 0, be = 0, inside = false;
	let ax = p[n * 2 - 2], ay = p[n * 2 - 1];
	for (let i = 0; i < n; i++) {
		const cx = p[i * 2], cy = p[i * 2 + 1];
		const ex = cx - ax, ey = cy - ay;
		let t = ((px - ax) * ex + (py - ay) * ey) / (ex * ex + ey * ey);
		t = t < 0 ? 0 : t > 1 ? 1 : t;
		const qx = ax + ex * t, qy = ay + ey * t;
		const d = (px - qx) * (px - qx) + (py - qy) * (py - qy);
		if (d < best) {
			best = d;
			bx = qx;
			by = qy;
			be = i === 0 ? n - 1 : i - 1;
		}
		if (cy > py !== ay > py && px < (ax - cx) * (py - cy) / (ay - cy) + cx) inside = !inside;
		ax = cx;
		ay = cy;
	}
	const d = Math.sqrt(best) || 1e-6;
	let nx = (px - bx) / d, ny = (py - by) / d;
	if (inside) {
		nx = -nx;
		ny = -ny;
	}
	hit.nx = nx * b.ca - ny * b.sa;
	hit.ny = nx * b.sa + ny * b.ca;
	hit.cx = b.x + bx * b.ca - by * b.sa;
	hit.cy = b.y + bx * b.sa + by * b.ca;
	hit.e = be;
	return inside ? -d : d;
}
/** Cheap rejection: is the point within `m` of the local bounds? */
function near(b, wx, wy, m) {
	const dx = wx - b.x, dy = wy - b.y;
	if (dx * dx + dy * dy > (b.br + m) * (b.br + m)) return false;
	const px = dx * b.ca + dy * b.sa, py = -dx * b.sa + dy * b.ca;
	return px > b.x0 - m && px < b.x1 + m && py > b.y0 - m && py < b.y1 + m;
}
function makeBody(pts, x, y, a = 0, o = {}) {
	const n = pts.length / 2;
	let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, br = 0;
	for (let i = 0; i < n; i++) {
		const px = pts[i * 2], py = pts[i * 2 + 1];
		x0 = Math.min(x0, px);
		x1 = Math.max(x1, px);
		y0 = Math.min(y0, py);
		y1 = Math.max(y1, py);
		br = Math.max(br, hyp(px, py));
	}
	const mats = new Uint8Array(n).fill(o.mat ?? 0);
	for (const [side, f, t, m] of o.patch ?? []) for (let i = 0; i < n; i++) {
		const j = (i + 1) % n;
		const ex = pts[j * 2] - pts[i * 2], ey = pts[j * 2 + 1] - pts[i * 2 + 1], l = hyp(ex, ey);
		const nx = ey / l, ny = -ex / l;
		if ((side === "t" ? -ny : side === "b" ? ny : side === "l" ? -nx : nx) < .72) continue;
		const mx = (pts[i * 2] + pts[j * 2]) / 2, my = (pts[i * 2 + 1] + pts[j * 2 + 1]) / 2;
		const u = side === "t" || side === "b" ? (mx - x0) / (x1 - x0) : (my - y0) / (y1 - y0);
		if (u >= f && u <= t) mats[i] = m;
	}
	return {
		kind: o.kind ?? "solid",
		pts,
		mats,
		n,
		x0,
		y0,
		x1,
		y1,
		br,
		crumble: !!o.crumble,
		biome: o.biome ?? 0,
		seed: o.seed ?? 1,
		move: o.move ? {
			dx: 0,
			dy: 0,
			ph: 0,
			...o.move
		} : void 0,
		spin: o.spin ?? 0,
		swing: o.swing ?? 0,
		swingT: o.swingT ?? 4,
		hx: x,
		hy: y,
		ha: a,
		x,
		y,
		a,
		ca: dcos(a),
		sa: dsin(a),
		px: x,
		py: y,
		pa: a,
		vx: 0,
		vy: 0,
		w: 0,
		off: false,
		tm: 0,
		st: 0
	};
}
const laserOn = (l, t) => ((t / l.T + l.ph) % 1 + 1) % 1 < l.on;
var Sim = class {
	t = 0;
	bodies = [];
	hazards = [];
	lasers = [];
	picks = [];
	cannons = [];
	portals = [];
	wells = [];
	winds = [];
	goal = null;
	gravity = 1500;
	/** Mid-air launches granted on every take-off (open world and climb). */
	air = 0;
	killY = 1e9;
	dead = false;
	won = false;
	gems = 0;
	events = [];
	silent = false;
	/** Climb powers: hits to survive, seconds of being untouchable, seconds of rocket flight. */
	shield = 0;
	guard = 0;
	boost = 0;
	/** Nothing kills any more: the round is decided. */
	immune = false;
	/** Everyone a returning platform must not trap; defaults to the only player. */
	occupants = [this];
	sin = dsin;
	cos = dcos;
	x = 0;
	y = 0;
	vx = 0;
	vy = 0;
	ox = 0;
	oy = 0;
	at = null;
	/** Just came back to life here. */
	grip = false;
	cannon = null;
	lastBody = null;
	lx = 0;
	ly = 0;
	/** World contact normal while attached. */
	nx = 0;
	ny = -1;
	slide = 0;
	charge = 0;
	lock = 0;
	launches = 0;
	pcd = 0;
	stuckT = 0;
	airT = 0;
	spawn(x, y) {
		this.x = this.ox = x;
		this.y = this.oy = y;
		this.vx = this.vy = this.slide = this.charge = this.lock = this.pcd = this.stuckT = this.airT = 0;
		this.at = this.cannon = this.lastBody = null;
		this.dead = this.won = this.grip = false;
	}
	/** Puts a resting blob on the surface of a block without any landing; even ice does not let it slip before the first jump. */
	hold(b, nx, ny) {
		const dx = this.x - b.x, dy = this.y - b.y;
		this.at = b;
		this.nx = nx;
		this.ny = ny;
		this.grip = true;
		this.lx = dx * b.ca + dy * b.sa;
		this.ly = -dx * b.sa + dy * b.ca;
	}
	emit(type, x, y, nx = 0, ny = 0, v = 0, body, id) {
		if (!this.silent) this.events.push({
			type,
			x,
			y,
			nx,
			ny,
			v,
			body,
			id
		});
	}
	gravityAt(x, y, out) {
		out.x = 0;
		out.y = this.gravity;
		for (const w of this.wells) {
			const dx = w.x - x, dy = w.y - y, d = hyp(dx, dy);
			if (d < w.r) {
				out.x = dx / d * w.g;
				out.y = dy / d * w.g;
				break;
			}
		}
		for (const w of this.winds) if (Math.abs(x - w.x) < w.w / 2 && Math.abs(y - w.y) < w.h / 2) {
			out.x += w.fx;
			out.y += w.fy;
		}
	}
	g = {
		x: 0,
		y: 0
	};
	canLaunch() {
		return !this.dead && !this.won && (!!this.at || !!this.cannon || this.charge > 0);
	}
	/** Launch along a unit vector; power 0..1. */
	launch(dx, dy, power) {
		if (!this.canLaunch()) return false;
		const v = 300 + 880 * clamp(power, 0, 1);
		if (this.cannon) {
			const c = this.cannon;
			dx = dcos(c.a);
			dy = dsin(c.a);
			this.vx = dx * 1480;
			this.vy = dy * 1480;
			this.x = c.x + dx * 74;
			this.y = c.y + dy * 74;
			c.cd = .5;
			this.cannon = null;
			this.emit("fire", this.x, this.y, dx, dy, 1480);
		} else if (this.at) {
			const b = this.at;
			const dn = dx * this.nx + dy * this.ny;
			if (dn < .16) {
				dx += this.nx * (.16 - dn);
				dy += this.ny * (.16 - dn);
				const l = hyp(dx, dy) || 1;
				dx /= l;
				dy /= l;
			}
			const rx = this.x - b.x, ry = this.y - b.y;
			const f = b.kind === "rocket" ? .6 : .5;
			this.vx = dx * v + (b.vx - b.w * ry) * f;
			this.vy = dy * v + (b.vy + b.w * rx) * f;
			if (b.kind === "barrel") {
				b.vx -= dx * v * .32;
				b.vy -= dy * v * .32;
				b.w -= (rx * dy - ry * dx) * v * 6e-5;
			}
			this.at = null;
			this.lastBody = b;
			this.lock = .12;
			this.emit("launch", this.x, this.y, dx, dy, v, b);
		} else {
			this.charge--;
			this.vx = dx * v;
			this.vy = dy * v;
			this.launches++;
			this.emit("air", this.x, this.y, dx, dy, v);
			return true;
		}
		this.launches++;
		this.charge = this.air;
		this.stuckT = this.airT = 0;
		return true;
	}
	/** Moving platforms are pure functions of time, which makes rewinding them trivial. */
	pose(b) {
		if (b.move) {
			const m = b.move, ph = (this.t / m.T + m.ph) * TAU, k = .5 - .5 * dcos(ph), dk = Math.PI / m.T * dsin(ph);
			b.x = b.hx + m.dx * k;
			b.y = b.hy + m.dy * k;
			b.vx = m.dx * dk;
			b.vy = m.dy * dk;
		}
		if (b.spin) {
			b.a = b.ha + b.spin * this.t;
			b.w = b.spin;
		}
		if (b.swing) {
			const f = TAU / b.swingT;
			b.a = b.ha + b.swing * dsin(f * this.t);
			b.w = b.swing * f * dcos(f * this.t);
		}
	}
	/** Puts every platform where it belongs at the current time, after a rewind. */
	settle() {
		for (const b of this.bodies) if (b.move || b.spin || b.swing) {
			this.pose(b);
			b.ca = dcos(b.a);
			b.sa = dsin(b.a);
		}
		for (const c of this.cannons) c.a = c.a0 + c.sweep * dsin(this.t / c.T * TAU);
	}
	moveBody(b, dt) {
		b.px = b.x;
		b.py = b.y;
		b.pa = b.a;
		if (b.crumble && b.tm > 0) {
			b.tm -= dt;
			if (b.tm <= 0) {
				if (!b.off) {
					b.off = true;
					b.tm = 2.6;
					this.emit("crumble", b.x, b.y, 0, 0, 0, b);
				} else if (this.occupants.some((p) => near(b, p.x, p.y, 30))) b.tm = .2;
				else {
					b.off = false;
					b.tm = 0;
				}
			}
		}
		if (b.kind === "barrel") {
			const k = dexp(-.9 * dt);
			b.vx = b.vx * k + (b.hx - b.x) * .9 * dt;
			b.vy = b.vy * k + (b.hy - b.y) * .9 * dt;
			b.w = b.w * k + (b.ha - b.a) * 1.6 * dt;
			b.x += b.vx * dt;
			b.y += b.vy * dt;
			b.a += b.w * dt;
		} else if (b.kind === "rocket") {
			if (b.st === 1) {
				b.tm += dt;
				if (b.tm > .28) {
					const s = Math.min(720, hyp(b.vx, b.vy) + 1500 * dt);
					b.vx = dcos(b.ha) * s;
					b.vy = dsin(b.ha) * s;
					b.x += b.vx * dt;
					b.y += b.vy * dt;
					let crash = b.tm > 2.8;
					for (const o of this.bodies) if (o !== b && !o.off && near(o, b.x, b.y, 50) && closest(o, b.x, b.y) < 44) {
						crash = true;
						break;
					}
					if (crash) {
						this.emit("boom", b.x, b.y, 0, 0, 0, b);
						b.off = true;
						b.st = 2;
						b.tm = 1.4;
						b.vx = b.vy = 0;
					}
				}
			} else if (b.st === 2) {
				b.tm -= dt;
				if (b.tm <= 0) {
					b.off = false;
					b.st = 0;
					b.tm = 0;
					b.x = b.px = b.hx;
					b.y = b.py = b.hy;
				}
			}
		} else this.pose(b);
		if (b.a !== b.pa) {
			b.ca = dcos(b.a);
			b.sa = dsin(b.a);
		}
	}
	die(nx = 0, ny = -1) {
		if (this.dead || this.won || this.immune || this.guard > 0 || this.boost > 0) return;
		if (this.shield > 0) {
			this.shield--;
			this.guard = 1.2;
			this.at = this.cannon = this.lastBody = null;
			this.charge = this.air + 1;
			this.airT = 0;
			this.vx = nx * 520;
			this.vy = Math.min(ny * 520, 0) - 520;
			this.emit("saved", this.x, this.y, nx, ny);
			return;
		}
		this.dead = true;
		this.at = this.cannon = null;
		this.emit("die", this.x, this.y, nx, ny, hyp(this.vx, this.vy));
	}
	attach(b, v) {
		const dx = this.x - b.x, dy = this.y - b.y;
		this.lx = dx * b.ca + dy * b.sa;
		this.ly = -dx * b.sa + dy * b.ca;
		this.slide = -this.vx * this.ny + this.vy * this.nx;
		this.at = b;
		this.grip = false;
		this.stuckT = 0;
		this.airT = 0;
		this.charge = 0;
		if (b.kind === "barrel") {
			b.vx += this.vx * .42;
			b.vy += this.vy * .42;
			b.w += clamp((dx * this.vy - dy * this.vx) * 4e-5, -2.4, 2.4);
		}
		if (b.kind === "rocket" && b.st === 0) {
			b.st = 1;
			b.tm = 0;
			this.emit("ignite", b.x, b.y, 0, 0, 0, b);
		}
		if (b.crumble && b.tm <= 0) {
			b.tm = .95;
			this.emit("crack", b.x, b.y, 0, 0, 0, b);
		}
		this.emit("stick", hit.cx, hit.cy, this.nx, this.ny, v, b);
		this.vx = this.vy = 0;
	}
	/** Handles touching a body; returns true when the flight was interrupted. */
	touch(b, d) {
		const nx = hit.nx, ny = hit.ny, mat = b.mats[hit.e];
		if (mat === 3) {
			if (d < 34) this.die(nx, ny);
			if (this.guard > 0 && d < 34) {
				const vn = this.vx * nx + this.vy * ny;
				this.x = hit.cx + nx * 34;
				this.y = hit.cy + ny * 34;
				if (vn < 300) {
					this.vx += nx * (300 - vn);
					this.vy += ny * (300 - vn);
				}
			}
			return this.dead;
		}
		if (d >= 26) return false;
		this.x = hit.cx + nx * 26;
		this.y = hit.cy + ny * 26;
		const rx = this.x - b.x, ry = this.y - b.y;
		const bvx = b.vx - b.w * ry, bvy = b.vy + b.w * rx;
		const vn = (this.vx - bvx) * nx + (this.vy - bvy) * ny;
		if (mat === 2) {
			let ux = nx, uy = ny, s = clamp(-vn * 1.02, 760, 1250);
			if (b.kind === "mushroom") {
				ux = b.sa;
				uy = -b.ca;
				s = 1240;
				if (nx * ux + ny * uy < .15) {
					ux = nx;
					uy = ny;
					s = 520;
				}
			}
			const tx = -uy, ty = ux, vt = (this.vx * tx + this.vy * ty) * (b.kind === "mushroom" ? .45 : .92);
			this.vx = ux * s + tx * vt;
			this.vy = uy * s + ty * vt;
			this.charge = Math.max(this.charge, this.air);
			this.emit("bounce", hit.cx, hit.cy, ux, uy, s, b);
			return false;
		}
		this.nx = nx;
		this.ny = ny;
		this.attach(b, Math.max(0, -vn));
		return true;
	}
	step(dt = STEP) {
		this.stepWorld(dt);
		this.stepPlayer(dt);
	}
	/** Platforms, hazards and everything else both players share. */
	stepWorld(dt) {
		this.t += dt;
		for (const b of this.bodies) this.moveBody(b, dt);
		for (const h of this.hazards) if (h.body) this.crawl(h);
		else {
			const m = h.move;
			if (m) {
				const k = .5 - .5 * dcos((this.t / m.T + m.ph) * TAU);
				h.x = h.hx + m.dx * k;
				h.y = h.hy + m.dy * k;
			}
			h.a += dt * 7;
		}
		for (const c of this.cannons) {
			c.a = c.a0 + c.sweep * dsin(this.t / c.T * TAU);
			if (c.cd > 0) c.cd -= dt;
		}
		for (const p of this.picks) if (p.off && p.kind === "orb" && (p.tm -= dt) <= 0) p.off = false;
	}
	stepPlayer(dt) {
		this.ox = this.x;
		this.oy = this.y;
		if (this.dead || this.won) return;
		if (this.lock > 0) this.lock -= dt;
		if (this.pcd > 0) this.pcd -= dt;
		if (this.guard > 0) this.guard -= dt;
		if (this.boost > 0) {
			this.boost -= dt;
			this.at = this.cannon = this.lastBody = null;
			this.charge = 0;
			this.airT = 0;
			this.vx = -this.x * 1.4;
			this.vy = -1500;
			this.x += this.vx * dt;
			this.y += this.vy * dt;
			if (this.boost <= 0) {
				this.vx = 0;
				this.vy = -640;
				this.guard = .9;
				this.charge = this.air + 1;
			}
			this.interact();
			return;
		}
		if (this.cannon) {
			this.x = this.cannon.x;
			this.y = this.cannon.y;
			this.stuckT += dt;
		} else if (this.at) this.ride(dt);
		else this.fly(dt);
		if (this.dead) return;
		this.interact();
	}
	ride(dt) {
		const b = this.at;
		this.stuckT += dt;
		if (b.off) {
			this.at = null;
			this.charge = this.air;
			if (b.kind === "rocket") {
				this.lastBody = null;
				this.vx = -dcos(b.ha) * 260;
				this.vy = -dsin(b.ha) * 260 - 460;
			} else {
				this.vx = b.vx;
				this.vy = b.vy;
			}
			return;
		}
		this.x = b.x + this.lx * b.ca - this.ly * b.sa;
		this.y = b.y + this.lx * b.sa + this.ly * b.ca;
		closest(b, this.x, this.y);
		this.nx = hit.nx;
		this.ny = hit.ny;
		if (b.mats[hit.e] === 3) {
			this.die(this.nx, this.ny);
			return;
		}
		if (b.mats[hit.e] === 1 && !this.grip) {
			this.gravityAt(this.x, this.y, this.g);
			const tx = -this.ny, ty = this.nx, gl = hyp(this.g.x, this.g.y) || 1;
			this.slide = clamp((this.slide + (this.g.x * tx + this.g.y * ty) * .8 * dt) * dexp(-.9 * dt), -620, 620);
			if ((this.nx * this.g.x + this.ny * this.g.y) / gl > .3) {
				this.detach(b, tx * this.slide, ty * this.slide);
				return;
			}
			this.x += tx * this.slide * dt;
			this.y += ty * this.slide * dt;
			closest(b, this.x, this.y);
			this.nx = hit.nx;
			this.ny = hit.ny;
			this.x = hit.cx + this.nx * 26;
			this.y = hit.cy + this.ny * 26;
			const dx = this.x - b.x, dy = this.y - b.y;
			this.lx = dx * b.ca + dy * b.sa;
			this.ly = -dx * b.sa + dy * b.ca;
		} else this.slide = 0;
		if (this.lock <= 0) for (const o of this.bodies) {
			if (o === b || o.off || !near(o, this.x, this.y, 26)) continue;
			const d = closest(o, this.x, this.y);
			if (d < 10.4 || d < 26 && o.mats[hit.e] === 3) {
				this.lock = .3;
				this.at = null;
				this.vx = this.vy = 0;
				this.touch(o, d);
				return;
			}
		}
	}
	detach(b, vx, vy) {
		this.at = null;
		this.lastBody = b;
		this.lock = .1;
		this.vx = vx + b.vx;
		this.vy = vy + b.vy;
		this.charge = this.air;
	}
	fly(dt) {
		this.airT += dt;
		this.gravityAt(this.x, this.y, this.g);
		this.vx += this.g.x * dt;
		this.vy += this.g.y * dt;
		const s = hyp(this.vx, this.vy);
		if (s > TERMINAL) {
			this.vx *= TERMINAL / s;
			this.vy *= TERMINAL / s;
		}
		this.x += this.vx * dt;
		this.y += this.vy * dt;
		for (const b of this.bodies) {
			if (b.off || b === this.lastBody && this.lock > 0 || !near(b, this.x, this.y, 34)) continue;
			const d = closest(b, this.x, this.y);
			if (d < 34 && this.touch(b, d)) return;
		}
		if (this.y > this.killY) this.die(0, -1);
	}
	crawl(h) {
		const b = h.body, n = b.n;
		const u = ((this.t * h.speed / 26 / n + h.ph) % 1 + 1) % 1 * n;
		const i = Math.floor(u) % n, j = (i + 1) % n, f = u - Math.floor(u);
		const x = b.pts[i * 2] + (b.pts[j * 2] - b.pts[i * 2]) * f, y = b.pts[i * 2 + 1] + (b.pts[j * 2 + 1] - b.pts[i * 2 + 1]) * f;
		const p = (i + n - 1) % n, q = (j + 1) % n;
		const tx = b.pts[q * 2] - b.pts[p * 2], ty = b.pts[q * 2 + 1] - b.pts[p * 2 + 1], l = hyp(tx, ty);
		const ex = x + ty / l * 18, ey = y - tx / l * 18;
		h.x = b.x + ex * b.ca - ey * b.sa;
		h.y = b.y + ex * b.sa + ey * b.ca;
		h.a = Math.atan2(ty, tx) + b.a;
	}
	interact() {
		const x = this.x, y = this.y;
		for (const h of this.hazards) {
			if (h.body?.off) continue;
			const d = h.r + 18.72, dx = x - h.x, dy = y - h.y;
			if (dx * dx + dy * dy < d * d) {
				const l = hyp(dx, dy) || 1;
				this.die(dx / l, dy / l);
				return;
			}
		}
		for (const l of this.lasers) {
			if (!laserOn(l, this.t)) continue;
			const ex = l.x2 - l.x1, ey = l.y2 - l.y1, k = clamp(((x - l.x1) * ex + (y - l.y1) * ey) / (ex * ex + ey * ey), 0, 1);
			if (hyp(x - l.x1 - ex * k, y - l.y1 - ey * k) < 23.2) {
				this.die(0, -1);
				return;
			}
		}
		for (const p of this.picks) {
			if (p.off) continue;
			const d = p.r + 26, dx = x - p.x, dy = y - p.y;
			if (dx * dx + dy * dy > d * d) continue;
			if (p.kind === "orb") {
				if (this.at || this.cannon || this.charge > this.air) continue;
				this.charge = this.air + 1;
				p.off = true;
				p.tm = 2.6;
			} else {
				p.off = true;
				if (p.kind === "gem") this.gems++;
			}
			if (p.kind === "power") {
				for (const q of this.picks) if (q.kind === "power" && q.y === p.y) q.off = true;
			}
			this.emit(p.kind, p.x, p.y, 0, 0, 0, void 0, p.kind === "power" ? p.power : p.id);
		}
		if (!this.at && !this.cannon && this.boost <= 0) {
			for (const c of this.cannons) if (c.cd <= 0 && hyp(x - c.x, y - c.y) < 66) {
				this.cannon = c;
				this.vx = this.vy = 0;
				this.stuckT = 0;
				this.charge = 0;
				this.emit("cannon", c.x, c.y);
				break;
			}
			if (this.pcd <= 0) {
				for (const p of this.portals) if (hyp(x - p.x, y - p.y) < 54.4) {
					const q = this.portals[p.to];
					this.emit("portal", p.x, p.y, q.x, q.y);
					this.x = this.ox = q.x;
					this.y = this.oy = q.y;
					this.pcd = .6;
					break;
				}
			}
		}
		if (this.goal && hyp(x - this.goal.x, y - this.goal.y) < 69) {
			this.won = true;
			this.at = this.cannon = null;
			this.emit("win", this.goal.x, this.goal.y);
		}
	}
	save() {
		const b = [];
		for (const o of this.bodies) if (o.kind === "barrel" || o.kind === "rocket" || o.crumble) b.push(o.x, o.y, o.a, o.vx, o.vy, o.w, +o.off, o.tm, o.st);
		const k = [];
		for (const p of this.picks) k.push(+p.off, p.tm);
		return {
			t: this.t,
			p: PLAYER_KEYS.map((q) => this[q]),
			at: this.at ? this.bodies.indexOf(this.at) : -1,
			cn: this.cannon ? this.cannons.indexOf(this.cannon) : -1,
			lb: this.lastBody ? this.bodies.indexOf(this.lastBody) : -1,
			b,
			k,
			c: this.cannons.map((c) => c.cd)
		};
	}
	load(s) {
		this.t = s.t;
		this.dead = this.won = false;
		PLAYER_KEYS.forEach((q, i) => {
			this[q] = s.p[i];
		});
		this.at = this.bodies[s.at] ?? null;
		this.cannon = this.cannons[s.cn] ?? null;
		this.lastBody = this.bodies[s.lb] ?? null;
		let i = 0;
		for (const o of this.bodies) if (o.kind === "barrel" || o.kind === "rocket" || o.crumble) {
			o.x = s.b[i++];
			o.y = s.b[i++];
			o.a = s.b[i++];
			o.vx = s.b[i++];
			o.vy = s.b[i++];
			o.w = s.b[i++];
			o.off = !!s.b[i++];
			o.tm = s.b[i++];
			o.st = s.b[i++];
			o.ca = dcos(o.a);
			o.sa = dsin(o.a);
		}
		this.picks.forEach((p, j) => {
			p.off = !!s.k[j * 2];
			p.tm = s.k[j * 2 + 1];
		});
		this.cannons.forEach((c, j) => {
			c.cd = s.c[j];
		});
	}
	/** Dotted-line preview for a launch from the current position. */
	preview(dx, dy, power, out) {
		const v = 300 + 880 * clamp(power, 0, 1);
		if (this.at) {
			const dn = dx * this.nx + dy * this.ny;
			if (dn < .16) {
				dx += this.nx * (.16 - dn);
				dy += this.ny * (.16 - dn);
				const l = hyp(dx, dy) || 1;
				dx /= l;
				dy /= l;
			}
		}
		let x = this.x, y = this.y, vx = dx * v, vy = dy * v;
		const n = out.length / 2, h = 1 / 60, g = {
			x: 0,
			y: 0
		};
		for (let i = 0; i < n; i++) {
			for (let k = 0; k < 2; k++) {
				this.gravityAt(x, y, g);
				vx += g.x * h;
				vy += g.y * h;
				x += vx * h;
				y += vy * h;
			}
			out[i * 2] = x;
			out[i * 2 + 1] = y;
			for (const b of this.bodies) if (!b.off && !(b === this.at && i < 2) && near(b, x, y, 26) && closest(b, x, y) < 26) return i + 1;
		}
		return n;
	}
};
// src/game/builder.ts
/** Tiny DSL used by the hand-made levels and by the procedural worlds. */
const rad = (deg = 0) => deg * Math.PI / 180;
var Builder = class {
	sim;
	labels = [];
	hints = [];
	biome;
	/** The resting place, if this piece of the climb has one. */
	rest = null;
	seed;
	constructor(biome, seed, sim = new Sim()) {
		this.biome = biome;
		this.seed = seed;
		this.sim = sim;
	}
	add(b) {
		this.sim.bodies.push(b);
		return b;
	}
	next() {
		return ++this.seed;
	}
	start(x, y) {
		this.sim.spawn(x, y);
	}
	goal(x, y) {
		this.sim.goal = {
			x,
			y
		};
	}
	label(x, y, ru, en, size = 64, rot = -.05) {
		this.labels.push({
			x,
			y,
			ru,
			en,
			size,
			rot
		});
	}
	hint(x, y, deg) {
		this.hints.push({
			x,
			y,
			a: rad(deg)
		});
	}
	isle(x, y, w, h, o = {}) {
		const s = this.next();
		const pts = outline(slab(w, h, s), o.round ?? Math.min(38, h * .4, w * .4), Math.min(6, h * .05), 26, s);
		return this.add(makeBody(pts, x, y, rad(o.rot), {
			biome: this.biome,
			seed: s,
			...o
		}));
	}
	/** Straight-sided block: walls, ceilings, beams. */
	wall(x, y, w, h, o = {}) {
		const s = this.next();
		const pts = outline(box(w, h), o.round ?? Math.min(34, w * .4, h * .4), Math.min(6, w * .05), 26, s);
		return this.add(makeBody(pts, x, y, rad(o.rot), {
			biome: this.biome,
			seed: s,
			...o
		}));
	}
	ball(x, y, r, o = {}) {
		const s = this.next();
		return this.add(makeBody(outline(ngon(r, 28), 20, Math.min(5, r * .04), 24, s), x, y, 0, {
			biome: this.biome,
			seed: s,
			...o
		}));
	}
	/** Rotating cog with chunky teeth. */
	gear(x, y, r, teeth, spin, o = {}) {
		const p = [];
		for (let i = 0; i < teeth; i++) for (const [f, k] of [
			[-.3, .76],
			[-.18, 1],
			[.18, 1],
			[.3, .76]
		]) {
			const a = (i + f) / teeth * Math.PI * 2;
			p.push(dcos(a) * r * k, dsin(a) * r * k);
		}
		const s = this.next();
		return this.add(makeBody(outline(p, 14, 0, 22, s), x, y, 0, {
			biome: this.biome,
			seed: s,
			spin,
			...o
		}));
	}
	crumble(x, y, w = 190, h = 62, o = {}) {
		return this.isle(x, y, w, h, {
			crumble: true,
			round: 24,
			...o
		});
	}
	barrel(x, y, deg = 0) {
		return this.add(makeBody(outline(box(150, 76), 16, 0, 18), x, y, rad(deg), {
			kind: "barrel",
			biome: this.biome,
			seed: this.next()
		}));
	}
	rocket(x, y, deg = 0) {
		return this.add(makeBody(outline(box(158, 74), 24, 0, 18), x, y, rad(deg), {
			kind: "rocket",
			biome: this.biome,
			seed: this.next()
		}));
	}
	/** Bouncy mushroom; (x, y) is the foot, deg = tilt from vertical. */
	mush(x, y, deg = 0) {
		return this.add(makeBody(outline([
			-84,
			-34,
			-58,
			-70,
			0,
			-86,
			58,
			-70,
			84,
			-34,
			60,
			-22,
			-60,
			-22
		], 14, 0, 20), x, y, rad(deg), {
			kind: "mushroom",
			mat: 2,
			biome: this.biome,
			seed: this.next()
		}));
	}
	saw(x, y, r = 48, move) {
		this.sim.hazards.push({
			kind: "saw",
			x,
			y,
			hx: x,
			hy: y,
			r,
			move: move && {
				dx: 0,
				dy: 0,
				ph: 0,
				...move
			},
			speed: 0,
			ph: 0,
			a: 0
		});
	}
	crawler(body, speed = 80, ph = 0) {
		this.sim.hazards.push({
			kind: "crawler",
			x: body.x,
			y: body.y,
			hx: 0,
			hy: 0,
			r: 20,
			body,
			speed,
			ph,
			a: 0
		});
	}
	laser(x1, y1, x2, y2, T = 2.4, on = .5, ph = 0) {
		this.sim.lasers.push({
			x1,
			y1,
			x2,
			y2,
			T,
			on,
			ph
		});
	}
	pick(kind, r, xy) {
		for (let i = 0; i < xy.length; i += 2) this.sim.picks.push({
			kind,
			x: xy[i],
			y: xy[i + 1],
			r,
			off: false,
			tm: 0,
			id: this.sim.picks.length
		});
	}
	gem(...xy) {
		this.pick("gem", 22, xy);
	}
	orb(...xy) {
		this.pick("orb", 34, xy);
	}
	/** One of two powers above a resting place; taking one bursts the other. */
	power(x, y, power) {
		this.pick("power", 42, [x, y]);
		this.sim.picks[this.sim.picks.length - 1].power = power;
	}
	crystal(x, y) {
		this.pick("crystal", 44, [x, y]);
	}
	cannon(x, y, deg, sweep = 0, T = 3) {
		this.sim.cannons.push({
			x,
			y,
			a0: rad(deg),
			a: rad(deg),
			sweep: rad(sweep),
			T,
			cd: 0
		});
	}
	portal(x1, y1, x2, y2) {
		const i = this.sim.portals.length;
		this.sim.portals.push({
			x: x1,
			y: y1,
			to: i + 1
		}, {
			x: x2,
			y: y2,
			to: i
		});
	}
	planet(x, y, r, field = r * 2.5, g = 1250, o = {}) {
		this.sim.wells.push({
			x,
			y,
			r: field,
			g
		});
		return this.ball(x, y, r, o);
	}
	wind(x, y, w, h, fx, fy) {
		this.sim.winds.push({
			x,
			y,
			w,
			h,
			fx,
			fy
		});
	}
};
// src/game/plot.ts
/** Lays out a stretch of a tower so that nothing ever runs into anything: every thing claims the whole area it can reach while moving. */
const CLIMB_CHUNK = 1500;
/** Room for the blob to pass between any two things. */
const GAP$1 = 64;
const hits = (a, b, m) => a[0] < b[2] + m && a[2] > b[0] - m && a[1] < b[3] + m && a[3] > b[1] - m;
const swept = (q, m) => {
	const dx = m?.dx ?? 0, dy = m?.dy ?? 0;
	return [
		q[0] + Math.min(0, dx),
		q[1] + Math.min(0, dy),
		q[2] + Math.max(0, dx),
		q[3] + Math.max(0, dy)
	];
};
function reach(b) {
	const loose = b.kind === "barrel" ? 30 : 0;
	if (b.spin || b.swing || loose) {
		const r = b.br + loose;
		return swept([
			b.x - r,
			b.y - r,
			b.x + r,
			b.y + r
		], b.move);
	}
	const q = [
		1e9,
		1e9,
		-1e9,
		-1e9
	];
	for (let i = 0; i < b.n; i++) {
		const x = b.x + b.pts[i * 2] * b.ca - b.pts[i * 2 + 1] * b.sa, y = b.y + b.pts[i * 2] * b.sa + b.pts[i * 2 + 1] * b.ca;
		q[0] = Math.min(q[0], x);
		q[1] = Math.min(q[1], y);
		q[2] = Math.max(q[2], x);
		q[3] = Math.max(q[3], y);
	}
	return swept(q, b.move);
}
var Plot = class {
	b;
	r;
	/** Upper and lower edge of this stretch; y grows downwards. */
	top;
	low;
	/** Where the next step goes. */
	y;
	side;
	taken = [];
	blades = [];
	/** Hazards and drops are placed last, when all the blocks are known. */
	later = [];
	constructor(i, biome, seed) {
		this.r = rng(seed);
		this.b = new Builder(biome, seed & 0xffffff);
		this.low = -i * CLIMB_CHUNK;
		this.top = this.low - CLIMB_CHUNK;
		this.y = this.low - 130;
		this.side = this.r() < .5 ? -1 : 1;
	}
	/** Number between a and b. */
	n(a, b) {
		return a + (b - a) * this.r();
	}
	flip() {
		this.side = -this.side;
		return this.side;
	}
	/** Keeps an area free of blocks. */
	claim(x0, y0, x1, y1) {
		this.taken.push([
			x0,
			y0,
			x1,
			y1
		]);
	}
	/** Puts a block at the height or a little above it; null when there is no room. */
	fit(y, make, tries = 9) {
		for (let k = 0; k < tries; k++) {
			const o = make(y - k * 34), q = reach(o);
			if (q[1] >= this.top + GAP$1 / 2 && q[3] <= this.low - GAP$1 / 2 && !this.taken.some((t) => hits(q, t, GAP$1))) {
				this.taken.push(q);
				return o;
			}
			this.b.sim.bodies.pop();
		}
		return null;
	}
	/** Something that grows on a block that is already there. */
	grow(o) {
		const q = reach(o);
		q[1] -= 90;
		this.taken.push(q);
		return o;
	}
	saw(x, y, r = 42, move) {
		this.later.push(() => {
			for (const m of move ? [move, {
				...move,
				dx: (move.dx ?? 0) / 2,
				dy: (move.dy ?? 0) / 2
			}] : [void 0]) for (const dy of [
				0,
				-50,
				50,
				-110,
				110
			]) for (const dx of [
				0,
				60,
				-60,
				130,
				-130
			]) {
				const q = swept([
					x + dx - r,
					y + dy - r,
					x + dx + r,
					y + dy + r
				], m);
				if (q[0] < -400 || q[2] > 400 || q[1] < this.top + GAP$1 || q[3] > this.low - GAP$1 || this.taken.some((t) => hits(q, t, GAP$1)) || this.blades.some((t) => hits(q, t, GAP$1 * 1.4))) continue;
				this.blades.push(q);
				this.b.saw(x + dx, y + dy, r, m);
				return;
			}
		});
	}
	laser(y, T, on, half = 320) {
		const ph = this.r();
		this.later.push(() => {
			for (const dy of [
				0,
				-30,
				30,
				-60,
				60,
				-100,
				100,
				-140,
				140
			]) {
				const q = [
					-half,
					y + dy - 18,
					half,
					y + dy + 18
				];
				if (q[1] < this.top + 60 || q[3] > this.low - 60 || [...this.taken, ...this.blades].some((t) => hits(q, t, 26))) continue;
				this.blades.push(q);
				this.b.laser(-half, y + dy, half, y + dy, T, on, ph);
				return;
			}
		});
	}
	item(kind, r, xy) {
		this.later.push(() => {
			for (let i = 0; i < xy.length; i += 2) {
				const x = xy[i], y = xy[i + 1], q = [
					x - r,
					y - r,
					x + r,
					y + r
				];
				if (Math.abs(x) < 420 && y - r > this.top && y + r < this.low && !this.b.sim.bodies.some((o) => hits(q, reach(o), 4))) this.b[kind](x, y);
			}
		});
	}
	gem(...xy) {
		this.item("gem", 24, xy);
	}
	orb(...xy) {
		this.item("orb", 34, xy);
	}
	/** A vertical row of drops. */
	row(x, y0, y1, n, wave = 0) {
		for (let i = 0; i < n; i++) {
			const f = n > 1 ? i / (n - 1) : 0;
			this.gem(x + wave * dcos(f * TAU), y0 + (y1 - y0) * f);
		}
	}
	done() {
		for (const f of this.later) f();
		return this.b;
	}
};
// src/game/tower.ts
/**
* The climb. Every hundred metres is a zone with its own rule of movement; zones come in a new order each run,
* and between them lies a resting place with two powers to choose from. Same seed, same tower.
*/
/** Zones are two chunks high. */
const ZONE = 2 * CLIMB_CHUNK / 30;
/** `span`: metres the power lasts, 0 for one that is used at once or kept until needed. */
const POWERS$1 = [
	{
		id: "shield",
		ru: "Щит: спасёт один раз",
		en: "Shield: saves you once",
		c: 6087167,
		span: 0
	},
	{
		id: "freeze",
		ru: "Лава замёрзла",
		en: "The lava is frozen",
		c: 0xa9ecff,
		span: 0
	},
	{
		id: "wings",
		ru: "Ещё один прыжок в воздухе",
		en: "One more mid-air jump",
		c: 0xc9a2ff,
		span: 120
	},
	{
		id: "magnet",
		ru: "Магнит для капель",
		en: "Drop magnet",
		c: 0xff7a8a,
		span: 150
	},
	{
		id: "double",
		ru: "Капли ×2",
		en: "Drops ×2",
		c: 0xffd257,
		span: 150
	},
	{
		id: "boost",
		ru: "Полетели!",
		en: "Blast off!",
		c: 0xff9a4a,
		span: 0
	}
];
/** The daily route has a twist of its own. */
const TWISTS = [
	{
		ru: "лунные прыжки",
		en: "moon jumps"
	},
	{
		ru: "капли ×2",
		en: "drops ×2"
	},
	{
		ru: "взлёт на старте",
		en: "a rocket start"
	},
	{
		ru: "щит на старте",
		en: "a shield to start with"
	}
];
/** The daily route changes its rules overnight, never in the middle of a day: everybody climbs the same tower. */
const SINCE = 20813;
const rulesOf = (day) => day && day < SINCE ? 1 : 2;
const steps = (p, rise, f) => {
	for (let k = 0; p.y > p.top + 110; k++) {
		f(p.side * p.n(110, 270), p.y, p.side, k);
		p.y -= rise(k);
		if (p.r() < .85) p.flip();
	}
};
const ZONES = [
	{
		ru: "Уступы",
		en: "Ledges",
		biome: 0,
		make(p, hard) {
			steps(p, () => p.n(220, 290), (x, y, side) => {
				const k = p.r(), spiky = p.r() < hard * .55;
				if (k < .5) {
					const o = p.fit(y, (v) => p.b.isle(x, v, p.n(190, 290) - hard * 40, p.n(80, 170), { patch: spiky ? [[
						side > 0 ? "r" : "l",
						0,
						1,
						3
					], [
						"b",
						.1,
						.9,
						3
					]] : [] }));
					if (o && p.r() < hard * .5) p.b.crawler(o, 60 + hard * 50, p.r());
				} else if (k < .68) p.fit(y, (v) => p.b.crumble(x, v, 180));
				else if (k < .82) p.fit(y, (v) => p.b.isle(x, v, 170, 74, { move: {
					dx: -side * p.n(120, 220),
					T: 3.8 - hard
				} }));
				else p.fit(y, (v) => p.b.wall(x, v, 78, 230));
				if (p.r() < .6) p.gem(-x * .5, y - 110, -x * .75, y - 170);
				if (p.r() < hard * .4) p.saw(-x * .9, y - 50, 40, {
					dy: -130,
					T: 2.8
				});
			});
		}
	},
	{
		ru: "Грибы",
		en: "Mushrooms",
		biome: 1,
		make(p, hard) {
			steps(p, () => 360, (x, y, side) => {
				const o = p.fit(y, (v) => p.b.isle(x, v, 250, 84));
				if (o) {
					p.grow(p.b.mush(o.x + side * 30, o.y - 34, -side * p.n(6, 15)));
					p.gem(x * .7, o.y - 250, x * .35, o.y - 340, -x * .1, o.y - 400);
				}
				p.fit(y - 170, (v) => p.b.crumble(-side * p.n(190, 280), v, 150, 58));
				if (p.r() < .25 + hard * .45) p.saw(0, y - 220, 40, {
					dx: side * 130,
					T: 3 - hard * .6
				});
			});
		}
	},
	{
		ru: "Каток",
		en: "Ice Shaft",
		biome: 2,
		make(p, hard) {
			let s = p.side;
			for (let y = p.y - 60; y > p.top + 120; y -= 235, s = -s) {
				p.fit(y, (v) => p.b.wall(s * p.n(195, 235), v, 74, p.n(230, 290), {
					mat: 1,
					patch: p.r() < hard * .5 ? [[
						s > 0 ? "r" : "l",
						0,
						1,
						3
					], [
						"b",
						0,
						1,
						3
					]] : []
				}), 4);
				if (p.r() < .55) p.gem(-s * 60, y - 60, 0, y - 110, s * 60, y - 160);
				if (p.r() < .22) p.orb(0, y - 40);
				if (p.r() < hard * .35) p.saw(0, y + 40, 36, {
					dy: -120,
					T: 2.6
				});
			}
			for (const f of [
				.22,
				.5,
				.78
			]) p.fit(p.y + (p.top - p.y) * f, (v) => p.b.ball(p.n(-34, 34), v, 52), 9);
		}
	},
	{
		ru: "Фабрика",
		en: "Factory",
		biome: 3,
		make(p, hard) {
			steps(p, () => p.n(290, 340), (x, y, side, k) => {
				if (k % 2) p.fit(y, (v) => p.b.isle(x, v, 200, 80, p.r() < .4 ? { move: {
					dx: -side * 140,
					T: 3.6 - hard
				} } : {}));
				else p.fit(y, (v) => p.b.gear(x, v, 104, 7, side * (.6 + hard * .5)));
				if (p.r() < .45 + hard * .3) p.laser(y - 165, 2.8 - hard * .5, .36 + hard * .08);
				if (p.r() < .3 + hard * .3) p.saw(-x * .8, y - 20, 44, {
					dy: -120,
					T: 2.6
				});
				if (p.r() < .6) p.gem(-x * .5, y - 80, -x * .5, y - 135);
			});
		}
	},
	{
		ru: "Невесомость",
		en: "Zero G",
		biome: 4,
		make(p, hard) {
			p.b.wind(0, (p.top + p.low) / 2, 1400, CLIMB_CHUNK, 0, -720);
			p.b.sim.winds[0].still = true;
			steps(p, () => 370, (x, y, side) => {
				const r = p.n(58, 88);
				const o = p.fit(y, (v) => p.b.ball(x, v, r));
				if (o) {
					p.b.sim.wells.push({
						x: o.x,
						y: o.y,
						r: r + 105,
						g: 900
					});
					for (let i = 0; i < 3; i++) {
						const a = -.6 - i * .95;
						p.gem(o.x + dcos(a) * (r + 62), o.y + dsin(a) * (r + 62));
					}
					if (p.r() < hard * .5) p.b.crawler(o, 60, p.r());
				}
				if (p.r() < .3 + hard * .5) p.saw(-x * .9, y - 60, 46, {
					dx: side * 120,
					dy: -90,
					T: 3.4
				});
				if (p.r() < .3) p.orb(-x * .6, y - 190);
			});
		}
	},
	{
		ru: "Пушки",
		en: "Cannons",
		biome: 3,
		make(p, hard) {
			const at = [];
			let s = p.side;
			for (let y = p.y - 60; y > p.top + 330; y -= 480, s = -s) at.push([s * p.n(110, 210), y]);
			const last = [s * 150, p.top + 130];
			p.fit(last[1], (v) => p.b.isle(last[0], v, 250, 80), 1);
			at.forEach(([x, y], i) => {
				const [tx, ty] = at[i + 1] ?? [last[0], last[1] - 70], dx = tx - x, t = Math.sqrt(dx * dx + (ty - y) ** 2) / 1330;
				p.claim(x - 80, y - 80, x + 80, y + 80);
				p.b.cannon(x, y, Math.round(Math.atan2(ty - 750 * t * t - y, dx) * 18e3 / Math.PI) / 100, 9 + hard * 13, 2.6 - hard * .5);
				for (const f of [
					.35,
					.55,
					.75
				]) p.gem(x + dx * f, y + (ty - y) * f - 14);
				if (i) p.saw(-Math.sign(dx) * 270, y - 190, 42, {
					dy: 130,
					T: 2.8
				});
			});
			at.forEach(([x, y]) => p.fit(y + 40, (v) => p.b.crumble(-Math.sign(x) * p.n(200, 260), v, 160)));
		}
	},
	{
		ru: "Сквозняк",
		en: "Updraft",
		biome: 2,
		make(p, hard) {
			let s = p.side;
			const tall = Math.min(590, (p.y - p.top - 250) / (p.y - p.top > 1300 ? 2 : 1));
			for (let y = p.y; y > p.top + tall; y -= tall + 20, s = -s) {
				const x = s * 170;
				p.claim(x - 105, y - tall, x + 105, y);
				p.b.wind(x, y - tall / 2, 230, tall, 0, -2150);
				p.row(x, y - 90, y - tall + 50, 6, 45);
				for (const u of [90, 330]) p.fit(y - u, (v) => p.b.isle(-s * p.n(170, 240), v, 215, 76, p.r() < hard * .4 ? { patch: [[
					"b",
					0,
					1,
					3
				]] } : {}), 5);
				if (p.r() < .25 + hard * .6) {
					const h = y - p.n(250, 420);
					p.b.saw(x - 70, h, 32, {
						dx: 140,
						T: 2.4
					});
				}
			}
			p.fit(p.top + 230, (v) => p.b.isle(-s * 120, v, 230, 80), 4);
		}
	},
	{
		ru: "Ракеты",
		en: "Rockets",
		biome: 0,
		make(p, hard) {
			const s = p.side, x = s * 190, y = p.y - 90, roof = p.top + 200;
			p.claim(x - 120, roof + 60, x + 120, y + 70);
			p.b.rocket(x, y, -90);
			p.b.wall(x, roof, 230, 72);
			p.claim(x - 115, roof - 36, x + 115, roof + 36);
			p.row(x - s * 82, y - 160, roof + 230, 9);
			for (let v = p.y, k = 0; v > p.top + 330; v -= 250, k++) {
				const w = -s * p.n(150, 250);
				p.fit(v, (q) => k % 2 ? p.b.crumble(w, q, 170) : p.b.isle(w, q, 190, 80), 4);
				if (p.r() < hard * .5) p.saw(-s * 60, v - 120, 36, {
					dy: -90,
					T: 2.6
				});
			}
		}
	},
	{
		ru: "Всё рушится",
		en: "Falling Apart",
		biome: 0,
		make(p, hard) {
			steps(p, () => p.n(205, 250), (x, y, side) => {
				p.fit(y, (v) => p.b.crumble(x, v, p.n(150, 200) - hard * 25, 58, p.r() < .25 ? { move: {
					dx: -side * 130,
					T: 3.2
				} } : {}));
				p.gem(x * .4, y - 120);
				if (p.r() < .5) p.gem(-x * .2, y - 165);
				if (p.r() < hard * .35) p.saw(-x * .95, y - 90, 38);
			});
		}
	},
	{
		ru: "Качели",
		en: "Swings",
		biome: 1,
		make(p, hard) {
			steps(p, () => 345, (x, y, side, k) => {
				if (k % 2) p.fit(y, (v) => p.b.wall(x * .75, v, 250, 60, { spin: side * (.65 + hard * .5) }));
				else p.fit(y, (v) => p.b.wall(x * .75, v, 260, 62, {
					swing: .7 + hard * .3,
					swingT: 3.4 - hard * .7
				}));
				p.fit(y - 60, (v) => p.b.ball(-side * 285, v, 42), 6);
				p.gem(-x * .4, y - 140, -x * .2, y - 190);
				if (p.r() < hard * .3) p.orb(-x * .7, y - 120);
			});
		}
	},
	{
		ru: "Бочки",
		en: "Barrels",
		biome: 4,
		make(p, hard) {
			steps(p, () => p.n(230, 275), (x, y, _side, k) => {
				if (k % 3 === 2) p.fit(y, (v) => p.b.isle(x, v, 200, 76));
				else p.fit(y, (v) => p.b.barrel(x, v, p.n(-20, 20)));
				if (p.r() < .35) p.orb(-x * .7, y - 60);
				else p.gem(-x * .5, y - 100, -x * .7, y - 150);
				if (p.r() < .15 + hard * .4) p.saw(-x * .2, y - 130, 40, {
					dx: x > 0 ? 120 : -120,
					T: 3
				});
			});
		}
	}
];
/** A rare gift: no dangers, drops everywhere and the lava dozes. */
const GOLD = {
	ru: "Золото!",
	en: "Gold Rush!",
	biome: 0,
	make(p) {
		steps(p, () => 300, (x, y, side, k) => {
			const o = p.fit(y, (v) => p.b.isle(x, v, 270, 84));
			if (o && k % 2) p.grow(p.b.mush(o.x, o.y - 34, -side * 9));
			for (let i = 0; i < 9; i++) p.gem(-x * .9 + (i % 3 - 1) * 62, y - 150 + (Math.floor(i / 3) - 1) * 66);
		});
	}
};
const START = ZONES[0];
const golden = (k, seed) => k > 2 && hash2(k, seed, 5) % 6 === 0 && hash2(k - 1, seed, 5) % 6 !== 0;
/** Looks a zone may wear, by its place in ZONES: ice stays ice and mushrooms grow in the jungle, but ledges are at home anywhere. */
const WEAR = [
	[0, 1],
	[1],
	[2],
	[3],
	[4],
	[3, 0],
	[2, 4],
	[0, 4],
	[
		0,
		1,
		2
	],
	[1, 0],
	[4, 3]
];
const line = {
	seed: -1,
	ids: [],
	zones: []
};
/** All five looks in the first five zones, later never one of the last three; of the zones that fit comes one not seen the longest. */
function ordered(k, seed) {
	if (line.seed !== seed) {
		line.seed = seed;
		line.ids = [0];
		line.zones = [START];
	}
	const { ids, zones } = line;
	while (zones.length <= k) {
		const i = zones.length, last = zones.slice(i < 5 ? 0 : -3).map((z) => z.biome), free = WEAR.map((w) => w.filter((b) => !last.includes(b)));
		const age = ZONES.map((_, q) => free[q].length ? ids.lastIndexOf(q) : i), old = Math.min(...age), pick = ZONES.map((_, q) => q).filter((q) => age[q] === old);
		const id = pick[hash2(i, seed, 9) % pick.length], biome = free[id][hash2(i, seed, 13) % free[id].length], gold = golden(i, seed);
		ids.push(gold ? -1 : id);
		zones.push({
			...gold ? GOLD : ZONES[id],
			biome
		});
	}
	return zones[k];
}
/** Order of zones. Before rule 2: every kind once in random order, then all of them again in another one. */
function kind(k, seed, rules) {
	if (k <= 0) return START;
	if (rules > 1) return ordered(k, seed);
	if (golden(k, seed)) return GOLD;
	const n = ZONES.length, round = (q) => {
		const r = rng(hash2(q, seed, 9)), a = ZONES.map((_, i) => i);
		for (let i = n - 1; i > 0; i--) {
			const j = Math.floor(r() * (i + 1));
			[a[i], a[j]] = [a[j], a[i]];
		}
		return a;
	};
	const q = Math.floor((k - 1) / n), a = round(q), was = q ? round(q - 1)[n - 1] : 0;
	if (a[0] === was) [a[0], a[1]] = [a[1], a[0]];
	return ZONES[a[(k - 1) % n]];
}
const zoneAt = (metres, seed, rules = 2) => kind(Math.floor(metres / ZONE), seed, rules);
const isGold = (metres, seed, rules = 2) => zoneAt(metres, seed, rules).ru === GOLD.ru;
/** Two powers of a resting place. One place in six has a shield, and at least two without it lie between. */
function offer(k, seed, r) {
	const n = POWERS$1.length - 1, a = Math.floor(r() * n), b = (a + 1 + Math.floor(r() * (n - 1))) % n, at = k - 1;
	if (at % 6 !== hash2(Math.floor(at / 6), seed, 21) % 4) return [a + 1, b + 1];
	return r() < .5 ? [0, a + 1] : [a + 1, 0];
}
/** Danger breathes instead of only growing: after a hard zone comes an easier one. */
function hardness(chunk) {
	const k = chunk >> 1;
	return clamp(k / 11 + [
		-.12,
		.02,
		.14
	][k % 3] + (chunk & 1) * .08, 0, 1);
}
function towerChunk(i, seed, rules = 2) {
	const z = kind(i >> 1, seed, rules), p = new Plot(i, z.biome, hash2(i, seed, 77)), b = p.b;
	if (i === 0) {
		b.isle(0, 110, 520, 220);
		b.label(0, -330, "Выше!", "Climb!", 96);
		p.y = -240;
	} else if (!(i & 1)) {
		const y = p.low - 110, o = p.fit(y, (v) => b.isle(0, v, 330, 100), 1);
		if (o) b.rest = o;
		const n = POWERS$1.length;
		let a, c;
		if (rules > 1) [a, c] = offer(i >> 1, seed, p.r);
		else {
			a = Math.floor(p.r() * n);
			c = (a + 1 + Math.floor(p.r() * (n - 1))) % n;
		}
		b.power(-125, y - 180, a);
		b.power(125, y - 180, c);
		b.label(0, y - 300, z.ru, z.en, 66);
		p.claim(-200, y - 335, 200, y - 50);
		p.y = y - 400;
	}
	z.make(p, hardness(i));
	return p.done();
}
/** Cruising speed of the lava at a height, units a second. It grows slower and slower: a record is always possible. */
const cruise = (metres) => 84 + 58 * (metres / (metres + 260)) + metres * .014;
/** The lava is a chaser, not a clock: it lags behind to let you breathe, hurries when you are far, and at times it erupts. */
var Lava = class {
	y = 700;
	/** Seconds left: frozen, resting, about to erupt, erupting. */
	frozen = 0;
	calm = 0;
	warn = 0;
	rage = 0;
	next = 150;
	/** Moves the lava; returns true when an eruption is announced. */
	step(dt, y, metres, easy) {
		let told = false;
		if (metres >= this.next) {
			this.next = metres + 110 + metres * 37 % 90;
			if (!easy && this.frozen <= 0 && this.calm <= 0) {
				this.warn = 1.5;
				told = true;
			}
		}
		if (this.frozen > 0) {
			this.frozen -= dt;
			return told;
		}
		if (this.warn > 0) {
			this.warn -= dt;
			if (this.warn <= 0) this.rage = 2.6;
		} else if (this.rage > 0) {
			this.rage -= dt;
			if (this.rage <= 0) this.calm = 3;
		} else if (this.calm > 0) this.calm -= dt;
		const gap = clamp((this.y - y) / 1100, 0, 1), k = this.rage > 0 ? 1.9 : this.calm > 0 || easy ? .45 : .62 + gap * .7;
		this.y = Math.min(this.y - cruise(metres) * k * dt, y + 1250);
		return told;
	}
	/** A resting place has been reached: the lava falls back. */
	rest(y) {
		this.y = Math.max(this.y, y + 900);
		this.calm = 3.5;
		this.warn = this.rage = 0;
	}
};
// src/game/worldgen.ts
const climbBiome = (chunk) => Math.floor(chunk / 2.5) % 5;
/** Tower of the duels: a mix of everything that both phones can rewind. */
function climbChunk(i, seed) {
	const s = hash2(i, seed, 77), p = new Plot(i, climbBiome(i), s), { b, r } = p;
	const hard = clamp(i / 14, 0, 1), bio = b.biome, mat = bio === 2 ? 1 : 0;
	if (i === 0) {
		b.isle(0, 110, 520, 220);
		b.label(0, -330, "Выше!", "Climb!", 96);
		p.y = -240;
	}
	while (p.y > p.top + 100) {
		const side = p.side, x = side * (90 + r() * 230), k = r(), safe = 1 - hard, y = p.y;
		if (k < .34 + safe * .2) {
			const h = 90 + r() * 130, spiky = r() < (i ? .2 + hard * .5 : 0);
			const o = p.fit(y, (v) => b.isle(x, v, 190 + r() * 130, h, {
				mat: bio === 2 && r() < .5 ? 1 : 0,
				patch: spiky ? [[
					side > 0 ? "r" : "l",
					0,
					1,
					3
				], [
					"b",
					.1,
					.9,
					3
				]] : []
			}));
			if (o && r() < hard * .45) b.crawler(o, 70 + hard * 60, r());
			if (o && bio === 1 && r() < .4) p.grow(b.mush(o.x, o.y - h / 2 + 8, -side * 8));
		} else if (k < .62) p.fit(y, (v) => b.crumble(x, v, 180));
		else if (k < .72) p.fit(y, (v) => b.wall(x, v, 80, 270, { mat }));
		else if (k < .82) p.fit(y, (v) => b.isle(x, v, 180, 76, { move: {
			dx: -side * (160 + r() * 160),
			T: 3.6 - hard
		} }));
		else if (k < .9) p.fit(y, (v) => bio === 3 ? b.gear(x, v, 110, 7, side * .8) : b.wall(x, v, 250, 62, { spin: side * (.7 + hard * .5) }));
		else p.fit(y, (v) => b.barrel(x, v, 0));
		if (r() < .5) p.gem(-x * .45, y - 120, -x * .65, y - 180);
		if (r() < .16) p.orb(-x * .7, y - 60);
		if (r() < hard * .32) p.saw(-x * .9, y - 40, 42, {
			dy: -140,
			T: 2.6
		});
		if (bio === 3 && r() < hard * .4) p.laser(y - 150, 2.4, .4, 420);
		p.y -= 205 + r() * 95 + hard * 40;
		if (r() < .82) p.flip();
	}
	return p.done();
}
/** Streams chunks in and out of one live simulation. */
var Streamer = class {
	live = /* @__PURE__ */ new Map();
	sim;
	make;
	onDrop = () => {};
	constructor(sim, make) {
		this.sim = sim;
		this.make = make;
	}
	get chunks() {
		return this.live.values();
	}
	sync(keys) {
		const want = new Set(keys), s = this.sim;
		let changed = false;
		for (const [k, b] of this.live) if (!want.has(k) && !b.sim.bodies.includes(s.at)) {
			this.live.delete(k);
			this.onDrop(b);
			changed = true;
		}
		for (const k of keys) if (!this.live.has(k)) {
			this.live.set(k, this.make(k));
			changed = true;
		}
		if (!changed) return;
		for (const f of [
			"bodies",
			"hazards",
			"lasers",
			"picks",
			"wells",
			"winds",
			"cannons"
		]) {
			const all = [];
			for (const b of this.live.values()) all.push(...b.sim[f]);
			s[f] = all;
		}
	}
};
// src/game/climb.ts
/** Rules of the climb on top of the simulation: lava, powers, zones. Fixed steps only, so a run can be played back exactly. */
const dailySeed = (day) => day * 7919 + 3;
var Climb = class {
	sim = new Sim();
	lava = new Lava();
	stream;
	day;
	seed;
	/** Twist of the daily route, -1 for a free climb. */
	twist;
	/** Rules of the tower, see RULES: a recorded run is played back under its own. */
	rules;
	metres = 0;
	zone = 0;
	tick = 0;
	until = {};
	rocket;
	/** `day` is 0 for a free climb. */
	constructor(day, seed, onMake = () => {}, onDrop = () => {}, rules = rulesOf(day)) {
		const s = this.sim;
		this.day = day;
		this.seed = seed;
		this.rules = rules;
		this.twist = day ? day % TWISTS.length : -1;
		s.air = 1;
		if (this.twist === 0) s.gravity = 1080;
		if (this.twist === 3) s.shield = 1;
		this.rocket = this.twist === 2;
		this.stream = new Streamer(s, (k) => {
			const c = towerChunk(+k, seed, rules);
			onMake(c);
			return c;
		});
		this.stream.onDrop = onDrop;
		this.stream.sync(["0", "1"]);
		s.spawn(0, -30);
	}
	tell(type) {
		const s = this.sim;
		s.events.push({
			type,
			x: s.x,
			y: s.y,
			nx: 0,
			ny: -1,
			v: 0
		});
	}
	on(id) {
		return (this.until[id] ?? 0) > this.metres;
	}
	get double() {
		return this.twist === 1 || this.on("double");
	}
	/** One step of the world. The caller empties `sim.events` afterwards. */
	step() {
		const s = this.sim, { lava } = this;
		if (this.rocket && s.launches > 0) {
			this.rocket = false;
			this.blast();
		}
		s.step();
		this.tick++;
		for (let i = 0, n = s.events.length; i < n; i++) {
			const e = s.events[i];
			if (e.type === "gem" && this.double) s.gems++;
			else if (e.type === "power") this.take(POWERS$1[e.id ?? 0].id);
		}
		if (s.dead) return;
		this.metres = Math.max(this.metres, Math.floor((-20 - s.y) / 30));
		const c = Math.max(0, Math.floor(-s.y / CLIMB_CHUNK)), z = Math.floor(this.metres / ZONE);
		this.stream.sync([
			c - 1,
			c,
			c + 1
		].filter((i) => i >= 0).map(String));
		if (this.rules > 0 && (s.shield > 1 || this.twist === 1)) this.swap();
		if (z > this.zone) {
			this.zone = z;
			this.tell("zone");
		}
		for (const b of this.stream.chunks) if (b.rest && b.rest === s.at) {
			b.rest = null;
			lava.rest(s.y);
			this.tell("rest");
		}
		if (s.launches > 0 && s.boost <= 0) {
			const was = lava.frozen;
			if (lava.step(.008333333333333333, s.y, this.metres, isGold(this.metres, this.seed, this.rules))) this.tell("erupt");
			if (was > 0 && lava.frozen <= 0) this.tell("thaw");
		}
		if (s.boost <= 0 && s.y > lava.y - 12) {
			if (s.shield > 0) {
				s.shield--;
				s.guard = 1.4;
				s.at = s.cannon = null;
				s.y = s.oy = lava.y - 20;
				s.vy = -1500;
				s.vx *= .3;
				s.charge = s.air + 1;
				s.airT = 0;
				this.tell("saved");
			} else {
				s.dead = true;
				s.at = s.cannon = null;
				this.tell("die");
				return;
			}
		}
		s.air = this.on("wings") ? 2 : 1;
		if (this.on("magnet")) {
			for (const p of s.picks) if (p.kind === "gem" && !p.off) {
				const dx = s.x - p.x, dy = s.y - p.y, d = Math.sqrt(dx * dx + dy * dy);
				if (d < 380 && d > 1) {
					const v = Math.min(d, (500 + (380 - d) * 3) * STEP);
					p.x += dx / d * v;
					p.y += dy / d * v;
				}
			}
		}
		if (Math.abs(s.x) > 540 && !s.at) {
			s.x = clamp(s.x, -540, 540);
			if (s.vx * s.x > 0) s.vx *= -.65;
		}
	}
	/** Taking it would change nothing: no room for a third shield, and drops are doubled the whole day already. */
	idle(k) {
		const { id } = POWERS$1[k];
		return id === "shield" ? this.sim.shield > 1 : id === "double" && this.twist === 1;
	}
	/** Puts another power in the place of an idle one, never the same as its neighbour. Since rule 2 never a shield: those are counted. */
	swap() {
		const { picks } = this.sim, n = POWERS$1.length;
		for (const p of picks) if (p.kind === "power" && !p.off && this.idle(p.power)) {
			const pair = picks.find((q) => q !== p && q.kind === "power" && q.y === p.y)?.power;
			let k = (p.power + 1 + Math.round(-p.y) % (n - 1)) % n;
			while (k === pair || this.idle(k) || this.rules > 1 && POWERS$1[k].id === "shield") k = (k + 1) % n;
			p.power = k;
		}
	}
	blast() {
		this.sim.boost = 1.25;
		this.tell("blast");
	}
	take(id) {
		const s = this.sim, { lava } = this;
		if (id === "shield") s.shield = Math.min(2, s.shield + 1);
		else if (id === "freeze") {
			lava.frozen = 9;
			lava.warn = lava.rage = 0;
		} else if (id === "boost") this.blast();
		else this.until[id] = this.metres + POWERS$1.find((q) => q.id === id).span;
	}
	/** Powers in use: metres (seconds for ice, hits for the shield) that are left. */
	powers() {
		const now = [], s = this.sim;
		if (s.shield) now.push({
			id: "shield",
			left: s.shield
		});
		if (this.lava.frozen > 0) now.push({
			id: "freeze",
			left: Math.ceil(this.lava.frozen)
		});
		for (const id of [
			"wings",
			"magnet",
			"double"
		]) if (this.on(id)) now.push({
			id,
			left: this.until[id] - this.metres
		});
		return now;
	}
};
const L = (ru, en, build) => ({
	ru,
	en,
	build
});
const LEVELS = [
	L("Держись!", "Stick With It", (b) => {
		b.start(-90, -20);
		b.isle(-60, 130, 460, 240);
		b.isle(560, 40, 340, 420);
		b.isle(1130, -190, 380, 300);
		b.gem(260, -190, 560, -240, 850, -330);
		b.goal(1150, -430);
		b.label(260, -400, "Stick With It", "Stick With It", 92);
		b.hint(150, -90, -45);
	}),
	L("По стенке", "Wall Hugger", (b) => {
		b.start(0, -20);
		b.isle(0, 110, 420, 200);
		b.wall(-290, -470, 150, 620);
		b.wall(290, -820, 150, 760);
		b.wall(-290, -1290, 150, 520);
		b.gem(170, -330, -150, -760, 150, -1330);
		b.isle(230, -1560, 340, 130);
		b.goal(250, -1710);
		b.label(20, -250, "липнет ко всему", "sticks to anything", 54, .04);
	}),
	L("Бочки", "Barrel Hop", (b) => {
		b.start(-40, -30);
		b.isle(-60, 140, 400, 300);
		b.barrel(480, -40);
		b.barrel(980, -190, 12);
		b.barrel(1430, -420, -18);
		b.isle(1950, -300, 420, 420);
		b.gem(480, -190, 1210, -480, 1690, -640);
		b.goal(1980, -600);
		b.hint(720, -160, -24);
	}),
	L("Колючий вопрос", "Prickly Matter", (b) => {
		b.start(-60, -20);
		b.isle(-60, 110, 360, 200);
		b.isle(470, 60, 460, 260, { patch: [[
			"t",
			0,
			.62,
			3
		]] });
		b.wall(470, -560, 420, 120, { patch: [[
			"b",
			.05,
			.95,
			3
		]] });
		b.isle(1e3, -200, 260, 420, { patch: [[
			"l",
			0,
			.45,
			3
		]] });
		b.isle(1e3, -790, 460, 130, { patch: [[
			"b",
			0,
			.55,
			3
		]] });
		b.gem(470, -260, 780, 60, 1290, -560);
		b.isle(1480, -480, 300, 160);
		b.goal(1040, -950);
	}),
	L("Лифты", "Elevators", (b) => {
		b.start(-20, -20);
		b.isle(-20, 110, 340, 200);
		b.isle(420, 60, 220, 84, { move: {
			dy: -460,
			T: 4.4
		} });
		b.isle(860, -520, 220, 84, { move: {
			dx: 420,
			T: 4.6
		} });
		b.wall(1640, -760, 150, 560, { patch: [[
			"l",
			.55,
			1,
			3
		]] });
		b.isle(1180, -1010, 200, 84, { move: {
			dy: -300,
			T: 3.8,
			ph: .3
		} });
		b.isle(760, -1400, 380, 150);
		b.gem(420, -560, 1410, -640, 1e3, -1500);
		b.goal(720, -1560);
	}),
	L("Реактивная бочка", "Rocket Barrel", (b) => {
		b.start(-60, -20);
		b.isle(-60, 110, 380, 200);
		b.rocket(330, -130, 0);
		b.isle(1e3, 190, 700, 180, { patch: [[
			"t",
			.02,
			.98,
			3
		]] });
		b.wall(1660, -160, 130, 620, { patch: [[
			"l",
			.3,
			.7,
			3
		]] });
		b.isle(1200, -590, 280, 130);
		b.rocket(900, -820, -60);
		b.isle(1330, -1420, 420, 200);
		b.gem(900, -240, 1430, -640, 1130, -1230);
		b.goal(1350, -1600);
		b.label(860, -420, "спрыгни вовремя!", "jump off in time!", 56);
	}),
	L("Грибной батут", "Shroom Boom", (b) => {
		b.start(-80, -20);
		b.isle(-40, 110, 420, 200);
		b.isle(480, 190, 360, 160);
		b.mush(480, 118);
		b.isle(900, -250, 320, 150);
		b.mush(960, -318, -14);
		b.isle(520, -820, 340, 160);
		b.gem(480, -300, 930, -560, 740, -870);
		b.goal(490, -990);
		b.hint(480, -80, -90);
	}),
	L("Лиана", "Swing Time", (b) => {
		b.start(-40, -20);
		b.isle(-40, 110, 360, 200);
		b.wall(500, -120, 340, 70, {
			swing: .7,
			swingT: 3.4
		});
		b.wall(1e3, -330, 340, 70, {
			swing: .9,
			swingT: 3
		});
		b.isle(1e3, 240, 520, 140, { patch: [[
			"t",
			0,
			1,
			3
		]] });
		b.wall(1450, -560, 330, 70, { spin: 1.1 });
		b.isle(1910, -700, 340, 260);
		b.gem(500, -330, 1220, -560, 1450, -860);
		b.goal(1930, -930);
	}),
	L("Шаткие листья", "Shaky Leaves", (b) => {
		b.start(-40, -20);
		b.isle(-40, 110, 340, 200);
		b.crumble(380, -110);
		b.crumble(760, -300);
		b.crumble(400, -560);
		b.crumble(20, -780);
		b.isle(-330, -980, 220, 240, { patch: [[
			"r",
			.5,
			1,
			3
		]] });
		b.crumble(280, -1120);
		b.gem(780, -470, -60, -950, 560, -1230);
		b.isle(700, -1420, 340, 170);
		b.goal(720, -1600);
	}),
	L("Ежи", "Urchins", (b) => {
		b.start(-60, -20);
		b.isle(-60, 110, 340, 200);
		b.crawler(b.isle(440, 40, 380, 240), 90, .25);
		const c = b.ball(960, -220, 150);
		b.crawler(c, 95, .1);
		b.crawler(c, 95, .6);
		b.crawler(b.wall(620, -780, 150, 480), -110, .2);
		b.isle(1080, -1e3, 340, 150);
		b.gem(440, -190, 960, -450, 460, -780);
		b.goal(1110, -1160);
	}),
	L("Светлячки", "Fireflies", (b) => {
		b.start(-40, -20);
		b.isle(-40, 110, 340, 200);
		b.orb(520, -320, 1120, -430);
		b.isle(1650, -240, 200, 520, { patch: [[
			"l",
			.55,
			1,
			3
		]] });
		b.isle(820, 220, 520, 130, { patch: [[
			"t",
			0,
			1,
			3
		]] });
		b.orb(1300, -900);
		b.isle(820, -1080, 360, 150);
		b.gem(820, -380, 1330, -620, 1060, -1180);
		b.goal(780, -1240);
		b.label(520, -520, "тяни прямо в полёте", "aim again in mid-air", 54);
	}),
	L("Сердце джунглей", "Heart of the Jungle", (b) => {
		b.start(-40, -20);
		b.isle(-40, 110, 320, 200);
		b.isle(430, 140, 260, 130);
		b.mush(430, 84, 12);
		b.crawler(b.isle(860, -420, 300, 170), 90);
		b.crumble(1240, -640);
		b.wall(790, -900, 320, 66, { spin: 1 });
		b.orb(500, -1e3);
		b.isle(170, -1170, 260, 220, { patch: [[
			"r",
			.6,
			1,
			3
		]] });
		b.mush(170, -1270, 10);
		b.isle(540, -1720, 400, 160);
		b.gem(560, -420, 1240, -860, 310, -1540);
		b.goal(570, -1890);
	}),
	L("Каток", "Ice Rink", (b) => {
		b.start(-260, -120);
		b.isle(-180, 60, 560, 200, {
			mat: 1,
			rot: 9
		});
		b.isle(560, 160, 480, 180, {
			mat: 1,
			rot: 6
		});
		b.isle(1220, 30, 300, 300);
		b.isle(1640, -330, 260, 240, { mat: 1 });
		b.gem(220, -140, 860, -90, 1440, -430);
		b.isle(1200, -640, 300, 130);
		b.goal(1190, -790);
	}),
	L("Ледяной колодец", "Ice Well", (b) => {
		b.start(0, -20);
		b.isle(0, 110, 460, 200);
		b.wall(-290, -500, 150, 760, { mat: 1 });
		b.wall(290, -640, 150, 760, { mat: 1 });
		b.isle(-60, -960, 150, 80);
		b.wall(-290, -1350, 150, 620, {
			mat: 1,
			patch: [[
				"r",
				0,
				.3,
				3
			]]
		});
		b.wall(290, -1430, 150, 600, { mat: 1 });
		b.gem(0, -420, 150, -1030, -60, -1520);
		b.isle(-120, -1880, 360, 140);
		b.goal(-130, -2040);
	}),
	L("Дуй сильнее", "Updraft", (b) => {
		b.start(-40, -20);
		b.isle(-40, 110, 340, 200);
		b.wind(440, -500, 260, 1100, 0, -2250);
		b.isle(900, -640, 300, 180, { patch: [[
			"b",
			0,
			1,
			3
		]] });
		b.wind(1300, -760, 300, 700, -900, -1500);
		b.isle(1660, -540, 240, 260, { mat: 1 });
		b.isle(800, -1180, 360, 160);
		b.gem(440, -640, 1240, -940, 1060, -1240);
		b.goal(770, -1350);
	}),
	L("Сосульки", "Icicles", (b) => {
		b.start(-60, -20);
		b.isle(-60, 110, 340, 200);
		b.wall(480, -520, 520, 120, { patch: [[
			"b",
			.03,
			.97,
			3
		]] });
		b.isle(480, 120, 300, 130, { mat: 1 });
		b.isle(980, 20, 240, 100, { move: {
			dy: -380,
			T: 4
		} });
		b.wall(1330, -430, 130, 560, { patch: [[
			"l",
			0,
			.4,
			3
		]] });
		b.isle(840, -860, 300, 130, { mat: 1 });
		b.gem(480, -270, 1150, -560, 620, -1e3);
		b.isle(300, -1e3, 280, 160);
		b.goal(280, -1170);
	}),
	L("Перелётные", "Migratory", (b) => {
		b.start(-40, -20);
		b.isle(-40, 110, 320, 200);
		b.orb(480, -380, 1470, -580);
		b.barrel(980, -420);
		b.saw(740, -330, 52, {
			dy: -420,
			T: 3
		});
		b.ball(1960, -380, 120, { mat: 1 });
		b.orb(1640, -820);
		b.isle(1160, -960, 300, 150);
		b.gem(740, -620, 1230, -720, 1960, -580);
		b.goal(1140, -1120);
	}),
	L("Лавина", "Avalanche", (b) => {
		b.start(-200, -110);
		b.isle(-140, 60, 460, 190, {
			mat: 1,
			rot: 8
		});
		b.crumble(420, -60);
		b.wind(760, -480, 240, 860, 0, -2200);
		b.crumble(1080, -760);
		b.crumble(1460, -930);
		b.wall(1800, -1120, 140, 520, { mat: 1 });
		b.orb(1400, -1390);
		b.saw(1100, -1290, 56, {
			dy: -260,
			T: 2.8
		});
		b.isle(700, -1460, 380, 180);
		b.gem(760, -860, 1640, -1180, 1080, -1700);
		b.goal(660, -1640);
	}),
	L("Заряжай", "Load Up", (b) => {
		b.start(-60, -20);
		b.isle(-60, 110, 340, 200);
		b.cannon(400, -160, -45, 30, 3);
		b.isle(1180, -480, 280, 300);
		b.cannon(1500, -820, -115, 35, 2.6);
		b.isle(900, -1430, 420, 160);
		b.gem(760, -560, 1180, -780, 1210, -1390);
		b.goal(860, -1600);
		b.label(420, -420, "отпусти — бабах", "let go — kaboom", 54);
	}),
	L("Лесопилка", "Sawmill", (b) => {
		b.start(-60, -20);
		b.isle(-60, 110, 320, 200);
		b.isle(560, 100, 620, 160);
		b.saw(360, -10, 56, {
			dx: 400,
			T: 3.2
		});
		b.wall(1080, -240, 140, 560);
		b.saw(1e3, -420, 50, {
			dy: 340,
			T: 2.8
		});
		b.isle(700, -620, 300, 110);
		b.saw(700, -690, 46);
		b.isle(260, -860, 260, 120);
		b.gem(560, -160, 900, -300, 480, -960);
		b.isle(700, -1190, 320, 150);
		b.goal(720, -1350);
	}),
	L("Лазерное шоу", "Laser Show", (b) => {
		b.start(0, -20);
		b.isle(0, 110, 420, 200);
		b.wall(-300, -700, 140, 1240);
		b.wall(300, -700, 140, 1240);
		b.laser(-230, -330, 230, -330, 2.4, .5, 0);
		b.laser(-230, -640, 230, -640, 2.4, .5, .5);
		b.laser(-230, -950, 230, -950, 2, .5, .2);
		b.gem(0, -480, 0, -800, 0, -1130);
		b.isle(40, -1530, 300, 130);
		b.goal(40, -1690);
	}),
	L("Шестерни", "Clockwork", (b) => {
		b.start(-60, -20);
		b.isle(-60, 110, 320, 200);
		b.gear(470, -90, 170, 8, .8);
		b.gear(880, -400, 200, 9, -.7);
		b.gear(470, -760, 170, 8, .9, { patch: [[
			"t",
			0,
			1,
			3
		]] });
		b.saw(200, -620, 46, {
			dy: -300,
			T: 3
		});
		b.gear(900, -1130, 180, 8, -.8);
		b.gem(470, -330, 1130, -560, 660, -1e3);
		b.isle(400, -1450, 340, 160);
		b.goal(370, -1620);
	}),
	L("Конвейер ракет", "Rocket Line", (b) => {
		b.start(-60, -20);
		b.isle(-60, 110, 340, 200);
		b.rocket(300, -190, -35);
		b.saw(960, -470, 60, {
			dy: 260,
			T: 3
		});
		b.wall(1500, -1e3, 140, 420, { patch: [[
			"l",
			.4,
			1,
			3
		]] });
		b.isle(1160, -930, 260, 110);
		b.rocket(900, -1110, 200);
		b.laser(520, -1450, 520, -1050, 2.2, .45);
		b.isle(40, -1500, 420, 170);
		b.gem(760, -480, 1330, -1120, 420, -1250);
		b.goal(20, -1680);
	}),
	L("Главный цех", "Main Floor", (b) => {
		b.start(-60, -20);
		b.isle(-60, 110, 320, 200);
		b.cannon(360, -120, -60, 25, 2.8);
		b.gear(780, -760, 180, 8, .8);
		b.laser(1040, -560, 1500, -560, 2.4, .5);
		b.wall(1560, -720, 130, 520);
		b.saw(1200, -900, 54, {
			dx: 220,
			T: 2.6
		});
		b.isle(1240, -1190, 300, 110);
		b.rocket(900, -1340, 215);
		b.barrel(560, -1880);
		b.isle(120, -1700, 260, 220, { patch: [[
			"b",
			0,
			1,
			3
		]] });
		b.gem(560, -700, 1420, -1020, 360, -1930);
		b.isle(860, -2220, 380, 160);
		b.goal(880, -2390);
	}),
	L("Маленький принц", "Little Prince", (b) => {
		b.sim.gravity = 1050;
		b.start(0, -150);
		b.planet(0, 0, 110, 290);
		b.planet(640, -160, 140, 340);
		b.planet(1240, -520, 100, 270);
		b.planet(820, -960, 130, 320);
		b.gem(300, -170, 640, 70, 1100, -780);
		b.goal(820, -1230);
		b.label(330, -430, "у каждой планеты своё «вниз»", "every planet has its own “down”", 50);
	}),
	L("Порталы", "Portals", (b) => {
		b.sim.gravity = 1e3;
		b.start(-40, -20);
		b.isle(-40, 110, 320, 200);
		b.portal(460, -200, 460, -1150);
		b.wall(760, -300, 120, 900, { patch: [[
			"l",
			0,
			1,
			3
		]] });
		b.isle(860, -1180, 280, 130);
		b.portal(1240, -1420, 1180, -240);
		b.isle(1330, 60, 380, 160);
		b.gem(290, -330, 860, -1370, 1e3, -100);
		b.goal(1380, -110);
	}),
	L("Спутники", "Satellites", (b) => {
		b.sim.gravity = 1100;
		b.start(0, -160);
		b.planet(0, 0, 120, 300);
		const p = b.planet(700, -240, 170, 400);
		b.crawler(p, 130, .1);
		b.crawler(p, 130, .6);
		b.planet(1380, -640, 110, 280);
		b.saw(1040, -640, 50, {
			dx: 120,
			dy: 380,
			T: 3
		});
		b.planet(760, -1130, 150, 360, 1250, { patch: [[
			"b",
			.1,
			.9,
			3
		]] });
		b.gem(330, -260, 700, 60, 1100, -1050);
		b.goal(700, -1440);
	}),
	L("Карусель", "Merry-Go-Round", (b) => {
		b.sim.gravity = 1100;
		b.start(0, -160);
		b.planet(0, 0, 120, 300);
		b.planet(620, -330, 150, 360, 1250, {
			spin: .9,
			patch: [[
				"r",
				0,
				1,
				3
			]]
		});
		b.planet(140, -900, 140, 340, 1250, {
			spin: -.9,
			patch: [[
				"t",
				.1,
				.9,
				3
			]]
		});
		b.planet(760, -1320, 150, 360, 1250, {
			spin: 1.1,
			patch: [[
				"t",
				0,
				1,
				3
			]]
		});
		b.gem(620, -90, 420, -700, 360, -1330);
		b.goal(1130, -1660);
	}),
	L("Червоточина", "Wormhole", (b) => {
		b.sim.gravity = 1050;
		b.start(-40, -20);
		b.isle(-40, 110, 320, 200);
		b.cannon(420, -240, -90, 65, 3.4);
		b.portal(1180, -520, 180, -1360);
		b.wall(900, -40, 120, 620, { patch: [[
			"l",
			0,
			1,
			3
		], [
			"t",
			0,
			1,
			3
		]] });
		b.planet(720, -1480, 130, 330);
		b.saw(1060, -1500, 52, {
			dy: 280,
			T: 2.6
		});
		b.orb(1290, -1720);
		b.isle(1720, -1560, 340, 160);
		b.gem(820, -620, 430, -1430, 1290, -1900);
		b.goal(1750, -1720);
	}),
	L("Дом", "Home", (b) => {
		b.sim.gravity = 1050;
		b.start(0, -160);
		b.planet(0, 0, 120, 300);
		b.rocket(430, -180, -20);
		b.planet(1320, -560, 160, 380, 1250, {
			spin: .8,
			patch: [[
				"r",
				0,
				1,
				3
			]]
		});
		b.portal(1e3, -1020, -60, -1240);
		b.crumble(340, -1330);
		b.orb(620, -1560);
		b.wall(960, -1640, 330, 70, { spin: 1.2 });
		b.laser(1260, -1900, 1260, -1450, 2.2, .45);
		b.planet(1640, -1840, 190, 440);
		b.gem(800, -500, 160, -1470, 1240, -2060);
		b.goal(1640, -2220);
		b.label(1640, -2420, "Ты держался до конца!", "You stuck with it!", 84);
	})
];
function buildLevel(i) {
	const b = new Builder(Math.floor(i / 6), i * 101 + 7);
	LEVELS[i].build(b);
	let low = -1e9;
	for (const o of b.sim.bodies) low = Math.max(low, o.hy + Math.max(0, o.move?.dy ?? 0) + o.br);
	b.sim.killY = low + 420;
	return b;
}
const aimOf = (q) => {
	const a = q.a / 65536 * TAU;
	return {
		x: dcos(a),
		y: dsin(a),
		p: q.p / 255
	};
};
const shoot = (s, q) => {
	const v = aimOf(q);
	return s.launch(v.x, v.y, v.p);
};
const ABC$1 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** Letter of a climb under each of the rules. */
const KINDS = "cfg";
/** Longest run worth keeping: 40 minutes. */
const MAX_END = 2400 / STEP;
/** Returns null for anything that is not a tape of this version. `own`: a run kept on this phone may be of any length. */
function unpack(s, own = false) {
	if (typeof s !== "string" || !own && s.length > 2e4) return null;
	const m = /^(\d+)\.([clfg])\.([0-9a-z]{1,6})\.([0-9a-z]{1,7})\.([0-9a-z]{1,5})\.([\w-]*)$/.exec(s);
	if (!m || +m[1] !== 1) return null;
	const q = {
		...m[2] === "l" ? { kind: "l" } : {
			kind: "c",
			rules: KINDS.indexOf(m[2])
		},
		n: parseInt(m[3], 36),
		seed: parseInt(m[4], 36),
		end: parseInt(m[5], 36),
		shots: []
	}, b = [];
	if (!own && q.end > MAX_END || q.kind === "l" && q.n >= LEVELS.length) return null;
	for (let i = 0; i < m[6].length; i += 4) {
		let v = 0;
		const n = Math.min(4, m[6].length - i);
		for (let k = 0; k < 4; k++) v = v << 6 | (k < n ? ABC$1.indexOf(m[6][i + k]) : 0);
		for (let k = 0; k < n - 1; k++) b.push(v >> 16 - k * 8 & 255);
	}
	let t = 0;
	for (let i = 0; i < b.length;) {
		let d = 0, k = 0;
		for (; b[i] & 128 && k < 21; k += 7) d |= (b[i++] & 127) << k;
		d |= b[i++] << k;
		t += d;
		if (i + 3 > b.length || t > q.end) return null;
		q.shots.push({
			t,
			a: b[i] << 8 | b[i + 1],
			p: b[i + 2]
		});
		i += 3;
	}
	return q;
}
/** The tower of a tape under the rules it was climbed by. */
const climbOf = (q) => new Climb(q.n, q.seed, void 0, void 0, q.rules ?? 0);
/** A level at the moment the player takes over. */
function openLevel(i) {
	const b = buildLevel(i), s = b.sim;
	for (let t = 0; t < 1.5 && !s.at; t += STEP) s.step();
	s.events.length = 0;
	s.launches = 0;
	return b;
}
/** Plays a tape without a screen. `breathe` lets the caller do other work during a long one. */
async function judge(q, breathe = async () => {}) {
	const c = q.kind === "c" ? climbOf(q) : null, s = c?.sim ?? openLevel(q.n).sim;
	let t = 0, i = 0;
	for (; t <= q.end + 2 && !s.dead && !s.won; t++) {
		while (q.shots[i]?.t === t) shoot(s, q.shots[i++]);
		if (c) c.step();
		else s.step();
		s.events.length = 0;
		if (t % 1200 === 1199) await breathe();
	}
	return {
		won: s.won,
		metres: c?.metres ?? 0,
		launches: s.launches,
		gems: s.gems,
		ticks: t
	};
}
// src/net/league.ts
/** Calendar of the weekly league. Shared by the game and the server, so both always mean the same week. */
const DAY = 864e5;
/** Weeks run from Monday to Sunday; `day` is the number of the daily route. */
const weekOf = (day) => Math.floor((day + 3) / 7);
const mondayOf = (week) => week * 7 - 3;
/** The week closes on Monday at noon in Moscow: by then Sunday is over for players in America too. */
const closeOf = (week) => (mondayOf(week) + 7) * DAY + 324e5;
// server/league.ts
/**
* Weekly league: the best daily routes of the week added together. Only runs that the server has played back itself
* count, so a made-up number cannot win a prize.
*/
/** Runs sent just before the end may still be waiting for their check. */
const GRACE = 6e5;
const sum = (r) => Object.values(r.d).reduce((s, m) => s + m, 0);
var League = class {
	store;
	constructor(store) {
		this.store = store;
	}
	/** Whether this result would improve the player's week, so its tape is worth checking. `at` is when it was sent. */
	wants(id, day, metres, at) {
		const w = weekOf(day), { league, podium, users } = this.store.data;
		return day > 0 && !!users[id] && at < closeOf(w) && w > podium.w && metres > (league[w]?.[id]?.d[day] ?? 0);
	}
	/** Adds a checked result. */
	add(id, day, metres, at) {
		if (!this.wants(id, day, metres, at)) return;
		const r = (this.store.data.league[weekOf(day)] ??= {})[id] ??= {
			d: {},
			at
		};
		r.d[day] = metres;
		r.at = Math.max(r.at, at);
		this.store.touched();
	}
	/** The whole table, best first. Equal sums: whoever got there first stays ahead. */
	table(week) {
		const { league, users } = this.store.data;
		return Object.entries(league[week] ?? {}).filter(([id]) => users[id]).map(([id, r]) => ({
			id,
			v: [sum(r), r.at],
			days: Object.keys(r.d).length
		})).sort((a, b) => b.v[0] - a.v[0] || a.v[1] - b.v[1]);
	}
	/** Closes the weeks that are over and hands out the prizes, each week exactly once. */
	settle(now = Date.now()) {
		const { data } = this.store;
		for (const w of Object.keys(data.league).map(Number).sort((a, b) => a - b)) {
			if (now < closeOf(w) + GRACE) continue;
			const top = this.table(w).slice(0, 3);
			top.forEach(({ id, v }, i) => {
				const u = data.users[id];
				u.won = [...u.won ?? [], {
					w,
					n: i + 1,
					v: v[0]
				}].slice(-20);
			});
			data.podium = {
				w,
				top: top.map(({ id, v }) => ({
					id,
					v: v[0]
				}))
			};
			delete data.league[w];
			this.store.touched();
		}
	}
	/** The week before is over, but its prizes are not given yet. */
	counting(week) {
		return !!this.store.data.league[week - 1];
	}
	won(id) {
		return this.store.data.users[id]?.won ?? [];
	}
};
// server/board.ts
/** Leaderboards. Scores come from the client, so a run is opened first and its height is checked against the clock. */
/** Nobody climbs faster: the best human runs stay under 10 m/s; the head start covers the powers that throw you up. */
const MAX_SPEED = 20;
const HEAD_START = 60;
const RUN_TTL = 108e5;
const TOP = 50;
const utcDay = (now) => Math.floor(now / 864e5);
var Board = class {
	store;
	tapes;
	league;
	runs = /* @__PURE__ */ new Map();
	constructor(store, tapes = null) {
		this.store = store;
		this.tapes = tapes;
		this.league = new League(store);
	}
	/** Opens a run; `day` is 0 for a free climb. Players live in different time zones, so neighbours of the UTC day are fine. */
	open(user, day, now = Date.now(), base = 0) {
		if (day && !(Math.abs(day - utcDay(now)) <= 1)) return "";
		for (const [k, r] of this.runs) if (now - r.at > RUN_TTL || r.user === user) this.runs.delete(k);
		const id = randomBytes(12).toString("hex");
		this.runs.set(id, {
			user,
			at: now,
			day,
			base
		});
		return id;
	}
	/** Goes on with an interrupted run. The clock starts anew, so the height it already has is taken from its tape and not on trust. */
	async reopen(user, day, tape, now = () => Date.now()) {
		const q = unpack(tape), got = q?.kind === "c" && q.n === day ? await this.tapes?.check(tape) : null;
		return this.open(user, day, now(), got?.metres ?? 0);
	}
	/** Closes a run once. Returns false for unknown, foreign or impossible results. `done` resolves when the tape of a record is in place. */
	done = Promise.resolve();
	submit(user, run, metres, now = Date.now(), tape = "") {
		const r = this.runs.get(run);
		if (!r || r.user !== user) return false;
		this.runs.delete(run);
		if (now - r.at > RUN_TTL || !Number.isInteger(metres) || metres < 1 || metres > (now - r.at) / 1e3 * MAX_SPEED + HEAD_START + r.base) return false;
		const fell = this.store.score(user, metres, r.day, now), slots = [...fell.best ? ["c"] : [], ...fell.day ? ["d" + r.day] : []];
		if (this.tapes) {
			for (const s of slots) this.tapes.drop(this.store.keyOf(user), s);
			if (r.day && slots.length) this.tapes.prune(r.day);
			if (tape && (slots.length || this.league.wants(user, r.day, metres, now))) this.done = this.keep(user, tape, metres, r.day, slots, now);
		}
		return true;
	}
	async keep(user, tape, metres, day, slots, at) {
		const q = unpack(tape), t = this.tapes, key = this.store.keyOf(user);
		if (q?.kind !== "c" || q.n !== day) return;
		for (let i = 0; t.full && i < 60; i++) await new Promise((ok) => setTimeout(ok, 2e3));
		const got = await t.check(tape);
		if (got?.metres !== metres) {
			console.log("a tape does not match its result:", metres, got?.metres);
			return;
		}
		this.league.add(user, day, metres, at);
		for (const s of slots) {
			const u = this.store.data.users[user];
			if ((s === "c" ? u?.best : u && this.store.data.days[day]?.[user])?.[0] === metres) await t.write(key, s, tape);
		}
	}
	/** A finished level: the server plays the tape and believes only its own eyes. */
	async pass(user, tape, now = Date.now()) {
		const q = unpack(tape), t = this.tapes;
		if (q?.kind !== "l" || !t) return null;
		const got = await t.check(tape), key = this.store.keyOf(user), slot = "l" + q.n;
		if (!got?.won) return null;
		if (this.store.passed(user, q.n, got.launches, got.ticks, now, !t.has(key, slot))) await t.write(key, slot, tape);
		return q.n;
	}
	passes(level, user) {
		const { users } = this.store.data, mine = users[user]?.friends ?? {}, t = this.tapes;
		const all = Object.keys(users).filter((id) => users[id].way?.[level] && t?.has(this.store.keyOf(id), "l" + level)).map((id) => ({
			id,
			w: users[id].way[level]
		})).sort((a, b) => a.w[0] - b.w[0] || a.w[1] - b.w[1] || a.w[2] - b.w[2]);
		const row = (q, i) => ({
			k: this.store.keyOf(q.id),
			look: this.store.lookOf(q.id),
			n: i + 1,
			name: users[q.id].name,
			v: q.w[0],
			t: Math.round(q.w[1] / 12) / 10,
			me: q.id === user,
			fr: !!mine[q.id],
			tp: true
		}), at = all.findIndex((q) => q.id === user);
		return {
			top: all.slice(0, 30).map(row),
			me: at < 0 ? null : row(all[at], at),
			total: all.length
		};
	}
	view(kind, day, user, friends, now = Date.now()) {
		if (kind === "week") return this.week(day, user, friends, now);
		const { users, days } = this.store.data, mine = users[user]?.friends ?? {}, today = days[day] ?? {};
		const value = (id) => {
			const u = users[id];
			return kind === "day" ? today[id] ?? [0, 0] : kind === "climb" ? u.best ?? [0, 0] : [u.cups ?? 0, 0];
		};
		const all = (kind === "day" ? Object.keys(today).filter((id) => users[id]) : Object.keys(users)).filter((id) => !friends || id === user || mine[id]).map((id) => ({
			id,
			v: value(id)
		})).filter((q) => q.v[0] > 0).sort((a, b) => b.v[0] - a.v[0] || a.v[1] - b.v[1]);
		const row = (q, i) => ({
			k: this.store.keyOf(q.id),
			look: this.store.lookOf(q.id),
			n: i + 1,
			name: users[q.id].name,
			v: q.v[0],
			me: q.id === user,
			fr: !!mine[q.id],
			...kind !== "rank" && this.tapes?.has(this.store.keyOf(q.id), kind === "day" ? "d" + day : "c") ? { tp: true } : {}
		});
		const at = all.findIndex((q) => q.id === user);
		return {
			top: all.slice(0, TOP).map(row),
			me: at < 0 ? null : row(all[at], at),
			total: all.length
		};
	}
	week(day, user, friends, now) {
		const { users, podium } = this.store.data, mine = users[user]?.friends ?? {}, w = weekOf(Math.abs(day - utcDay(now)) <= 1 ? day : utcDay(now));
		const all = this.league.table(w).filter((q) => !friends || q.id === user || mine[q.id]), at = all.findIndex((q) => q.id === user);
		const row = (q, i) => ({
			k: this.store.keyOf(q.id),
			look: this.store.lookOf(q.id),
			n: i + 1,
			name: users[q.id].name,
			v: q.v[0],
			days: q.days,
			me: q.id === user,
			fr: !!mine[q.id]
		});
		return {
			top: all.slice(0, TOP).map(row),
			me: at < 0 ? null : row(all[at], at),
			total: all.length,
			league: {
				week: w,
				ends: closeOf(w),
				...this.league.counting(w) ? { wait: true } : {},
				won: this.league.won(user),
				past: podium.top.filter((p) => users[p.id]).map((p) => ({
					k: this.store.keyOf(p.id),
					name: users[p.id].name,
					look: this.store.lookOf(p.id),
					v: p.v
				}))
			}
		};
	}
};
// src/net/rank.ts
/** Ranks of random duels. Shared by the game and the server, so both always agree on the numbers. */
/** Water grows: from a drop to a tsunami. */
const TIERS = [
	{
		ru: "Капля",
		en: "Droplet",
		at: 0,
		a: "#a9d3da",
		b: "#5c8f9b"
	},
	{
		ru: "Лужа",
		en: "Puddle",
		at: 100,
		a: "#e8a878",
		b: "#a3592b"
	},
	{
		ru: "Ручей",
		en: "Stream",
		at: 250,
		a: "#e6eef5",
		b: "#8ea6b8"
	},
	{
		ru: "Река",
		en: "River",
		at: 450,
		a: "#ffe07a",
		b: "#d08a12"
	},
	{
		ru: "Море",
		en: "Sea",
		at: 700,
		a: "#6ff0d8",
		b: "#118f94"
	},
	{
		ru: "Океан",
		en: "Ocean",
		at: 1e3,
		a: "#76b6ff",
		b: "#2b48d8"
	},
	{
		ru: "Цунами",
		en: "Tsunami",
		at: 1400,
		a: "#ff9df5",
		b: "#8a2be0"
	}
];
/** Steps inside a tier: III, II, I. */
const STEPS = 3;
function rankOf(cups) {
	let tier = 0;
	while (tier < TIERS.length - 1 && cups >= TIERS[tier + 1].at) tier++;
	const from = TIERS[tier].at;
	if (tier === TIERS.length - 1) return {
		tier,
		step: 0,
		from,
		to: from,
		p: 1
	};
	const next = TIERS[tier + 1].at, at = (k) => Math.round(from + (next - from) * k / STEPS);
	let k = 2;
	while (k > 0 && cups < at(k)) k--;
	return {
		tier,
		step: STEPS - k,
		from: at(k),
		to: at(k + 1),
		p: clamp((cups - at(k)) / (at(k + 1) - at(k)), 0, 1)
	};
}
const rankName = (cups, ru) => {
	const r = rankOf(cups), t = TIERS[r.tier];
	return `${ru ? t.ru : t.en}${r.step ? " " + "I".repeat(r.step) : ""}`;
};
/** Cups won or lost. Beating a stronger rival pays more, losing to one costs less. Beginners barely lose anything. */
function cupsFor(mine, theirs, win) {
	const edge = clamp(Math.round((theirs - mine) / 12), -12, 15);
	if (win) return 30 + edge;
	return -Math.min(mine, mine < TIERS[1].at ? 8 : 20 - Math.min(edge, 12));
}
// server/store.ts
/** Tiny JSON database: enough for tens of thousands of players, written atomically. */
/** The owner thinks in Moscow days. */
const ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newCode = (length = 6) => Array.from({ length }, () => ABC[randomInt(31)]).join("");
/** Lets a player point at another one without learning the Telegram id. */
const alias = (from, to) => createHash("sha256").update(`${from}>${to}`).digest("hex").slice(0, 12);
const dayOf = (ms) => Math.floor((ms + 108e5) / 864e5);
var Store = class {
	file;
	dirty = false;
	codes = /* @__PURE__ */ new Map();
	/** Profile keys both ways. */
	keys = /* @__PURE__ */ new Map();
	owners = /* @__PURE__ */ new Map();
	/** An invited newcomer has started to play. */
	onRef = () => {};
	data = {
		users: {},
		duels: 0,
		days: {},
		log: {},
		news: [],
		notices: [],
		salt: "",
		league: {},
		podium: {
			w: 0,
			top: []
		},
		dares: {
			made: 0,
			open: 0,
			play: 0,
			beat: 0
		}
	};
	constructor(file) {
		this.file = file;
		if (existsSync(file)) this.data = {
			...this.data,
			...JSON.parse(readFileSync(file, "utf8"))
		};
		for (const u of Object.values(this.data.users)) u.wins ??= Object.values(u.friends).reduce((s, [w]) => s + w, 0);
		for (const u of Object.values(this.data.users)) u.days ??= [.../* @__PURE__ */ new Set([dayOf(u.at), dayOf(u.seen)])];
		for (const [id, u] of Object.entries(this.data.users)) if (u.code) this.codes.set(u.code, id);
		if (!this.data.salt) {
			this.data.salt = randomBytes(16).toString("hex");
			this.dirty = true;
		}
		for (const id of Object.keys(this.data.users)) this.keyOf(id);
		setInterval(() => this.flush(), 3e3).unref();
	}
	/** Creates or refreshes a player; the traffic source and the inviter are remembered only once. */
	touch(id, name, lang, src = "", by = "") {
		const fresh = !this.data.users[id];
		if (fresh && id !== this.data.admin) this.data.news.push(id);
		const now = Date.now(), u = this.data.users[id] ??= {
			name,
			lang: "en",
			src,
			at: now,
			seen: now,
			friends: {}
		};
		u.name = name;
		u.lang = /^(ru|uk|be|kk|ky|uz|tg|hy|az)/.test(lang) ? "ru" : "en";
		u.seen = now;
		const d = dayOf(now), days = u.days ??= [];
		if (days[days.length - 1] !== d) {
			days.push(d);
			if (days.length > 180) days.shift();
		}
		const host = fresh && by !== id ? this.data.users[by] : void 0;
		if (host) {
			u.by = by;
			(host.refs ??= []).push(id);
			this.befriend(id, by);
		}
		this.dirty = true;
		return u;
	}
	/** The code a player puts into invitation links. */
	codeOf(id) {
		const u = this.data.users[id];
		if (!u) return "";
		if (!u.code) {
			do
				u.code = newCode();
			while (this.codes.has(u.code));
			this.codes.set(u.code, id);
			this.dirty = true;
		}
		return u.code;
	}
	/** Public key of a profile. Unlike a plain hash it cannot be turned back into a Telegram id. */
	keyOf(id) {
		let k = this.keys.get(id);
		if (!k) {
			k = createHmac("sha256", this.data.salt).update(id).digest("hex").slice(0, 16);
			this.keys.set(id, k);
			this.owners.set(k, id);
		}
		return k;
	}
	byKey(k) {
		const id = this.owners.get(k) ?? "";
		return this.data.users[id] ? id : "";
	}
	lookOf(id) {
		return this.data.users[id]?.look ?? [
			"drop",
			"",
			""
		];
	}
	setLook(id, look) {
		const u = this.data.users[id];
		if (u && String(u.look) !== String(look)) {
			u.look = look;
			this.dirty = true;
		}
	}
	placeOf(cups) {
		return cups ? 1 + Object.values(this.data.users).filter((q) => (q.cups ?? 0) > cups).length : 0;
	}
	profile(id, viewer, online) {
		const { users } = this.data, u = users[id], cups = u.cups ?? 0, vs = users[viewer]?.friends[id];
		let lv = 0;
		for (let b = u.pr?.lv ?? 0; b; b &= b - 1) lv++;
		return {
			k: this.keyOf(id),
			name: u.name,
			look: this.lookOf(id),
			me: id === viewer,
			fr: !!vs,
			...vs ? {
				on: online,
				vs,
				id
			} : {},
			...u.asks?.[viewer] ? { sent: true } : {},
			cups,
			peak: Math.max(u.peak ?? 0, cups),
			place: this.placeOf(cups),
			climb: u.best?.[0] ?? 0,
			lv,
			stars: u.pr?.stars ?? 0,
			wins: u.wins ?? 0
		};
	}
	byCode(code) {
		return this.codes.get(code) ?? "";
	}
	refs(id) {
		const { users } = this.data, u = users[id];
		return {
			code: this.codeOf(id),
			by: users[u?.by ?? ""]?.name ?? "",
			...users[u?.by ?? ""] ? { byLook: this.lookOf(u.by) } : {},
			list: (u?.refs ?? []).filter((r) => users[r]).slice(-100).map((r) => ({
				k: alias(r, id),
				name: users[r].name,
				ok: !!users[r].ok,
				look: this.lookOf(r)
			}))
		};
	}
	/** The inviter is rewarded for a friend who plays, not for a click. */
	settled(id) {
		const u = this.data.users[id];
		if (!u?.by || u.ok) return;
		u.ok = true;
		this.dirty = true;
		this.onRef(u.by, id);
	}
	today(now = Date.now()) {
		return this.data.log[dayOf(now)] ??= {
			d: 0,
			t: 0
		};
	}
	/** Adds time spent in the game. */
	spend(id, sec) {
		const u = this.data.users[id];
		if (!u || !(sec > 0)) return;
		u.time = (u.time ?? 0) + sec;
		u.seen = Date.now();
		this.today().t += sec;
		this.dirty = true;
	}
	/** Details the game reports about itself; everything is clamped, nothing is trusted for the leaderboards. */
	report(id, m) {
		const u = this.data.users[id], num = (v, max) => typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0;
		if (!u) return;
		if (typeof m.un === "string") u.un = /^\w{3,32}$/.test(m.un) ? m.un : void 0;
		if (typeof m.plat === "string" && /^[a-z_]{2,16}$/.test(m.plat)) u.plat = m.plat;
		if (m.open) u.opens = (u.opens ?? 0) + 1;
		if (Array.isArray(m.pr)) {
			const [lv, stars, drops, jumps, pops] = m.pr;
			u.pr = {
				lv: num(lv, 2 ** 30 - 1),
				stars: num(stars, 90),
				drops: num(drops, 1e7),
				jumps: num(jumps, 1e8),
				pops: num(pops, 1e7)
			};
		}
		this.dirty = true;
		if (u.pr && u.pr.lv > 0) this.settled(id);
	}
	/** Keeps the best result; `day` is 0 outside the daily route. Tells which records have fallen. */
	score(id, metres, day, at) {
		const fell = {
			best: false,
			day: false
		};
		const u = this.data.users[id], { days } = this.data;
		if (!u) return fell;
		if (metres > (u.best?.[0] ?? 0)) {
			u.best = [metres, at];
			fell.best = true;
		}
		if (day) {
			const d = days[day] ??= {};
			if (metres > (d[id]?.[0] ?? 0)) {
				d[id] = [metres, at];
				fell.day = true;
			}
			for (const k of Object.keys(days)) if (+k < day - 7) delete days[k];
		}
		this.dirty = true;
		return fell;
	}
	/** A checked passage of a level; true when it beats the player's own one: fewer launches, then less time. */
	passed(id, level, launches, ticks, at, force = false) {
		const u = this.data.users[id], was = u?.way?.[level];
		if (!u || was && !force && (was[0] < launches || was[0] === launches && was[1] <= ticks)) return false;
		(u.way ??= {})[level] = [
			launches,
			ticks,
			at
		];
		this.dirty = true;
		return true;
	}
	befriend(a, b) {
		const { users } = this.data;
		if (!users[a] || !users[b] || a === b) return;
		users[a].friends[b] ??= [0, 0];
		users[b].friends[a] ??= [0, 0];
		delete users[a].asks?.[b];
		delete users[b].asks?.[a];
		this.dirty = true;
	}
	/** Returns true when the offer is new and worth a message. */
	ask(from, to) {
		const { users } = this.data, u = users[to];
		if (!users[from] || !u || from === to || u.friends[from]) return false;
		if (u.asks?.[from]) return false;
		const at = Date.now();
		(u.asks ??= {})[from] = at;
		const all = Object.entries(u.asks).sort((a, b) => b[1] - a[1]);
		if (all.length > 30) u.asks = Object.fromEntries(all.slice(0, 30));
		this.data.notices.push({
			from,
			to,
			at,
			next: at,
			tries: 0
		});
		this.dirty = true;
		return true;
	}
	asks(id) {
		const { users } = this.data;
		return Object.entries(users[id]?.asks ?? {}).filter(([f]) => users[f]).sort((a, b) => b[1] - a[1]).map(([f]) => ({
			k: this.keyOf(f),
			look: this.lookOf(f),
			name: users[f].name,
			cups: users[f].cups ?? 0
		}));
	}
	/** Settles an offer by its key; returns the other player when they have become friends. */
	answer(id, key, yes) {
		const u = this.data.users[id], from = Object.keys(u?.asks ?? {}).find((f) => this.keyOf(f) === key);
		if (!u || !from) return "";
		delete u.asks[from];
		this.dirty = true;
		if (!yes || !this.data.users[from]) return "";
		this.befriend(id, from);
		const at = Date.now();
		this.data.notices.push({
			from: id,
			to: from,
			accepted: true,
			at,
			next: at,
			tries: 0
		});
		return from;
	}
	unfriend(a, b) {
		delete this.data.users[a]?.friends[b];
		delete this.data.users[b]?.friends[a];
		this.data.notices = this.data.notices.filter((n) => !n.accepted || !(n.to === a && n.from === b || n.to === b && n.from === a));
		this.dirty = true;
	}
	/** Erases a player everywhere, other people's friend lists included. */
	forget(id) {
		const { users, days } = this.data;
		if (users[id]?.code) this.codes.delete(users[id].code);
		delete users[id];
		this.data.news = this.data.news.filter((n) => n !== id);
		this.data.notices = this.data.notices.filter((n) => n.from !== id && n.to !== id);
		for (const u of Object.values(users)) {
			delete u.friends[id];
			delete u.asks?.[id];
			if (u.by === id) delete u.by;
			if (u.refs?.includes(id)) u.refs = u.refs.filter((r) => r !== id);
		}
		for (const d of [...Object.values(days), ...Object.values(this.data.league)]) delete d[id];
		this.data.podium.top = this.data.podium.top.filter((p) => p.id !== id);
		this.dirty = true;
		this.flush();
	}
	result(winner, loser) {
		this.data.duels++;
		this.today().d++;
		const w = this.data.users[winner]?.friends[loser], l = this.data.users[loser]?.friends[winner];
		if (w) w[0]++;
		const u = this.data.users[winner];
		if (u && this.data.users[loser]) u.wins = (u.wins ?? 0) + 1;
		if (l) l[1]++;
		this.dirty = true;
		this.settled(winner);
		this.settled(loser);
	}
	/** Characters have no user account, board entry or social activity. */
	rateBot(id, skin, win, played) {
		const u = this.data.users[id];
		if (!u) return null;
		const before = u.cups ?? 0;
		u.cups = Math.max(0, before + (win ? played ? 12 : 0 : -4));
		u.peak = Math.max(u.peak ?? 0, u.cups);
		u.rated = (u.rated ?? 0) + 1;
		if (win) u.wins = (u.wins ?? 0) + 1;
		const vs = (u.rivals ??= {})[skin] ??= [0, 0];
		vs[win ? 0 : 1]++;
		this.dirty = true;
		return {
			cups: u.cups,
			diff: u.cups - before
		};
	}
	/** Moves the cups of a random duel. Both players must be known to the server. */
	rate(winner, loser) {
		const w = this.data.users[winner], l = this.data.users[loser];
		if (!w || !l || w === l) return null;
		const a = w.cups ?? 0, b = l.cups ?? 0, won = cupsFor(a, b, true), lost = cupsFor(b, a, false);
		w.cups = a + won;
		l.cups = b + lost;
		w.peak = Math.max(w.peak ?? 0, w.cups);
		w.rated = (w.rated ?? 0) + 1;
		l.rated = (l.rated ?? 0) + 1;
		this.dirty = true;
		return {
			won,
			lost
		};
	}
	/** Counts what happens to challenges, without names. */
	dare(e) {
		this.data.dares[e]++;
		this.dirty = true;
	}
	setBell(id, on) {
		const u = this.data.users[id];
		if (u) {
			u.bell = on;
			this.dirty = true;
		}
	}
	/** Players who asked to be called for a fight and have not been bothered lately. */
	ringers(now, skip, limit = 8) {
		const out = Object.entries(this.data.users).filter(([id, u]) => u.bell && now - (u.rung ?? 0) > 108e5 && !skip(id)).sort((a, b) => b[1].seen - a[1].seen).slice(0, limit);
		for (const [, u] of out) u.rung = now;
		if (out.length) this.dirty = true;
		return out.map(([id]) => id);
	}
	stats() {
		const all = Object.values(this.data.users), day = Date.now() - 864e5, by = /* @__PURE__ */ new Map();
		for (const u of all) by.set(u.src, (by.get(u.src) ?? 0) + 1);
		return {
			users: all.length,
			fresh: all.filter((u) => u.at > day).length,
			active: all.filter((u) => u.seen > day).length,
			duels: this.data.duels,
			dares: this.data.dares,
			sources: [...by].sort((a, b) => b[1] - a[1]).slice(0, 30)
		};
	}
	told(ids) {
		const s = new Set(ids);
		this.data.news = this.data.news.filter((id) => !s.has(id));
		this.dirty = true;
	}
	/** Something in `data` was changed from outside: save it. */
	touched() {
		this.dirty = true;
	}
	setAdmin(id) {
		this.data.admin = id;
		this.dirty = true;
	}
	/** Everything the owner's dashboard shows. */
	admin(online) {
		const { users, log, duels } = this.data, today = dayOf(Date.now());
		return {
			now: Date.now(),
			today,
			duels,
			log: Object.entries(log).map(([d, v]) => [
				+d,
				v.d,
				Math.round(v.t)
			]),
			users: Object.entries(users).map(([id, u]) => ({
				id,
				name: u.name,
				un: u.un ?? "",
				lang: u.lang,
				src: u.src,
				plat: u.plat ?? "",
				at: u.at,
				seen: u.seen,
				on: online(id),
				days: u.days ?? [],
				opens: u.opens ?? 0,
				time: Math.round(u.time ?? 0),
				lv: u.pr?.lv ?? 0,
				stars: u.pr?.stars ?? 0,
				drops: u.pr?.drops ?? 0,
				jumps: u.pr?.jumps ?? 0,
				pops: u.pr?.pops ?? 0,
				best: u.best?.[0] ?? 0,
				wins: u.wins ?? 0,
				rank: rankName(u.cups ?? 0, true),
				cups: u.cups ?? 0,
				refs: (u.refs ?? []).filter((r) => users[r]?.ok).length,
				losses: Object.values(u.friends).reduce((s, [, l]) => s + l, 0),
				friends: Object.keys(u.friends).map((f) => users[f]?.name).filter(Boolean)
			})).sort((a, b) => b.seen - a.seen).slice(0, 5e3)
		};
	}
	flush() {
		if (!this.dirty) return;
		this.dirty = false;
		writeFileSync(this.file + ".tmp", JSON.stringify(this.data), { mode: 384 });
		renameSync(this.file + ".tmp", this.file);
	}
};
// server/dares.ts
/** Challenges: a finished climb behind a link, one small file each. The file name holds the whole index, so a restart needs nothing else. */
const LIFE = 5184e6;
/** The game records for almost a second more while the blob pops: real tapes end that much later than the run. */
const POP = 1.5 / STEP;
var Dares = class {
	dir;
	store;
	tapes;
	all = /* @__PURE__ */ new Map();
	/** Players whose run is being checked. */
	busy = /* @__PURE__ */ new Set();
	constructor(dir, store, tapes) {
		this.dir = dir;
		this.store = store;
		this.tapes = tapes;
		mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		for (const f of readdirSync(dir)) {
			const m = /^(\d+)-([A-Z0-9]{8})-([a-f0-9]{16})-(\d+)-(\d+)\.txt$/.exec(f);
			if (m) this.all.set(m[2], {
				v: +m[1],
				code: m[2],
				key: m[3],
				m: +m[4],
				at: +m[5]
			});
		}
		this.prune();
		setInterval(() => this.prune(), 36e5).unref();
	}
	file(d) {
		return join(this.dir, `${d.v}-${d.code}-${d.key}-${d.m}-${d.at}.txt`);
	}
	read(d) {
		return readFile(this.file(d), "utf8").catch(() => null);
	}
	remove(d) {
		this.all.delete(d.code);
		try {
			unlinkSync(this.file(d));
		} catch {}
	}
	/** Challenges of one player, the oldest first. */
	of(key) {
		return [...this.all.values()].filter((d) => d.key === key).sort((a, b) => a.at - b.at);
	}
	find(code, now = Date.now()) {
		const d = this.all.get(code);
		return d && now - d.at < LIFE ? d : null;
	}
	prune(now = Date.now()) {
		for (const d of [...this.all.values()]) if (now - d.at >= LIFE) this.remove(d);
	}
	forget(key) {
		for (const d of this.of(key)) this.remove(d);
	}
	/** Telegram id of the one who has sent this challenge. */
	author(code) {
		return this.store.byKey(this.find(code)?.key ?? "");
	}
	/** Puts a finished climb behind a code; the height is what the server sees itself. Otherwise the HTTP status of the refusal. */
	async create(user, tape, now = Date.now()) {
		const q = unpack(tape), u = this.store.data.users[user], key = this.store.keyOf(user);
		if (q?.kind !== "c" || !u) return 400;
		if (this.busy.has(user)) return 429;
		this.busy.add(user);
		try {
			for (const d of this.of(key)) if (d.v === 1 && this.find(d.code, now) && await this.read(d) === tape && this.all.has(d.code)) return d.code;
			if (this.tapes.full) return 429;
			const got = await this.tapes.check(tape);
			if (!got || got.metres < 1 || got.ticks > q.end + 2 || got.ticks < q.end - POP) return 400;
			if (this.store.data.users[user] !== u) return 400;
			for (const d of this.of(key).slice(0, -19)) this.remove(d);
			let code;
			do
				code = newCode(8);
			while (this.all.has(code));
			const d = {
				v: 1,
				code,
				key,
				m: got.metres,
				at: now
			}, file = this.file(d);
			writeFileSync(file + ".tmp", tape, { mode: 384 });
			renameSync(file + ".tmp", file);
			this.all.set(code, d);
			this.store.dare("made");
			return code;
		} finally {
			this.busy.delete(user);
		}
	}
	/** What a link shows, with the author's present name and look; `viewer` is empty for strangers. Otherwise the HTTP status. */
	async view(code, viewer, now = Date.now()) {
		const d = this.find(code, now);
		if (!d) return 404;
		if (d.v !== 1) return 410;
		const t = await this.read(d), by = this.all.has(code) ? this.store.byKey(d.key) : "";
		if (!t || !by) return 404;
		if (by !== viewer) this.store.dare("open");
		return {
			t,
			m: d.m,
			name: this.store.data.users[by].name,
			look: this.store.lookOf(by),
			me: by === viewer
		};
	}
	/** The author's own attempts say nothing about the link. */
	mark(code, viewer, e) {
		const by = this.author(code);
		if (by && by !== viewer) this.store.dare(e);
	}
};
// server/news.ts
/** A crowd arrives as one message with this many names. */
const SHOWN = 15;
/** The game reports the phone type and the username a moment after the first visit. */
const SETTLE = 4e3;
const GAP = 1e4;
const RETRY = 6e4;
var News = class {
	busy = false;
	next = 0;
	store;
	send;
	constructor(store, send) {
		this.store = store;
		this.send = send;
	}
	/** Called every few seconds. Players leave the queue only after Telegram has accepted the message. */
	async tick(linked, now = Date.now()) {
		const { users, admin, news } = this.store.data;
		if (!linked || !admin || this.busy || now < this.next) return;
		const ids = news.filter((id) => users[id] && now - users[id].at >= SETTLE);
		if (!ids.length) return;
		this.busy = true;
		try {
			const fresh = ids.slice(0, SHOWN).map((id) => {
				const u = users[id];
				return {
					id,
					name: u.name,
					un: u.un ?? "",
					src: u.src,
					plat: u.plat ?? "",
					lang: u.lang
				};
			});
			const ok = await this.send({
				fresh,
				more: ids.length - fresh.length,
				users: Object.keys(users).length
			});
			if (ok) this.store.told(ids);
			this.next = now + (ok ? GAP : RETRY);
		} finally {
			this.busy = false;
		}
	}
};
// server/friend-notices.ts
/** A live game connection doesn't mean the player saw the request.
* The bot gets the same offers even while the app is open. */
var FriendNotices = class {
	sending = /* @__PURE__ */ new Set();
	store;
	send;
	constructor(store, send) {
		this.store = store;
		this.send = send;
	}
	async tick(linked, now = Date.now(), accepts = linked) {
		const data = this.store.data, { users, notices } = data;
		if (!notices.length) return;
		data.notices = notices.filter((n) => users[n.from] && now - n.at < 864e5 && (n.accepted ? users[n.to]?.friends[n.from] : users[n.to]?.asks?.[n.from] === n.at));
		if (notices.length !== data.notices.length) this.store.touched();
		const n = data.notices.find((q) => (q.accepted ? accepts : linked) && q.next <= now && !this.sending.has(q.to));
		if (!n) return;
		this.sending.add(n.to);
		try {
			if (await this.send(n.to, users[n.from].name, users[n.to].lang === "ru", n.accepted ? "accepted" : "pal") || ++n.tries >= 3) data.notices = data.notices.filter((q) => q !== n);
			else n.next = now + (n.tries === 1 ? 12e4 : 6e5);
			this.store.touched();
		} finally {
			this.sending.delete(n.to);
		}
	}
};
const HALF_DAY = 432e5;
const MSK = 108e5;
/** Two loved classics and three fresh ones; neighbouring sets never share a reaction. */
function setOf(now) {
	const p = Math.floor((now + MSK) / HALF_DAY), fresh = 15;
	const pick = (k) => 5 + k * 4 % fresh;
	return [
		2 * p % 5,
		pick(3 * p),
		(2 * p + 1) % 5,
		pick(3 * p + 1),
		pick(3 * p + 2)
	];
}
const TOUCH = 49.4;
/** Ticks a knocked blob cannot be knocked again, so nobody gets juggled. */
const SAFE = 90;
/** Ticks both ignore each other after a contact: one hit is one hit. */
const REST = 10;
/** Own inputs act 25 ms later: nobody notices, but the rival's phone gets a head start and rewinds less. */
const DELAY = 3;
const SNAP = 4;
const HISTORY = 64;
const KEYS = [
	"x",
	"y",
	"vx",
	"vy",
	"lx",
	"ly",
	"nx",
	"ny",
	"slide",
	"charge",
	"lock",
	"launches",
	"pcd",
	"stuckT",
	"airT",
	"ox",
	"oy",
	"gems",
	"dead",
	"at",
	"cannon",
	"lastBody"
];
const OWN = [
	"spent",
	"metres",
	"safe",
	"deadAt"
];
/** Everything that belongs to one player; swapped in and out of the simulation. */
var Fighter = class {
	x = 0;
	y = 0;
	vx = 0;
	vy = 0;
	lx = 0;
	ly = 0;
	nx = 0;
	ny = -1;
	slide = 0;
	charge = 0;
	lock = 0;
	launches = 0;
	pcd = 0;
	stuckT = 0;
	airT = 0;
	ox = 0;
	oy = 0;
	gems = 0;
	dead = false;
	at = null;
	cannon = null;
	lastBody = null;
	spent = 0;
	metres = 0;
	safe = 0;
	deadAt = -1;
};
function copy(from, to) {
	const a = from, b = to;
	for (const k of KEYS) b[k] = a[k];
	for (const k of OWN) b[k] = a[k];
}
/** Both blobs need free sky at the start: whatever hangs low over their heads goes away. */
function clearStart(b) {
	const s = b.sim, home = s.bodies[0], low = new Set(s.bodies.filter((o) => o !== home && [-110, 110].some((x) => near(o, x, -110, 125))));
	s.bodies = s.bodies.filter((o) => !low.has(o));
	s.hazards = s.hazards.filter((h) => !(h.body && low.has(h.body)) && [-110, 110].every((x) => hyp(h.x - x, h.y + 110) > 200));
}
var DuelSim = class {
	sim = new Sim();
	/** Next tick to simulate. */
	tick = 0;
	f = [new Fighter(), new Fighter()];
	side;
	/** First tick at which launches are allowed. */
	go;
	/** New things to show; the game drains it every frame. */
	out = [];
	/** Rival ticks known completely: nothing before this can change any more. */
	heard = 0;
	/** Diagnostics: rewinds, replayed ticks and forced corrections. */
	stats = {
		rewinds: 0,
		replayed: 0,
		fixes: 0
	};
	over = false;
	/** Training: the rival lives on this very phone, so everything is known at once. */
	local = false;
	onChunk = () => {};
	onDrop = () => {};
	seed;
	t0;
	rest = 0;
	inputs = [];
	mine = [];
	acked = 0;
	got = 0;
	snaps = [];
	shown = [];
	fixes = /* @__PURE__ */ new Map();
	chunks = /* @__PURE__ */ new Map();
	dyn = [];
	low = 0;
	high = -1;
	gooEnd = 0;
	constructor(seed, side, ms, onChunk, onDrop) {
		this.seed = seed;
		this.side = side;
		this.t0 = -ms / 1e3;
		this.go = Math.ceil(ms / 1e3 / STEP);
		if (onChunk) this.onChunk = onChunk;
		if (onDrop) this.onDrop = onDrop;
		this.sim.air = 1;
		this.sim.occupants = this.f;
		this.f.forEach((p, i) => {
			p.x = p.ox = i ? 110 : -110;
			p.y = p.oy = -30;
		});
		this.window();
		this.use(side);
	}
	get time() {
		return this.t0 + this.tick * STEP;
	}
	goo() {
		return this.over ? this.gooEnd : duelGoo(this.time);
	}
	ammo(side = this.side) {
		return this.f[side].gems - this.f[side].spent;
	}
	/** Final for both phones: every rival input up to this tick is known. */
	settled(tick) {
		return this.heard > tick;
	}
	use(i) {
		const s = this.sim, p = this.f[i];
		for (const k of KEYS) s[k] = p[k];
	}
	keep(i) {
		const s = this.sim, p = this.f[i];
		for (const k of KEYS) p[k] = s[k];
	}
	/** Chunks appear long before anyone can touch them, so the moment they are added never matters. */
	window() {
		const top = Math.min(this.f[0].y, this.f[1].y), high = Math.max(this.high, Math.floor(Math.max(0, -top) / CLIMB_CHUNK) + 2);
		const low = Math.max(this.low, Math.floor(Math.max(0, -this.goo()) / CLIMB_CHUNK) - 2);
		if (high === this.high && low === this.low) return;
		for (let i = this.high + 1; i <= high; i++) {
			const b = climbChunk(i, this.seed);
			if (!i) clearStart(b);
			this.chunks.set(i, b);
			this.onChunk(b);
		}
		for (let i = this.low; i < low; i++) {
			const b = this.chunks.get(i);
			this.chunks.delete(i);
			if (b) this.onDrop(b);
		}
		this.high = high;
		this.low = low;
		const s = this.sim, all = [...this.chunks.values()];
		for (const f of [
			"bodies",
			"hazards",
			"lasers",
			"picks",
			"wells"
		]) s[f] = all.flatMap((b) => b.sim[f]);
		this.dyn = s.bodies.filter((b) => b.kind === "barrel" || b.kind === "rocket" || b.crumble);
	}
	save() {
		const s = this.snaps.length >= HISTORY ? this.snaps.shift() : {
			tick: 0,
			f: [new Fighter(), new Fighter()],
			rest: 0,
			bodies: [],
			bn: [],
			picks: [],
			pn: []
		};
		s.tick = this.tick;
		s.rest = this.rest;
		copy(this.f[0], s.f[0]);
		copy(this.f[1], s.f[1]);
		s.bodies = this.dyn;
		s.picks = this.sim.picks;
		let i = 0;
		for (const b of s.bodies) {
			const n = s.bn;
			n[i++] = b.x;
			n[i++] = b.y;
			n[i++] = b.a;
			n[i++] = b.vx;
			n[i++] = b.vy;
			n[i++] = b.w;
			n[i++] = +b.off;
			n[i++] = b.tm;
			n[i++] = b.st;
		}
		i = 0;
		for (const p of s.picks) {
			s.pn[i++] = +p.off;
			s.pn[i++] = p.tm;
		}
		this.snaps.push(s);
	}
	load(s) {
		this.tick = s.tick;
		this.rest = s.rest;
		copy(s.f[0], this.f[0]);
		copy(s.f[1], this.f[1]);
		let i = 0;
		for (const b of s.bodies) {
			const n = s.bn;
			b.x = n[i++];
			b.y = n[i++];
			b.a = n[i++];
			b.vx = n[i++];
			b.vy = n[i++];
			b.w = n[i++];
			b.off = !!n[i++];
			b.tm = n[i++];
			b.st = n[i++];
			b.ca = this.sim.cos(b.a);
			b.sa = this.sim.sin(b.a);
		}
		i = 0;
		for (const p of s.picks) {
			p.off = !!s.pn[i++];
			p.tm = s.pn[i++];
		}
		this.sim.t = this.t0 + (this.tick - 1) * STEP + STEP;
		this.sim.settle();
	}
	/** Rewinds to the last snapshot not later than `tick`, then replays to the present. */
	replay(tick) {
		const now = this.tick;
		if (tick >= now) return;
		while (this.snaps.length > 1 && this.snaps[this.snaps.length - 1].tick > tick) this.snaps.pop();
		const s = this.snaps[this.snaps.length - 1];
		if (!s) return;
		for (const e of this.shown) if (e.tick >= s.tick) e.live = false;
		this.load(s);
		this.snaps.pop();
		this.stats.rewinds++;
		this.stats.replayed += now - this.tick;
		while (this.tick < now) this.step();
		this.use(this.side);
	}
	advance(tick) {
		while (this.tick < tick) this.step();
		if (this.local) this.heard = this.tick + DELAY;
		this.use(this.side);
	}
	/** An input of the training rival. */
	inject(kind, dx = 0, dy = 0, p = 0) {
		this.add({
			tick: this.tick + DELAY,
			side: 1 - this.side,
			kind,
			dx,
			dy,
			p
		});
		this.trim();
	}
	/** Where a launch of the given blob would go. */
	aim(side, dx, dy, p, out) {
		this.use(side);
		const n = this.sim.preview(dx, dy, p, out);
		this.use(this.side);
		return n;
	}
	trim() {
		const old = this.snaps[0]?.tick ?? 0;
		if (this.inputs.length > 60) this.inputs = this.inputs.filter((i) => i.tick >= old);
	}
	step() {
		const s = this.sim, T = this.tick;
		if (T % SNAP === 0) this.save();
		const fix = this.fixes.get(T);
		if (fix) this.adopt(1 - this.side, fix);
		s.t = this.time;
		for (const i of this.inputs) if (i.tick === T) this.apply(i);
		this.window();
		s.stepWorld(STEP);
		this.collect(-1);
		const goo = this.over ? this.gooEnd : duelGoo(s.t);
		for (let i = 0; i < 2; i++) {
			const p = this.f[i], was = p.dead;
			this.use(i);
			s.stepPlayer(STEP);
			if (!s.dead) {
				if (Math.abs(s.x) > 540 && !s.at) {
					s.x = clamp(s.x, -540, 540);
					if (s.vx * s.x > 0) s.vx *= -.65;
				}
				if (s.y > goo - 12) {
					if (this.over) {
						s.at = null;
						s.y = goo - 12;
						s.vy = -900;
					} else {
						s.dead = true;
						s.at = s.cannon = null;
					}
				}
			}
			this.keep(i);
			if (p.safe > 0) p.safe--;
			if (p.dead && !was) p.deadAt = T;
			if (!p.dead) p.metres = Math.max(p.metres, Math.floor((-20 - p.y) / 30));
			this.collect(i);
		}
		this.clash();
		this.tick++;
	}
	apply(i) {
		const p = this.f[i.side];
		if (p.dead || this.tick < this.go) return;
		if (i.kind === 1) {
			if (this.ammo(i.side) < 4) return;
			p.spent += 4;
			this.show({
				type: "ink",
				x: p.x,
				y: p.y,
				nx: 0,
				ny: -1,
				v: 0
			}, i.side);
			return;
		}
		this.use(i.side);
		this.sim.launch(i.dx, i.dy, i.p);
		this.keep(i.side);
		this.collect(i.side);
	}
	collect(side) {
		const e = this.sim.events;
		for (const q of e) this.show(q, side);
		e.length = 0;
	}
	/** Replayed moments that were already shown stay silent, even if they moved by a few ticks. */
	show(e, side) {
		const old = this.shown.find((q) => !q.live && q.side === side && q.type === e.type && Math.abs(q.tick - this.tick) < 16);
		if (old) {
			old.live = true;
			old.tick = this.tick;
			return;
		}
		this.shown.push({
			side,
			type: e.type,
			tick: this.tick,
			live: true
		});
		if (this.shown.length > 160) this.shown.splice(0, 60);
		this.out.push({
			...e,
			side,
			tick: this.tick
		});
	}
	clash() {
		if (this.rest > 0) {
			this.rest--;
			return;
		}
		const [a, b] = this.f;
		if (a.dead || b.dead || a.cannon || b.cannon || a.at && b.at || this.over) return;
		const dx = b.x - a.x, dy = b.y - a.y, d = hyp(dx, dy);
		if (d >= TOUCH) return;
		const nx = d > .01 ? dx / d : 1, ny = d > .01 ? dy / d : 0;
		const closing = (a.vx - b.vx - this.ground(b, 0) + this.ground(a, 0)) * nx + (a.vy - b.vy - this.ground(b, 1) + this.ground(a, 1)) * ny;
		if (closing <= 0) return;
		this.rest = REST;
		const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
		if (!a.at && !b.at) {
			const va = a.vx * nx + a.vy * ny, vb = b.vx * nx + b.vy * ny, push = Math.max(0, 260 - closing) / 2, gap = (TOUCH - d) / 2;
			const ka = vb - va - push, kb = va - vb + push;
			a.vx += nx * ka;
			a.vy += ny * ka;
			b.vx += nx * kb;
			b.vy += ny * kb;
			a.x -= nx * gap;
			a.y -= ny * gap;
			b.x += nx * gap;
			b.y += ny * gap;
			a.charge = Math.max(1, a.charge);
			b.charge = Math.max(1, b.charge);
			this.show({
				type: closing >= 380 ? "clash" : "bump",
				x: cx,
				y: cy,
				nx,
				ny,
				v: closing,
				id: -1
			}, -1);
			return;
		}
		const ai = a.at ? 1 : 0, hit = this.f[ai], vic = this.f[1 - ai], k = ai ? -1 : 1, mx = nx * k, my = ny * k;
		hit.x = vic.x - mx * TOUCH;
		hit.y = vic.y - my * TOUCH;
		hit.charge = Math.max(1, hit.charge);
		if (closing < 380 || vic.safe > 0) {
			const back = Math.max(closing * 1.45, closing + 200);
			hit.vx -= mx * back;
			hit.vy -= my * back;
			this.show({
				type: "bump",
				x: cx,
				y: cy,
				nx: mx,
				ny: my,
				v: closing,
				id: 1 - ai
			}, -1);
			return;
		}
		let ox = mx, oy = my;
		if (mx * vic.nx + my * vic.ny < .25) {
			const tx = -vic.ny, ty = vic.nx, along = mx * tx + my * ty;
			const way = Math.abs(along) > .12 ? Math.sign(along) : Math.sign(hit.vx * tx + hit.vy * ty) || (vic.x > 0 ? -1 : 1) * (Math.sign(tx) || 1);
			ox = tx * way * .8 + vic.nx * .6;
			oy = ty * way * .8 + vic.ny * .6;
		}
		const v = clamp(closing * .9 + 120, 520, 980), gx = this.ground(vic, 0), gy = this.ground(vic, 1);
		hit.vx -= mx * closing;
		hit.vy -= my * closing;
		vic.lastBody = vic.at;
		vic.at = null;
		vic.lock = .16;
		vic.stuckT = vic.airT = 0;
		vic.vx = ox * v + gx;
		vic.vy = oy * v + gy;
		vic.charge = Math.max(1, vic.charge);
		vic.safe = SAFE;
		this.show({
			type: "clash",
			x: cx,
			y: cy,
			nx: ox,
			ny: oy,
			v: closing,
			id: 1 - ai
		}, -1);
	}
	/** Speed of the surface a blob holds on to. */
	ground(p, axis) {
		const b = p.at;
		return b ? axis ? b.vy + b.w * (p.x - b.x) : b.vx - b.w * (p.y - b.y) : 0;
	}
	/** Registers an own input; it takes effect a blink later on both phones. */
	input(kind, dx = 0, dy = 0, p = 0) {
		const q = (v) => Math.round(v * 1e4) / 1e4;
		const i = {
			tick: this.tick + DELAY,
			side: this.side,
			kind,
			dx: q(dx),
			dy: q(dy),
			p: q(p)
		};
		this.mine.push(i);
		this.add(i);
	}
	add(i) {
		this.inputs.push(i);
		this.inputs.sort((a, b) => a.tick - b.tick || a.side - b.side);
	}
	/** Every packet repeats all inputs the rival has not confirmed, so losing one costs nothing. */
	packet(round, lead) {
		let s = [];
		for (let i = this.snaps.length - 1; i >= 0; i--) {
			const q = this.snaps[i], p = q.f[this.side];
			if (q.tick > this.heard) continue;
			if (!p.dead) s = [
				q.tick,
				p.x,
				p.y,
				p.vx,
				p.vy,
				p.at ? 1 : 0,
				p.charge,
				p.gems
			];
			break;
		}
		return {
			t: "n",
			r: round,
			k: this.tick + DELAY,
			a: this.got,
			f: this.acked,
			q: this.mine.slice(this.acked, this.acked + 40).map((i) => [
				i.tick,
				i.kind,
				i.dx,
				i.dy,
				i.p
			]),
			s,
			l: Math.round(lead * 10) / 10,
			m: this.f[this.side].metres
		};
	}
	receive(m) {
		if (this.over) return;
		this.acked = Math.max(this.acked, Math.min(m.a, this.mine.length));
		let from = 1e400;
		m.q.forEach(([tick, kind, dx, dy, p], n) => {
			if (m.f + n !== this.got) return;
			this.got++;
			const at = Math.max(tick, this.snaps[0]?.tick ?? 0);
			this.add({
				tick: at,
				side: 1 - this.side,
				kind,
				dx,
				dy,
				p
			});
			from = Math.min(from, at);
		});
		if (m.f <= this.got) this.heard = Math.max(this.heard, m.k);
		if (from < this.tick) this.replay(from);
		this.verify(m.s);
		const old = this.snaps[0]?.tick ?? 0;
		this.trim();
		for (const k of this.fixes.keys()) if (k < old) this.fixes.delete(k);
	}
	/** Safety net: each player is the authority on own position, should the two worlds ever disagree. */
	verify(s) {
		if (s.length < 8 || this.fixes.has(s[0])) return;
		const p = this.snaps.find((n) => n.tick === s[0])?.f[1 - this.side];
		if (!p || !p.dead && hyp(p.x - s[1], p.y - s[2]) < 3 && !!p.at === !!s[5]) return;
		this.stats.fixes++;
		this.fixes.set(s[0], s);
		this.replay(s[0]);
	}
	adopt(side, s) {
		const p = this.f[side];
		p.x = p.ox = s[1];
		p.y = p.oy = s[2];
		p.vx = s[3];
		p.vy = s[4];
		p.charge = s[6];
		p.gems = s[7];
		p.dead = false;
		p.deadAt = -1;
		p.at = p.cannon = null;
		if (!s[5]) return;
		let best = 36;
		for (const b of this.sim.bodies) {
			if (b.off || !near(b, p.x, p.y, best)) continue;
			const d = closest(b, p.x, p.y);
			if (d < best) {
				best = d;
				p.at = b;
			}
		}
		if (p.at) {
			const b = p.at, dx = p.x - b.x, dy = p.y - b.y;
			p.lx = dx * b.ca + dy * b.sa;
			p.ly = -dx * b.sa + dy * b.ca;
			p.vx = p.vy = 0;
		}
	}
	/** The server has decided the round: no more deaths, no more corrections, the survivor may dance. */
	finish() {
		this.gooEnd = this.goo();
		this.over = true;
		this.sim.immune = true;
	}
};
// src/game/brain.ts
const ANGLES = 36;
const POWERS = [
	1,
	.78,
	.55
];
const POINTS = 64;
var Brain = class {
	d;
	side;
	r;
	path = /* @__PURE__ */ new Float32Array(128);
	/** The search is spread over frames: phones have better things to do. */
	step = 0;
	best = -1e400;
	shot = null;
	wait = .4;
	was = false;
	/** Height of the last take-off and how many jumps in a row have led nowhere: a stuck bot gets creative. */
	from = 0;
	stale = 0;
	style;
	skill;
	constructor(d, side, seed, style, cups = 0) {
		this.d = d;
		this.side = side;
		this.r = rng(seed ^ 24301);
		this.style = style;
		this.skill = style ? clamp(cups / 1e3, 0, 1) : .6;
	}
	play(kind, x = 0, y = 0, p = 0) {
		if (this.side === this.d.side) this.d.input(kind, x, y, p);
		else this.d.inject(kind, x, y, p);
	}
	think(dt) {
		const { d } = this, me = d.f[this.side], foe = d.f[1 - this.side];
		if (d.over || me.dead || d.tick < d.go) return;
		const free = !me.at && !me.cannon;
		if (!(!!me.at || !!me.cannon || free && me.charge > 0 && me.vy > 60)) {
			this.was = false;
			return;
		}
		if (!this.was) {
			this.was = true;
			this.reset();
			const lead = me.metres - foe.metres, hot = d.goo() - me.y < 380;
			this.wait = free ? .08 + this.r() * .2 : clamp(.5 + lead * .05 + this.r() * .6, .28, 1.7) * (hot ? .45 : 1);
			if (this.style) this.wait *= (1.45 - this.skill * .7) * (this.style === "swift" ? .72 : this.style === "precise" ? 1.18 : 1);
		}
		this.wait -= dt;
		for (let i = 0; i < 8; i++) this.look();
		if (this.wait > 0 || this.step < ANGLES * POWERS.length) return;
		if (d.ammo(this.side) >= 4 && this.r() < (this.style === "ink" ? .88 : .35)) this.play(1);
		const s = this.shot;
		this.was = false;
		if (!s) return;
		const error = this.style ? (.38 - this.skill * .3) * (this.style === "precise" ? .65 : 1) : .13;
		const a = Math.atan2(s[1], s[0]) + (this.r() - .5) * error, p = clamp(s[2] * (.95 + this.r() * .1), .05, 1);
		this.play(0, Math.cos(a), Math.sin(a), p);
	}
	reset() {
		const y = this.d.f[this.side].y;
		if (this.d.f[this.side].at) {
			this.stale = y < this.from - 40 ? 0 : this.stale + 1;
			this.from = y;
		}
		this.step = 0;
		this.best = -1e400;
		this.shot = null;
	}
	look() {
		if (this.step >= ANGLES * POWERS.length) return;
		const k = this.step++, { d, path } = this, me = d.f[this.side], a = k % ANGLES / ANGLES * TAU, p = POWERS[Math.floor(k / ANGLES)];
		const dx = Math.cos(a), dy = Math.sin(a);
		if (me.at && dx * me.nx + dy * me.ny < .1) return;
		const n = d.aim(this.side, dx, dy, p, path), x = path[n * 2 - 2], y = path[n * 2 - 1];
		let score = me.y - y + this.r() * (60 + this.stale * 260);
		if (Math.abs(x) > 540) score -= 400;
		if (n >= POINTS) score -= this.style === "bold" ? 120 : 700;
		else for (const b of d.sim.bodies) if (!b.off && near(b, x, y, 32) && closest(b, x, y) < 34) {
			if (b.kind === "mushroom") score -= 250;
			else if (this.sharp(b, x, y)) score -= 5e3;
		}
		for (let i = 0; i < n; i += 2) {
			const X = path[i * 2], Y = path[i * 2 + 1];
			for (const h of d.sim.hazards) if (Math.hypot(h.x - X, h.y - Y) < h.r + 26 + 24) score -= 260;
			for (const l of d.sim.lasers) if (Math.abs(l.y1 - Y) < 30 && laserOn(l, d.sim.t + i / 60)) score -= 260;
		}
		if (y > d.goo() - 120) score -= 3e3;
		if (score > this.best) {
			this.best = score;
			this.shot = [
				dx,
				dy,
				p
			];
		}
	}
	/** Is the surface next to the point covered with spikes? */
	sharp(b, x, y) {
		let least = 1e400, mat = 0;
		const px = (x - b.x) * b.ca + (y - b.y) * b.sa, py = -(x - b.x) * b.sa + (y - b.y) * b.ca;
		for (let i = 0; i < b.n; i++) {
			const j = (i + 1) % b.n, mx = (b.pts[i * 2] + b.pts[j * 2]) / 2, my = (b.pts[i * 2 + 1] + b.pts[j * 2 + 1]) / 2, q = Math.hypot(mx - px, my - py);
			if (q < least) {
				least = q;
				mat = b.mats[i];
			}
		}
		return mat === 3;
	}
};
// server/rivals.ts
const roster = [
	[
		"Артём",
		"Alex",
		"lime",
		"cap",
		"leaf",
		"swift",
		145,
		210,
		184,
		18,
		46,
		27
	],
	[
		"Даня",
		"Dan",
		"milk",
		"chef",
		"",
		"precise",
		230,
		310,
		265,
		22,
		58,
		42
	],
	[
		"Кирилл",
		"Kyle",
		"neon",
		"phones",
		"bolt",
		"ink",
		390,
		460,
		342,
		26,
		71,
		68
	],
	[
		"Макс",
		"Max",
		"lava",
		"horns",
		"fire",
		"bold",
		520,
		610,
		418,
		28,
		77,
		94
	],
	[
		"Алиса",
		"Alice",
		"bubble",
		"cat",
		"heart",
		"swift",
		180,
		240,
		215,
		20,
		54,
		31
	],
	[
		"Егор",
		"Ethan",
		"frost",
		"viking",
		"snow",
		"precise",
		440,
		510,
		386,
		27,
		74,
		81
	],
	[
		"Никита",
		"Nick",
		"ink",
		"top",
		"bubble",
		"ink",
		295,
		360,
		290,
		24,
		63,
		53
	],
	[
		"Дима",
		"Jake",
		"honey",
		"cowboy",
		"",
		"bold",
		120,
		175,
		148,
		14,
		35,
		19
	],
	[
		"Влад",
		"Vlad",
		"ghost",
		"prop",
		"snow",
		"swift",
		350,
		420,
		312,
		25,
		67,
		61
	],
	[
		"Соня",
		"Sofia",
		"galaxy",
		"wizard",
		"star",
		"precise",
		610,
		720,
		485,
		30,
		86,
		118
	],
	[
		"Лиза",
		"Liza",
		"mint",
		"sprout",
		"leaf",
		"ink",
		95,
		140,
		126,
		12,
		31,
		14
	],
	[
		"Рома",
		"Ryan",
		"cherry",
		"cone",
		"fire",
		"bold",
		260,
		330,
		244,
		21,
		55,
		45
	],
	[
		"Илья",
		"Liam",
		"storm",
		"pirate",
		"bolt",
		"swift",
		485,
		560,
		405,
		29,
		80,
		88
	],
	[
		"Тёма",
		"Tim",
		"grape",
		"shroom",
		"",
		"precise",
		165,
		220,
		172,
		16,
		41,
		24
	],
	[
		"Саша",
		"Sasha",
		"tide",
		"coral",
		"bubble",
		"ink",
		320,
		390,
		298,
		23,
		62,
		57
	],
	[
		"Полина",
		"Chloe",
		"melon",
		"duck",
		"rainbow",
		"bold",
		210,
		285,
		230,
		19,
		50,
		36
	],
	[
		"Маша",
		"Maya",
		"aurora",
		"halo",
		"star",
		"swift",
		575,
		660,
		452,
		30,
		83,
		107
	],
	[
		"Ксюша",
		"Kate",
		"peach",
		"hearts",
		"heart",
		"precise",
		135,
		190,
		160,
		15,
		39,
		22
	],
	[
		"Ваня",
		"Evan",
		"toxic",
		"party",
		"bolt",
		"ink",
		415,
		495,
		364,
		27,
		72,
		74
	],
	[
		"Настя",
		"Zoe",
		"void",
		"unicorn",
		"rainbow",
		"bold",
		690,
		780,
		536,
		30,
		88,
		142
	]
];
const bySkin = new Map(roster.map((entry) => [entry[2], entry]));
function botEntry(skin) {
	return bySkin.get(skin);
}
function opponent(ru, cups, previous, history, keyOf) {
	const pool = roster.filter((q) => "bot-" + q[2] !== previous);
	const [name, en, skin, hat, trail, style] = pool[randomInt(pool.length)];
	const id = "bot-" + skin;
	return {
		id,
		...keyOf ? { k: keyOf(id) } : {},
		name: ru ? name : en,
		skin,
		hat,
		trail,
		cups: Math.max(0, cups + randomInt(-40, 41)),
		tg: true,
		bot: {
			style,
			vs: [...history?.[skin] ?? [0, 0]]
		}
	};
}
function botProfile(skin, k, ru, matchedCups, placeOf, vs, sent) {
	const e = bySkin.get(skin);
	if (!e) return null;
	const [name, en, s, hat, trail, , baseCups, basePeak, climb, lv, stars, wins] = e;
	const cups = matchedCups ?? baseCups;
	const peak = Math.max(basePeak, cups);
	return {
		k,
		name: ru ? name : en,
		look: [
			s,
			hat,
			trail
		],
		me: false,
		fr: false,
		...vs && vs[0] + vs[1] ? { vs } : {},
		...sent ? { sent: true } : {},
		cups,
		peak,
		place: placeOf(cups),
		climb,
		lv,
		stars,
		wins: wins + (vs?.[1] ?? 0)
	};
}
/** Seat 1 runs on the server. Only a player's inputs can affect the outcome. */
var BotRound = class {
	brain;
	sim;
	lead = -9999;
	sent = -100;
	death = -1;
	constructor(seed, ms, style, cups) {
		this.sim = new DuelSim(seed, 1, ms);
		this.brain = new Brain(this.sim, 1, seed, style, cups);
	}
	receive(m) {
		const d = this.sim;
		if (!Number.isInteger(m.a) || !Number.isInteger(m.f) || m.a < 0 || m.f < 0 || m.k > d.tick + 120) return;
		if (m.q.some(([t, kind, x, y, p]) => !Number.isInteger(t) || t < 0 || t > m.k || kind !== 1 && (kind !== 0 || Math.hypot(x, y) > 1.001 || p < 0 || p > 1))) return;
		d.receive({
			...m,
			s: []
		});
		const lead = d.tick - m.k;
		this.lead = this.lead === -9999 ? lead : this.lead * .88 + lead * .12;
	}
	advance(elapsed, round) {
		const d = this.sim, target = Math.min(d.tick + 60, Math.floor(elapsed * .12));
		while (d.tick < target) {
			const step = Math.min(4, target - d.tick);
			d.advance(d.tick + step);
			this.brain.think(step / 120);
		}
		d.out.length = 0;
		const [a, b] = d.f;
		if (!a.dead && !b.dead) this.death = -1;
		else if (this.death < 0) this.death = d.tick;
		const packet = d.tick - this.sent >= 10 ? d.packet(round, this.lead) : null;
		if (packet) this.sent = d.tick;
		const done = this.death >= 0 && d.tick - this.death >= 48;
		const winner = !a.dead ? 0 : !b.dead ? 1 : a.deadAt !== b.deadAt ? +(b.deadAt > a.deadAt) : +(b.metres > a.metres);
		return {
			packet,
			winner: done ? winner : null,
			played: a.launches > 0,
			metres: [a.metres, b.metres]
		};
	}
};
// server/rooms.ts
/** Duel rooms. Clients simulate themselves; the server pairs them, relays and keeps the score. */
const ID = /^[a-z0-9_]{0,16}$/;
const num = (v, lim) => typeof v === "number" && Number.isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0;
const isGuest = (id) => id.startsWith("g");
var Rooms = class {
	rooms = /* @__PURE__ */ new Map();
	online = /* @__PURE__ */ new Map();
	asked = /* @__PURE__ */ new Map();
	/** When each online player's time was last written down. */
	since = /* @__PURE__ */ new Map();
	d;
	/** Players looking for a random rival, longest wait first. */
	queue = [];
	simulations = /* @__PURE__ */ new Map();
	/** Opaque profile key → bot skin for profile lookups and friend offers. */
	botKeys = /* @__PURE__ */ new Map();
	/** Remembered matched cups per viewer/bot so a rival's profile matches the duel. */
	botCups = /* @__PURE__ */ new Map();
	/** Friend offers sent to bots in this server run. */
	botAsked = /* @__PURE__ */ new Set();
	/** Rated matches of the same two people within a day: friends should not pump cups. */
	pairs = /* @__PURE__ */ new Map();
	told = 0;
	constructor(d) {
		this.d = d;
		for (const entry of roster) this.botKeys.set(d.store.keyOf("bot-" + entry[2]), entry[2]);
		d.store.onRef = (host, id) => {
			const on = this.online.get(host);
			if (on) for (const c of on) this.me(c);
			else d.note?.("ref", host, d.store.data.users[id]?.name ?? "");
		};
		setInterval(() => this.match(), 500).unref();
		setInterval(() => this.sweep(), 6e4).unref();
	}
	/** Builds a full player-like profile for a bot key, or null when the key is not a bot. */
	botProfile(key, viewer, ru) {
		const skin = this.botKeys.get(key);
		if (!skin) return null;
		return botProfile(skin, key, ru, (viewer ? this.botCups.get(`${viewer}:${skin}`) : void 0) ?? this.botCups.get(`:${skin}`), (c) => this.d.store.placeOf(c), viewer ? this.d.store.data.users[viewer]?.rivals?.[skin] : void 0, !!viewer && this.botAsked.has(`${viewer}:${skin}`));
	}
	/** Moves the seconds since the last call into the player's total. */
	clock(id) {
		const now = Date.now(), t = this.since.get(id), set = this.online.get(id);
		if (t && set && [...set].some((c) => !c.away)) this.d.store.spend(id, Math.min(90, (now - t) / 1e3));
		this.since.set(id, now);
	}
	isOnline(id) {
		return this.online.has(id);
	}
	/** Ends every session of a player who asked to be forgotten, so nothing writes the record back. */
	kick(id) {
		for (const c of [...this.online.get(id) ?? []]) {
			this.leave(c);
			c.conn.close();
		}
		for (const r of this.rooms.values()) if (r.call === id) r.call = void 0;
	}
	sweep() {
		const now = Date.now();
		for (const id of this.online.keys()) this.clock(id);
		for (const [k, r] of this.rooms) {
			if (r.live || now - r.at < 27e5) continue;
			for (const s of r.seats) if (s.c) {
				s.c.room = null;
				s.c.conn.send({
					t: "err",
					e: "gone"
				});
			}
			this.rooms.delete(k);
			this.uncall(r);
		}
		for (const [k, p] of this.pairs) if (now - p.at > 864e5) this.pairs.delete(k);
		for (const [k, t] of this.asked) if (now - t > 6e4) this.asked.delete(k);
	}
	get size() {
		return {
			rooms: this.rooms.size,
			online: this.online.size,
			seek: this.queue.length
		};
	}
	/** Wires one connection; returns its message and close handlers. */
	accept(conn) {
		let c = null;
		return {
			message: (m) => {
				if (m.t === "hi") c ??= this.hello(conn, m);
				else if (c) this.on(c, m);
			},
			close: () => {
				if (c) this.drop(c);
				c = null;
			}
		};
	}
	hello(conn, m) {
		if (m.v !== 4) {
			conn.send({
				t: "err",
				e: "auth"
			});
			conn.close();
			return null;
		}
		const u = m.init ? verifyInit(String(m.init), this.d.token) : null;
		if (m.init && !u) {
			conn.send({
				t: "err",
				e: "auth"
			});
			conn.close();
			return null;
		}
		const guest = /^[a-z0-9]{8,24}$/.test(m.guest) ? m.guest : randomBytes(6).toString("hex");
		const id = u ? String(u.id) : "g" + guest, name = u ? cleanName(u.first_name) : (m.lang === "ru" ? "Гость " : "Guest ") + guest.slice(0, 3);
		const c = {
			conn,
			id,
			name,
			tg: !!u,
			ru: m.lang === "ru",
			skin: ID.test(m.skin) ? m.skin : "drop",
			hat: ID.test(m.hat) ? m.hat : "",
			trail: ID.test(m.trail) ? m.trail : "",
			room: null
		};
		if (u) this.d.store.touch(id, name, u.language_code ?? "en", sourceOf(u.start), this.inviter(u.start));
		if (u) this.d.store.setLook(id, [
			c.skin,
			c.hat,
			c.trail
		]);
		if (!this.online.has(id)) {
			this.online.set(id, /* @__PURE__ */ new Set());
			this.since.set(id, Date.now());
		}
		this.online.get(id).add(c);
		this.me(c);
		if (this.queue.length) conn.send({
			t: "seek",
			n: this.seekers(id)
		});
		this.tellFriends(id);
		if (m.room) this.join(c, String(m.room));
		for (const r of this.rooms.values()) if (r.call === id && r.seats[0]?.c) conn.send({
			t: "call",
			code: r.code,
			from: r.seats[0].p
		});
		return c;
	}
	/** Who sent this link: a personal one, an invitation to a duel or a challenge. */
	inviter(start = "") {
		if (/^c_[A-Z0-9]{8}$/.test(start)) return this.d.author?.(start.slice(2)) ?? "";
		const m = /^([dr])_([A-Z0-9]{6})$/.exec(start);
		if (!m) return "";
		if (m[1] === "r") return this.d.store.byCode(m[2]);
		const id = this.rooms.get(m[2])?.seats[0]?.p.id ?? "";
		return isGuest(id) ? "" : id;
	}
	me(c) {
		const { store } = this.d, u = store.data.users[c.id];
		c.conn.send({
			t: "me",
			id: c.id,
			name: c.name,
			tg: c.tg,
			friends: this.friends(c.id),
			asks: store.asks(c.id),
			cups: u?.cups ?? 0,
			peak: u?.peak ?? 0,
			bell: !!u?.bell,
			refs: c.tg ? store.refs(c.id) : {
				code: "",
				by: "",
				list: []
			},
			...u?.won ? { won: u.won } : {}
		});
	}
	friends(id) {
		const { users } = this.d.store.data;
		return Object.entries(users[id]?.friends ?? {}).filter(([f]) => users[f]).map(([f, [w, l]]) => ({
			k: this.d.store.keyOf(f),
			look: this.d.store.lookOf(f),
			id: f,
			name: users[f].name,
			w,
			l,
			on: this.online.has(f),
			cups: users[f].cups ?? 0
		})).sort((a, b) => +b.on - +a.on || b.w + b.l - a.w - a.l).slice(0, 100);
	}
	push(id) {
		for (const c of this.online.get(id) ?? []) c.conn.send({
			t: "friends",
			friends: this.friends(id),
			asks: this.d.store.asks(id)
		});
	}
	tellFriends(id) {
		for (const f of Object.keys(this.d.store.data.users[id]?.friends ?? {})) this.push(f);
	}
	on(c, m) {
		const r = c.room, i = r ? r.seats.findIndex((s) => s.c === c) : -1, me = r?.seats[i], peer = r?.seats[1 - i]?.c?.conn;
		switch (m.t) {
			case "create":
				this.unseek(c);
				this.create(c);
				return;
			case "join":
				this.unseek(c);
				this.join(c, String(m.code));
				return;
			case "leave":
				this.unseek(c);
				this.leave(c);
				return;
			case "seek":
				if (m.on) this.seek(c, m.bots !== false);
				else this.unseek(c);
				return;
			case "pal":
				this.pal(c, typeof m.k === "string" ? m.k : "");
				return;
			case "answer": {
				const f = this.d.store.answer(c.id, String(m.k), !!m.yes);
				if (f) this.united(c.id, f);
				else this.push(c.id);
				return;
			}
			case "bell":
				if (c.tg) this.d.store.setBell(c.id, !!m.on);
				return;
			case "invite":
				this.invite(c, String(m.id));
				return;
			case "away":
				this.clock(c.id);
				c.away = !!m.on;
				if (!c.away) this.match();
				return;
			case "look":
				if (ID.test(m.skin) && ID.test(m.hat)) {
					c.skin = m.skin;
					c.hat = m.hat;
					c.trail = ID.test(m.trail) ? m.trail : "";
					if (c.tg) this.d.store.setLook(c.id, [
						c.skin,
						c.hat,
						c.trail
					]);
				}
				return;
			case "decline": {
				const q = this.rooms.get(String(m.code));
				if (!q || q.call !== c.id) return;
				q.seats[0]?.c?.conn.send({
					t: "declined",
					late: !!m.late
				});
				if (!m.late) this.uncall(q);
				return;
			}
			case "unfriend":
				this.d.store.unfriend(c.id, String(m.id));
				this.push(c.id);
				this.push(String(m.id));
				return;
		}
		if (!r || !me) return;
		switch (m.t) {
			case "again":
				if (!r.over) break;
				me.again = true;
				peer?.send({ t: "again" });
				if (r.seats.length === 2 && r.seats.every((s) => s.p.bot || s.again && s.c)) {
					r.score = [0, 0];
					r.round = 0;
					this.go(r);
				}
				break;
			case "dead":
				if (this.simulations.has(r)) break;
				if (r.live && m.round === r.round && Date.now() >= r.startAt && !me.dead) {
					me.dead = Math.max(1, num(m.k, 1e6));
					me.m = Math.round(Math.max(0, num(m.m, 99999)));
					this.judge(r);
				}
				break;
			case "n": {
				if (!r.live || m.r !== r.round || !Array.isArray(m.q) || !Array.isArray(m.s)) break;
				me.heard = Date.now();
				if (!me.dead) me.m = Math.round(Math.max(0, num(m.m, 99999)));
				const packet = {
					t: "n",
					r: m.r,
					k: num(m.k, 1e6),
					a: num(m.a, 1e5),
					f: num(m.f, 1e5),
					l: num(m.l, 1e4),
					m: me.m,
					q: m.q.slice(0, 40).map((q) => Array.from({ length: 5 }, (_, k) => num(q?.[k], 1e6))),
					s: m.s.slice(0, 8).map((v) => num(v, 1e7))
				};
				const bot = this.simulations.get(r);
				if (bot) bot.receive(packet);
				else peer?.send(packet);
				break;
			}
			case "emo": {
				const e = Math.floor(Math.abs(num(m.e, 63)));
				if (peer) peer.send({
					t: "emo",
					e
				});
				else if (r.seats[1 - i]?.p.bot && Math.random() < .55) setTimeout(() => {
					if (c.room !== r || r.live) return;
					const set = setOf(Date.now());
					c.conn.send({
						t: "emo",
						e: set[randomInt(set.length)]
					});
				}, randomInt(700, 1500)).unref();
				break;
			}
		}
	}
	open() {
		let code;
		do
			code = newCode();
		while (this.rooms.has(code));
		const r = {
			code,
			seats: [],
			score: [0, 0],
			round: 0,
			live: false,
			over: false,
			startAt: 0,
			ms: 0,
			at: Date.now()
		};
		this.rooms.set(code, r);
		return r;
	}
	create(c) {
		this.leave(c);
		const r = this.open();
		this.sit(c, r);
		return r;
	}
	player(c) {
		return {
			id: c.id,
			...c.tg ? { k: this.d.store.keyOf(c.id) } : {},
			name: c.name,
			skin: c.skin,
			hat: c.hat,
			trail: c.trail,
			cups: this.d.store.data.users[c.id]?.cups ?? 0,
			tg: c.tg
		};
	}
	sit(c, r) {
		r.seats.push({
			p: this.player(c),
			c,
			again: false,
			dead: 0,
			m: 0,
			heard: 0
		});
		c.room = r;
		r.at = Date.now();
		this.announce(r);
	}
	announce(r) {
		r.seats.forEach((s, i) => {
			const o = r.seats[1 - i]?.p, fr = !!o && !!this.d.store.data.users[s.p.id]?.friends[o.id];
			s.c?.conn.send({
				t: "room",
				code: r.code,
				you: i,
				players: r.seats.map((q, k) => {
					const { bot: _, ...pub } = q.p;
					return r.rnd && k !== i ? {
						...pub,
						id: ""
					} : pub;
				}),
				...r.rnd ? { rnd: true } : {},
				...fr ? { fr } : {}
			});
		});
	}
	join(c, code) {
		const r = this.rooms.get(code);
		if (!r) {
			c.conn.send({
				t: "err",
				e: "gone"
			});
			return;
		}
		if (c.room === r) return;
		const mine = r.seats.find((s) => s.p.id === c.id);
		if (!mine && r.seats.length >= 2) {
			c.conn.send({
				t: "err",
				e: "full"
			});
			return;
		}
		this.leave(c);
		if (mine) {
			if (mine.c) mine.c.room = null;
			clearTimeout(mine.gone);
			mine.c = c;
			mine.p = this.player(c);
			c.room = r;
			this.announce(r);
		} else {
			const o = r.seats[0];
			this.sit(c, r);
			this.uncall(r);
			if (c.tg && !isGuest(o.p.id)) {
				this.d.store.befriend(c.id, o.p.id);
				this.push(c.id);
				this.push(o.p.id);
			}
			if (!o.c && !isGuest(o.p.id)) this.d.challenge(o.p.id, c.name, r.code, true);
		}
		if (r.seats.length === 2 && r.seats.every((s) => s.c) && !r.live && !r.over && !r.timer) this.go(r);
	}
	go(r) {
		const ms = this.d.countdown ?? (r.rnd && !r.met ? 5800 : 3400), [a, b] = r.seats;
		r.met = true;
		for (const s of r.seats) if (!s.p.bot) s.p.cups = this.d.store.data.users[s.p.id]?.cups ?? 0;
		if (a.c) a.c.last = b.p.id;
		if (b.c) b.c.last = a.p.id;
		clearTimeout(r.timer);
		r.timer = void 0;
		r.round++;
		r.live = true;
		r.over = false;
		r.at = Date.now();
		r.startAt = r.at + ms;
		r.ms = ms;
		for (const s of r.seats) {
			s.heard = r.startAt;
			s.dead = 0;
			s.m = 0;
			s.again = false;
		}
		const m = {
			t: "go",
			seed: randomInt(1e9),
			round: r.round,
			ms,
			score: r.score
		};
		for (const s of r.seats) s.c?.conn.send(m);
		if (b.p.bot) {
			if (r.round === 1) r.played = false;
			const bot = new BotRound(m.seed, ms, b.p.bot.style, b.p.cups ?? 0);
			this.simulations.set(r, bot);
			r.timer = setInterval(() => {
				const state = bot.advance(Date.now() - r.at, r.round);
				if (state.packet) a.c?.conn.send(state.packet);
				[a.m, b.m] = state.metres;
				if (state.winner !== null) {
					r.played ||= state.played;
					this.finish(r, state.winner);
				}
			}, 32);
		}
	}
	/** Deaths are compared by the shared match clock, not by whose message was faster. */
	judge(r) {
		if (r.timer) return;
		r.timer = setTimeout(() => {
			const [a, b] = r.seats;
			const now = Date.now(), gone = (s, o) => !s.dead && o.dead > 0 && now - s.heard > 1500 && (s.m <= o.m || drowned(s.m, o.dead / 120 - r.ms / 1e3));
			const w = gone(a, b) ? 1 : gone(b, a) ? 0 : !a.dead ? 0 : !b.dead ? 1 : a.dead !== b.dead ? +(b.dead > a.dead) : +(b.m > a.m);
			this.finish(r, w);
		}, 400);
	}
	finish(r, w, quit) {
		if (!r.live) return;
		this.simulations.delete(r);
		clearTimeout(r.timer);
		r.timer = void 0;
		r.live = false;
		r.at = Date.now();
		r.score[w] = quit ? 2 : r.score[w] + 1;
		r.over = r.score[w] >= 2;
		const cups = r.over && r.rnd ? this.rate(r, w) : null;
		for (const s of r.seats) s.c?.conn.send({
			t: "end",
			winner: w,
			score: r.score,
			m: [r.seats[0].m, r.seats[1].m],
			over: r.over,
			...quit ? { quit } : {},
			...cups
		});
		if (r.over) {
			if (r.seats[1].p.bot) r.seats[1].p.bot.vs[w]++;
			this.d.store.result(r.seats[w].p.id, r.seats[1 - w].p.id);
			for (const s of r.seats) this.push(s.p.id);
		} else r.timer = setTimeout(() => this.go(r), this.d.pause ?? 3200);
	}
	seek(c, bots) {
		if (c.room?.rnd && !c.room.over) return;
		const current = this.queue.find((q) => q.c === c);
		if (current) {
			current.fallback = bots ? current.fallback ?? Date.now() + randomInt(2e3, 3501) : void 0;
			return;
		}
		this.leave(c);
		this.queue.push({
			c,
			at: Date.now(),
			fallback: bots ? Date.now() + randomInt(2e3, 3501) : void 0
		});
		this.match();
		this.spread();
	}
	unseek(c) {
		const n = this.queue.length;
		this.queue = this.queue.filter((q) => q.c !== c);
		if (this.queue.length !== n) this.spread();
	}
	seekers(id) {
		return new Set(this.queue.map((q) => q.c.id).filter((q) => q !== id)).size;
	}
	/** Tells everyone who is not fighting that somebody is looking for a rival. */
	spread() {
		if (this.told) return;
		this.told = setTimeout(() => {
			this.told = 0;
			for (const [id, set] of this.online) for (const c of set) if (!c.room?.live) c.conn.send({
				t: "seek",
				n: this.seekers(id)
			});
		}, 250);
	}
	/** Pairs the closest cups; the longer the wait, the less picky it gets. */
	match() {
		const now = Date.now(), cups = (c) => this.d.store.data.users[c.id]?.cups ?? 0;
		for (const a of [...this.queue]) {
			if (a.c.away || !this.queue.includes(a)) continue;
			let best = null, least = 1e400;
			for (const b of this.queue) {
				if (b.c.id === a.c.id || b.c.away) continue;
				const gap = Math.abs(cups(a.c) - cups(b.c));
				if (gap > 200 + (now - Math.min(a.at, b.at)) / 1e3 * 60) continue;
				const cost = gap + (a.c.last === b.c.id ? 300 : 0);
				if (cost < least) {
					least = cost;
					best = b;
				}
			}
			if (best) this.pair(a.c, best.c);
			else if (!a.fallback && !a.rung && now - a.at > 5e3) {
				a.rung = true;
				const hour = new Date(now + 108e5).getUTCHours();
				if (hour >= 10 && hour < 23) for (const id of this.d.store.ringers(now, (q) => q === a.c.id || this.online.has(q))) this.d.note?.("seek", id, a.c.name);
			}
		}
		for (const { c, fallback } of [...this.queue]) {
			if (!fallback || now < fallback || c.away || this.simulations.size >= 32) continue;
			this.unseek(c);
			const r = this.open(), p = this.player(c);
			r.rnd = true;
			c.room = r;
			const bot = opponent(c.ru, cups(c), c.last, this.d.store.data.users[c.id]?.rivals, (id) => this.d.store.keyOf(id));
			this.botCups.set(`${c.id}:${bot.skin}`, bot.cups ?? 0);
			this.botCups.set(`:${bot.skin}`, bot.cups ?? 0);
			r.seats = [{
				p,
				c,
				again: false,
				dead: 0,
				m: 0,
				heard: 0
			}, {
				p: bot,
				c: null,
				again: false,
				dead: 0,
				m: 0,
				heard: 0
			}];
			this.announce(r);
			this.go(r);
		}
	}
	pair(a, b) {
		this.queue = this.queue.filter((q) => q.c !== a && q.c !== b);
		const r = this.open();
		r.rnd = true;
		for (const c of [a, b]) {
			r.seats.push({
				p: this.player(c),
				c,
				again: false,
				dead: 0,
				m: 0,
				heard: 0
			});
			c.room = r;
		}
		this.announce(r);
		this.go(r);
		this.spread();
	}
	rate(r, w) {
		const [a, b] = r.seats.map((s) => s.p.id), key = [a, b].sort().join("|"), now = Date.now(), p = this.pairs.get(key) ?? {
			n: 0,
			at: now
		};
		if (isGuest(a) || isGuest(b)) return null;
		const rival = r.seats[1].p;
		if (rival.bot) {
			const d = this.d.store.rateBot(a, rival.skin, w === 0, !!r.played);
			return d ? {
				cups: [d.cups, rival.cups ?? 0],
				diff: [d.diff, 0]
			} : null;
		}
		if (now - p.at > 864e5) {
			p.n = 0;
			p.at = now;
		}
		p.n++;
		this.pairs.set(key, p);
		const d = p.n > 8 ? {
			won: 0,
			lost: 0
		} : this.d.store.rate(r.seats[w].p.id, r.seats[1 - w].p.id);
		if (!d) return null;
		const { users } = this.d.store.data;
		return {
			cups: [users[a]?.cups ?? 0, users[b]?.cups ?? 0],
			diff: w ? [d.lost, d.won] : [d.won, d.lost]
		};
	}
	/** To the last rival, or to anyone by the key from the profile. */
	pal(c, key) {
		const { store } = this.d, botSkin = key ? this.botKeys.get(key) : c.last?.startsWith("bot-") ? c.last.slice(4) : void 0;
		if (botSkin) {
			if (!c.tg) return;
			const entry = botEntry(botSkin);
			if (!entry) return;
			this.botAsked.add(`${c.id}:${botSkin}`);
			c.conn.send({
				t: "pal",
				s: "sent",
				name: c.ru ? entry[0] : entry[1],
				rival: c.last === "bot-" + botSkin
			});
			return;
		}
		const to = key ? store.byKey(key) : c.last ?? "", users = store.data.users;
		if (!c.tg || !to || to === c.id || isGuest(to) || !users[to] || users[c.id]?.friends[to]) return;
		if (users[c.id]?.asks?.[to]) {
			store.answer(c.id, store.keyOf(to), true);
			this.united(c.id, to);
			return;
		}
		if (key && (c.offers = (c.offers ?? 0) + 1) > 10) {
			c.conn.send({
				t: "err",
				e: "wait"
			});
			return;
		}
		const fresh = store.ask(c.id, to), here = this.online.get(to);
		c.conn.send({
			t: "pal",
			s: "sent",
			name: users[to].name,
			rival: c.last === to
		});
		if (!fresh) return;
		this.push(to);
		for (const q of here ?? []) q.conn.send({
			t: "pal",
			s: "wants",
			name: c.name,
			rival: q.last === c.id
		});
	}
	united(a, b) {
		const { users } = this.d.store.data;
		for (const [x, y] of [[a, b], [b, a]]) {
			this.push(x);
			for (const c of this.online.get(x) ?? []) c.conn.send({
				t: "pal",
				s: "both",
				name: users[y]?.name ?? "",
				rival: c.last === y
			});
		}
	}
	invite(c, id) {
		const key = c.id + ">" + id, now = Date.now();
		if (!this.d.store.data.users[c.id]?.friends[id]) return;
		if (now - (this.asked.get(key) ?? 0) < 2e4) {
			c.conn.send({
				t: "err",
				e: "wait"
			});
			return;
		}
		this.asked.set(key, now);
		this.unseek(c);
		const r = this.create(c), here = [...this.online.get(id) ?? []], busy = here.length > 0 && here.every((q) => q.room?.live);
		r.call = id;
		for (const q of here) q.conn.send({
			t: "call",
			code: r.code,
			from: this.player(c)
		});
		this.d.challenge(id, c.name, r.code).then((ok) => c.conn.send({
			t: "invited",
			ok,
			live: here.length > 0,
			busy
		}));
	}
	/** Takes the challenge off the friend's screens once it is answered or withdrawn. */
	uncall(r) {
		if (!r.call) return;
		for (const c of this.online.get(r.call) ?? []) if (c.room !== r) c.conn.send({
			t: "uncall",
			code: r.code
		});
		r.call = void 0;
	}
	leave(c, quit = "left") {
		const r = c.room, i = r ? r.seats.findIndex((s) => s.c === c) : -1;
		if (!r || i < 0) {
			c.room = null;
			return;
		}
		if (r.seats.length === 2 && r.round > 0 && !r.over) {
			r.live = true;
			this.finish(r, 1 - i, quit);
		}
		clearTimeout(r.timer);
		r.seats[1 - i]?.c?.conn.send({ t: "left" });
		for (const s of r.seats) {
			clearTimeout(s.gone);
			if (s.c) s.c.room = null;
		}
		this.rooms.delete(r.code);
		this.uncall(r);
	}
	/** Connection lost. The seat is kept for a while: phones nap while the chat picker is open. */
	drop(c) {
		const set = this.online.get(c.id);
		this.unseek(c);
		this.clock(c.id);
		set?.delete(c);
		if (set && !set.size) {
			this.online.delete(c.id);
			this.since.delete(c.id);
			this.tellFriends(c.id);
		}
		const r = c.room, s = r?.seats.find((q) => q.c === c);
		if (!r || !s) return;
		s.c = null;
		if (r.seats.length === 2) s.gone = setTimeout(() => {
			s.c = c;
			this.leave(c, "lost");
		}, this.d.grace ?? 9e3);
	}
};
// server/stories.ts
/** Short-lived story pictures. Telegram downloads one right after upload, so memory is enough. */
const TTL = 36e5;
const MAX = 120;
const PER_MINUTE = 5;
var Stories = class {
	items = /* @__PURE__ */ new Map();
	recent = /* @__PURE__ */ new Map();
	constructor() {
		setInterval(() => this.sweep(), 3e5).unref();
	}
	/** Pictures really disappear within the promised hour, even if nobody uploads a new one. */
	sweep(now = Date.now()) {
		for (const [k, v] of this.items) if (now - v.at > 33e5) this.items.delete(k);
	}
	forget(user) {
		for (const [k, v] of this.items) if (v.user === user) this.items.delete(k);
		this.recent.delete(user);
	}
	/** Returns the picture id, or an empty string when the player uploads too often. */
	add(user, img, now = Date.now()) {
		if (img.length < 4 || img[0] !== 255 || img[1] !== 216 || img[2] !== 255) throw new Error("not a jpeg");
		for (const [k, v] of this.recent) if (now - v[v.length - 1] > 6e4) this.recent.delete(k);
		const times = (this.recent.get(user) ?? []).filter((t) => now - t < 6e4);
		if (times.length >= PER_MINUTE) return "";
		this.recent.set(user, [...times, now]);
		for (const [k, v] of this.items) if (now - v.at > TTL || this.items.size >= MAX) this.items.delete(k);
		else break;
		const id = randomBytes(12).toString("hex");
		this.items.set(id, {
			img,
			at: now,
			user
		});
		return id;
	}
	get(id, now = Date.now()) {
		const v = this.items.get(id);
		return v && now - v.at <= TTL ? v.img : null;
	}
};
// server/tapes.ts
/** Recorded runs, one small file each. A run is kept only when playing it back gives the claimed result. */
const isSlot = (s) => /^(c|d\d{1,6}|l\d{1,2})$/.test(s);
const pause = () => new Promise((ok) => setImmediate(ok));
var Tapes = class {
	dir;
	have = /* @__PURE__ */ new Set();
	/** One tape is checked at a time: duels run in the same process. */
	line = Promise.resolve();
	waiting = 0;
	/** Too many tapes are waiting: new ones would be turned away. */
	get full() {
		return this.waiting >= 20;
	}
	constructor(dir) {
		this.dir = dir;
		mkdirSync(dir, {
			recursive: true,
			mode: 448
		});
		for (const f of readdirSync(dir)) {
			const m = /^(\d+)-([a-f0-9]{16})-(c|d\d+|l\d+)\.txt$/.exec(f);
			if (m && +m[1] === 1) this.have.add(`${m[2]}-${m[3]}`);
		}
	}
	file(name) {
		return join(this.dir, `1-${name}.txt`);
	}
	has(key, slot) {
		return this.have.has(`${key}-${slot}`);
	}
	async read(key, slot) {
		return this.has(key, slot) ? readFile(this.file(`${key}-${slot}`), "utf8").catch(() => null) : null;
	}
	async write(key, slot, tape) {
		const name = `${key}-${slot}`, file = this.file(name);
		await writeFile(file + ".tmp", tape, { mode: 384 });
		await rename(file + ".tmp", file);
		this.have.add(name);
	}
	remove(name) {
		this.have.delete(name);
		try {
			unlinkSync(this.file(name));
		} catch {}
	}
	drop(key, slot) {
		if (this.has(key, slot)) this.remove(`${key}-${slot}`);
	}
	forget(key) {
		for (const n of [...this.have]) if (n.startsWith(key + "-")) this.remove(n);
	}
	/** Daily routes are kept as long as their boards. */
	prune(day) {
		for (const n of [...this.have]) {
			const m = /-d(\d+)$/.exec(n);
			if (m && +m[1] < day - 7) this.remove(n);
		}
	}
	/** Plays the tape back; null when it is broken or the server is too busy. */
	check(tape) {
		const q = unpack(tape);
		if (!q || this.full || q.kind === "c" && q.n && q.seed !== dailySeed(q.n)) return Promise.resolve(null);
		this.waiting++;
		const job = this.line.then(() => judge(q, pause)).catch(() => null).finally(() => {
			this.waiting--;
		});
		this.line = job;
		return job;
	}
};
// server/main.ts
/**
* Duel server. Listens on localhost only; the site backend forwards /api/stick/* here.
* Transport: server-sent events down, small POST batches up. The hosting proxy cannot upgrade WebSockets.
*/
const env = process.env;
const dir = env.DATA_DIR ?? "./data";
const port = Number(env.PORT ?? 8017);
const agentKey = env.AGENT_KEY ?? "";
const MAX_SESSIONS = 2e3;
const RATE = 90;
const LINGER = 5e3;
mkdirSync(dir, {
	recursive: true,
	mode: 448
});
const store = new Store(join(dir, "db.json"));
let agent = null;
let supportsAcceptance = false;
let seq = 0;
const pending = /* @__PURE__ */ new Map();
/** Asks the bot to send something and resolves to whether Telegram has accepted it. */
function ask(m, ms) {
	if (!agent) return Promise.resolve(false);
	const n = ++seq;
	agent.write(`data: ${JSON.stringify({
		n,
		...m
	})}\n\n`);
	return new Promise((ok) => {
		const done = (v) => {
			clearTimeout(timer);
			pending.delete(n);
			ok(v);
		}, timer = setTimeout(() => done(false), ms);
		pending.set(n, done);
	});
}
const challenge = (to, from, code, waiting = false) => ask({
	to,
	from,
	code,
	waiting,
	ru: store.data.users[to]?.lang === "ru"
}, 9e3);
const news = new News(store, (m) => ask({ news: m }, 12e4));
setInterval(() => void news.tick(!!agent), 3e3);
const notices = new FriendNotices(store, (to, from, ru, note) => ask({
	note,
	to,
	from,
	ru
}, 12e4));
setInterval(() => void notices.tick(!!agent, Date.now(), !!agent && supportsAcceptance), 1e3);
function isAgent(q) {
	const a = Buffer.from(q.headers.authorization ?? ""), b = Buffer.from("Bearer " + agentKey);
	return !!agentKey && a.length === b.length && timingSafeEqual(a, b);
}
const stories = new Stories();
const tapes = new Tapes(join(dir, "tapes"));
const board = new Board(store, tapes);
const dares = new Dares(join(dir, "dares"), store, tapes);
board.league.settle();
setInterval(() => board.league.settle(), 6e4);
const rooms = new Rooms({
	store,
	token: env.BOT_TOKEN ?? "",
	challenge,
	author: (code) => dares.author(code),
	note: (kind, to, name) => {
		const u = store.data.users[to];
		if (u) ask({
			note: kind,
			to,
			from: name,
			ru: u.lang === "ru"
		}, 6e4);
	}
});
const sessions = /* @__PURE__ */ new Map();
function session(sid) {
	const old = sessions.get(sid);
	if (old) return old;
	if (sessions.size >= MAX_SESSIONS) return null;
	const s = {
		out: null,
		queue: [],
		budget: RATE,
		io: null
	};
	s.io = rooms.accept({
		send: (m) => {
			const line = `data: ${JSON.stringify(m)}\n\n`;
			if (s.out) s.out.write(line);
			else if (s.queue.length < 200) s.queue.push(line);
		},
		close: () => setTimeout(() => end(sid), 500)
	});
	sessions.set(sid, s);
	linger(sid, s);
	return s;
}
function end(sid) {
	const s = sessions.get(sid);
	if (!s) return;
	sessions.delete(sid);
	clearTimeout(s.gone);
	s.io.close();
	s.out?.end();
}
function linger(sid, s) {
	clearTimeout(s.gone);
	s.gone = setTimeout(() => end(sid), LINGER);
}
setInterval(() => {
	for (const s of sessions.values()) s.budget = RATE;
}, 1e3);
setInterval(() => {
	for (const s of sessions.values()) s.out?.write(":\n\n");
	agent?.write(":\n\n");
}, 4e3);
function stream(r, onClose) {
	r.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-store",
		"X-Accel-Buffering": "no"
	});
	r.write("retry: 700\n\n");
	r.socket?.setNoDelay(true);
	r.on("close", onClose);
	r.on("error", onClose);
}
/** The player behind `Authorization: tma <initData>`. */
const player = (q) => {
	const a = q.headers.authorization ?? "";
	return a.startsWith("tma ") ? verifyInit(a.slice(4), env.BOT_TOKEN ?? "") : null;
};
async function binary(q, limit) {
	const parts = [];
	let size = 0;
	for await (const c of q) {
		size += c.length;
		if (size > limit) throw new Error("too large");
		parts.push(c);
	}
	return Buffer.concat(parts);
}
async function body(q, limit = 8192) {
	let s = "";
	for await (const c of q) {
		s += c;
		if (s.length > limit) throw new Error("too large");
	}
	return JSON.parse(s);
}
const json = (r, code, v = {}) => {
	r.writeHead(code, {
		"Content-Type": "application/json",
		"Cache-Control": "no-store"
	}).end(JSON.stringify(v));
};
async function handle(q, r) {
	const u = new URL(q.url ?? "/", "http://x"), path = u.pathname.replace(/^\/api\/stick/, ""), post = q.method === "POST";
	if (path === "/health") return json(r, 200, {
		ok: true,
		bot: !!agent,
		friendAccepted: !!agent && supportsAcceptance,
		...rooms.size
	});
	if (path === "/agent") {
		if (!isAgent(q)) return json(r, 403);
		if (!post) {
			agent?.end();
			agent = r;
			supportsAcceptance = u.searchParams.get("accepted") === "1";
			return stream(r, () => {
				if (agent === r) agent = null;
			});
		}
		const m = await body(q);
		if (m.op === "admin" && /^\d{1,16}$/.test(String(m.id))) store.setAdmin(String(m.id));
		if (m.op === "touch") store.touch(String(m.id), String(m.name), String(m.lang), String(m.src), rooms.inviter(String(m.start ?? "")));
		if (m.op === "forget") {
			rooms.kick(String(m.id));
			tapes.forget(store.keyOf(String(m.id)));
			dares.forget(store.keyOf(String(m.id)));
			store.forget(String(m.id));
		}
		if (m.op === "ack") pending.get(m.n)?.(!!m.ok);
		return json(r, 200, m.op === "stats" ? store.stats() : {});
	}
	if (path === "/visit" && post) {
		const p = player(q);
		if (!p) return json(r, 403);
		store.touch(String(p.id), cleanName(p.first_name), p.language_code ?? "en", sourceOf(p.start), rooms.inviter(p.start));
		const m = await body(q).catch(() => null);
		store.report(String(p.id), {
			...m ?? {},
			un: p.username ?? ""
		});
		return json(r, 200);
	}
	if (path === "/forget" && post) {
		const p = player(q);
		if (!p) return json(r, 403);
		const id = String(p.id);
		rooms.kick(id);
		stories.forget(id);
		tapes.forget(store.keyOf(id));
		dares.forget(store.keyOf(id));
		store.forget(id);
		return json(r, 200);
	}
	if (path === "/admin" && !post) {
		const p = player(q);
		if (!p || !store.data.admin || String(p.id) !== store.data.admin) return json(r, 403);
		return json(r, 200, store.admin((id) => rooms.isOnline(id)));
	}
	if (path === "/board" && !post) {
		const kind = u.searchParams.get("b");
		if (![
			"day",
			"week",
			"climb",
			"rank"
		].includes(kind)) return json(r, 400);
		return json(r, 200, board.view(kind, Number(u.searchParams.get("day")) || 0, String(player(q)?.id ?? ""), u.searchParams.has("f")));
	}
	if (path === "/profile" && !post) {
		const viewer = String(player(q)?.id ?? ""), key = u.searchParams.get("k") ?? "";
		const id = key === "me" ? viewer : store.byKey(key);
		if (id && store.data.users[id]) return json(r, 200, {
			...store.profile(id, viewer, rooms.isOnline(id)),
			...tapes.has(store.keyOf(id), "c") ? { tp: true } : {}
		});
		const ru = viewer ? store.data.users[viewer]?.lang === "ru" : u.searchParams.get("lang") !== "en";
		const bp = key && key !== "me" ? rooms.botProfile(key, viewer, ru) : null;
		return bp ? json(r, 200, bp) : json(r, 404);
	}
	if (path === "/tape" && !post) {
		const k = u.searchParams.get("k") ?? "", slot = u.searchParams.get("s") ?? "", t = store.byKey(k) && isSlot(slot) ? await tapes.read(k, slot) : null;
		return t ? json(r, 200, { t }) : json(r, 404);
	}
	if (path === "/passes" && !post) return json(r, 200, board.passes(Math.floor(Number(u.searchParams.get("n")) || 0), String(player(q)?.id ?? "")));
	if (path === "/pass" && post) {
		const p = player(q);
		if (!p) return json(r, 403);
		const id = String(p.id), m = await body(q, 24e3);
		store.touch(id, cleanName(p.first_name), p.language_code ?? "en", sourceOf(p.start), rooms.inviter(p.start));
		const n = await board.pass(id, String(m?.t ?? ""));
		return n === null ? json(r, 400) : json(r, 200, board.passes(n, id));
	}
	if ((path === "/dare" || path === "/dare/mark") && env.DARES === "off") return json(r, 503);
	if (path === "/dare" && !post) {
		const v = await dares.view(u.searchParams.get("c") ?? "", String(player(q)?.id ?? ""));
		return typeof v === "number" ? json(r, v) : json(r, 200, v);
	}
	if (path === "/dare") {
		const p = player(q);
		if (!p) return json(r, 403);
		const id = String(p.id), m = await body(q, 24e3);
		store.touch(id, cleanName(p.first_name), p.language_code ?? "en", sourceOf(p.start), rooms.inviter(p.start));
		const c = await dares.create(id, String(m?.t ?? ""));
		return typeof c === "number" ? json(r, c) : json(r, 200, { c });
	}
	if (path === "/dare/mark" && post) {
		const p = player(q);
		if (!p) return json(r, 403);
		const m = await body(q);
		if (m?.e !== "play" && m?.e !== "beat") return json(r, 400);
		dares.mark(String(m.c), String(p.id), m.e);
		return json(r, 200);
	}
	if ((path === "/run" || path === "/score") && post) {
		const p = player(q);
		if (!p) return json(r, 403);
		const id = String(p.id), m = await body(q, 24e3), day = Math.floor(Number(m?.day) || 0);
		store.touch(id, cleanName(p.first_name), p.language_code ?? "en", sourceOf(p.start), rooms.inviter(p.start));
		if (path === "/run") {
			const run = typeof m?.t === "string" ? await board.reopen(id, day, m.t) : board.open(id, day);
			return run ? json(r, 200, { id: run }) : json(r, 400);
		}
		if (!board.submit(id, String(m?.id), Number(m?.m), Date.now(), typeof m?.t === "string" ? m.t : "")) return json(r, 400);
		return json(r, 200, board.view(day ? "day" : "climb", day, id, false));
	}
	if (path === "/story" && post) {
		const p = player(q);
		if (!p) return json(r, 403);
		const id = stories.add(String(p.id), await binary(q, 6e5));
		return id ? json(r, 200, { id }) : json(r, 429);
	}
	if (path.startsWith("/story/") && !post) {
		const img = stories.get(path.slice(7).replace(/\.jpg$/, ""));
		if (!img) return json(r, 404);
		r.writeHead(200, {
			"Content-Type": "image/jpeg",
			"Content-Length": img.length
		}).end(img);
		return;
	}
	const sid = u.searchParams.get("sid") ?? "";
	if (!/^[a-f0-9]{32}$/.test(sid)) return json(r, 400);
	if (path === "/events" && !post) {
		const s = session(sid);
		if (!s) return json(r, 503);
		clearTimeout(s.gone);
		s.out?.end();
		s.out = r;
		stream(r, () => {
			if (s.out === r) {
				s.out = null;
				linger(sid, s);
			}
		});
		for (const line of s.queue.splice(0)) r.write(line);
		return;
	}
	if (path === "/send" && post) {
		const list = await body(q), s = sessions.get(sid);
		if (!s) return json(r, 410);
		if (!Array.isArray(list)) return json(r, 400);
		for (const m of list) {
			if (--s.budget < 0) break;
			if (m && typeof m === "object") s.io.message(m);
		}
		return json(r, 200);
	}
	json(r, 404);
}
createServer((q, r) => {
	handle(q, r).catch((e) => {
		console.error(e.message);
		if (!r.headersSent) json(r, 400);
	});
}).listen(port, "127.0.0.1", () => console.log("listening on", port));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => {
	store.flush();
	process.exit(0);
});
export {};
