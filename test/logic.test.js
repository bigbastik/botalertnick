import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../src/config.js";
import { CollisionBatch, SplitTracker, isNickCollision, parseSplit } from "../src/detect.js";
import { formatCollisions, formatCurrentSplits, formatNetjoin, formatSplit } from "../src/format.js";
import { capContinued, capVerb, ircFold, joinLine, parseCaps, parseLine, parsePrefix, parseWhoReply, parseWhoisServer, partLine, saslPlain } from "../src/parse.js";

const baseConfig = {
  server: { host: "ircnet6.irc.it", port: 6697, tls: true, family: 6 },
  identity: { nick: "AlertNick", username: "alert", realname: "test", altNicks: ["AlertNick_"] },
  sasl: { enabled: true, required: true, mechanism: "PLAIN", username: "loginid", password: "segretissima" },
  channels: ["#laboratorio"],
  alerts: { targets: ["BigOne", "#laboratorio"] },
  watchNicks: ["BigOne"],
  trustedNicks: ["BigOne"],
};

test("la riga IRC con prefisso e trailing viene spezzata", () => {
  const msg = parseLine(":Nick!u@host QUIT :Nick collision");
  assert.equal(msg.command, "QUIT");
  assert.equal(msg.trailing, "Nick collision");
  assert.deepEqual(parsePrefix(msg.prefix), { nick: "Nick", user: "u", host: "host", server: false });
});

test("CAP LS 302 riconosce il verbo e i meccanismi SASL", () => {
  const msg = parseLine(":irc.example.net CAP * LS :sasl=PLAIN,EXTERNAL multi-prefix");
  assert.equal(capVerb(msg.params), "LS");
  assert.equal(capContinued(msg.params), false);
  assert.equal(parseCaps(msg.trailing).get("sasl"), "PLAIN,EXTERNAL");
  const more = parseLine(":irc.example.net CAP * LS * :sasl=PLAIN multi-prefix");
  assert.equal(capContinued(more.params), true);
});

test("il payload SASL PLAIN è login, login e password separati da NUL", () => {
  const raw = Buffer.from(saslPlain("login", "s3cret"), "base64").toString("utf8");
  assert.equal(raw, "login\0login\0s3cret");
});

test("il casemap RFC1459 equipara le parentesi", () => {
  assert.equal(ircFold("Nick[A]"), ircFold("nick{a}"));
});

test("riconosce i quit da netsplit e ignora i quit normali", () => {
  assert.deepEqual(parseSplit("irc.fu-berlin.de ircnet6.irc.it"), {
    left: "irc.fu-berlin.de",
    right: "ircnet6.irc.it",
  });
  assert.deepEqual(parseSplit("*.net *.split"), { left: "*.net", right: "*.split" });
  assert.equal(parseSplit("Ping timeout: 120 seconds"), null);
  assert.equal(parseSplit("vado via"), null);
  assert.equal(parseSplit("foo.bar solo"), null);
});

test("riconosce le collisioni di nick", () => {
  assert.equal(isNickCollision("Nick collision"), true);
  assert.equal(isNickCollision("Killed (irc.example.net (Nick collision))"), true);
  assert.equal(isNickCollision("Ping timeout: 240 seconds"), false);
  assert.equal(isNickCollision(""), false);
});

test("raggruppa i quit di uno stesso split e poi segnala il netjoin", () => {
  const tracker = new SplitTracker({ quietMs: 1000, joinWindowMs: 50_000 });
  assert.equal(tracker.addQuit("Alfa", "irc.a.net irc.b.net", 0), true);
  assert.equal(tracker.addQuit("Beta", "irc.b.net irc.a.net", 200), true);
  assert.equal(tracker.addQuit("Gamma", "Ping timeout: 120 seconds", 300), false);
  assert.deepEqual(tracker.poll(500), []);

  const flushed = tracker.poll(1500);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].type, "split");
  assert.deepEqual(flushed[0].nicks, ["Alfa", "Beta"]);

  tracker.addJoin("Alfa", 2000);
  tracker.addJoin("Beta", 2400);
  assert.deepEqual(tracker.poll(3000), []);
  const back = tracker.poll(3600);
  assert.equal(back.length, 1);
  assert.equal(back[0].type, "netjoin");
  assert.deepEqual(back[0].nicks.sort(), ["Alfa", "Beta"]);
  assert.equal(back[0].missing, 0);
});

