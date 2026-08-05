const path = require('node:path');
const express = require('express');
const cors = require('cors');
const { createAuthRouter } = require('./routes/auth');
const { createMessageRouter } = require('./routes/messages');
const { createMetaClient } = require('./lib/meta');
const { processWebhook, validWebhookSignature } = require('./lib/webhook');

function createApp({ pool, config, fetchImpl = global.fetch, logger = console, loginLimiter }) {
  const app = express();
  const metaClient = createMetaClient(config, fetchImpl);
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxyHops);
  app.use(cors());
  app.use(express.json({
    inflate: false,
    limit: '1mb',
    verify(req, res, buffer) {
      req.rawBody = Buffer.from(buffer);
      const pathOnly = req.originalUrl.split('?', 1)[0];
      if (req.method === 'POST' && pathOnly === '/webhook') {
        const signature = req.get('x-hub-signature-256');
        if (!validWebhookSignature(req.rawBody, signature, config.metaAppSecret)) {
          const error = new Error('Invalid webhook signature');
          error.code = 'INVALID_WEBHOOK_SIGNATURE';
          error.status = 401;
          throw error;
        }
      }
    },
  }));

  app.use('/api/auth', createAuthRouter({ pool, config, limiter: loginLimiter }));
  app.use('/api/messages', createMessageRouter({ pool, config, metaClient }));

  app.get('/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === config.verifyToken) return res.status(200).send(challenge);
    return res.sendStatus(403);
  });

  app.post('/webhook', (req, res, next) => {
    if (!validWebhookSignature(req.rawBody, req.get('x-hub-signature-256'), config.metaAppSecret)) {
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }
    return next();
  }, async (req, res) => {
    try {
      const result = await processWebhook(pool, req.body, logger);
      if (result.ignored) return res.sendStatus(404);
      return res.sendStatus(200);
    } catch (error) {
      logger.error(`[webhook] category=batch_failed code=${error.code || 'unknown'}`);
      return res.sendStatus(500);
    }
  });

  app.use(express.static(path.join(__dirname, 'public')));

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.code === 'INVALID_WEBHOOK_SIGNATURE') return res.status(401).json({ error: 'Invalid webhook signature' });
    if (error instanceof SyntaxError && 'body' in error) return res.status(400).json({ error: 'Invalid JSON body' });
    logger.error(`[http] category=unhandled_error code=${error.code || 'unknown'}`);
    return res.status(error.status || 500).json({ error: error.status && error.status < 500 ? error.message : 'Internal server error' });
  });

  return app;
}

module.exports = { createApp };
