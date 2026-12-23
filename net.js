// Verbindung zwischen den Handys. Es gibt keinen eigenen Server: Jedes Handy
// veröffentlicht kleine, verschlüsselte Dokumente ("state", "p/<id>", "a/<id>").
// Jedes Dokument trägt eine Version v, die höchste Version gewinnt.
{
const PREFIX = 'flunkerrunde/v1/';
const KEEP_SECONDS = 2 * 24 * 3600; // danach löscht der Vermittler die Runde von selbst
const enc = new TextEncoder(), dec = new TextDecoder();

async function deriveRoom(code) {
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits', 'deriveKey']);
  const params = salt => ({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 150000 });
  const bits = await crypto.subtle.deriveBits(params('flunker-topic'), base, 128);
  const key = await crypto.subtle.deriveKey(params('flunker-key'), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { topic: [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join(''), key };
}

// onMessage(name, body, retained), onStatus(online), onReady() nach jedem (Wieder-)Verbinden
async function connectMqtt(code, { onMessage, onStatus, onReady }) {
  const { topic, key } = await deriveRoom(code);
  const root = PREFIX + topic + '/';
  let closed = false;
  const clients = window.FLUNKER_SERVER.map(url => {
    const c = mqtt.connect(url, {
      protocolVersion: 5, clean: true, keepalive: 25, reconnectPeriod: 2000, connectTimeout: 8000,
      clientId: 'fr_' + crypto.randomUUID().slice(0, 18), resubscribe: false,
    });
    c.on('connect', () => c.subscribe(root + '#', { qos: 1 }, err => {
      if (closed) return;
      status();
      if (!err) onReady();
    }));
    c.on('close', status);
    c.on('error', () => {});
    c.on('message', async (t, payload, packet) => {
      if (closed || !t.startsWith(root) || payload.length < 13 || payload.length > 60000) return;
      try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: payload.slice(0, 12) }, key, payload.slice(12));
        onMessage(t.slice(root.length), JSON.parse(dec.decode(plain)), packet.retain);
      } catch { /* fremde oder kaputte Nachricht */ }
    });
    return c;
  });
  function status() { if (!closed) onStatus(clients.some(c => c.connected)); }

  return {
    async send(name, body, retain = true) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(body))));
      const packet = new Uint8Array(12 + data.length);
      packet.set(iv); packet.set(data, 12);
      for (const c of clients) {
        // Ohne Verbindung nichts anstauen: Nach dem Verbinden wird der aktuelle Stand ohnehin neu geschickt.
        if (c.connected) c.publish(root + name, mqtt.Buffer ? mqtt.Buffer.from(packet) : packet, {
          qos: 1, retain, properties: retain ? { messageExpiryInterval: KEEP_SECONDS } : undefined,
        });
      }
    },
    wake() { for (const c of clients) if (!c.connected) c.reconnect(); },
    close() { closed = true; for (const c of clients) c.end(true); },
  };
}

// Für die Vorschau (demo.html): Mehrere Handys auf einer Seite, die Nachrichten laufen über das Elternfenster.
async function connectDemo(code, { onMessage, onStatus, onReady }) {
  const listen = e => { if (e.source === parent && e.data?.flunker) onMessage(e.data.name, e.data.body, false); };
  addEventListener('message', listen);
  setTimeout(() => { onStatus(true); onReady(); }, 0);
  return {
    send(name, body) { parent.postMessage({ flunker: true, name, body }, '*'); },
    wake() {},
    close() { removeEventListener('message', listen); },
  };
}

window.connectRoom = (code, handlers) =>
  (window.name.startsWith('demo:') && parent !== window ? connectDemo : connectMqtt)(code, handlers);
}
