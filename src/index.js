#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createBotnetWatch } from "./botnet.js";
import { describeConfig, loadConfigFile, parseArgv } from "./config.js";
import { CollisionBatch, SplitTracker, isNickCollision, parseSplit } from "./detect.js";
import { formatCurrentSplits } from "./format.js";
import { AlertHub } from "./hub.js";
import { IrcClient, probeTls } from "./irc.js";
import { ircFold, isChannel, joinLine, partLine } from "./parse.js";
import { HubPartyline } from "./partyline.js";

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
  notice: (target, text) => client.notice(target, text),
  targets: config.alerts.targets,
  watchNicks: config.watchNicks,
  reportAll: config.reportAllCollisions,
  log: (text) => logger(`avviso ${text}`),
});
const partyline =
  config.botnet.enabled && config.botnet.hub.ownerpass && config.botnet.hub.handle && config.botnet.hub.password
    ? new HubPartyline(config.botnet.hub)
    : null;
const queryHub = partyline ? () => partyline.query() : null;
if (queryHub) queryHub.close = () => partyline.close();
const bots = createBotnetWatch(config, {
  query: queryHub,
  onAlert: (lines) => {
    for (const line of lines) hub.notice(line);
  },
  onNicks: (nicks) => enqueueIson(nicks),
  log: (text) => logger(`botnet ${text}`),
});
const splits = new SplitTracker({
  quietMs: config.timing.splitQuietMs,
  joinWindowMs: config.timing.joinWindowMs,
});
const splitStateFile = path.join(path.dirname(path.resolve(args.config || "config.json")), "splits.json");
let splitSaved = "";
loadSplits();
const collisions = new CollisionBatch({ windowMs: config.timing.collisionWindowMs });
const trusted = new Set(config.trustedNicks.map(ircFold));
const commandWindow = new Map();

client.on("ready", ({ nick }) => {
  hub.backOnline(nick);
  bots.start();
  for (const channel of config.botnet.watchChannels || []) client.join(channel);
});

client.on("quit", (event) => noteDeparture(event.nick, event.reason, event.channels, false));
client.on("kill", (event) => noteDeparture(event.nick, event.reason, event.channels, true));
client.on("collision", (event) => pushCollision(event));

client.on("join", ({ nick }) => {
  bots.noteJoin(nick);
  if (bots.tracks(nick)) bots.poke();
  if (!config.splits) return;
  splits.addJoin(nick, Date.now());
  saveSplits();
  hub.flushNick(nick);
});

client.on("nosuchnick", (nick) => hub.onNoSuchNick(nick));
client.on("ison", (online) => {
  const asked = isonFlight?.asked || [];
  isonFlight = null;
  const up = new Set(online.map(ircFold));
  for (const nick of hub.queuedNicks()) {
    if (up.has(ircFold(nick))) hub.flushNick(nick);
  }
  bots.noteIson(asked, online);
  if (config.splits) {
    for (const nick of online) splits.addJoin(nick, Date.now());
    saveSplits();
  }
  seeServers().catch((error) => logger(`botnet ${error.message}`));
  pumpIson();
});

client.on("who", ({ nick, server, user, host }) => {
  bots.noteWhoLine?.({ nick, server, user, host });
  bots.noteWho(nick, server);
  if (config.splits && nick) {
    splits.addJoin(nick, Date.now());
    saveSplits();
  }
});

client.on("nick", ({ oldNick, newNick }) => {
  const tracked = bots.tracks(oldNick);
  bots.noteRename(oldNick, newNick);
  if (tracked) bots.poke();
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
  } else if (command === "!bot" || command === "!botnet") {
    bots
      .refresh()
      .then(async () => {
        if (!bots.enabled) {
          client.notice(replyTo, "Controllo botnet disattivato.");
          return;
        }
        if (bots.serversToQuery().length || (config.botnet.watchChannels || []).length) client.notice(replyTo, "Guardo i server…");
        await seeServers();
        const report = bots.report();
        const lines = report.fullLines.length ? report.fullLines : ["Nessun dato botnet."];
        for (const line of lines) {
          client.notice(replyTo, line);
          if (!isChannel(replyTo)) hub.remember(replyTo, line);
        }
      })
      .catch((error) => client.notice(replyTo, `Controllo botnet non riuscito: ${error.message}`));
  } else if (command === "!join") {
    const channel = rest[0] || "";
    const key = rest[1] || "";
    if (!joinLine(channel, key) || rest.length > 2) {
      client.say(replyTo, "Uso: !join #canale [chiave]");
      return;
    }
    client.join(channel, key).then((ok) => {
      client.say(replyTo, ok ? `Sono in ${channel}.` : `Non entro in ${channel}.`);
    });
  } else if (command === "!part") {
    const channel = rest[0] || (isChannel(target) ? target : "");
    if (!partLine(channel) || rest.length > 1) {
      client.say(replyTo, "Uso: !part #canale");
      return;
    }
    client.part(channel).then((ok) => {
      const where = ircFold(replyTo) === ircFold(channel) ? from : replyTo;
      client.say(where, ok ? `Esco da ${channel}.` : `Non sono in ${channel}.`);
    });
  } else if (command === "!split") {
    const lines = formatCurrentSplits(splits.current());
    for (const line of lines) {
      client.notice(replyTo, line);
      if (!isChannel(replyTo)) hub.remember(replyTo, line);
    }
  } else if (command === "!aiuto" || command === "!help") {
    client.say(replyTo, "Comandi: !stato  !prova  !segui Nick  !nonseguire Nick  !bot  !split  !join #canale [chiave]  !part #canale");
  }
});

