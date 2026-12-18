// A tiny WebSocket server (text frames only), so the game needs no downloads.
// Big messages are compressed (the standard "permessage-deflate", which every browser understands):
// a game update shrinks from ~6 KB to ~1 KB, so friends on slow internet don't lag.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
const TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// compressed the way sendJoined wants it: a sync flush at the end, kept (each socket strips it from the whole message)
export const zipPart = str => zlib.deflateRawSync(Buffer.from(str, 'utf8'), { level: 3, finishFlush: zlib.constants.Z_SYNC_FLUSH });

export class Socket extends EventEmitter {
  constructor(sock, deflate = false) {
    super();
    this.deflate = deflate; this.zipped = false;
    this.sock = sock; this.buf = Buffer.alloc(0); this.open = true; this.parts = [];
    sock.setNoDelay(true); sock.setKeepAlive(true, 10000);
    // a connection that died without saying goodbye (a dropped VPN, a sleeping laptop) used to stay "open" forever:
    // every update for it piled up in memory (Lando's server reached 12 GB) and a TV or free-play game kept running for
    // nobody. Now the browser is pinged every 5 s (it answers by itself) and anyone silent for 30 s is let go.
    this.heard = Date.now();
    this.beat = setInterval(() => { if (Date.now() - this.heard > 30000) this.close(); else this.frame(0x9, Buffer.alloc(0)); }, 5000);
    sock.on('data', d => { this.heard = Date.now(); this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; this.parse(); });
    sock.on('close', () => this.close());
    sock.on('error', () => this.close());
  }
  parse() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = b0 & 0x80, op = b0 & 0x0f, masked = b1 & 0x80, rsv1 = b0 & 0x40;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (len > 1 << 20) return this.close();
      const need = off + (masked ? 4 : 0) + len;
      if (this.buf.length < need) return;
      let payload = this.buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const m = this.buf.subarray(off, off + 4); payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3];
      }
      this.buf = this.buf.subarray(need);
      if (op === 0x8) return this.close();
      if (op === 0x9) { this.frame(0xA, payload); continue; }
      if (op === 0x1 || op === 0x0) {
        if (op === 0x1) this.zipped = !!rsv1;
        this.parts.push(payload); this.partsLen = (this.partsLen || 0) + payload.length;
        if (this.partsLen > 1 << 20) return this.close(); // a message split into pieces still may not pass 1 MB
        if (fin) {
          let data = Buffer.concat(this.parts); this.parts = []; this.partsLen = 0;
          if (this.zipped) { try { data = zlib.inflateRawSync(Buffer.concat([data, TAIL]), { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: 4 << 20 }); } catch { return this.close(); } } // a tiny message that unpacks to gigabytes is refused
          // a message the game trips over drops that one player, not the whole server (it used to take every game down)
          try { this.emit('message', data.toString('utf8')); } catch (e) { console.log('A message from a player broke something (they were let go): ' + (e && e.stack || e)); return this.close(); }
        }
      }
    }
  }
  frame(op, data, zip = false) {
    if (!this.open) return;
    if (this.sock.writableLength > 1 << 20) return this.close(); // over 1 MB not getting through: the other end is gone or hopeless
    const len = data.length, b0 = 0x80 | op | (zip ? 0x40 : 0);
    let head;
    if (len < 126) head = Buffer.from([b0, len]);
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = b0; head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = b0; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    this.sock.write(Buffer.concat([head, data]));
  }
  send(str) {
    let data = Buffer.from(str, 'utf8');
    if (this.deflate && data.length > 256) { // each message compressed on its own (no shared history), level 3 is quick
      data = zlib.deflateRawSync(data, { level: 3, finishFlush: zlib.constants.Z_SYNC_FLUSH });
      return this.frame(0x1, data.subarray(0, data.length - 4), true);
    }
    this.frame(0x1, data);
  }
  // A message whose long end is the same for many players (a game update: only its start, who you are and your own
  // ammo etc., differs): `share` is one object per message for every socket, which keeps that end compressed once. Compressed data
  // that ends in a sync flush can be followed by more of it and is still one message, so only the short start is
  // compressed here (it was the whole ~6 KB update for every player, 20 times a second: as much work as the game itself).
  sendJoined(head, tail, share) {
    if (!this.deflate || head.length + tail.length <= 256) return this.send(head + tail);
    const z = Buffer.concat([zlib.deflateRawSync(Buffer.from(head, 'utf8'), { level: 3, finishFlush: zlib.constants.Z_SYNC_FLUSH }), share.z || (share.z = zipPart(tail))]);
    this.frame(0x1, z.subarray(0, z.length - 4), true);
  }
  close() {
    if (!this.open) return;
    this.open = false; clearInterval(this.beat);
    try { this.sock.destroy(); } catch {}
    this.emit('close');
  }
}

export function attachWebSocket(server, path, onConnect) {
  server.on('upgrade', (req, sock) => {
    if (!req.url.startsWith(path) || !req.headers['sec-websocket-key']) return sock.destroy();
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    const deflate = /permessage-deflate/.test(req.headers['sec-websocket-extensions'] || '');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      (deflate ? 'Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover\r\n' : '') + '\r\n');
    onConnect(new Socket(sock, deflate), req);
  });
}