test("un rientro anticipato produce comunque split e netjoin", () => {
  const tracker = new SplitTracker({ quietMs: 1000, joinWindowMs: 50_000 });
  tracker.addQuit("Alfa", "irc.a.net irc.b.net", 0);
  tracker.addJoin("Alfa", 200);
  const events = tracker.poll(1200);
  assert.deepEqual(events.map((event) => event.type), ["split", "netjoin"]);
  assert.equal(events[1].missing, 0);
});

test("gli split ancora aperti elencano chi non è rientrato", () => {
  const tracker = new SplitTracker({ quietMs: 1000, joinWindowMs: 50_000 });
  tracker.addQuit("Alfa", "irc.a.net irc.b.net", 0);
  tracker.addQuit("Beta", "irc.a.net irc.b.net", 100);
  assert.deepEqual(tracker.current()[0].nicks.sort(), ["Alfa", "Beta"]);
  tracker.poll(1500);
  tracker.addJoin("Alfa", 2000);
  assert.deepEqual(tracker.current()[0].nicks, ["Beta"]);
  assert.match(formatCurrentSplits(tracker.current())[0], /Split: irc.a.net ↔ irc.b.net — Beta/);
  tracker.addJoin("Beta", 2100);
  assert.deepEqual(tracker.current(), []);
  assert.deepEqual(formatCurrentSplits([]), ["Nessuno split."]);
});

test("chi non torna col netjoin si è scollegato e lo split si chiude", () => {
  const tracker = new SplitTracker({ quietMs: 1000, joinWindowMs: 50_000 });
  tracker.addQuit("Alfa", "*.nl *.fi", 0);
  tracker.addQuit("bigbastikfi", "*.nl *.fi", 100);
  tracker.poll(1500);
  tracker.addJoin("Alfa", 2000);
  assert.deepEqual(tracker.current()[0].nicks, ["bigbastikfi"]);
  tracker.poll(3200);
  assert.deepEqual(tracker.current(), []);
  assert.deepEqual(formatCurrentSplits([]), ["Nessuno split."]);

  const stale = new SplitTracker({ rememberMs: 50_000 });
  stale.importState({
    pending: [{
      key: "*.fi *.nl",
      left: "*.nl",
      right: "*.fi",
      names: [["alfa", "Alfa"], ["bigbastikfi", "bigbastikfi"]],
      waiting: ["bigbastikfi"],
      returned: [],
      lastJoin: 0,
      openedAt: 1,
    }],
  });
  assert.deepEqual(stale.current(), []);
  stale.poll(2000);
  assert.deepEqual(stale.exportState().pending, []);
});

test("join e part accettano un canale e una chiave senza spazi", () => {
  assert.equal(joinLine("#olga"), "JOIN #olga");
  assert.equal(joinLine("#olga", "chiave"), "JOIN #olga chiave");
  assert.equal(joinLine("#olga", "due parole"), null);
  assert.equal(joinLine("olga", "chiave"), null);
  assert.equal(partLine("#czlido"), "PART #czlido");
  assert.equal(partLine("czlido"), null);
});

test("il WHO dice nick e server", () => {
  assert.deepEqual(parseWhoReply(["splitbot", "*", "~aida", "host.example", "irc.example.net", "Aida", "H"]), {
    nick: "Aida",
    server: "irc.example.net",
    user: "~aida",
    host: "host.example",
  });
  assert.equal(parseWhoReply(["splitbot", "*", "u", "h", "noserver", "Aida"]), null);
  assert.equal(parseWhoReply(["splitbot", "#canale"]), null);
  assert.deepEqual(parseWhoisServer(["splitbot", "bob", "irc.example.net"]), {
    nick: "bob",
    server: "irc.example.net",
  });
  assert.equal(parseWhoisServer(["splitbot", "bob"]), null);
});

