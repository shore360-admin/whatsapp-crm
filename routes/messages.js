const express = require('express');
const router = express.Router();
const db = require('../db');
const { authenticateToken } = require('../middleware/auth');

// POST /api/messages/send
// Sends a WhatsApp message and logs it to the database
router.post('/send', authenticateToken, async (req, res) => {
  const { to, message } = req.body;

  if (!to || !message) {
    return res.status(400).json({ error: 'Both "to" (phone number) and "message" (text) are required.' });
  }

  try {
    const metaUrl = `https://graph.facebook.com/v18.0/${process.env.PHONE_NUMBER_ID}/messages`;
    const response = await fetch(metaUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: to,
        type: 'text',
        text: { body: message }
      })
    });

    const metaData = await response.json();

    if (!response.ok) {
      console.error('[CRM] Meta API error:', metaData);
      return res.status(response.status).json({ error: 'Failed to send WhatsApp message via Meta', details: metaData });
    }

    const metaMessageId = metaData.messages[0].id;

    let customerRes = await db.query('SELECT id FROM customers WHERE phone_number = $1', [to]);
    let customerId;

    if (customerRes.rows.length === 0) {
      const newCust = await db.query(
        'INSERT INTO customers (phone_number, name) VALUES ($1, $2) RETURNING id',
        [to, 'New Outbound Lead']
      );
      customerId = newCust.rows[0].id;
    } else {
      customerId = customerRes.rows[0].id;
    }

    const savedMessage = await db.query(
      `INSERT INTO messages (customer_id, direction, content, meta_message_id) 
       VALUES ($1, $2, $3, $4) 
       RETURNING *`,
      [customerId, 'outbound', message, metaMessageId]
    );

    res.status(200).json({
      success: true,
      message: 'Message sent and logged successfully',
      data: savedMessage.rows[0]
    });

  } catch (err) {
    console.error('[CRM] Outbound message error:', err.message);
    res.status(500).json({ error: 'Internal server error', details: err.message });
  }
});

// GET /api/messages/customers
// Retrieves all unique customers who have chatted with us, sorted by latest message
router.get('/customers', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(`
      SELECT DISTINCT ON (c.id) 
        c.id, 
        c.phone_number, 
        c.name,
        m.content as last_message,
        m.created_at as last_message_time
      FROM customers c
      LEFT JOIN messages m ON c.id = m.customer_id
      ORDER BY c.id, m.created_at DESC
    `);
    
    const sorted = result.rows.sort((a, b) => 
      new Date(b.last_message_time || 0) - new Date(a.last_message_time || 0)
    );

    res.json(sorted);
  } catch (err) {
    console.error('[CRM] Error fetching customers:', err.message);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/messages/history/:customerId
// Retrieves entire message history with a specific customer
router.get('/history/:customerId', authenticateToken, async (req, res) => {
  const { customerId } = req.params;
  try {
    const result = await db.query(
      `SELECT * FROM messages 
       WHERE customer_id = $1 
       ORDER BY created_at ASC`,
      [customerId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[CRM] Error fetching chat history:', err.message);
    res.status(500).json({ error: 'Database error' });
  }
});

// PUT /api/messages/customers/:id
// Upgraded Profile Management: Updates a customer's real name
router.put('/customers/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const { name } = req.body;

  if (!name || name.trim() === '') {
    return res.status(400).json({ error: 'Name is required.' });
  }

  try {
    const result = await db.query(
      'UPDATE customers SET name = $1 WHERE id = $2 RETURNING *',
      [name.trim(), id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Customer not found.' });
    }

    res.json({ success: true, customer: result.rows[0] });
  } catch (err) {
    console.error('[CRM] Error updating customer name:', err.message);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;
