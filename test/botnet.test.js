import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { botsFromConfText, buildRoster, createBotnetWatch, loadBotsFromConfDir, localLinkMap, matchBotByWho, parseProcNet, parseSnapshotLine, parseUserlistDump, settleWho } from "../src/botnet.js";
import { describeConfig, normalizeConfig } from "../src/config.js";
import { ircFold } from "../src/parse.js";

const baseConfig = {
  server: { host: "ircnet6.irc.it", port: 6697, tls: true, family: 6 },
  identity: { nick: "AlertNick", username: "alert", realname: "test", altNicks: ["AlertNick_"] },
  sasl: { enabled: true, required: true, mechanism: "PLAIN", username: "loginid", password: "segretissima" },
  channels: ["#laboratorio"],
  alerts: { targets: ["BigOne", "#laboratorio"] },
  watchNicks: ["BigOne"],
  trustedNicks: ["BigOne"],
};

test("legge le risposte della partyline anche con il grassetto", () => {
  const bold = "\x02";
  const down = parseSnapshotLine(`Bots off-line(${bold}2${bold})${bold}:${bold} aida${bold},${bold} lava`);
  assert.deepEqual(down, { type: "down", handles: ["aida", "lava"] });
  assert.deepEqual(parseSnapshotLine("All bots are up"), { type: "down", handles: [] });
  assert.deepEqual(parseSnapshotLine("Bots(2): vibratore aida "), {
    type: "bots",
    handles: ["vibratore", "aida"],
  });
  assert.deepEqual(parseSnapshotLine("[d] all bots are on irc"), { type: "detached", handles: [] });
  assert.deepEqual(parseSnapshotLine("[d] aida lava"), { type: "detached", handles: ["aida", "lava"] });
  assert.equal(parseSnapshotLine("[12:01] #owner# bots"), null);
  assert.deepEqual(parseSnapshotLine("[i] not on irc"), {
    type: "irc",
    onIrc: false,
    server: "",
    nick: "",
    invalid: false,
  });
  assert.deepEqual(parseSnapshotLine("[i] connected to spadhausen.irc.it as Aida!aida@host"), {
    type: "irc",
    onIrc: true,
    server: "spadhausen.irc.it",
    nick: "Aida",
    invalid: false,
  });
});

test("da un conf psotnic tiene nick, handle e dove sta l'hub, non la password", () => {
  const found = botsFromConfText(`
nick            Aida
nickappend      Aida_
handle          aida
hub             203.0.113.10 50000 non-copiare-questa-password
`);
  assert.deepEqual(found, {
    handle: "aida",
    nick: "Aida",
    listen: 0,
    hubHost: "203.0.113.10",
    hubPort: 50000,
    isHub: false,
  });
  assert.equal(JSON.stringify(found).includes("non-copiare"), false);
  const hub = botsFromConfText("nick ViBRaToRe\nhandle vibratore\nlisten 50000\nownerpass 0123456789abcdef0123456789abcdef\n");
  assert.equal(hub.isHub, true);
  assert.equal(hub.listen, 50000);
  assert.equal(JSON.stringify(hub).includes("0123456789abcdef"), false);
});

