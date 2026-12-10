import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ircFold, isValidNick } from "./parse.js";

const UL_HELPER = fileURLToPath(new URL("../tools/ul-handles", import.meta.url));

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

function portOf(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 0;
  return port;
}

export function botsFromConfText(text) {
  if (!text || text.includes("\u0000")) return null;
  let nick = "";
  let handle = "";
  let listen = 0;
  let hubHost = "";
  let hubPort = 0;
  let isHub = false;
  for (const raw of String(text).split(/\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const parts = line.split(/\s+/);
    const key = parts[0].toLowerCase();
    if (key === "nick" && !nick && parts[1]) nick = parts[1];
    else if (key === "handle" && !handle && parts[1]) handle = parts[1];
    else if (key === "listen" && !listen) listen = portOf(parts[1]);
    else if (key === "ownerpass") isHub = true;
    else if (key === "hub" && !hubHost && parts[1] && portOf(parts[2])) {
      hubHost = parts[1];
      hubPort = portOf(parts[2]);
    }
  }
  if (!nick || !handle) return null;
  if (hubHost) isHub = false;
  return { handle, nick, listen, hubHost, hubPort, isHub };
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

function decodeProcAddr(hex, ipv6) {
  const [addr, portHex] = String(hex || "").split(":");
  const port = Number.parseInt(portHex, 16);
  if (!addr || !Number.isInteger(port)) return null;
  if (!ipv6) {
    if (!/^[0-9a-fA-F]{8}$/.test(addr)) return null;
    const value = Number.parseInt(addr, 16);
    const ip = [value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >>> 24) & 255].join(".");
    return { ip, port };
  }
  if (!/^[0-9a-fA-F]{32}$/.test(addr)) return null;
  const bytes = [];
  for (let word = 0; word < 4; word += 1) {
    const chunk = addr.slice(word * 8, word * 8 + 8);
    const value = Number.parseInt(chunk, 16);
    bytes.push(value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >>> 24) & 255);
  }
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return { ip: groups.join(":"), port };
}

export function parseProcNet(text, ipv6 = false) {
  const sockets = [];
  for (const raw of String(text || "").split(/\n/).slice(1)) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 10) continue;
    const local = decodeProcAddr(parts[1], ipv6);
    const remote = decodeProcAddr(parts[2], ipv6);
    if (!local || !remote) continue;
    const state = parts[3] === "0A" ? "LISTEN" : parts[3] === "01" ? "ESTAB" : "";
    if (!state) continue;
    sockets.push({
      localIp: local.ip,
      localPort: local.port,
      remoteIp: remote.ip,
      remotePort: remote.port,
      state,
      uid: Number(parts[7]),
      inode: parts[9],
    });
  }
  return sockets;
}

function sameHost(ip, host) {
  if (!ip || !host) return false;
  if (ip === host) return true;
  return ip.toLowerCase() === `::ffff:${host}`.toLowerCase();
}

function confNameOf(handle) {
  return new RegExp(`^conf\\.${handle}(?:\\.dec)?$`, "i");
}

function normalizeIp(value) {
  const raw = String(value || "").trim();
  if (!raw || raw === "-" || raw === "0" || raw === "0.0.0.0" || raw === "::") return "";
  const kind = net.isIP(raw);
  if (!kind) return "";
  if (kind === 6 && raw.toLowerCase().startsWith("::ffff:")) {
    const mapped = raw.slice(7);
    if (net.isIP(mapped) === 4) return mapped;
  }
  return kind === 6 ? raw.toLowerCase() : raw;
}

