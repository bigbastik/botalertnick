import { ircFold } from "./parse.js";

const SERVER_TOKEN = /^[A-Za-z0-9*.:-]{3,64}$/;

function looksLikeServer(token) {
  return SERVER_TOKEN.test(token) && token.includes(".") && /[A-Za-z*]/.test(token);
}

export function parseSplit(reason) {
  if (!reason) return null;
  const parts = reason.trim().split(/ +/);
  if (parts.length !== 2) return null;
  const [left, right] = parts;
  if (!looksLikeServer(left) || !looksLikeServer(right)) return null;
  return { left, right };
}

export function pairKey(left, right) {
  return [left.toLowerCase(), right.toLowerCase()].sort().join(" ");
}

export function isNickCollision(reason) {
  if (!reason) return false;
  return /nick\s*collision|\bcollision\b/i.test(reason);
}

export class SplitTracker {
  constructor({ quietMs = 6000, joinWindowMs = 45 * 60 * 1000 } = {}) {
    this.quietMs = quietMs;
    this.joinWindowMs = joinWindowMs;
    this.open = new Map();
    this.pending = new Map();
  }

  addQuit(nick, reason, now) {
    const split = parseSplit(reason);
    if (!split) return false;
    const key = pairKey(split.left, split.right);
    const fold = ircFold(nick);

    for (const group of this.pending.values()) {
      group.waiting.delete(fold);
      group.returned.delete(fold);
    }

    let group = this.open.get(key);
    if (!group) {
      group = {
        left: split.left,
        right: split.right,
        display: new Map(),
        returnedEarly: new Set(),
        lastEarly: 0,
        lastQuit: now,
      };
      this.open.set(key, group);
    }
    group.display.set(fold, nick);
    group.returnedEarly.delete(fold);
    group.lastQuit = now;
    return true;
  }

  addJoin(nick, now) {
    const fold = ircFold(nick);
    for (const group of this.open.values()) {
      if (group.display.has(fold)) {
        group.returnedEarly.add(fold);
        group.lastEarly = now;
      }
    }
    for (const group of this.pending.values()) {
      if (group.waiting.has(fold)) {
        group.waiting.delete(fold);
        group.returned.set(fold, nick);
        group.lastJoin = now;
      }
    }
  }

  poll(now) {
    const events = [];

    for (const [key, group] of this.open) {
      if (now - group.lastQuit < this.quietMs) continue;
      const nicks = [...group.display.values()];
      events.push({ type: "split", left: group.left, right: group.right, nicks });

      const returned = new Map();
      for (const fold of group.returnedEarly) {
        const name = group.display.get(fold);
        if (name) returned.set(fold, name);
      }
      this.pending.set(key, {
        left: group.left,
        right: group.right,
        names: new Map(group.display),
        waiting: new Set(
          [...group.display.keys()].filter((fold) => !group.returnedEarly.has(fold)),
        ),
        returned,
        lastJoin: group.lastEarly || 0,
        openedAt: now,
      });
      this.open.delete(key);
    }

    for (const [key, group] of this.pending) {
      const expired = now - group.openedAt >= this.joinWindowMs;
      const burstDone =
        group.returned.size > 0 && group.lastJoin > 0 && now - group.lastJoin >= this.quietMs;
      if (burstDone || (expired && group.returned.size > 0)) {
        events.push({
          type: "netjoin",
          left: group.left,
          right: group.right,
          nicks: [...group.returned.values()],
          missing: group.waiting.size,
        });
        this.pending.delete(key);
      } else if (expired) {
        this.pending.delete(key);
      }
    }

    return events;
  }

  current() {
    const rows = [];
    const push = (left, right, nicks) => {
      if (nicks.length) rows.push({ left, right, nicks });
    };
    for (const group of this.open.values()) {
      const nicks = [];
      for (const [fold, nick] of group.display) {
        if (!group.returnedEarly.has(fold)) nicks.push(nick);
      }
      push(group.left, group.right, nicks);
    }
    for (const group of this.pending.values()) {
      const nicks = [];
      for (const fold of group.waiting) nicks.push(group.names?.get(fold) || fold);
      push(group.left, group.right, nicks);
    }
    return rows;
  }
}

export class CollisionBatch {
  constructor({ windowMs = 5000, dedupeMs = 30000 } = {}) {
    this.windowMs = windowMs;
    this.dedupeMs = dedupeMs;
    this.items = [];
    this.last = 0;
    this.seen = new Map();
  }

  add(item, now) {
    const key = ircFold(item.nick);
    const previous = this.seen.get(key);
    if (previous && now - previous < this.dedupeMs) return null;
    if (this.items.some((entry) => ircFold(entry.nick) === key)) return null;
    this.seen.set(key, now);
    this.items.push(item);
    this.last = now;
    if (item.own) return this.drain(now);
    return null;
  }

  poll(now) {
    this.prune(now);
    if (!this.items.length || now - this.last < this.windowMs) return null;
    return this.drain(now);
  }

  drain(now) {
    this.prune(now);
    if (!this.items.length) return null;
    const items = this.items;
    this.items = [];
    return items;
  }

  prune(now) {
    for (const [key, ts] of this.seen) {
      if (now - ts >= this.dedupeMs) this.seen.delete(key);
    }
  }
}