test("la directory dei conf ignora i file binari e i doppioni", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "botnet-conf-"));
  fs.writeFileSync(path.join(dir, "conf.aida"), "nick Aida\nhandle aida\nhub 203.0.113.10 1 segreto\n");
  fs.writeFileSync(path.join(dir, "conf.aida.dec"), "nick Aida\nhandle aida\n");
  fs.writeFileSync(path.join(dir, "conf.vibratore"), Buffer.from([0x00, 0x01, 0x02]));
  fs.writeFileSync(path.join(dir, "conf.vibratore.dec"), "nick ViBRaToRe\nhandle vibratore\n");
  fs.writeFileSync(path.join(dir, "psotnic"), "nick NonSonoUnConf\nhandle no\n");
  const bots = loadBotsFromConfDir(dir);
  assert.deepEqual(bots, [
    { handle: "aida", nick: "Aida", listen: 0, hubHost: "203.0.113.10", hubPort: 1, isHub: false },
    { handle: "vibratore", nick: "ViBRaToRe", listen: 0, hubHost: "", hubPort: 0, isHub: false },
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("senza partyline il collegamento locale dice se il bot è sull'hub", () => {
  const text = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: CA7C339E:C350 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 10 1 0000000000000000 100 0 0 10 0",
    "   1: CA7C339E:C001 CA7C339E:C350 01 00000000:00000000 00:00000000 00000000  1000        0 11 1 0000000000000000 100 0 0 10 0",
    "   2: CA7C339E:C002 CA7C339E:C350 01 00000000:00000000 00:00000000 00000000  1002        0 22 1 0000000000000000 100 0 0 10 0",
  ].join("\n");
  const sockets = parseProcNet(text);
  assert.equal(sockets[0].localIp, "158.51.124.202");
  assert.equal(sockets[0].localPort, 50000);
  assert.equal(sockets[0].state, "LISTEN");
  const links = localLinkMap({
    bots: [
      { handle: "vibratore", isHub: true },
      { handle: "aida", hubHost: "158.51.124.202", hubPort: 50000 },
      { handle: "gianna", hubHost: "158.51.124.202", hubPort: 50000 },
      { handle: "lava", hubHost: "158.51.124.202", hubPort: 50000 },
    ],
    hubHost: "158.51.124.202",
    hubPort: 50000,
    hubHandle: "vibratore",
    sockets,
    processes: [
      { conf: "conf.vibratore", uid: 1000, inodes: [], fdAccess: false },
      { conf: "conf.aida", uid: 1000, inodes: [], fdAccess: false },
      { conf: "conf.gianna", uid: 1002, inodes: ["22"], fdAccess: true },
      { conf: "conf.lava", uid: 1002, inodes: ["99"], fdAccess: true },
    ],
  });
  assert.equal(links.get("vibratore"), true);
  assert.equal(links.get("aida"), true);
  assert.equal(links.get("gianna"), true);
  assert.equal(links.get("lava"), false);
  const report = buildRoster({
    configured: [
      { handle: "aida", nick: "Aida" },
      { handle: "lava", nick: "Lava" },
    ],
    localLinks: links,
    visibility: new Map([
      [ircFold("Aida"), true],
      [ircFold("Lava"), true],
    ]),
    answered: new Set([ircFold("Aida"), ircFold("Lava")]),
  });
  const byHandle = Object.fromEntries(report.bots.map((bot) => [bot.handle, bot]));
  assert.equal(byHandle.aida.hub, "sì");
  assert.equal(byHandle.lava.hub, "no");
  assert.match(report.problemLines.join(" "), /Lava hub no/);
  assert.equal(report.problemLines.join(" ").includes("aida"), false);
  assert.match(report.fullLines.join(" "), /Botnet: 1\/2\. Manca: Lava hub no/);
  assert.match(report.fullLines.join(" "), /Su: Aida @ \?/);
});

test("i bot con lo stesso ip di link contano quanto le connessioni all'hub", () => {
  const links = localLinkMap({
    bots: [
      { handle: "emoon", linkIp: "203.0.113.10" },
      { handle: "zippy", linkIp: "203.0.113.10" },
      { handle: "pdor", linkIp: "203.0.113.10" },
      { handle: "fili", linkIp: "203.0.113.20" },
    ],
    hubHost: "158.51.124.202",
    hubPort: 50000,
    peerCounts: new Map([
      ["203.0.113.10", 3],
      ["203.0.113.20", 0],
    ]),
  });
  assert.equal(links.get("emoon"), true);
  assert.equal(links.get("zippy"), true);
  assert.equal(links.get("pdor"), true);
  assert.equal(links.get("fili"), false);
  const partial = localLinkMap({
    bots: [
      { handle: "rino", linkIp: "203.0.113.30" },
      { handle: "goat", linkIp: "203.0.113.30" },
    ],
    hubPort: 50000,
    peerCounts: new Map([["203.0.113.30", 1]]),
  });
  assert.equal(partial.has("rino"), false);
  assert.equal(partial.has("goat"), false);
  const report = buildRoster({
    configured: [
      { handle: "emoon", nick: "emoon" },
      { handle: "fili", nick: "fili" },
    ],
    localLinks: links,
  });
  assert.match(report.fullLines.join(" "), /Botnet: 0\/2\. Manca: fili hub no/);
  assert.match(report.fullLines.join(" "), /Su: emoon @ \?/);
  assert.equal(JSON.stringify(parseUserlistDump("emoon\t203.0.113.10\t\tpython\t2001:db8::a7\nzippy\t0.0.0.0\tZip\n")),
    JSON.stringify([
      { handle: "emoon", nick: "", linkIp: "203.0.113.10", listen: 0, hubHost: "", hubPort: 0, isHub: false, masks: [{ ident: "python", host: "2001:db8::a7" }] },
      { handle: "zippy", nick: "Zip", linkIp: "", listen: 0, hubHost: "", hubPort: 0, isHub: false, masks: [] },
    ]));
});

test("il WHO del canale lega il nick vero alla maschera", () => {
  const bots = [
    { handle: "bob", nick: "", masks: [{ ident: "b0t", host: "2001:db8::b0b" }] },
    { handle: "bud", nick: "", masks: [{ ident: "b0t", host: "2001:db8::bab*" }] },
    { handle: "star", nick: "", masks: [{ ident: "b0t", host: "*" }] },
  ];
  const hit = matchBotByWho(bots, { nick: "BobMarley", user: "~b0t", host: "2001:db8::b0b", server: "irc.atw-inter.net" });
  assert.equal(hit.handle, "bob");
  assert.equal(matchBotByWho(bots, { nick: "BudSpencer", user: "b0t", host: "2001:db8::bab1", server: "irc.example.net" }).handle, "bud");
  assert.equal(matchBotByWho(bots, { nick: "Nope", user: "b0t", host: "198.51.100.9", server: "irc.example.net" }), null);
  const report = buildRoster({
    configured: [{ handle: "bob", nick: "" }],
    localLinks: new Map([["bob", true]]),
    liveNick: new Map([["bob", "BobMarley"]]),
    ircServers: new Map([[ircFold("BobMarley"), { server: "irc.atw-inter.net", at: 1 }]]),
  });
  assert.match(report.fullLines.join(" "), /BobMarley @ irc\.atw-inter\.net/);
});

test("maschere uguali si distinguono dal nick", () => {
  const bots = [
    { handle: "zippy", nick: "", masks: [{ ident: "python", host: "2001:db8::a7" }] },
    { handle: "pdor", nick: "", masks: [{ ident: "python", host: "2001:db8::a7" }] },
    { handle: "emoon", nick: "", masks: [{ ident: "python", host: "2001:db8::a7" }] },
    { handle: "kodrus", nick: "", masks: [{ ident: "botto", host: "198.51.100.14" }] },
    { handle: "fili", nick: "", masks: [{ ident: "botto", host: "198.51.100.14" }] },
    { handle: "rik", nick: "", masks: [{ ident: "botto", host: "2001:db8::10" }] },
    { handle: "gullit", nick: "", masks: [{ ident: "botto", host: "2001:db8::10" }] },
  ];
  const found = settleWho(bots, [
    { nick: "Zippy", user: "python", host: "2001:db8::a7", server: "irc.spadhausen.com" },
    { nick: "e-MoOn", user: "~python", host: "2001:db8:0:0:0:0:0:a7", server: "irc.spadhausen.com" },
    { nick: "Pdor", user: "python", host: "2001:db8::a7", server: "irc.spadhausen.com" },
    { nick: "KodrVs", user: "botto", host: "198.51.100.14", server: "*.de" },
    { nick: "Gullit", user: "botto", host: "2001:db8::10", server: "tngnet.ircnet.io" },
    { nick: "Rijkaard", user: "botto", host: "2001:db8::10", server: "tngnet.ircnet.io" },
  ]);
  const by = Object.fromEntries(found.map((item) => [item.bot.handle, item.nick]));
  assert.equal(by.zippy, "Zippy");
  assert.equal(by.emoon, "e-MoOn");
  assert.equal(by.pdor, "Pdor");
  assert.equal(by.kodrus, "KodrVs");
  assert.equal(by.gullit, "Gullit");
  assert.equal(by.rik, "Rijkaard");
  assert.equal(by.fili, undefined);
});

test("!bot raggruppa i bot per server IRC", () => {
  const report = buildRoster({
    configured: [
      { handle: "aida", nick: "Aida" },
      { handle: "gianna", nick: "Gianna" },
      { handle: "bob", nick: "bob" },
    ],
    localLinks: new Map([
      ["aida", true],
      ["gianna", true],
      ["bob", true],
    ]),
    visibility: new Map([
      [ircFold("Aida"), true],
      [ircFold("Gianna"), true],
      [ircFold("bob"), true],
    ]),
    answered: new Set([ircFold("Aida"), ircFold("Gianna"), ircFold("bob")]),
    ircServers: new Map([
      [ircFold("Aida"), "spadhausen.irc.it"],
      [ircFold("Gianna"), "spadhausen.irc.it"],
      [ircFold("bob"), "irc.example.net"],
    ]),
  });
  const line = report.fullLines.join(" ");
  assert.match(line, /Botnet: 3\/3\./);
  const missed = buildRoster({
    configured: [
      { handle: "aida", nick: "Aida" },
      { handle: "rino", nick: "" },
    ],
    localLinks: new Map([
      ["aida", true],
      ["rino", true],
    ]),
    visibility: new Map([[ircFold("Aida"), true]]),
    answered: new Set([ircFold("Aida")]),
    ircServers: new Map([[ircFold("Aida"), "spadhausen.irc.it"]]),
    looked: true,
  });
  assert.match(missed.fullLines[0], /Botnet: 1\/2\. Manca: rino non visto/);
  assert.match(line, /bob @ irc\.example\.net/);
  assert.match(line, /Aida Gianna @ spadhausen\.irc\.it/);
  assert.equal(report.problemLines.length, 0);
});

test("distingue hub, server e split", () => {
  const now = 10_000;
  const snapshot = {
    handles: ["vibratore", "aida", "nina", "lava"],
    down: ["aida"],
    detached: ["lava"],
    detachedKnown: true,
    byHandle: {
      vibratore: { onIrc: true, server: "irc.example.net", nick: "ViBRaToRe", invalid: false },
      nina: { onIrc: true, server: "spadhausen.irc.it", nick: "Nina", invalid: false },
    },
  };
  const report = buildRoster({
    configured: [
      { handle: "aida", nick: "Aida" },
      { handle: "nina", nick: "Nina" },
      { handle: "lava", nick: "Lava" },
      { handle: "vibratore", nick: "ViBRaToRe" },
    ],
    snapshot,
    hubHandle: "vibratore",
    splits: new Map([[ircFold("Nina"), { left: "irc.a.net", right: "irc.b.net", at: now - 1000 }]]),
    visibility: new Map([
      [ircFold("ViBRaToRe"), true],
      [ircFold("Nina"), false],
      [ircFold("Aida"), false],
      [ircFold("Lava"), false],
    ]),
    answered: new Set([ircFold("ViBRaToRe"), ircFold("Nina"), ircFold("Aida"), ircFold("Lava")]),
    snapshotAt: now - 500,
    now,
  });

  const byHandle = Object.fromEntries(report.bots.map((bot) => [bot.handle, bot]));
  assert.equal(byHandle.vibratore.problem, false);
  assert.equal(byHandle.vibratore.hub, "sì");
  assert.equal(byHandle.vibratore.server, "irc.example.net");
  assert.equal(byHandle.vibratore.splitText, "no");

  assert.equal(byHandle.aida.hub, "no");
  assert.equal(byHandle.aida.server, "no");
  assert.equal(byHandle.aida.splitText, "no");

  assert.equal(byHandle.lava.hub, "sì");
  assert.equal(byHandle.lava.server, "no");
  assert.equal(byHandle.lava.splitText, "no");

  assert.equal(byHandle.nina.hub, "sì");
  assert.equal(byHandle.nina.server, "spadhausen.irc.it");
  assert.equal(byHandle.nina.splitText, "irc.a.net ↔ irc.b.net");

  assert.match(report.problemLines[0], /^Botnet: 1\/4\. Mancano: /);
  assert.match(report.problemLines.join(" "), /Aida hub no, server no/);
  assert.match(report.problemLines.join(" "), /Lava server no/);
  assert.match(report.problemLines.join(" "), /Nina spadhausen\.irc\.it, split irc\.a\.net ↔ irc\.b\.net/);
  assert.equal(report.problemLines.join(" ").includes("vibratore"), false);
  assert.equal(report.problemLines.join(" ").includes("hub sì"), false);
});

test("se l'hub lo vede su un server ma ISON no, lo segna non visibile", () => {
  const report = buildRoster({
    configured: [{ handle: "nina", nick: "Nina" }],
    snapshot: {
      handles: ["nina"],
      down: [],
      detached: [],
      detachedKnown: true,
      byHandle: { nina: { onIrc: true, server: "irc.example.net", nick: "Nina", invalid: false } },
    },
    visibility: new Map([[ircFold("Nina"), false]]),
    answered: new Set([ircFold("Nina")]),
    snapshotAt: 1000,
    now: 2000,
  });
  assert.equal(report.problems.length, 1);
  assert.match(report.problemLines[0], /Nina irc\.example\.net, non visibile/);
});

test("il notice automatico non si ripete e avvisa quando non manca più nessuno", async () => {
  let snap = {
    handles: ["aida"],
    down: ["aida"],
    detached: [],
    detachedKnown: true,
    byHandle: {},
  };
  const alerts = [];
  const watch = createBotnetWatch(
    {
      botnet: {
        enabled: true,
        bots: [{ handle: "aida", nick: "Aida" }],
        hub: { botHandle: "vibratore", ownerpass: "x", handle: "owner", password: "y" },
        pollMs: 300_000,
      },
      timing: { joinWindowMs: 60_000 },
    },
    {
      query: async () => snap,
      onAlert: (lines) => alerts.push(lines.join(" | ")),
    },
  );

  await watch.refresh();
  assert.equal(alerts.length, 0);
  watch.noteIson(["Aida"], []);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /Aida hub no, server no/);

  await watch.refresh();
  watch.noteIson(["Aida"], []);
  assert.equal(alerts.length, 1);

  snap = {
    handles: ["aida"],
    down: [],
    detached: [],
    detachedKnown: true,
    byHandle: { aida: { onIrc: true, server: "irc.example.net", nick: "Aida", invalid: false } },
  };
  await watch.refresh();
  watch.noteIson(["Aida"], ["Aida"]);
  assert.equal(alerts.length, 2);
  assert.match(alerts[1], /Botnet: 2\/2\./);
  watch.stop();
});