test("uno split resta finché qualcuno non rientra, anche dopo la finestra breve", () => {
  const tracker = new SplitTracker({ quietMs: 1000, joinWindowMs: 1000, rememberMs: 20_000 });
  tracker.addQuit("Alfa", "hub.ircnet.ee irc.datanet.ee", 0);
  tracker.poll(1000);
  assert.deepEqual(tracker.poll(5000), []);
  assert.deepEqual(tracker.current()[0].nicks, ["Alfa"]);
  const copy = new SplitTracker({ rememberMs: 20_000 });
  copy.importState(tracker.exportState());
  assert.equal(copy.current()[0].left, "hub.ircnet.ee");
  assert.deepEqual(copy.nicks(), ["Alfa"]);
});

test("senza rientri non inventa un netjoin", () => {
  const tracker = new SplitTracker({ quietMs: 1000, joinWindowMs: 5000, rememberMs: 5000 });
  tracker.addQuit("Alfa", "irc.a.net irc.b.net", 0);
  tracker.poll(1000);
  assert.deepEqual(tracker.poll(7000), []);
  assert.deepEqual(tracker.current(), []);
});

test("uno split resta visibile finché non rientrano e sopravvive al riavvio", () => {
  const tracker = new SplitTracker({ quietMs: 1000, joinWindowMs: 5000, rememberMs: 50_000 });
  tracker.addQuit("Alfa", "irc.a.net irc.b.net", 0);
  tracker.poll(1500);
  assert.equal(tracker.current()[0].nicks[0], "Alfa");
  assert.deepEqual(tracker.poll(8000), []);
  assert.equal(tracker.current()[0].nicks[0], "Alfa");
  const restored = new SplitTracker({ rememberMs: 50_000 });
  restored.importState(tracker.exportState());
  assert.deepEqual(restored.current()[0].nicks, ["Alfa"]);
  assert.match(restored.current()[0].left + restored.current()[0].right, /irc\./);
});

test("le collisioni dello stesso nick non vengono ripetute e il nick del bot esce subito", () => {
  const batch = new CollisionBatch({ windowMs: 5000, dedupeMs: 30_000 });
  assert.equal(batch.add({ nick: "Alfa", reason: "Nick collision", own: false }, 0), null);
  assert.equal(batch.add({ nick: "alfa", reason: "Nick collision", own: false }, 100), null);
  const own = batch.add({ nick: "Bot", reason: "Nick collision", own: true }, 200);
  assert.deepEqual(own.map((item) => item.nick), ["Alfa", "Bot"]);
  assert.equal(batch.add({ nick: "Bot", reason: "Nick collision", own: true }, 1000), null);
});

test("i messaggi distinguono nick osservati, split e netjoin", () => {
  const watch = new Set([ircFold("BigOne")]);
  const collision = formatCollisions([
    { nick: "BigOne", reason: "Nick collision", channels: ["#lab"], own: false, watched: true },
  ]);
  assert.match(collision[0], /^ATTENZIONE collisione nick: BigOne/);
  assert.match(formatSplit({ left: "a.example", right: "b.example", nicks: ["BigOne", "Alfa"] }, watch), /Nick osservati: BigOne/);
  assert.match(
    formatNetjoin({ left: "a.example", right: "b.example", nicks: ["Alfa"], missing: 2 }, watch),
    /1 utente rientrato, 2 ancora assenti/,
  );
});

test("rifiuta SASL PLAIN senza TLS e accetta una config completa", () => {
  const good = normalizeConfig({
    ...baseConfig,
    server: { ...baseConfig.server, localAddress: "2001:db8::6", servername: "spadhausen.irc.it" },
  });
  assert.equal(good.server.family, 6);
  assert.equal(good.server.localAddress, "2001:db8::6");
  assert.equal(good.server.servername, "spadhausen.irc.it");
  assert.equal(good.sasl.password, "segretissima");
  assert.throws(
    () => normalizeConfig({ ...baseConfig, server: { ...baseConfig.server, family: 4, localAddress: "2001:db8::6" } }),
    /localAddress/,
  );
  assert.throws(() => normalizeConfig({ ...baseConfig, server: { ...baseConfig.server, tls: false } }), /TLS/);
});
