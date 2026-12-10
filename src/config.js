import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { isHandle, loadBotsFromConfDir } from "./botnet.js";
import { isChannel, isValidNick } from "./parse.js";

const DEFAULT_TIMING = {
  splitQuietMs: 6000,
  joinWindowMs: 45 * 60 * 1000,
  collisionWindowMs: 5000,
  alertGapMs: 500,
  nickRegainMs: 90_000,
  pingTimeoutMs: 300_000,
  connectTimeoutMs: 20_000,
  registrationTimeoutMs: 40_000,
  isonIntervalMs: 60_000,
};

function fail(message) {
  const error = new Error(message);
  error.config = true;
  throw error;
}

function asObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(`${label} deve essere un oggetto`);
  }
  return value;
}

function asBool(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail("atteso un valore true/false");
  return value;
}

function asPort(value) {
  const port = Number(value ?? 6697);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`porta non valida: ${value}`);
  return port;
}

function asFamily(value) {
  const family = Number(value ?? 6);
  if (![0, 4, 6].includes(family)) fail('server.family deve essere 6 (IPv6), 4 (IPv4) oppure 0 (entrambi)');
  return family;
}

function cleanNick(nick, label) {
  const value = String(nick ?? "").trim();
  if (!isValidNick(value)) fail(`${label} non è un nick IRC valido: ${value || "(vuoto)"}`);
  return value;
}

function cleanChannel(entry, index) {
  if (typeof entry === "string") {
    const name = entry.trim();
    if (!isChannel(name)) fail(`channels[${index}] non è un canale: ${entry}`);
    return { name, key: "" };
  }
  const obj = asObject(entry, `channels[${index}]`);
  const name = String(obj.name ?? "").trim();
  if (!isChannel(name)) fail(`channels[${index}].name non è un canale`);
  const key = obj.key === undefined ? "" : String(obj.key);
  if (key && /\s/.test(key)) fail(`channels[${index}].key non può contenere spazi`);
  return { name, key };
}

function secret(value, envName) {
  if (process.env[envName]) return process.env[envName];
  if (value === undefined || value === null) return "";
  return String(value);
}

export function parseArgv(argv) {
  const out = { probe: false, check: false, debug: false, config: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--probe") out.probe = true;
    else if (arg === "--check") out.check = true;
    else if (arg === "--debug") out.debug = true;
    else if (arg === "--config" || arg === "--host" || arg === "--port" || arg === "--family") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) fail(`manca il valore di ${arg}`);
      out[arg.slice(2)] = next;
      i += 1;
    } else {
      fail(`argomento sconosciuto: ${arg}`);
    }
  }
  return out;
}