test("uno split osservato entra nel notice del bot", async () => {
  const alerts = [];
  const watch = createBotnetWatch(
    {
      botnet: {
        enabled: true,
        bots: [{ handle: "nina", nick: "Nina" }],
        hub: { botHandle: "vibratore", ownerpass: "x", handle: "owner", password: "y" },
        pollMs: 300_000,
      },
      timing: { joinWindowMs: 60_000 },
    },
    {
      query: async () => ({
        handles: ["nina"],
        down: [],
        detached: [],
        detachedKnown: true,
        byHandle: { nina: { onIrc: true, server: "irc.example.net", nick: "Nina", invalid: false } },
      }),
      onAlert: (lines) => alerts.push(lines.join(" | ")),
    },
  );
  await watch.refresh();
  watch.noteIson(["Nina"], ["Nina"]);
  assert.equal(alerts.length, 0);
  watch.noteSplit({ left: "irc.a.net", right: "irc.b.net", nicks: ["Nina"], at: Date.now() });
  assert.match(alerts.at(-1), /split irc.a.net ↔ irc.b.net/);
  watch.noteJoin("Nina");
  assert.match(alerts.at(-1), /Botnet: 2\/2\./);
  watch.stop();
});

test("la config botnet resta spenta se manca la sezione e non stampa la password", () => {
  const off = normalizeConfig(baseConfig);
  assert.equal(off.botnet.enabled, false);
  const on = normalizeConfig({
    ...baseConfig,
    botnet: {
      enabled: true,
      bots: [{ handle: "aida", nick: "Aida" }],
      hub: { host: "127.0.0.1", port: 50000, botHandle: "vibratore", ownerpass: "owner-segretissima", handle: "bigone", password: "party-segretissima" },
    },
  });
  assert.equal(on.botnet.bots[0].nick, "Aida");
  const text = describeConfig(on);
  assert.match(text, /partyline=bigone/);
  assert.equal(text.includes("owner-segretissima"), false);
  assert.equal(text.includes("party-segretissima"), false);
  assert.throws(() => normalizeConfig({ ...baseConfig, botnet: { enabled: true } }), /botnet abilitata/);
});
