# botalertnick

Bot per **IRCnet** che si collega in **IPv6** e **TLS**, si autentica con **SASL PLAIN** e manda un messaggio quando:

- un nick viene colliso (`QUIT`/`KILL` con motivo *Nick collision*, oppure il numerico `436`);
- c'è un netsplit, raggruppando in un solo avviso tutti gli utenti usciti con lo stesso paio di server;
- quegli utenti rientrano (netjoin);
- un bot Psotnic dell'hub manca: non è collegato all'hub, non è su nessun server, oppure è in split.

Il bot non ruba nick e non manda comandi a NickServ. Se il suo nick viene colliso, passa a un nick alternativo, avvisa e riprova il nick principale più tardi.

## Cosa riesce a vedere

Su IRC un client vede i `QUIT` solo delle persone con cui condivide un canale. Per essere avvisato quando viene colliso un nick, il bot deve stare nello stesso canale di quel nick. La collisione del nick del bot viene vista sempre.

## Account SASL

1. Crea l'account su <https://sasl.ircnet.com/register> e conferma l'email.
2. Crea una credenziale **PLAIN** (non è la password del sito). Il **Login ID** e la password della credenziale sono i valori da mettere qui. La sincronizzazione può richiedere qualche minuto.
3. Guida in italiano: <https://it.ircnet.com/sasl>.

Il server predefinito è `spadhausen.irc.it` sulla porta `6697` (IPv6, TLS). Se non risponde, il bot prova `sasl.irc.atw.hu` e `irc.ircnet.ca`. `ircnet6.irc.it` è lo stesso server, ma il certificato vale per `spadhausen.irc.it`: per usarlo imposta `server.servername` a `spadhausen.irc.it`.

## Avvio

Serve Node.js 18 o successivo. Non ci sono dipendenze da installare.

```bash
cp config.example.json config.json
chmod 600 config.json
```

In `config.json` cambia nick, canali, destinazioni degli avvisi e credenziali. La password può restare fuori dal file:

```bash
export BOT_SASL_USERNAME='login-id'
export BOT_SASL_PASSWORD='password-della-credenziale'
node src/index.js --check
node src/index.js
```

Per verificare solo IPv6 e TLS, senza entrare in rete:

```bash
node src/index.js --probe
node src/index.js --probe --host spadhausen.irc.it --port 6697 --family 6
```

`--debug` mostra il traffico IRC. Le righe `AUTHENTICATE` con la password sono omesse.

## Avvisi

Esempi di messaggi, inviati in privato ai nick e nei canali indicati in `alerts.targets`:

```text
ATTENZIONE collisione nick: TuoNick (Nick collision) in #tuocanale
Netsplit: irc.fu-berlin.de ↔ ircnet6.irc.it — 12 utenti usciti. Nick osservati: TuoNick
Netjoin: irc.fu-berlin.de ↔ ircnet6.irc.it — 11 utenti rientrati, 1 ancora assente
```

Se il destinatario è un nick offline, l'avviso resta in coda e parte quando quel nick entra in un canale del bot oppure risulta di nuovo in linea.

Con `reportAllCollisions` a `false` arrivano solo le collisioni dei nick in `watchNicks` e quella del bot. Gli split vengono segnalati tutti, perché sono già limitati ai canali in cui il bot è presente.

## Comandi

Da un nick elencato in `trustedNicks`, in query o in canale:

| Comando | Effetto |
| --- | --- |
| `!stato` | connessione, SASL, uptime, ultima collisione, ultimo split |
| `!prova` | manda un avviso di prova a tutte le destinazioni |
| `!segui Nick` | osserva un nick fino allo spegnimento |
| `!nonseguire Nick` | smette di evidenziarlo |
| `!bot` | stato di ogni bot della botnet: hub, server IRC e split |
| `!aiuto` | elenco comandi |

`!segui` non viene scritto in `config.json`.

## Bot Psotnic

Con `botnet.enabled` a `true` il bot manda un **notice** quando un bot dell'hub manca. Per ciascuno dice tre cose:

- **hub** — `sì` se è collegato all'hub, `no` se la partyline lo vede giù;
- **server** — il server IRC a cui è collegato, oppure `no` se non è su nessun server;
- **split** — la coppia di server se il nick è uscito per netsplit, `non visibile` se l'hub lo vede su un server ma da questa rete il nick non risponde, `no` se da qui si vede.

Il notice parte solo se qualcuno manca, e un altro notice avvisa quando non manca più nessuno. `!bot` elenca anche i bot a posto.

Nick e handle si leggono dai file `conf*` in `botnet.confDir` (solo le righe `nick` e `handle`). `botnet.bots` aggiunge un bot o ne corregge il nick.

Per hub e server serve la partyline dell'hub, con un owner che abbia il flag `n`:

1. la prima riga è l'**ownerpass in chiaro** dell'hub (`botnet.hub.ownerpass`);
2. poi l'handle (`botnet.hub.handle`);
3. poi la password di quell'owner (`botnet.hub.password`).

Non è la password del link fra i bot. Si possono tenere fuori dal file:

```bash
export BOT_HUB_OWNERPASS='ownerpass'
export BOT_HUB_HANDLE='tuohandle'
export BOT_HUB_PASSWORD='password-partyline'
```

Senza queste tre il bot controlla lo stesso i nick su IRC e lo split, e avvisa che l'hub non si interroga. `botnet.hub.botHandle` è l'handle del processo hub, `vibratore`: non compare fra i bot "down" perché è lui che risponde.

## Configurazione utile

- `server.family`: `6` solo IPv6, `4` solo IPv4, `0` IPv6 e poi IPv4.
- `sasl.required`: se è `true` e il server non offre SASL PLAIN, quel server viene saltato.
- `identity.altNicks`: nick usati se il principale è occupato o colliso.
- `logFile`: copia di tutti i log, avvisi compresi.
