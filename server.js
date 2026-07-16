require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const authRoutes = require('./routes/auth');
const messageRoutes = require('./routes/messages');
const db = require('./db');
const bcrypt = require('bcryptjs');

const app = express();

// --- MIDDLEWARE ---
app.use(cors());
app.use(bodyParser.json());
app.use(express.static('public'));

// --- ROUTES ---
app.use('/api/auth', authRoutes);
app.use('/api/messages', messageRoutes);

// Setup a one-time endpoint to bootstrap your first system admin
app.post('/api/setup-admin', async (req, res) => {
  const { name, email, password } = req.body;
  try {
    const adminCheck = await db.query(
      'SELECT * FROM users JOIN roles ON users.role_id = roles.id WHERE roles.name = $1', 
      ['admin']
    );
    if (adminCheck.rows.length > 0) return res.status(400).json({ error: 'Admin already bootstrapped.' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const roleRes = await db.query('SELECT id FROM roles WHERE name = $1', ['admin']);
    const adminRoleId = roleRes.rows[0].id;

    await db.query(
      'INSERT INTO users (name, email, password_hash, role_id) VALUES ($1, $2, $3, $4)',
      [name, email, hashedPassword, adminRoleId]
    );

    res.status(201).json({ message: 'First administrator successfully configured.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- WEBHOOK ROUTING ---

// 1. Webhook Verification (GET)
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.VERIFY_TOKEN) {
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// 2. Incoming Message Handler & Data Capture (POST)
app.post('/webhook', async (req, res) => {
  const body = req.body;

  if (body.object) {
    try {
      // Safe extraction of changes using optional chaining
      const change = body.entry?.[0]?.changes?.[0]?.value;
      
      // Only process if it is an incoming message array and has content
      if (change && change.messages && change.messages[0]) {
        const messageData = change.messages[0];
        
        // Upgraded message inspector: supports text and automatically translates media files
        let msg_body = null;

        if (messageData.text && messageData.text.body) {
          msg_body = messageData.text.body;
        } else if (messageData.type === 'image') {
          msg_body = '📷 [Received an image]';
        } else if (messageData.type === 'document') {
          msg_body = '📄 [Received a document]';
        } else if (messageData.type === 'audio' || messageData.type === 'voice') {
          msg_body = '🎵 [Received an audio file]';
        } else if (messageData.type === 'video') {
          msg_body = '🎥 [Received a video file]';
        } else {
          msg_body = `📥 [Received an unsupported message type: ${messageData.type}]`;
        }

        if (msg_body) {
          const from = messageData.from;
          const meta_id = messageData.id;

          console.log(`Incoming message from ${from}: ${msg_body}`);

          // Check if the customer already exists
          let customerRes = await db.query('SELECT id FROM customers WHERE phone_number = $1', [from]);
          let customerId;

          // If new, auto-capture profile
          if (customerRes.rows.length === 0) {
            const newCustomer = await db.query(
              'INSERT INTO customers (phone_number, name) VALUES ($1, $2) RETURNING id',
              [from, 'New Outbound Lead']
            );
            customerId = newCustomer.rows[0].id;
            console.log(`[CRM] New customer auto-captured with ID: ${customerId}`);
          } else {
            customerId = customerRes.rows[0].id;
          }

          // Save incoming message into database history
          await db.query(
            'INSERT INTO messages (customer_id, direction, content, meta_message_id) VALUES ($1, $2, $3, $4)',
            [customerId, 'inbound', msg_body, meta_id]
          );
          console.log(`[CRM] Message saved to database for customer ${customerId}.`);
        }
      } else if (change && change.statuses) {
        // Log status updates quietly instead of throwing crashes
        const status = change.statuses[0].status;
        const recipient = change.statuses[0].recipient_id;
        console.log(`[CRM] Message status update: "${status}" for recipient ${recipient}`);
      }
    } catch (err) {
      console.error('[CRM] Error during webhook processing:', err.message);
    }
    
    // Always return 200 OK to Meta to avoid retry loops
    res.sendStatus(200);
  } else {
    res.sendStatus(404);
  }
});

// --- SERVER BINDING ---
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`CRM backend running on port ${PORT}`);
});
