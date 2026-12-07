import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

export function fixtureHttp(respond) {
  return {
    request(options, receive) {
      const request = new EventEmitter();
      let cancelled = false;
      request.destroy = () => { cancelled = true; };
      request.end = (body) => {
        void Promise.resolve().then(async () => {
          const url = 'http://' + options.hostname + ':' + options.port + options.path;
          const result = await respond(url, { body, headers: options.headers, method: options.method });
          const text = result.text ? await result.text() : JSON.stringify(await result.json());
          if (cancelled) return;
          const response = new PassThrough();
          response.statusCode = result.status;
          receive(response);
          response.complete = true;
          response.end(Buffer.from(text, 'utf8'));
        }).catch(error => { if (!cancelled) request.emit('error', error); });
      };
      return request;
    }
  };
}
