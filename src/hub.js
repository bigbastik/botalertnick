import { ircFold, isChannel, safeTarget } from "./parse.js";
import { formatBackOnline, formatCollisions, formatNetjoin, formatSplit, formatTest } from "./format.js";

export class AlertHub {
  constructor({ say, notice, targets, watchNicks, reportAll, log }) {
    this.say = say;
    this.noticeTo = notice || say;
    this.targets = targets;
    this.watch = new Set(watchNicks.map(ircFold));
    this.reportAll = reportAll;
    this.log = log;
    this.queue = new Map();
    this.recent = new Map();
    this.lastSplit = "nessuno";
    this.lastCollision = "nessuna";
    this.ownCollision = null;
  }

  isWatched(nick) {
    return this.watch.has(ircFold(nick));
  }

  deliver(text) {
    this.log(text);
    for (const target of this.targets) {
      const safe = safeTarget(target);
      if (!safe) continue;
      this.say(safe, text);
      if (!isChannel(safe)) this.remember(safe, text);
    }
  }

  notice(text) {
    this.log(text);
    for (const target of this.targets) {
      const safe = safeTarget(target);
      if (!safe) continue;
      this.noticeTo(safe, text);
      if (!isChannel(safe)) this.remember(safe, text);
    }
  }

  remember(nick, text) {
    const key = ircFold(nick);
    const now = Date.now();
    const list = (this.recent.get(key) || []).filter((entry) => now - entry.ts < 60_000);
    list.push({ text, ts: now });
    this.recent.set(key, list);
  }

  collisions(items) {
    if (!items?.length) return;
    const relevant = items.filter((item) => this.reportAll || item.own || this.isWatched(item.nick));
    if (!relevant.length) return;
    this.lastCollision = relevant.map((item) => item.nick).join(", ");
    for (const item of relevant) {
      if (item.own) this.ownCollision = { nick: item.nick, reason: item.reason };
    }
    for (const line of formatCollisions(relevant.map((item) => ({ ...item, watched: this.isWatched(item.nick) })))) {
      this.deliver(line);
    }
  }

  network(event) {
    if (event.type === "split") {
      this.lastSplit = `${event.left} ↔ ${event.right} (${event.nicks.length})`;
      this.deliver(formatSplit(event, this.watch));
      return;
    }
    if (event.type === "netjoin") {
      this.deliver(formatNetjoin(event, this.watch));
    }
  }

  backOnline(nick) {
    if (!this.ownCollision) return;
    this.deliver(formatBackOnline({ nick, previous: this.ownCollision.nick, reason: this.ownCollision.reason }));
    this.ownCollision = null;
  }

  test() {
    this.deliver(formatTest());
  }

  onNoSuchNick(nick) {
    const key = ircFold(nick);
    const recent = this.recent.get(key) || [];
    if (!recent.length) return;
    const queued = this.queue.get(key) || { nick, messages: [] };
    queued.nick = nick;
    queued.messages.push(...recent.map((entry) => entry.text));
    this.queue.set(key, queued);
    this.recent.set(key, []);
    this.log(`${nick} non è in linea: tengo in coda ${queued.messages.length} avvisi`);
  }

  flushNick(nick) {
    const key = ircFold(nick);
    const queued = this.queue.get(key);
    if (!queued) return;
    this.queue.delete(key);
    const target = safeTarget(nick);
    if (!target) return;
    this.log(`Consegno ${queued.messages.length} avvisi in coda a ${nick}`);
    for (const text of queued.messages) this.say(target, text);
  }

  queuedNicks() {
    return [...this.queue.values()].map((entry) => entry.nick);
  }
}
