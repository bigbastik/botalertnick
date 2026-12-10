#!/usr/bin/env node
import fs from "node:fs";
import { describeConfig, loadConfigFile, parseArgv } from "./config.js";
import { CollisionBatch, SplitTracker, isNickCollision, parseSplit } from "./detect.js";
import { AlertHub } from "./hub.js";
import { IrcClient, probeTls } from "./irc.js";
import { ircFold, isChannel } from "./parse.js";

const args = parseArgv(process.argv.slice(2));

if (args.probe) {
  const host = args.host || "spadhausen.irc.it";
  const port = Number(args.port || 6697);
  const family = args.family === undefined ? 6 : Number(args.family);
  try {
    const result = await probeTls({ host, port, family });
    console.log(
      `TLS ok: ${result.host} [${result.address}]:${result.port} ${result.protocol} ${result.cipher} IPv${result.family} CN=${result.subject || "-"}`,
    );
    process.exit(0);
  } catch (error) {
    console.error(`Probe fallita: ${error.message}`);
    process.exit(1);
  }
}

let config;
try {
  config = loadConfigFile(args.config || "config.json");
  config.debug = args.debug;
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const logger = createLogger(config.logFile);
logger(describeConfig(config).split("\n").map((line) => `config ${line}`).join("\n"));
if (!config.alerts.targets.length) {
  logger("Nessuna destinazione in alerts.targets: gli avvisi restano solo nel log.");
}
if (config.identity.nick === "CambiaQuestoNick") {
  logger("Il nick è ancora quello di esempio. Cambialo in config.json prima di lasciarlo acceso.");
}

if (args.check) {
  logger("Configurazione valida.");
  process.exit(0);
}

const client = new IrcClient(config, logger);
const hub = new AlertHub({
  say: (target, text) => client.say(target, text),
  targets: config.alerts.targets,
  watchNicks: config.watchNicks,
  reportAll: config.reportAllCollisions,
  log: (text) => logger(`avviso ${text}`),
});
const splits = new SplitTracker({
  quietMs: config.timing.splitQuietMs,
  joinWindowMs: config.timing.joinWindowMs,
});
const collisions = new CollisionBatch({ windowMs: config.timing.collisionWindowMs });
const trusted = new Set(config.trustedNicks.map(ircFold));
const commandWindow = new Map();

client.on("ready", ({ nick }) => {
  hub.backOnline(nick);
});

client.on("quit", (event) => noteDeparture(event.nick, event.reason, event.channels, false));
client.on("kill", (event) => noteDeparture(event.nick, event.reason, event.channels, true));
client.on("collision", (event) => pushCollision(event));

client.on("join", ({ nick }) => {
  if (!config.splits) return;
  splits.addJoin(nick, Date.now());
  hub.flushNick(nick);
});

client.on("nosuchnick", (nick) => hub.onNoSuchNick(nick));
client.on("ison", (online) => {
  const up = new Set(online.map(ircFold));
  for (const nick of hub.queuedNicks()) {
    if (up.has(ircFold(nick))) hub.flushNick(nick);
  }
});

client.on("nick", ({ oldNick, newNick }) => {
  if (!hub.isWatched(oldNick)) return;
  hub.watch.delete(ircFold(oldNick));
  hub.watch.add(ircFold(newNick));
  logger(`${oldNick} ora si chiama ${newNick}: continuo a osservarlo`);
});

client.on("privmsg", ({ from, target, text }) => {
  if (!text.startsWith("!")) return;
  if (!trusted.has(ircFold(from))) return;
  if (!allowCommand(from)) return;
  const replyTo = isChannel(target) ? target : from;
  const [cmd, ...rest] = text.trim().split(/ +/);
  const command = cmd.toLowerCase();
  if (command === "!stato" || command === "!status") {
    client.say(replyTo, statusLine());
  } else if (command === "!prova" || command === "!test") {
    hub.test();
  } else if (command === "!segui") {
    if (!rest[0]) {
      client.say(replyTo, "Uso: !segui Nick");
      return;
    }
    hub.watch.add(ircFold(rest[0]));
    client.say(replyTo, `Osservo ${rest[0]} fino al riavvio del bot.`);
  } else if (command === "!nonseguire") {
    if (!rest[0]) return;
    hub.watch.delete(ircFold(rest[0]));
    client.say(replyTo, `Non osservo più ${rest[0]}.`);
  } else if (command === "!aiuto" || command === "!help") {
    client.say(replyTo, "Comandi: !stato  !prova  !segui Nick  !nonseguire Nick");
  }
});

let lastIson = 0;
const poller = setInterval(() => {
  const now = Date.now();
  if (config.splits) {
    for (const event of splits.poll(now)) hub.network(event);
  }
  if (config.collisions) hub.collisions(collisions.poll(now));
  if (client.welcomed && now - lastIson >= config.timing.isonIntervalMs) {
    const pending = hub.queuedNicks();
    if (pending.length) {
      lastIson = now;
      client.ison(pending);
    }
  }
}, 1000);

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  logger("Arresto in corso");
  clearInterval(poller);
  client.stop("spengo");
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await client.start();
clearInterval(poller);
process.exit(client.fatal ? 1 : 0);

function noteDeparture(nick, reason, channels, killed) {
  const now = Date.now();
  if (config.splits && parseSplit(reason)) {
    splits.addQuit(nick, reason, now);
    return;
  }
  const own = ircFold(nick) === ircFold(client.nick) || ircFold(nick) === ircFold(config.identity.nick);
  if (config.collisions && (isNickCollision(reason) || (killed && own && /collision/i.test(reason)))) {
    pushCollision({ nick, reason: reason || "nick collision", channels, own });
  } else if (killed && own) {
    logger(`Il nick del bot è stato killato: ${reason}`);
  }
}

function pushCollision(event) {
  const immediate = collisions.add(
    {
      nick: event.nick,
      reason: event.reason,
      channels: event.channels || [],
      own: Boolean(event.own),
    },
    Date.now(),
  );
  if (immediate) hub.collisions(immediate);
}

function statusLine() {
  const up = client.welcomedAt ? formatDuration(Date.now() - client.welcomedAt) : "non in linea";
  const ip = client.remoteFamily === 6 ? "IPv6" : client.remoteFamily === 4 ? "IPv4" : "IP";
  const channels = [...client.channels].join(", ") || "nessuno";
  return `In linea come ${client.nick} su ${client.serverHost} [${client.remoteAddress}] via ${ip}, SASL ${client.saslOk ? "ok" : "no"}, uptime ${up}. Canali: ${channels}. Ultima collisione: ${hub.lastCollision}. Ultimo split: ${hub.lastSplit}.`;
}

function allowCommand(nick) {
  const now = Date.now();
  const key = ircFold(nick);
  const stamps = (commandWindow.get(key) || []).filter((ts) => now - ts < 10_000);
  if (stamps.length >= 5) return false;
  stamps.push(now);
  commandWindow.set(key, stamps);
  return true;
}

function formatDuration(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}g ${hours % 24}h`;
}

function createLogger(logFile) {
  const stream = logFile ? fs.createWriteStream(logFile, { flags: "a" }) : null;
  return (message) => {
    const line = `${new Date().toISOString()} ${message}`;
    console.log(line);
    stream?.write(`${line}\n`);
  };
}
