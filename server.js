const app = require('./app');
const connectDB = require('./config/db');
const { port } = require('./config/config');
const { cleanupOldSelfies } = require('./utils/cleanupSelfies');

const start = async () => {
  await connectDB();

  const server = app.listen(port, () => {
    console.log(`Server running at http://localhost:${port}`);
  });

  // Auto-clean verified selfies older than 15 days (once on startup + every 24h)
  const runCleanup = () => {
    cleanupOldSelfies(15).catch((err) => console.error('Selfie cleanup error:', err.message));
  };
  setTimeout(runCleanup, 10 * 1000).unref();
  setInterval(runCleanup, 24 * 60 * 60 * 1000).unref();

  const shutdown = () => {
    server.close(() => process.exit(0));
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
};

start();