export function normalizeConfig(raw) {
  const src = asObject(raw, "config");
  const server = asObject(src.server, "server");
  const identity = asObject(src.identity, "identity");
  const sasl = asObject(src.sasl ?? {}, "sasl");
  const alerts = asObject(src.alerts ?? {}, "alerts");
  const reconnect = asObject(src.reconnect ?? {}, "reconnect");

  const host = String(process.env.BOT_SERVER || server.host || "").trim();
  if (!host) fail("server.host è obbligatorio");

  const tls = asBool(server.tls, true);
  const family = process.env.BOT_FAMILY ? asFamily(process.env.BOT_FAMILY) : asFamily(server.family);
  const fallbacks = Array.isArray(server.fallbacks) ? server.fallbacks.map((item) => String(item).trim()).filter(Boolean) : [];
  const localAddress = String(server.localAddress || process.env.BOT_LOCAL_ADDRESS || "").trim();
  if (localAddress && !net.isIP(localAddress)) fail(`server.localAddress non è un IP: ${localAddress}`);
  if (localAddress && family && family !== net.isIP(localAddress)) {
    fail(`server.localAddress è IPv${net.isIP(localAddress)}, ma server.family chiede IPv${family}`);
  }

  const nick = cleanNick(process.env.BOT_NICK || identity.nick, "identity.nick");
  const username = String(identity.username || "alertnick").trim().replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 10) || "alertnick";
  const realname = String(identity.realname || "avvisi collisione nick e netsplit").slice(0, 80);
  const altNicks = (Array.isArray(identity.altNicks) ? identity.altNicks : []).map((item, index) =>
    cleanNick(item, `identity.altNicks[${index}]`),
  );

  const saslEnabled = asBool(sasl.enabled, true);
  const saslRequired = asBool(sasl.required, saslEnabled);
  const mechanism = String(sasl.mechanism || "PLAIN").toUpperCase();
  if (saslEnabled && mechanism !== "PLAIN") {
    fail("sasl.mechanism: questo bot supporta PLAIN su TLS. IRCnet lo documenta come meccanismo da creare sul sito delle credenziali.");
  }
  const saslUsername = secret(sasl.username, "BOT_SASL_USERNAME").trim();
  const saslPassword = secret(sasl.password, "BOT_SASL_PASSWORD");
  if (saslEnabled) {
    if (!tls) fail("SASL PLAIN richiede TLS, altrimenti la password viaggia in chiaro. Imposta server.tls a true.");
    if (!saslUsername) fail("manca il Login ID SASL. Mettilo in sasl.username oppure in BOT_SASL_USERNAME.");
    if (/[\s\u0000:]/.test(saslUsername)) fail("sasl.username contiene caratteri non ammessi");
    if (!saslPassword) fail("manca la password della credenziale SASL. Mettila in sasl.password oppure in BOT_SASL_PASSWORD.");
    if (saslPassword.includes("\u0000")) fail("la password SASL non può contenere il carattere NUL");
  }

  const channelSource = process.env.BOT_CHANNELS
    ? process.env.BOT_CHANNELS.split(",").map((item) => item.trim()).filter(Boolean)
    : src.channels;
  if (!Array.isArray(channelSource) || channelSource.length === 0) {
    fail("indica almeno un canale in channels: il bot vede split e collisioni solo degli utenti che condivide un canale");
  }
  const channels = channelSource.map(cleanChannel);

  const targetSource = process.env.BOT_ALERTS
    ? process.env.BOT_ALERTS.split(",").map((item) => item.trim()).filter(Boolean)
    : alerts.targets;
  const targets = Array.isArray(targetSource) ? targetSource.map((item) => String(item).trim()) : [];
  for (const target of targets) {
    if (!isChannel(target) && !isValidNick(target)) fail(`alerts.targets contiene una destinazione non valida: ${target}`);
  }

  const watchSource = process.env.BOT_WATCH
    ? process.env.BOT_WATCH.split(",").map((item) => item.trim()).filter(Boolean)
    : src.watchNicks;
  const watchNicks = (Array.isArray(watchSource) ? watchSource : []).map((item, index) =>
    cleanNick(item, `watchNicks[${index}]`),
  );
  const trustedNicks = (Array.isArray(src.trustedNicks) ? src.trustedNicks : []).map((item, index) =>
    cleanNick(item, `trustedNicks[${index}]`),
  );
  const botnet = normalizeBotnet(src.botnet);

  return {
    server: {
      host,
      port: process.env.BOT_PORT ? asPort(process.env.BOT_PORT) : asPort(server.port),
      tls,
      family,
      rejectUnauthorized: asBool(server.rejectUnauthorized, true),
      fallbacks,
      servername: String(server.servername || "").trim(),
      localAddress,
    },
    identity: { nick, username, realname, altNicks },
    sasl: {
      enabled: saslEnabled,
      required: saslRequired,
      mechanism,
      username: saslUsername,
      password: saslPassword,
    },
    channels,
    alerts: { targets },
    watchNicks,
    reportAllCollisions: asBool(src.reportAllCollisions, true),
    collisions: asBool(src.collisions, true),
    splits: asBool(src.splits, true),
    trustedNicks,
    reconnect: {
      enabled: asBool(reconnect.enabled, true),
      initialDelayMs: Number(reconnect.initialDelayMs ?? 5000),
      maxDelayMs: Number(reconnect.maxDelayMs ?? 120000),
    },
    timing: { ...DEFAULT_TIMING, ...(src.timing && typeof src.timing === "object" ? src.timing : {}) },
    logFile: src.logFile ? String(src.logFile) : "",
    botnet,
  };
}

function confDirList(value) {
  if (value == null || value === "") return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => String(item).trim()).filter(Boolean);
}

function partyField(value, envName, label) {
  const raw = process.env[envName] != null && process.env[envName] !== "" ? process.env[envName] : value == null ? "" : String(value);
  if (/[\r\n\u0000]/.test(raw)) fail(`${label} non può contenere a capo`);
  return raw;
}

