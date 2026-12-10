import { Hono } from 'hono';
import { attachUser, purgeExpiredTrash } from './lib.js';
import auth from './routes/auth.js';
import spaces from './routes/spaces.js';
import people from './routes/contacts.js';
import records from './routes/imports.js';
import photos from './routes/photos.js';
import search from './routes/search.js';
import backup from './routes/backup.js';

const app = new Hono();

app.use('/api/*', attachUser);

const api = new Hono();
[auth, spaces, people, records, photos, search, backup].forEach((r) => api.route('/', r));
app.route('/api', api);

app.notFound((c) => c.json({ error: '接口不存在。' }, 404));

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: '服务器内部错误：' + err.message }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(event, env, ctx) {
    ctx.waitUntil(purgeExpiredTrash(env, 30));
  },
};

export { app };