export function localLinkMap({ bots = [], hubHost = "", hubPort = 0, hubHandle = "", sockets = [], processes = [], peerCounts = new Map() } = {}) {
  const links = new Map();
  const port = Number(hubPort);
  const listening = sockets.some(
    (socket) => socket.state === "LISTEN"
      && socket.localPort === port
      && (socket.localIp === hubHost || socket.localIp === "0.0.0.0" || socket.localIp === "::" || socket.localIp === "0000:0000:0000:0000:0000:0000:0000:0000"),
  );
  const claimed = new Set();

  const towardHub = (socket, host, remotePort) => socket.state === "ESTAB"
    && socket.remotePort === remotePort
    && sameHost(socket.remoteIp, host);

  for (const bot of bots) {
    const key = canon(bot.handle);
    if (!key) continue;
    const isHub = Boolean(bot.isHub) || (hubHandle && key === canon(hubHandle));
    const procs = processes.filter((proc) => confNameOf(bot.handle).test(proc.conf || ""));
    if (isHub) {
      if (listening) links.set(key, true);
      else if (procs.length) links.set(key, false);
      continue;
    }
    if (!procs.length) continue;
    const host = bot.hubHost || hubHost;
    const remotePort = bot.hubPort || port;
    const open = sockets.filter((socket) => towardHub(socket, host, remotePort));
    const readable = procs.filter((proc) => proc.fdAccess);
    if (readable.length === procs.length) {
      const on = readable.some((proc) => proc.inodes.some((inode) => open.some((socket) => socket.inode === inode)));
      for (const proc of readable) {
        for (const inode of proc.inodes) claimed.add(inode);
      }
      links.set(key, on);
      continue;
    }
    const uids = new Set(procs.map((proc) => proc.uid));
    const free = open.filter((socket) => !claimed.has(socket.inode) && uids.has(socket.uid));
    if (procs.length === 1 && free.length >= 1) {
      links.set(key, true);
      claimed.add(free[0].inode);
    } else if (free.length === 0) {
      links.set(key, false);
    }
  }
  const groups = new Map();
  for (const bot of bots) {
    const key = canon(bot.handle);
    if (!key || links.has(key)) continue;
    if (bot.isHub || (hubHandle && key === canon(hubHandle))) continue;
    const ip = normalizeIp(bot.linkIp);
    if (!ip) continue;
    const list = groups.get(ip) || [];
    list.push(key);
    groups.set(ip, list);
  }
  for (const [ip, keys] of groups) {
    const count = Number(peerCounts.get(ip) || 0);
    if (count >= keys.length) {
      for (const key of keys) links.set(key, true);
    } else if (count === 0) {
      for (const key of keys) links.set(key, false);
    }
  }
  return links;
}

function readPsotnicProcesses() {
  let names = [];
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  const processes = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let command = "";
    try {
      command = fs.readFileSync(`/proc/${name}/cmdline`);
    } catch {
      continue;
    }
    const parts = command.toString("utf8").split("\0").filter(Boolean);
    if (!parts.some((part) => /(^|\/)psotnic$/.test(part) || part === "psotnic")) continue;
    const conf = parts.map((part) => path.basename(part)).find((part) => /^conf\./i.test(part)) || "";
    let uid = null;
    try {
      const status = fs.readFileSync(`/proc/${name}/status`, "utf8");
      const match = /^Uid:\s+(\d+)/m.exec(status);
      uid = match ? Number(match[1]) : null;
    } catch {
      uid = null;
    }
    const inodes = [];
    let fdAccess = true;
    try {
      for (const fd of fs.readdirSync(`/proc/${name}/fd`)) {
        let link = "";
        try {
          link = fs.readlinkSync(`/proc/${name}/fd/${fd}`);
        } catch {
          continue;
        }
        const socket = /^socket:\[(\d+)\]$/.exec(link);
        if (socket) inodes.push(socket[1]);
      }
    } catch {
      fdAccess = false;
    }
    processes.push({ conf, uid, inodes, fdAccess });
  }
  return processes;
}

export function readLocalLinks(bots, hub = {}) {
  const hubHost = hub.hubHost || hub.host || "";
  const hubPort = Number(hub.hubPort || hub.port) || 0;
  const hubHandle = hub.hubHandle || hub.botHandle || "";
  try {
    const sockets = parseProcNet(fs.readFileSync("/proc/net/tcp", "utf8"), false);
    try {
      sockets.push(...parseProcNet(fs.readFileSync("/proc/net/tcp6", "utf8"), true));
    } catch {
      // tcp6 assente
    }
    const peerCounts = new Map();
    for (const socket of sockets) {
      if (socket.state !== "ESTAB" || socket.localPort !== hubPort) continue;
      const ip = normalizeIp(socket.remoteIp);
      if (!ip) continue;
      peerCounts.set(ip, (peerCounts.get(ip) || 0) + 1);
    }
    return localLinkMap({
      bots,
      hubHost,
      hubPort,
      hubHandle,
      sockets,
      processes: readPsotnicProcesses(),
      peerCounts,
    });
  } catch {
    return new Map();
  }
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

function labelOf(bot) {
  return bot.nick || bot.handle;
}

function faultOf(bot) {
  const bits = [];
  if (bot.hub === "no") bits.push("hub no");
  if (bot.onIrc === false) bits.push("server no");
  else if (bot.server && bot.server !== "sì" && bot.server !== "?" && bot.server !== "no") bits.push(bot.server);
  if (bot.splitText === "non visibile") bits.push("non visibile");
  else if (bot.splitText === "non visto") bits.push("non visto");
  else if (bot.splitText && bot.splitText !== "no" && bot.splitText !== "?") bits.push(`split ${bot.splitText}`);
  const name = labelOf(bot);
  return bits.length ? `${name} ${bits.join(", ")}` : name;
}

function byName(a, b) {
  return a.toLowerCase().localeCompare(b.toLowerCase());
}

function realServer(bot) {
  if (bot.server && bot.server !== "sì" && bot.server !== "?" && bot.server !== "no") return bot.server;
  return "?";
}

function groupedByServer(bots) {
  const groups = new Map();
  for (const bot of bots) {
    const server = realServer(bot);
    const names = groups.get(server) || [];
    names.push(labelOf(bot));
    groups.set(server, names);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].toLowerCase().localeCompare(b[0].toLowerCase()))
    .map(([server, names]) => `${names.sort(byName).join(" ")} @ ${server}`);
}

