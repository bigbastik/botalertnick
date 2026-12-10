export function parseLine(line) {
  let rest = line;
  if (rest.startsWith("@")) {
    const space = rest.indexOf(" ");
    rest = space === -1 ? "" : rest.slice(space + 1);
  }

  let prefix = null;
  if (rest.startsWith(":")) {
    const space = rest.indexOf(" ");
    prefix = space === -1 ? rest.slice(1) : rest.slice(1, space);
    rest = space === -1 ? "" : rest.slice(space + 1);
  }

  let trailing = null;
  const colon = rest.indexOf(" :");
  if (colon !== -1) {
    trailing = rest.slice(colon + 2);
    rest = rest.slice(0, colon);
  }

  const params = rest.split(/ +/).filter(Boolean);
  const command = params.shift() || "";
  return { prefix, command, params, trailing };
}

export function parsePrefix(prefix) {
  if (!prefix) return { nick: null, user: null, host: null, server: false };
  if (!prefix.includes("!")) {
    return { nick: null, user: null, host: prefix, server: true };
  }
  const match = prefix.match(/^([^!]+)!([^@]*)@(.+)$/);
  if (!match) return { nick: prefix, user: null, host: null, server: false };
  return { nick: match[1], user: match[2], host: match[3], server: false };
}

export function ircFold(name) {
  return String(name)
    .toLowerCase()
    .replaceAll("[", "{")
    .replaceAll("]", "}")
    .replaceAll("\\", "|");
}

export function isChannel(target) {
  return typeof target === "string" && /^[#&][^\s,]+$/.test(target);
}

export function joinLine(channel, key = "") {
  if (!isChannel(channel)) return null;
  const secret = String(key ?? "");
  if (!secret) return `JOIN ${channel}`;
  if (/[\s\x00-\x1f,]/.test(secret) || secret.length > 50) return null;
  return `JOIN ${channel} ${secret}`;
}

export function partLine(channel) {
  if (!isChannel(channel)) return null;
  return `PART ${channel}`;
}

export function isValidNick(nick) {
  return /^[A-Za-z_\[\]\\^{}|`][A-Za-z0-9_\[\]\\^{}|`-]{0,29}$/.test(nick);
}

const IRC_SERVER = /^[A-Za-z0-9*.:-]{3,80}$/;

export function parseWhoReply(params) {
  if (!Array.isArray(params) || params.length < 6) return null;
  const server = params[4];
  const nick = params[5];
  if (!isValidNick(nick) || !server || !IRC_SERVER.test(server) || !server.includes(".")) return null;
  return { nick, server, user: params[2] || "", host: params[3] || "" };
}

export function parseWhoisServer(params) {
  if (!Array.isArray(params) || params.length < 3) return null;
  const nick = params[1];
  const server = params[2];
  if (!isValidNick(nick) || !server || !IRC_SERVER.test(server) || !server.includes(".")) return null;
  return { nick, server };
}

export function safeTarget(target) {
  if (isChannel(target) || isValidNick(target)) return target;
  return null;
}

export function saslPlain(username, password) {
  return Buffer.from(`${username}\0${username}\0${password}`, "utf8").toString("base64");
}

export function clip(value, max) {
  const text = String(value ?? "").replace(/[\r\n\u0000]/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

const CAP_VERBS = new Set(["LS", "LIST", "ACK", "NAK", "NEW", "DEL", "END"]);

export function capVerb(params) {
  for (const param of params) {
    const upper = param.toUpperCase();
    if (CAP_VERBS.has(upper)) return upper;
  }
  return null;
}

export function capContinued(params) {
  const verb = capVerb(params);
  if (!verb) return false;
  const index = params.findIndex((param) => param.toUpperCase() === verb);
  return params.slice(index + 1).includes("*");
}

export function parseCaps(trailing) {
  const caps = new Map();
  if (!trailing) return caps;
  for (const token of trailing.split(/ +/).filter(Boolean)) {
    const eq = token.indexOf("=");
    if (eq === -1) caps.set(token.toLowerCase(), true);
    else caps.set(token.slice(0, eq).toLowerCase(), token.slice(eq + 1));
  }
  return caps;
}
