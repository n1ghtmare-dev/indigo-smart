import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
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
/** Traffic source from a startapp parameter; duel invitations count as friends. */
const sourceOf = (start = "") => /^d_[A-Z0-9]{6}$/.test(start) ? "friend" : /^[a-z0-9-]{1,24}$/.test(start) ? start : "app";
const cleanName = (s) => String(s).replace(/[\p{C}<>&]/gu, "").trim().slice(0, 24) || "???";
// server/board.ts
/** Leaderboards. Scores come from the client, so a run is opened first and its height is checked against the clock. */
/** Nobody climbs faster: the best human runs stay under 10 m/s. */
const MAX_SPEED = 20;
const HEAD_START = 30;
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
			return kind === "day" ? today[id] ?? [0, 0] : kind === "climb" ? u.best ?? [0, 0] : [u.wins ?? 0, 0];
		};
		const all = (kind === "day" ? Object.keys(today).filter((id) => users[id]) : Object.keys(users)).filter((id) => !friends || id === user || mine[id]).map((id) => ({
			id,
			v: value(id)
		})).filter((q) => q.v[0] > 0).sort((a, b) => b.v[0] - a.v[0] || a.v[1] - b.v[1]);
		const row = (q, i) => ({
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
// server/rooms.ts
/** Duel rooms. Clients simulate themselves; the server pairs them, relays and keeps the score. */
const ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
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
	constructor(d) {
		this.d = d;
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
		for (const [k, t] of this.asked) if (now - t > 6e4) this.asked.delete(k);
	}
	get size() {
		return {
			rooms: this.rooms.size,
			online: this.online.size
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
		if (m.v !== 2) {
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
			room: null
		};
		if (u) this.d.store.touch(id, name, u.language_code ?? "en", sourceOf(u.start));
		if (!this.online.has(id)) {
			this.online.set(id, /* @__PURE__ */ new Set());
			this.since.set(id, Date.now());
		}
		this.online.get(id).add(c);
		conn.send({
			t: "me",
			id,
			name,
			tg: c.tg,
			friends: this.friends(id)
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
	friends(id) {
		const { users } = this.d.store.data;
		return Object.entries(users[id]?.friends ?? {}).filter(([f]) => users[f]).map(([f, [w, l]]) => ({
			id: f,
			name: users[f].name,
			w,
			l,
			on: this.online.has(f)
		})).sort((a, b) => +b.on - +a.on || b.w + b.l - a.w - a.l).slice(0, 100);
	}
	push(id) {
		for (const c of this.online.get(id) ?? []) c.conn.send({
			t: "friends",
			friends: this.friends(id)
		});
	}
	tellFriends(id) {
		for (const f of Object.keys(this.d.store.data.users[id]?.friends ?? {})) this.push(f);
	}
	on(c, m) {
		const r = c.room, i = r ? r.seats.findIndex((s) => s.c === c) : -1, me = r?.seats[i], peer = r?.seats[1 - i]?.c?.conn;
		switch (m.t) {
			case "create":
				this.create(c);
				return;
			case "join":
				this.join(c, String(m.code));
				return;
			case "leave":
				this.leave(c);
				return;
			case "invite":
				this.invite(c, String(m.id));
				return;
			case "away":
				this.clock(c.id);
				c.away = !!m.on;
				return;
			case "look":
				if (ID.test(m.skin) && ID.test(m.hat)) {
					c.skin = m.skin;
					c.hat = m.hat;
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
				e: Math.floor(Math.abs(num(m.e, 5)))
			});
		}
	}
	create(c) {
		this.leave(c);
		let code;
		do
			code = Array.from({ length: 6 }, () => ABC[randomInt(31)]).join("");
		while (this.rooms.has(code));
		const r = {
			code,
			seats: [],
			score: [0, 0],
			round: 0,
			live: false,
			over: false,
			startAt: 0,
			at: Date.now()
		};
		this.rooms.set(code, r);
		this.sit(c, r);
		return r;
	}
	player(c) {
		return {
			id: c.id,
			name: c.name,
			skin: c.skin,
			hat: c.hat
		};
	}
	sit(c, r) {
		r.seats.push({
			p: this.player(c),
			c,
			again: false,
			dead: 0,
			m: 0
		});
		c.room = r;
		r.at = Date.now();
		this.announce(r);
	}
	announce(r) {
		r.seats.forEach((s, i) => s.c?.conn.send({
			t: "room",
			code: r.code,
			you: i,
			players: r.seats.map((q) => q.p)
		}));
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
		const ms = this.d.countdown ?? 3400;
		clearTimeout(r.timer);
		r.timer = void 0;
		r.round++;
		r.live = true;
		r.over = false;
		r.at = Date.now();
		r.startAt = r.at + ms;
		for (const s of r.seats) {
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
			const w = !a.dead ? 0 : !b.dead ? 1 : a.dead !== b.dead ? +(b.dead > a.dead) : +(b.m > a.m);
			this.finish(r, w);
		}, 400);
	}
	finish(r, w, forfeit = false) {
		if (!r.live) return;
		clearTimeout(r.timer);
		r.timer = void 0;
		r.live = false;
		r.at = Date.now();
		r.score[w] = forfeit ? 2 : r.score[w] + 1;
		r.over = r.score[w] >= 2;
		for (const s of r.seats) s.c?.conn.send({
			t: "end",
			winner: w,
			score: r.score,
			m: [r.seats[0].m, r.seats[1].m],
			over: r.over
		});
		if (r.over) {
			this.d.store.result(r.seats[w].p.id, r.seats[1 - w].p.id);
			for (const s of r.seats) this.push(s.p.id);
		} else r.timer = setTimeout(() => this.go(r), this.d.pause ?? 3200);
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
	leave(c) {
		const r = c.room, i = r ? r.seats.findIndex((s) => s.c === c) : -1;
		if (!r || i < 0) {
			c.room = null;
			return;
		}
		if (r.live && r.seats.length === 2) this.finish(r, 1 - i, true);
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
			this.leave(c);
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
// server/store.ts
/** The owner thinks in Moscow days. */
const dayOf = (ms) => Math.floor((ms + 108e5) / 864e5);
var Store = class {
	file;
	dirty = false;
	data = {
		users: {},
		duels: 0,
		days: {},
		log: {},
		news: []
	};
	constructor(file) {
		this.file = file;
		if (existsSync(file)) this.data = {
			...this.data,
			...JSON.parse(readFileSync(file, "utf8"))
		};
		for (const u of Object.values(this.data.users)) u.wins ??= Object.values(u.friends).reduce((s, [w]) => s + w, 0);
		for (const u of Object.values(this.data.users)) u.days ??= [.../* @__PURE__ */ new Set([dayOf(u.at), dayOf(u.seen)])];
		setInterval(() => this.flush(), 3e3).unref();
	}
	/** Creates or refreshes a player; the traffic source is remembered only once. */
	touch(id, name, lang, src = "") {
		if (!this.data.users[id] && id !== this.data.admin) this.data.news.push(id);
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
		this.dirty = true;
		return u;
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
		this.dirty = true;
	}
	unfriend(a, b) {
		delete this.data.users[a]?.friends[b];
		delete this.data.users[b]?.friends[a];
		this.dirty = true;
	}
	/** Erases a player everywhere, other people's friend lists included. */
	forget(id) {
		const { users, days } = this.data;
		delete users[id];
		this.data.news = this.data.news.filter((n) => n !== id);
		for (const u of Object.values(users)) delete u.friends[id];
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
	challenge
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
		if (m.op === "touch") store.touch(String(m.id), String(m.name), String(m.lang), String(m.src));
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
		store.touch(String(p.id), cleanName(p.first_name), p.language_code ?? "en", sourceOf(p.start));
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
			"duel"
		].includes(kind)) return json(r, 400);
		return json(r, 200, board.view(kind, Number(u.searchParams.get("day")) || 0, String(player(q)?.id ?? ""), u.searchParams.has("f")));
	}
	if ((path === "/run" || path === "/score") && post) {
		const p = player(q);
		if (!p) return json(r, 403);
		const id = String(p.id), m = await body(q), day = Math.floor(Number(m?.day) || 0);
		store.touch(id, cleanName(p.first_name), p.language_code ?? "en", sourceOf(p.start));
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
