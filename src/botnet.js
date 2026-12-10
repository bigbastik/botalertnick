import fs from "node:fs";
import path from "node:path";
import { ircFold } from "./parse.js";

const HANDLE = /^[A-Za-z0-9_.|-]{1,32}$/;

export function isHandle(value) {
  return HANDLE.test(value);
}

export function stripPartyline(text) {
  return String(text ?? "")
    .replace(/\x03\d{1,2}(,\d{1,2})?/g, "")
    .replace(/[\x02\x0f\x16\x1d\x1f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseSnapshotLine(line) {
  const clean = stripPartyline(line);
  if (!clean || /^\[\d{2}:\d{2}\] #/.test(clean)) return null;

  let match = clean.match(/^Bots\((\d+)\):\s*(.*)$/i);
  if (match) return { type: "bots", handles: match[2].split(/\s+/).filter(Boolean) };
  if (/^No bot handles present$/i.test(clean)) return { type: "bots", handles: [] };

  match = clean.match(/^Bots off-line\((\d+)\):\s*(.*)$/i);
  if (match) return { type: "down", handles: match[2].split(/\s*,\s*/).filter(Boolean) };
  if (/^All bots are up$/i.test(clean)) return { type: "down", handles: [] };

  if (/^\[d\] all bots are on irc$/i.test(clean)) return { type: "detached", handles: [] };
  match = clean.match(/^\[d\]\s+(.*)$/i);
  if (match) return { type: "detached", handles: match[1].split(/\s+/).filter(Boolean) };

  if (/^\[i\] not on irc$/i.test(clean)) return { type: "irc", onIrc: false, server: "", nick: "", invalid: false };
  match = clean.match(/^\[i\] connected to (\S+) as (\S+)/i);
  if (match) {
    return { type: "irc", onIrc: true, server: match[1], nick: match[2].split("!")[0], invalid: false };
  }
  if (/^Invalid bot$/i.test(clean)) return { type: "irc", onIrc: null, server: "", nick: "", invalid: true };
  return null;
}

export function botsFromConfText(text) {
  if (!text || text.includes("\u0000")) return null;
  let nick = "";
  let handle = "";
  for (const raw of String(text).split(/\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const nickMatch = /^nick\s+(\S+)/i.exec(line);
    const handleMatch = /^handle\s+(\S+)/i.exec(line);
    if (nickMatch && !nick) nick = nickMatch[1];
    if (handleMatch && !handle) handle = handleMatch[1];
  }
  if (!nick || !handle) return null;
  return { handle, nick };
}

export function loadBotsFromConfDir(dir) {
  const names = fs.readdirSync(dir).sort();
  const bots = [];
  const seen = new Set();
  for (const name of names) {
    if (!/^conf/i.test(name) && !/\.dec$/i.test(name)) continue;
    const full = path.join(dir, name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > 256 * 1024) continue;
    let raw;
    try {
      raw = fs.readFileSync(full);
    } catch (error) {
      if (error.code === "EACCES" || error.code === "EPERM") continue;
      throw error;
    }
    if (raw.includes(0)) continue;
    const found = botsFromConfText(raw.toString("utf8"));
    if (!found) continue;
    const key = found.handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    bots.push(found);
  }
  return bots;
}

function canon(handle) {
  return String(handle || "").toLowerCase();
}

function splitOf(aliases, splits, now, splitTtlMs) {
  let chosen = null;
  for (const nick of aliases) {
    const split = splits.get(ircFold(nick));
    if (!split || now - split.at > splitTtlMs) continue;
    if (!chosen || split.at > chosen.at) chosen = split;
  }
  return chosen;
}

function phrase(bot) {
  const nick = bot.nick && bot.nick !== bot.handle ? ` nick ${bot.nick}` : "";
  return `${bot.handle}${nick} (hub ${bot.hub}, server ${bot.server}, split ${bot.splitText})`;
}

function pack(prefix, parts, max = 380) {
  if (!parts.length) return [];
  const lines = [];
  let line = "";
  for (const part of parts) {
    const next = line ? `${line}; ${part}` : `${prefix}${part}`;
    if (line && next.length > max) {
      lines.push(line);
      line = part;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export function buildRoster({
  configured = [],
  snapshot = null,
  hubHandle = "",
  splits = new Map(),
  visibility = new Map(),
  answered = new Set(),
  departed = new Map(),
  liveNick = new Map(),
  snapshotAt = 0,
  now = Date.now(),
  splitTtlMs = 45 * 60 * 1000,
} = {}) {
  const handles = new Map();
  const add = (handle, nick = "") => {
    const key = canon(handle);
    if (!key) return;
    const current = handles.get(key) || { handle, nick: "" };
    if (nick && !current.nick) current.nick = nick;
    if (handle && current.handle.toLowerCase() === key) current.handle = handle;
    handles.set(key, current);
  };

  for (const bot of configured) add(bot.handle, bot.nick);
  if (hubHandle) add(hubHandle, "");
  if (snapshot?.handles) {
    for (const handle of snapshot.handles) add(handle, liveNick.get(canon(handle)) || "");
  }

  const down = new Set((snapshot?.down || []).map(canon));
  const detached = new Set((snapshot?.detached || []).map(canon));
  const known = new Set((snapshot?.handles || []).map(canon));
  const hubKey = canon(hubHandle);

  const bots = [];
  for (const [key, entry] of handles) {
    const info = snapshot?.byHandle?.[key];
    const learned = info?.nick || liveNick.get(key) || "";
    const aliases = [...new Set([entry.nick, learned].filter(Boolean))];
    const nick = learned || entry.nick || "";

    let linked = null;
    if (snapshot) {
      if (down.has(key)) linked = false;
      else if (key === hubKey || known.has(key)) linked = true;
      else linked = false;
    }

    let onIrc = null;
    let server = "";
    if (info && !info.invalid && info.onIrc != null) {
      onIrc = info.onIrc;
      server = info.server || "";
    } else if (snapshot?.detachedKnown && detached.has(key)) {
      onIrc = false;
    } else if (snapshot && linked && snapshot.detachedKnown && !detached.has(key)) {
      onIrc = true;
    }

    const split = splitOf(aliases.length ? aliases : nick ? [nick] : [], splits, now, splitTtlMs);
    let leftAt = 0;
    for (const alias of aliases) leftAt = Math.max(leftAt, departed.get(ircFold(alias)) || 0);
    if (leftAt > snapshotAt && !split) {
      onIrc = false;
      server = "";
    }

    const saw = aliases.some((alias) => answered.has(ircFold(alias)));
    const seenUp = aliases.some((alias) => visibility.get(ircFold(alias)) === true);
    const seenDown = saw && aliases.every((alias) => !answered.has(ircFold(alias)) || visibility.get(ircFold(alias)) === false);

    if (onIrc == null && seenUp) onIrc = true;
    if (onIrc == null && split) onIrc = true;
    if (onIrc == null && seenDown && !split) onIrc = false;

    const hidden = Boolean(onIrc === true && !split && seenDown);
    const splitText = split ? `${split.left} ↔ ${split.right}` : hidden ? "non visibile" : onIrc === false || seenUp ? "no" : "?";
    const problem = linked === false || onIrc === false || Boolean(split) || hidden;

    bots.push({
      handle: entry.handle,
      nick,
      linked,
      onIrc,
      server: onIrc === true ? server || "sì" : onIrc === false ? "no" : "?",
      hub: linked === true ? "sì" : linked === false ? "no" : "?",
      splitText,
      problem,
    });
  }

  bots.sort((a, b) => a.handle.toLowerCase().localeCompare(b.handle.toLowerCase()));
  const problems = bots.filter((bot) => bot.problem);
  const signature = problems
    .map((bot) => `${canon(bot.handle)}|${bot.hub}|${bot.server}|${bot.splitText}`)
    .sort()
    .join("\n");
  const problemPrefix = problems.length === 1 ? "Bot mancante: " : "Bot mancanti: ";
  return {
    bots,
    problems,
    signature,
    problemLines: pack(problemPrefix, problems.map(phrase)),
    fullLines: bots.length ? pack("Bot della botnet: ", bots.map(phrase)) : ["Nessun bot da controllare."],
  };
}

export function createBotnetWatch(config, { query = null, onAlert = () => {}, onNicks = () => {}, log = () => {} } = {}) {
  if (!config.botnet?.enabled) {
    return {
      enabled: false,
      start() {},
      stop() {},
      poke() {},
      tracks() {
        return false;
      },
      knownNicks() {
        return [];
      },
      noteSplit() {},
      noteJoin() {},
      noteGone() {},
      noteRename() {},
      noteIson() {},
      summary() {
        return "disattivata";
      },
      async refresh() {
        return { report: { fullLines: ["Controllo botnet disattivato."] } };
      },
    };
  }

  const watch = new BotnetWatch({
    configured: config.botnet.bots,
    hubHandle: config.botnet.hub.botHandle,
    pollMs: config.botnet.pollMs,
    splitTtlMs: config.timing.joinWindowMs,
    query,
    missingCredentials: !config.botnet.hub.ownerpass || !config.botnet.hub.handle || !config.botnet.hub.password,
    onAlert,
    onNicks,
    log,
  });
  return watch;
}

class BotnetWatch {
  constructor({ configured, hubHandle, pollMs, splitTtlMs, query, missingCredentials, onAlert, onNicks, log }) {
    this.enabled = true;
    this.configured = configured;
    this.hubHandle = hubHandle;
    this.pollMs = pollMs;
    this.splitTtlMs = splitTtlMs;
    this.query = query;
    this.missingCredentials = missingCredentials;
    this.onAlert = onAlert;
    this.onNicks = onNicks;
    this.log = log;
    this.splits = new Map();
    this.visibility = new Map();
    this.answered = new Set();
    this.generation = 0;
    this.snapshotGeneration = 0;
    this.sightGeneration = new Map();
    this.departed = new Map();
    this.liveNick = new Map();
    this.snapshot = null;
    this.snapshotAt = 0;
    this.queriedAt = 0;
    this.hubError = "";
    this.localOnly = false;
    this.signature = null;
    this.inflight = null;
    this.periodic = null;
    this.kickTimer = null;
    this.pokeTimer = null;
    this.isonTimer = null;
    this.forceEmit = false;
    this.stopped = false;
  }

  start() {
    if (this.periodic || this.kickTimer || this.stopped) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      if (this.stopped) return;
      this.refresh().catch((error) => this.log(error.message));
      this.periodic = setInterval(() => {
        this.refresh().catch((error) => this.log(error.message));
      }, this.pollMs);
      this.periodic.unref?.();
    }, 8000);
    this.kickTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.kickTimer);
    clearTimeout(this.pokeTimer);
    clearTimeout(this.isonTimer);
    clearInterval(this.periodic);
    this.kickTimer = null;
    this.pokeTimer = null;
    this.isonTimer = null;
    this.periodic = null;
    this.query?.close?.();
  }

  poke() {
    if (this.stopped || this.pokeTimer) return;
    const since = this.queriedAt ? Date.now() - this.queriedAt : 20_000;
    const delay = Math.max(2000, 20_000 - since);
    this.pokeTimer = setTimeout(() => {
      this.pokeTimer = null;
      this.refresh().catch((error) => this.log(error.message));
    }, delay);
    this.pokeTimer.unref?.();
  }

  knownNicks() {
    const handles = new Map();
    for (const bot of this.configured) handles.set(canon(bot.handle), bot.nick || "");
    if (this.hubHandle) handles.set(canon(this.hubHandle), handles.get(canon(this.hubHandle)) || "");
    for (const handle of this.snapshot?.handles || []) {
      if (!handles.has(canon(handle))) handles.set(canon(handle), "");
    }
    const nicks = [];
    for (const [handle, nick] of handles) {
      if (nick) nicks.push(nick);
      const live = this.liveNick.get(handle);
      if (live) nicks.push(live);
    }
    return [...new Set(nicks)];
  }

  tracks(nick) {
    if (!nick) return false;
    const fold = ircFold(nick);
    return this.knownNicks().some((name) => ircFold(name) === fold);
  }

  noteSplit({ left, right, nicks, at = Date.now() }) {
    let relevant = false;
    for (const nick of nicks || []) {
      if (!this.tracks(nick)) continue;
      relevant = true;
      const fold = ircFold(nick);
      this.splits.set(fold, { left, right, at, nick });
      this.visibility.set(fold, false);
      this.markSeen(fold, at);
      this.departed.delete(fold);
    }
    if (relevant) this._emit();
  }

  noteJoin(nick) {
    if (!this.tracks(nick)) return;
    const fold = ircFold(nick);
    this.splits.delete(fold);
    this.departed.delete(fold);
    this.visibility.set(fold, true);
    this.markSeen(fold);
    this._emit();
  }

  noteGone(nick, at = Date.now()) {
    if (!this.tracks(nick)) return;
    const fold = ircFold(nick);
    this.departed.set(fold, at);
    this.splits.delete(fold);
    this.visibility.set(fold, false);
    this.markSeen(fold, at);
    this._emit();
  }

  noteRename(oldNick, newNick) {
    if (!this.tracks(oldNick) || !newNick) return;
    const from = ircFold(oldNick);
    const to = ircFold(newNick);
    if (this.splits.has(from)) this.splits.set(to, { ...this.splits.get(from), nick: newNick });
    this.splits.delete(from);
    if (this.visibility.has(from)) this.visibility.set(to, this.visibility.get(from));
    this.visibility.delete(from);
    if (this.answered.has(from)) this.answered.add(to);
    this.answered.delete(from);
    if (this.sightGeneration.has(from)) this.sightGeneration.set(to, this.sightGeneration.get(from));
    this.sightGeneration.delete(from);
    if (this.departed.has(from)) this.departed.set(to, this.departed.get(from));
    this.departed.delete(from);
    for (const [handle, nick] of this.liveNick) {
      if (ircFold(nick) === from) this.liveNick.set(handle, newNick);
    }
    for (const bot of this.configured) {
      if (ircFold(bot.nick) === from) this.liveNick.set(canon(bot.handle), newNick);
    }
    this._emit();
  }

  noteIson(asked, online) {
    const up = new Set((online || []).map((nick) => ircFold(nick)));
    let relevant = false;
    for (const nick of asked || []) {
      if (!this.tracks(nick)) continue;
      relevant = true;
      const fold = ircFold(nick);
      const onlineNow = up.has(fold);
      this.markSeen(fold);
      this.visibility.set(fold, onlineNow);
      if (onlineNow) {
        this.splits.delete(fold);
        this.departed.delete(fold);
      }
    }
    if (relevant) this._emit();
  }

  summary() {
    if (!this.queriedAt && !this.hubError && !this.localOnly) return "non ancora controllata";
    const problems = this.report().problems.length;
    const scope = this.localOnly ? "solo IRC, " : "";
    if (this.hubError && !this.snapshot) return problems ? `hub non raggiungibile, ${problems} da verificare` : "hub non raggiungibile";
    if (this.hubError) return problems ? `ultimo controllo, ${problems} mancanti` : "ultimo controllo, ok";
    return problems ? `${scope}${problems} mancanti` : `${scope}ok`;
  }

  async refresh() {
    if (this.inflight) return this.inflight;
    this.inflight = this._refresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async _refresh() {
    if (this.stopped) return { report: this.report() };
    if (this.missingCredentials || !this.query) {
      this.hubError = "";
      this.localOnly = true;
    } else {
      this.localOnly = false;
      try {
        const snapshot = await this.query();
        this.snapshot = snapshot;
        this.snapshotAt = Date.now();
        this.queriedAt = this.snapshotAt;
        this.snapshotGeneration = ++this.generation;
        this.hubError = "";
        for (const [handle, info] of Object.entries(snapshot?.byHandle || {})) {
          if (info?.nick) this.liveNick.set(canon(handle), info.nick);
        }
      } catch (error) {
        const message = error.message || "interrogazione dell'hub fallita";
        if (message !== this.hubError) this.log(message);
        this.hubError = message;
        this.queriedAt = Date.now();
      }
    }
    this._emit();
    this.onNicks(this.knownNicks());
    return { report: this.report() };
  }

  markSeen(fold) {
    this.answered.add(fold);
    this.sightGeneration.set(fold, ++this.generation);
  }

  freshSight() {
    const answered = new Set();
    const visibility = new Map();
    for (const [fold, generation] of this.sightGeneration) {
      if (generation <= this.snapshotGeneration) continue;
      answered.add(fold);
      if (this.visibility.has(fold)) visibility.set(fold, this.visibility.get(fold));
    }
    return { answered, visibility, fresh: answered.size > 0 };
  }

  report() {
    const sight = this.freshSight();
    const report = buildRoster({
      configured: this.configured,
      snapshot: this.snapshot,
      hubHandle: this.hubHandle,
      splits: this.splits,
      visibility: sight.visibility,
      answered: sight.answered,
      departed: this.departed,
      liveNick: this.liveNick,
      snapshotAt: this.snapshotAt,
      splitTtlMs: this.splitTtlMs,
    });
    const lines = [];
    if (this.hubError) lines.push(`Non interrogo l'hub: ${this.hubError}`);
    const asked = [];
    if (this.localOnly) {
      asked.push("Hub non interrogato: mancano le credenziali della partyline. Da qui controllo solo chi si vede su IRC e chi è in split.");
    }
    return {
      ...report,
      signature: [this.hubError ? `err:${this.hubError}` : "", report.signature].filter(Boolean).join("\n"),
      problemLines: [...lines, ...report.problemLines],
      fullLines: [...lines, ...asked, ...report.fullLines],
    };
  }

  _emit() {
    const report = this.report();
    if (report.signature === this.signature) return;
    const sight = this.freshSight();
    const waitingForIson = report.problems.some(
      (bot) => bot.nick && bot.splitText === "?" && !sight.answered.has(ircFold(bot.nick)),
    );
    const definite = report.problems.some((bot) => !bot.nick || bot.splitText !== "?");
    const holdClear = !report.signature && this.signature && this.knownNicks().length > 0 && !sight.fresh;
    if (((waitingForIson && !definite) || holdClear) && !this.forceEmit) {
      if (!this.isonTimer) {
        this.isonTimer = setTimeout(() => {
          this.isonTimer = null;
          this.forceEmit = true;
          try {
            this._emit();
          } finally {
            this.forceEmit = false;
          }
        }, 15_000);
        this.isonTimer.unref?.();
      }
      return;
    }
    clearTimeout(this.isonTimer);
    this.isonTimer = null;
    const previous = this.signature;
    this.signature = report.signature;
    let lines = [];
    if (report.signature) lines = report.problemLines;
    else if (previous) lines = ["Bot della botnet: nessuno manca."];
    if (lines.length) this.onAlert(lines);
  }
}