function normalizeBotnet(raw) {
  const src = raw == null ? {} : asObject(raw, "botnet");
  const enabled = asBool(src.enabled, false);
  const hubSrc = src.hub == null ? {} : asObject(src.hub, "botnet.hub");
  const pollMs = Number(src.pollMs ?? 300_000);
  if (!Number.isInteger(pollMs) || pollMs < 15_000 || pollMs > 86_400_000) {
    fail("botnet.pollMs deve essere fra 15000 e 86400000 millisecondi");
  }
  const confDir = confDirList(src.confDir);
  const explicit = Array.isArray(src.bots) ? src.bots : [];
  const bots = [];
  const seen = new Set();
  const addBot = (handle, nick, label, override = false, meta = {}) => {
    if (!isHandle(handle)) fail(`${label} non è un handle valido: ${handle || "(vuoto)"}`);
    const clean = cleanNick(nick, label);
    const key = handle.toLowerCase();
    const entry = {
      handle,
      nick: clean,
      listen: Number(meta.listen) || 0,
      hubHost: meta.hubHost ? String(meta.hubHost) : "",
      hubPort: Number(meta.hubPort) || 0,
      isHub: Boolean(meta.isHub),
    };
    if (seen.has(key)) {
      if (!override) return;
      const index = bots.findIndex((bot) => bot.handle.toLowerCase() === key);
      if (index !== -1) {
        const previous = bots[index];
        bots[index] = {
          ...entry,
          listen: entry.listen || previous.listen,
          hubHost: entry.hubHost || previous.hubHost,
          hubPort: entry.hubPort || previous.hubPort,
          isHub: entry.isHub || previous.isHub,
        };
      }
      return;
    }
    seen.add(key);
    bots.push(entry);
  };
  if (enabled) {
    for (const dir of confDir) {
      const abs = path.resolve(dir);
      let found;
      try {
        found = loadBotsFromConfDir(abs);
      } catch (error) {
        fail(`non leggo i bot in ${abs}: ${error.message}`);
      }
      found.forEach((bot, index) => addBot(bot.handle, bot.nick, `${abs} bot ${index + 1}`, false, bot));
    }
  }
  explicit.forEach((bot, index) => {
    const obj = asObject(bot, `botnet.bots[${index}]`);
    addBot(String(obj.handle || "").trim(), obj.nick, `botnet.bots[${index}]`, true, obj);
  });

  const hub = {
    host: String(process.env.BOT_HUB_HOST || hubSrc.host || "127.0.0.1").trim(),
    port: process.env.BOT_HUB_PORT ? asPort(process.env.BOT_HUB_PORT) : asPort(hubSrc.port ?? 50000),
    botHandle: String(process.env.BOT_HUB_BOT || hubSrc.botHandle || "").trim(),
    ownerpass: partyField(hubSrc.ownerpass, "BOT_HUB_OWNERPASS", "botnet.hub.ownerpass"),
    handle: partyField(hubSrc.handle, "BOT_HUB_HANDLE", "botnet.hub.handle"),
    password: partyField(hubSrc.password, "BOT_HUB_PASSWORD", "botnet.hub.password"),
  };
  if (hub.botHandle && !isHandle(hub.botHandle)) fail(`botnet.hub.botHandle non è un handle valido: ${hub.botHandle}`);
  if (hub.handle && !isHandle(hub.handle)) fail(`botnet.hub.handle non è un handle valido: ${hub.handle}`);
  if (enabled && !hub.host) fail("botnet.hub.host è obbligatorio");
  const hasPartyline = Boolean(hub.ownerpass && hub.handle && hub.password);
  if (enabled && !bots.length && !hasPartyline && !confDir.length) {
    fail("botnet abilitata: indica botnet.confDir, botnet.bots oppure le credenziali della partyline");
  }
  const watchChannels = [];
  const rawChannels = Array.isArray(src.watchChannels) ? src.watchChannels : [];
  rawChannels.forEach((item, index) => {
    const name = String(item || "").trim();
    if (!name) return;
    if (!isChannel(name)) fail(`botnet.watchChannels[${index}] non è un canale: ${name}`);
    if (!watchChannels.some((channel) => channel.toLowerCase() === name.toLowerCase())) watchChannels.push(name);
  });
  return { enabled, confDir, pollMs, hub, bots, watchChannels };
}

export function loadConfigFile(path) {
  let text;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      fail(`non trovo ${path}. Copia config.example.json in config.json e inserisci nick, canale e credenziali SASL.`);
    }
    fail(`non riesco a leggere ${path}: ${error.message}`);
  }
  try {
    return normalizeConfig(JSON.parse(text));
  } catch (error) {
    if (error.config) throw error;
    fail(`JSON non valido in ${path}: ${error.message}`);
  }
}

export function describeConfig(config) {
  const password = config.sasl.enabled ? `password impostata (${config.sasl.password.length} caratteri)` : "disattivato";
  return [
    `server: ${config.server.host}:${config.server.port} TLS=${config.server.tls} IP=${config.server.family === 0 ? "auto" : `IPv${config.server.family}`}${config.server.servername ? ` SNI=${config.server.servername}` : ""}`,
    `sorgente: ${config.server.localAddress || "automatica"}`,
    `fallback: ${config.server.fallbacks.join(", ") || "nessuno"}`,
    `nick: ${config.identity.nick}`,
    `sasl: ${config.sasl.enabled ? config.sasl.mechanism : "no"} utente=${config.sasl.username || "-"} ${password}`,
    `canali: ${config.channels.map((channel) => channel.name).join(", ")}`,
    `avvisi a: ${config.alerts.targets.join(", ") || "solo log"}`,
    `nick osservati: ${config.watchNicks.join(", ") || "nessuno"}`,
    `comandi accettati da: ${config.trustedNicks.join(", ") || "nessuno"}`,
    describeBotnet(config),
  ].join("\n");
}

function describeBotnet(config) {
  const botnet = config.botnet;
  if (!botnet?.enabled) return "botnet: disattivata";
  const party = botnet.hub.ownerpass && botnet.hub.handle && botnet.hub.password
    ? `partyline=${botnet.hub.handle} ownerpass impostata (${botnet.hub.ownerpass.length} caratteri)`
    : "partyline non configurata";
  const dirs = Array.isArray(botnet.confDir) ? botnet.confDir.join(", ") : botnet.confDir || "";
  const listed = botnet.bots.map((bot) => `${bot.handle}/${bot.nick}`).join(", ") || "scoperti dall'hub";
  return `botnet: ${botnet.hub.host}:${botnet.hub.port} hub=${botnet.hub.botHandle || "?"} ${party}; conf: ${dirs || "nessuna"}; bot: ${listed}`;
}
