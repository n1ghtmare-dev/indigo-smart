import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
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
/** Traffic source from a startapp parameter; duel invitations and personal links count as friends. */
const sourceOf = (start = "") => /^[dr]_[A-Z0-9]{6}$/.test(start) ? "friend" : /^[a-z0-9-]{1,24}$/.test(start) ? start : "app";
const cleanName = (s) => String(s).replace(/[\p{C}<>&]/gu, "").trim().slice(0, 24) || "???";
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
	runs = /* @__PURE__ */ new Map();
	constructor(store) {
		this.store = store;
	}
	/** Opens a run; `day` is 0 for a free climb. Players live in different time zones, so neighbours of the UTC day are fine. */
	open(user, day, now = Date.now()) {
		if (day && !(Math.abs(day - utcDay(now)) <= 1)) return "";
		for (const [k, r] of this.runs) if (now - r.at > RUN_TTL || r.user === user) this.runs.delete(k);
		const id = randomBytes(12).toString("hex");
		this.runs.set(id, {
			user,
			at: now,
			day
		});
		return id;
	}
	/** Closes a run once. Returns false for unknown, foreign or impossible results. */
	submit(user, run, metres, now = Date.now()) {
		const r = this.runs.get(run);
		if (!r || r.user !== user) return false;
		this.runs.delete(run);
		if (now - r.at > RUN_TTL || !Number.isInteger(metres) || metres < 1 || metres > (now - r.at) / 1e3 * MAX_SPEED + HEAD_START) return false;
		this.store.score(user, metres, r.day, now);
		return true;
	}
	view(kind, day, user, friends) {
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
			fr: !!mine[q.id]
		});
		const at = all.findIndex((q) => q.id === user);
		return {
			top: all.slice(0, TOP).map(row),
			me: at < 0 ? null : row(all[at], at),
			total: all.length
		};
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
/** Goo level by round time in seconds: identical on both phones without any traffic. */
function duelGoo(t) {
	const s = Math.max(0, t), k = Math.min(s, 80);
	return 620 - (75 * k + 1.7 * k * k + (s - k) * 347);
}
/** Whether goo has covered everything a blob ever reached: such a blob is dead, even if its phone is silent. */
const drowned = (metres, t) => duelGoo(t) < -20 - (metres + 1) * 30;
// src/core/math.ts
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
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
const newCode = () => Array.from({ length: 6 }, () => ABC[randomInt(31)]).join("");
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
		salt: ""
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
			place: cups ? 1 + Object.values(users).filter((q) => (q.cups ?? 0) > cups).length : 0,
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
	/** Keeps the best result; `day` is 0 outside the daily route. */
	score(id, metres, day, at) {
		const u = this.data.users[id], { days } = this.data;
		if (!u) return;
		if (metres > (u.best?.[0] ?? 0)) u.best = [metres, at];
		if (day) {
			const d = days[day] ??= {};
			if (metres > (d[id]?.[0] ?? 0)) d[id] = [metres, at];
			for (const k of Object.keys(days)) if (+k < day - 7) delete days[k];
		}
		this.dirty = true;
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
		const fresh = !u.asks?.[from];
		(u.asks ??= {})[from] = Date.now();
		const all = Object.entries(u.asks).sort((a, b) => b[1] - a[1]);
		if (all.length > 30) u.asks = Object.fromEntries(all.slice(0, 30));
		this.dirty = true;
		return fresh;
	}
	asks(id) {
		const { users } = this.data;
		return Object.keys(users[id]?.asks ?? {}).filter((f) => users[f]).map((f) => ({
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
		return from;
	}
	unfriend(a, b) {
		delete this.data.users[a]?.friends[b];
		delete this.data.users[b]?.friends[a];
		this.dirty = true;
	}
	/** Erases a player everywhere, other people's friend lists included. */
	forget(id) {
		const { users, days } = this.data;
		if (users[id]?.code) this.codes.delete(users[id].code);
		delete users[id];
		this.data.news = this.data.news.filter((n) => n !== id);
		for (const u of Object.values(users)) {
			delete u.friends[id];
			delete u.asks?.[id];
			if (u.by === id) delete u.by;
			if (u.refs?.includes(id)) u.refs = u.refs.filter((r) => r !== id);
		}
		for (const d of Object.values(days)) delete d[id];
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
			sources: [...by].sort((a, b) => b[1] - a[1]).slice(0, 30)
		};
	}
	told(ids) {
		const s = new Set(ids);
		this.data.news = this.data.news.filter((id) => !s.has(id));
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
	/** Rated matches of the same two people within a day: friends should not pump cups. */
	pairs = /* @__PURE__ */ new Map();
	told = 0;
	constructor(d) {
		this.d = d;
		d.store.onRef = (host, id) => {
			const on = this.online.get(host);
			if (on) for (const c of on) this.me(c);
			else d.note?.("ref", host, d.store.data.users[id]?.name ?? "");
		};
		setInterval(() => this.match(), 1e3).unref();
		setInterval(() => this.sweep(), 6e4).unref();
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
	/** Who sent this link: a personal one or an invitation to a duel. */
	inviter(start = "") {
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
			}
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
				if (m.on) this.seek(c);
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
				if (r.seats.length === 2 && r.seats.every((s) => s.again && s.c)) {
					r.score = [0, 0];
					r.round = 0;
					this.go(r);
				}
				break;
			case "dead":
				if (r.live && m.round === r.round && Date.now() >= r.startAt && !me.dead) {
					me.dead = Math.max(1, num(m.k, 1e6));
					me.m = Math.round(Math.max(0, num(m.m, 99999)));
					this.judge(r);
				}
				break;
			case "n":
				if (!r.live || m.r !== r.round || !Array.isArray(m.q) || !Array.isArray(m.s)) break;
				me.heard = Date.now();
				if (!me.dead) me.m = Math.round(Math.max(0, num(m.m, 99999)));
				peer?.send({
					t: "n",
					r: m.r,
					k: num(m.k, 1e6),
					a: num(m.a, 1e5),
					f: num(m.f, 1e5),
					l: num(m.l, 1e4),
					m: me.m,
					q: m.q.slice(0, 40).map((q) => Array.from({ length: 5 }, (_, k) => num(q?.[k], 1e6))),
					s: m.s.slice(0, 8).map((v) => num(v, 1e7))
				});
				break;
			case "emo": peer?.send({
				t: "emo",
				e: Math.floor(Math.abs(num(m.e, 63)))
			});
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
				players: r.seats.map((q, k) => r.rnd && k !== i ? {
					...q.p,
					id: ""
				} : q.p),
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
		for (const s of r.seats) s.p.cups = this.d.store.data.users[s.p.id]?.cups ?? 0;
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
			this.d.store.result(r.seats[w].p.id, r.seats[1 - w].p.id);
			for (const s of r.seats) this.push(s.p.id);
		} else r.timer = setTimeout(() => this.go(r), this.d.pause ?? 3200);
	}
	seek(c) {
		if (this.queue.some((q) => q.c === c) || c.room?.rnd && !c.room.over) return;
		this.leave(c);
		this.queue.push({
			c,
			at: Date.now()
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
			else if (!a.rung && now - a.at > 5e3) {
				a.rung = true;
				const hour = new Date(now + 108e5).getUTCHours();
				if (hour >= 10 && hour < 23) for (const id of this.d.store.ringers(now, (q) => q === a.c.id || this.online.has(q))) this.d.note?.("seek", id, a.c.name);
			}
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
		const { store } = this.d, to = key ? store.byKey(key) : c.last ?? "", users = store.data.users;
		if (!c.tg || !to || to === c.id || isGuest(to) || !users[to] || users[c.id]?.friends[to]) return;
		if (users[c.id]?.asks?.[to]) {
			store.befriend(c.id, to);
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
			name: users[to].name
		});
		this.push(to);
		for (const q of here ?? []) q.conn.send({
			t: "pal",
			s: "wants",
			name: c.name
		});
		if (!here && fresh && !key) this.d.note?.("pal", to, c.name);
	}
	united(a, b) {
		const { users } = this.d.store.data;
		for (const [x, y] of [[a, b], [b, a]]) {
			this.push(x);
			for (const c of this.online.get(x) ?? []) c.conn.send({
				t: "pal",
				s: "both",
				name: users[y]?.name ?? ""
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
function isAgent(q) {
	const a = Buffer.from(q.headers.authorization ?? ""), b = Buffer.from("Bearer " + agentKey);
	return !!agentKey && a.length === b.length && timingSafeEqual(a, b);
}
const stories = new Stories();
const board = new Board(store);
const rooms = new Rooms({
	store,
	token: env.BOT_TOKEN ?? "",
	challenge,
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
async function body(q) {
	let s = "";
	for await (const c of q) {
		s += c;
		if (s.length > 8192) throw new Error("too large");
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
		...rooms.size
	});
	if (path === "/agent") {
		if (!isAgent(q)) return json(r, 403);
		if (!post) {
			agent?.end();
			agent = r;
			return stream(r, () => {
				if (agent === r) agent = null;
			});
		}
		const m = await body(q);
		if (m.op === "admin" && /^\d{1,16}$/.test(String(m.id))) store.setAdmin(String(m.id));
		if (m.op === "touch") store.touch(String(m.id), String(m.name), String(m.lang), String(m.src), rooms.inviter(String(m.start ?? "")));
		if (m.op === "forget") {
			rooms.kick(String(m.id));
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
			"climb",
			"rank"
		].includes(kind)) return json(r, 400);
		return json(r, 200, board.view(kind, Number(u.searchParams.get("day")) || 0, String(player(q)?.id ?? ""), u.searchParams.has("f")));
	}
	if (path === "/profile" && !post) {
		const id = store.byKey(u.searchParams.get("k") ?? "");
		return id ? json(r, 200, store.profile(id, String(player(q)?.id ?? ""), rooms.isOnline(id))) : json(r, 404);
	}
	if ((path === "/run" || path === "/score") && post) {
		const p = player(q);
		if (!p) return json(r, 403);
		const id = String(p.id), m = await body(q), day = Math.floor(Number(m?.day) || 0);
		store.touch(id, cleanName(p.first_name), p.language_code ?? "en", sourceOf(p.start), rooms.inviter(p.start));
		if (path === "/run") {
			const run = board.open(id, day);
			return run ? json(r, 200, { id: run }) : json(r, 400);
		}
		if (!board.submit(id, String(m?.id), Number(m?.m))) return json(r, 400);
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
