const express = require('express');
const path = require('path');

const { attachUser, purgeExpiredTrash } = require('./lib/db');
const { resumePendingOcr } = require('./lib/ocr');

const authRouter = require('./routes/auth');
const spacesRouter = require('./routes/spaces');
const contactsRouter = require('./routes/contacts');
const tagsRouter = require('./routes/tags');
const { router: photosRouter } = require('./routes/photos');
const importsRouter = require('./routes/imports');
const searchRouter = require('./routes/search');
const backupRouter = require('./routes/backup');

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';

app.set('trust proxy', 1);
app.use(attachUser);

app.use('/api', authRouter);
app.use('/api', spacesRouter);
app.use('/api', contactsRouter);
app.use('/api', tagsRouter);
app.use('/api', photosRouter);
app.use('/api', importsRouter);
app.use('/api', searchRouter);
app.use('/api', backupRouter);

app.use(express.static(path.join(__dirname, 'public')));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: '服务器内部错误：' + err.message });
});

let cleanupTimer = null;

function startBackgroundJobs() {
  try {
    purgeExpiredTrash(30);
  } catch (e) {
    console.warn('[cleanup] 初始回收站清理跳过：', e.message);
  }
  cleanupTimer = setInterval(() => {
    try {
      purgeExpiredTrash(30);
    } catch (e) { /* ignore */ }
  }, 24 * 60 * 60 * 1000);
  if (cleanupTimer.unref) cleanupTimer.unref();

  resumePendingOcr();
}

if (require.main === module) {
  startBackgroundJobs();
  app.listen(PORT, HOST, () => {
    console.log(`FBI v2.0 已启动：http://${HOST}:${PORT}`);
  });
}

module.exports = { app, startBackgroundJobs };