function countLine(bots) {
  const present = bots.filter((bot) => bot.present).length;
  const missing = bots.filter((bot) => bot.problem);
  const head = `Botnet: ${present}/${bots.length}.`;
  if (!missing.length) return [head];
  const label = missing.length === 1 ? "Manca: " : "Mancano: ";
  return pack(`${head} ${label}`, missing.map(faultOf), 380, ", ");
}

function rosterText(bots) {
  const present = bots.filter((bot) => bot.present);
  const pending = bots.filter((bot) => !bot.present && !bot.problem);
  const full = [...countLine(bots)];
  if (present.length) full.push(...pack("Su: ", groupedByServer(present)));
  if (pending.length) full.push(...pack("Su: ", groupedByServer(pending)));
  if (!full.length) full.push("Nessun bot da controllare.");
  return {
    problemLines: bots.some((bot) => bot.problem) ? countLine(bots) : [],
    fullLines: full,
  };
}

function learnedServer(aliases, ircServers) {
  for (const alias of aliases) {
    const hit = ircServers.get(ircFold(alias));
    if (!hit) continue;
    const name = typeof hit === "string" ? hit : hit.server;
    if (name) return name;
  }
  return "";
}

function stripUser(user) {
  return String(user || "").replace(/^~/, "").toLowerCase();
}

function canonV6(host) {
  const text = String(host || "").toLowerCase();
  const parts = text.split("::");
  if (parts.length > 2) return text;
  const expand = (side) => (side ? side.split(":") : []);
  const left = expand(parts[0]);
  const right = parts.length === 2 ? expand(parts[1]) : null;
  const groups = right === null ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return text;
  return groups.map((group) => group.padStart(4, "0")).join(":");
}