let lastIson = 0;
let isonFlight = null;
let isonQueue = [];
const poller = setInterval(() => {
  const now = Date.now();
  if (config.splits) {
    const events = splits.poll(now);
    const returned = new Set();
    for (const event of events) {
      if (event.type === "netjoin") {
        for (const nick of event.nicks) returned.add(ircFold(nick));
      }
    }
    for (const event of events) {
      hub.network(event);
      if (event.type !== "split") continue;
      const still = event.nicks.filter((nick) => !returned.has(ircFold(nick)));
      if (!still.length) continue;
      bots.noteSplit({ ...event, nicks: still });
      if (still.some((nick) => bots.tracks(nick))) bots.poke();
    }
    saveSplits();
  }
  if (config.collisions) hub.collisions(collisions.poll(now));
  if (isonFlight && now - isonFlight.at > 30_000) {
    isonFlight = null;
    pumpIson();
  }
  if (client.welcomed && now - lastIson >= config.timing.isonIntervalMs) {
    const pending = [...hub.queuedNicks(), ...bots.knownNicks(), ...splits.nicks()];
    if (pending.length) {
      lastIson = now;
      enqueueIson(pending);
    }
  }
}, 1000);

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  logger("Arresto in corso");
  clearInterval(poller);
  bots.stop();
  partyline?.close();
  client.stop("spengo");
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await client.start();
clearInterval(poller);
process.exit(client.fatal ? 1 : 0);

function seeServers() {
  return bots.lookupServers(
    (nicks) => client.who(nicks),
    async (channels) => {
      for (const channel of channels || []) await client.join(channel);
      await client.whoChannels([...client.channels, ...(channels || [])]);
    },
  );
}

function loadSplits() {
  try {
    splits.importState(JSON.parse(fs.readFileSync(splitStateFile, "utf8")));
    splitSaved = JSON.stringify(splits.exportState());
    const open = splits.current();
    if (open.length) logger(`split ricordati: ${open.map((item) => `${item.left} ↔ ${item.right}`).join("; ")}`);
  } catch {
    // nessuno split salvato
  }
}

function saveSplits() {
  if (!config.splits) return;
  let text = "";
  try {
    text = JSON.stringify(splits.exportState());
    if (text === splitSaved) return;
    fs.writeFileSync(splitStateFile, text);
    splitSaved = text;
  } catch (error) {
    logger(`non salvo gli split: ${error.message}`);
  }
}

function noteDeparture(nick, reason, channels, killed) {
  const now = Date.now();
  if (config.splits && parseSplit(reason)) {
    splits.addQuit(nick, reason, now);
    saveSplits();
    return;
  }
  if (bots.tracks(nick)) {
    bots.noteGone(nick, now);
    bots.poke();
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
  return `In linea come ${client.nick} su ${client.serverHost} [${client.remoteAddress}] via ${ip}, SASL ${client.saslOk ? "ok" : "no"}, uptime ${up}. Canali: ${channels}. Ultima collisione: ${hub.lastCollision}. Ultimo split: ${hub.lastSplit}. Botnet: ${bots.summary()}.`;
}

function enqueueIson(nicks) {
  for (const nick of nicks) {
    if (!nick) continue;
    const fold = ircFold(nick);
    if (isonQueue.some((item) => ircFold(item) === fold)) continue;
    if (isonFlight?.asked.some((item) => ircFold(item) === fold)) continue;
    isonQueue.push(nick);
  }
  pumpIson();
}

function pumpIson() {
  if (isonFlight || !client.welcomed || !isonQueue.length) return;
  const asked = isonQueue.splice(0, 20);
  isonFlight = { asked, at: Date.now() };
  client.ison(asked);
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
