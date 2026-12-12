import { createHash, randomUUID } from 'node:crypto';

function hash(value) {
  return createHash('sha256').update(value).digest('base64');
}

function checked(request, reply) {
  if (!reply?.requestStatus?.result) {
    const code = reply?.requestStatus?.code;
    const message = code === 601 ? '：同じ名前のOBSソース・シーン・グループがすでにあります' : '';
    throw new Error(`OBS ${request} に失敗しました（${code ?? '応答なし'}）${message}`);
  }
  return reply.responseData ?? {};
}

export class ObsConnection {
  socket = null;
  ready = false;
  pending = new Map();
  onEvent = () => {};
  onDisconnect = () => {};

  connect(port, password) {
    this.disconnect();
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    this.socket = socket;
    return new Promise((resolve, reject) => {
      const fail = (reason) => {
        clearTimeout(timer);
        reject(new Error(reason));
      };
      const timer = setTimeout(() => {
        fail('OBSの接続がタイムアウトしました');
        if (this.socket === socket) this.disconnect();
      }, 5000);

      socket.addEventListener('message', ({ data }) => {
        if (this.socket !== socket) return;
        const { op, d } = JSON.parse(data);
        if (op === 0) {
          const auth = d.authentication;
          const identify = { rpcVersion: 1, eventSubscriptions: 1 | 2 | 4 | 8 | 16 | 64 | 128 | 1024 };
          if (auth) identify.authentication = hash(hash(password + auth.salt) + auth.challenge);
          socket.send(JSON.stringify({ op: 1, d: identify }));
        }
        if (op === 2) {
          clearTimeout(timer);
          this.ready = true;
          resolve();
        }
        if (op === 5) this.onEvent(d.eventType, d.eventData);
        if (op === 7 || op === 9) {
          const request = this.pending.get(d.requestId);
          if (request) request.resolve(d);
        }
      });
      socket.addEventListener('error', () => {
        fail('OBSに接続できません。WebSocketサーバーとポートを確認してください');
      });
      socket.addEventListener('close', (event) => {
        fail(event.code === 4009 ? 'OBSのWebSocketパスワードを確認してください' : 'OBSとの接続が閉じました');
        if (this.socket === socket) this.disconnect();
      });
    });
  }

  disconnect() {
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    for (const request of this.pending.values()) request.reject(new Error('OBSとの接続が閉じました'));
    if (socket) {
      socket.close();
      this.onDisconnect();
    }
  }

  exchange(op, data, timeout = 6500) {
    if (!this.ready) throw new Error('先にOBSへ接続してください');
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(reject, new Error('OBSの応答がタイムアウトしました')), timeout);
      const finish = (callback, result) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        callback(result);
      };
      this.pending.set(requestId, {
        resolve: (result) => finish(resolve, result),
        reject: (error) => finish(reject, error),
      });
      try {
        this.socket.send(JSON.stringify({ op, d: { ...data, requestId } }));
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  async call(requestType, requestData) {
    return checked(requestType, await this.exchange(6, { requestType, requestData }));
  }

  async batch(commands) {
    if (!commands.length) return [];
    const response = await this.exchange(8, {
      haltOnFailure: true,
      executionType: 0,
      requests: commands.map(([requestType, requestData]) => ({ requestType, requestData })),
    });
    return commands.map((command, index) => checked(command[0], response.results[index]));
  }
}