function hostMatches(pattern, host) {
  const raw = String(pattern || "").trim().toLowerCase();
  const value = String(host || "").trim().toLowerCase();
  if (!raw || raw === "*" || !value) return false;
  if (!raw.includes("*") && !raw.includes("?")) {
    if (raw === value) return true;
    if (net.isIP(raw) === 6 && net.isIP(value) === 6) return canonV6(raw) === canonV6(value);
    return false;
  }
  const body = raw
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${body}$`).test(value);
}

function botsMatching(bots, row) {
  const ident = stripUser(row?.user);
  if (!ident) return [];
  const hits = [];
  for (const bot of bots || []) {
    for (const mask of bot.masks || []) {
      if (stripUser(mask.ident) !== ident) continue;
      if (!hostMatches(mask.host, row.host)) continue;
      hits.push(bot);
      break;
    }
  }
  const unique = [];
  for (const bot of hits) {
    if (!unique.some((item) => canon(item.handle) === canon(bot.handle))) unique.push(bot);
  }
  return unique;
}

function nickKey(name) {
  return ircFold(name).replace(/[^a-z0-9]/g, "");
}

function editDistance(left, right) {
  if (Math.abs(left.length - right.length) > 1) return 2;
  const rows = Array.from({ length: left.length + 1 }, () => new Array(right.length + 1).fill(0));
  for (let i = 0; i <= left.length; i++) rows[i][0] = i;
  for (let j = 0; j <= right.length; j++) rows[0][j] = j;
  for (let i = 1; i <= left.length; i++) {
    for (let j = 1; j <= right.length; j++) {
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1));
    }
  }
  return rows[left.length][right.length];
}

function nickScore(handle, nick) {
  const foldedHandle = nickKey(handle);
  const foldedNick = nickKey(nick);
  if (!foldedHandle || !foldedNick) return 0;
  if (foldedHandle === foldedNick) return 100;
  if (foldedNick.startsWith(foldedHandle) || foldedHandle.startsWith(foldedNick)) return 80;
  if (foldedHandle.length >= 4 && foldedNick.includes(foldedHandle)) return 60;
  if (foldedHandle.length >= 5 && foldedNick.length >= 5 && editDistance(foldedHandle, foldedNick) <= 1) return 50;
  return 0;
}

function pickByNick(hits, nick) {
  let best = null;
  let bestScore = 0;
  let tie = false;
  for (const bot of hits) {
    const score = Math.max(nickScore(bot.handle, nick), bot.nick ? nickScore(bot.nick, nick) : 0);
    if (score > bestScore) {
      best = bot;
      bestScore = score;
      tie = false;
    } else if (score === bestScore && score > 0) tie = true;
  }
  if (!best || bestScore < 50 || tie) return null;
  return best;
}

export function matchBotByWho(bots, row) {
  const hits = botsMatching(bots, row);
  return hits.length === 1 ? hits[0] : null;
}

export function settleWho(bots, rows) {
  const assigned = new Map();
  const pending = [];
  for (const row of rows || []) {
    const hits = botsMatching(bots, row);
    if (!hits.length || !row?.server) continue;
    const winner = hits.length === 1 ? hits[0] : pickByNick(hits, row.nick);
    if (winner) {
      if (!assigned.has(canon(winner.handle))) assigned.set(canon(winner.handle), { bot: winner, nick: row.nick, server: row.server });
      continue;
    }
    pending.push({ hits, row });
  }
  let progress = true;
  while (progress) {
    progress = false;
    for (let index = pending.length - 1; index >= 0; index--) {
      const free = pending[index].hits.filter((bot) => !assigned.has(canon(bot.handle)));
      if (free.length !== 1) continue;
      assigned.set(canon(free[0].handle), { bot: free[0], nick: pending[index].row.nick, server: pending[index].row.server });
      pending.splice(index, 1);
      progress = true;
    }
  }
  return [...assigned.values()];
}

export function parseUserlistDump(text) {
  const bots = [];
  const index = new Map();
  for (const raw of String(text || "").split(/\n/)) {
    if (!raw.trim()) continue;
    const [handle, ip, nick, ident, host] = raw.split("\t");
    if (!isHandle(handle)) continue;
    let bot = index.get(canon(handle));
    if (!bot) {
      bot = {
        handle,
        nick: nick && isValidNick(nick) ? nick : "",
        linkIp: normalizeIp(ip),
        listen: 0,
        hubHost: "",
        hubPort: 0,
        isHub: false,
        masks: [],
      };
      index.set(canon(handle), bot);
      bots.push(bot);
    }
    if (ident && ident !== "*" && host) bot.masks.push({ ident, host });
  }
  return bots;
}

export function readUserlistBots(dirs, hubNick = "") {
  const files = [];
  for (const dir of dirs || []) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".ul")) continue;
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile()) files.push({ full, name, size: stat.size });
      } catch {
        continue;
      }
    }
  }
  const preferred = hubNick ? `${hubNick}.ul`.toLowerCase() : "";
  files.sort((a, b) => {
    const rank = (file) => (preferred && file.name.toLowerCase() === preferred ? 1 : 0);
    return rank(b) - rank(a) || b.size - a.size;
  });
  for (const file of files) {
    try {
      const text = execFileSync(UL_HELPER, [file.full], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const bots = parseUserlistDump(text);
      if (bots.length) return bots;
    } catch {
      continue;
    }
  }
  return [];
}

export function mergeBotList(base, extra) {
  const map = new Map();
  for (const bot of base || []) map.set(canon(bot.handle), { ...bot });
  for (const bot of extra || []) {
    const key = canon(bot.handle);
    const previous = map.get(key);
    if (!previous) {
      map.set(key, { ...bot });
      continue;
    }
    if (!previous.linkIp && bot.linkIp) previous.linkIp = bot.linkIp;
    if (!previous.nick && bot.nick) previous.nick = bot.nick;
    if (bot.masks?.length) previous.masks = [...(previous.masks || []), ...bot.masks];
  }
  return [...map.values()];
}

function pack(prefix, parts, max = 380, sep = "; ") {
  if (!parts.length) return [];
  const lines = [];
  let line = "";
  for (const part of parts) {
    const next = line ? `${line}${sep}${part}` : `${prefix}${part}`;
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
  localLinks = new Map(),
  ircServers = new Map(),
  looked = false,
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
    } else if (localLinks.has(key)) {
      const local = localLinks.get(key);
      if (local === true || local === false) linked = local;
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

    const presence = learned ? [learned] : aliases.length ? aliases : nick ? [nick] : [];
    const saw = presence.some((alias) => answered.has(ircFold(alias)));
    const seenUp = presence.some((alias) => visibility.get(ircFold(alias)) === true);
    const seenDown = presence.length > 0 && saw && presence.every((alias) => !answered.has(ircFold(alias)) || visibility.get(ircFold(alias)) === false);

    if (onIrc == null && seenUp) onIrc = true;
    if (onIrc == null && split) onIrc = true;
    if (onIrc == null && seenDown && !split) onIrc = false;

    if (onIrc !== false && !server) {
      const fromWho = learnedServer([...new Set([...aliases, entry.handle].filter(Boolean))], ircServers);
      if (fromWho) {
        server = fromWho;
        if (onIrc == null) onIrc = true;
      }
    }
    const unseen = looked && onIrc == null && !split && linked !== false;
    const hidden = Boolean(onIrc === true && !split && seenDown);
    const splitText = split ? `${split.left} ↔ ${split.right}` : hidden ? "non visibile" : unseen ? "non visto" : onIrc === false || seenUp ? "no" : "?";
    const problem = linked === false || onIrc === false || Boolean(split) || hidden || unseen;
    const present = onIrc === true && !problem;

    bots.push({
      handle: entry.handle,
      nick,
      linked,
      onIrc,
      server: onIrc === true ? server || "sì" : onIrc === false ? "no" : "?",
      hub: linked === true ? "sì" : linked === false ? "no" : "?",
      splitText,
      problem,
      present,
    });
  }

  bots.sort((a, b) => a.handle.toLowerCase().localeCompare(b.handle.toLowerCase()));
  const problems = bots.filter((bot) => bot.problem);
  const signature = problems
    .map((bot) => `${canon(bot.handle)}|${bot.hub}|${bot.server}|${bot.splitText}`)
    .sort()
    .join("\n");
  return {
    bots,
    problems,
    signature,
    ...rosterText(bots),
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
      noteWho() {},
      noteWhoLine() {},
      serversToQuery() {
        return [];
      },
      async lookupServers() {},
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
    confDirs: config.botnet.confDir,
    hubHandle: config.botnet.hub.botHandle,
    hubHost: config.botnet.hub.host,
    hubPort: config.botnet.hub.port,
    watchChannels: config.botnet.watchChannels,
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
  constructor({ configured, confDirs, hubHandle, hubHost, hubPort, watchChannels, pollMs, splitTtlMs, query, missingCredentials, onAlert, onNicks, log }) {
    this.enabled = true;
    this.baseConfigured = configured;
    this.configured = configured;
    this.confDirs = confDirs || [];
    this.hubHandle = hubHandle;
    this.hubHost = hubHost || "";
    this.hubPort = hubPort || 0;
    this.watchChannels = watchChannels || [];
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
    this.localLinks = new Map();
    this.ircServers = new Map();
    this.serverTtlMs = 10 * 60 * 1000;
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
    const knownServer = this.ircServers.get(fold);
    if (knownServer) knownServer.at = 0;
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
    if (this.ircServers.has(from)) this.ircServers.set(to, this.ircServers.get(from));
    this.ircServers.delete(from);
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
      } else if (!this.splits.has(fold)) {
        this.ircServers.delete(fold);
      }
    }
    if (relevant) this._emit();
  }

  noteWho(nick, server) {
    if (!nick || !server) return;
    const fold = ircFold(nick);
    const bot = this.configured.find((item) => ircFold(item.handle) === fold || (item.nick && ircFold(item.nick) === fold));
    if (bot && !this.liveNick.get(canon(bot.handle))) this.liveNick.set(canon(bot.handle), nick);
    if (!this.tracks(nick)) return;
    if (this.visibility.get(fold) === false) return;
    const at = Date.now();
    this.ircServers.set(fold, { server, at });
    if (bot) this.ircServers.set(ircFold(bot.handle), { server, at });
  }

  serversToQuery() {
    const now = Date.now();
    const nicks = [];
    for (const nick of this.knownNicks()) {
      if (!isValidNick(nick)) continue;
      const fold = ircFold(nick);
      if (this.visibility.get(fold) === false) continue;
      const hit = this.ircServers.get(fold);
      if (hit && now - hit.at < this.serverTtlMs) continue;
      nicks.push(nick);
    }
    return nicks;
  }

  bindWho(bot, row) {
    const at = Date.now();
    if (row?.nick && isValidNick(row.nick)) {
      const fold = ircFold(row.nick);
      this.liveNick.set(canon(bot.handle), row.nick);
      this.visibility.set(fold, true);
      this.markSeen(fold);
      this.splits.delete(fold);
      this.departed.delete(fold);
    }
    for (const name of [row?.nick, bot.nick, bot.handle]) {
      if (!name) continue;
      this.ircServers.set(ircFold(name), { server: row.server, at });
    }
  }

  noteWhoLine(row) {
    if (!row?.server) return;
    if (this._collectWho && row.user) {
      this._whoRows = (this._whoRows || 0) + 1;
      this._collectWho.push(row);
      return;
    }
    for (const item of settleWho(this.configured, [row])) this.bindWho(item.bot, item);
  }

  async lookupServers(whoFn, whoChannels) {
    if (this._lookup) return this._lookup;
    this._lookup = this._lookupServers(whoFn, whoChannels).finally(() => {
      this._lookup = null;
    });
    return this._lookup;
  }

  async _lookupServers(whoFn, whoChannels) {
    try {
      this._whoRows = 0;
      this._collectWho = [];
      if (whoChannels) await whoChannels(this.watchChannels);
      const rows = this._collectWho || [];
      this._collectWho = null;
      for (const item of settleWho(this.configured, rows)) this.bindWho(item.bot, item);
      const nicks = this.serversToQuery();
      for (const bot of this.configured) {
        if (!isValidNick(bot.handle)) continue;
        const names = [bot.handle, bot.nick, this.liveNick.get(canon(bot.handle))];
        if (names.some((name) => name && this.ircServers.has(ircFold(name)))) continue;
        if (!nicks.some((nick) => ircFold(nick) === ircFold(bot.handle))) nicks.push(bot.handle);
      }
      if (whoFn && nicks.length) await whoFn(nicks);
      let known = 0;
      const missing = [];
      for (const bot of this.configured) {
        const names = [bot.handle, bot.nick, this.liveNick.get(canon(bot.handle))];
        if (names.some((name) => name && this.ircServers.has(ircFold(name)))) known++;
        else missing.push(bot.handle);
      }
      const ready = this.configured.some((bot) => bot.masks?.length);
      if (ready) this.looked = true;
      this.log(`who ${this._whoRows || 0}; server noti: ${known}${missing.length ? `; mancano: ${missing.join(" ")}` : ""}`);
      if (ready) this._emit();
    } catch (error) {
      this._collectWho = null;
      this.log(error.message || "WHOIS fallito");
    }
  }

  summary() {
    if (!this.queriedAt && !this.hubError && !this.localOnly) return "non ancora controllata";
    const report = this.report();
    const here = report.bots.filter((bot) => bot.present).length;
    const count = `${here}/${report.bots.length}`;
    if (this.hubError && !this.snapshot) return `${count}, hub non raggiungibile`;
    if (this.hubError) return `${count}, ultimo controllo`;
    return count;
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
    const hubBot = this.baseConfigured.find((bot) => bot.isHub || canon(bot.handle) === canon(this.hubHandle));
    this.configured = mergeBotList(this.baseConfigured, readUserlistBots(this.confDirs, hubBot?.nick || ""));
    this.localLinks = readLocalLinks(this.configured, {
      hubHost: this.hubHost,
      hubPort: this.hubPort,
      hubHandle: this.hubHandle,
    });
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
      localLinks: this.snapshot ? new Map() : this.localLinks,
      ircServers: this.ircServers,
      looked: this.looked,
    });
    const lines = [];
    if (this.hubError) lines.push(`Non interrogo l'hub: ${this.hubError}`);
    const asked = [];
    if (this.localOnly && report.bots.some((bot) => bot.hub === "?")) {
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
    else if (previous) lines = countLine(report.bots);
    if (lines.length) this.onAlert(lines);
  }
}
