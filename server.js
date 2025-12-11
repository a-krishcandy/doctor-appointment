const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
require('dotenv').config();

// log unexpected errors so the process doesn't just exit silently
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

const app = express();

app.use(cors());
app.use(express.json());

const pool = new Pool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

// health
app.get('/health', async (req, res) => {
  try {
    const result = await pool.query('SELECT 1 AS ok');
    res.json({ status: 'ok', db: result.rows[0].ok });
  } catch (err) {
    console.error('Health error:', err);
    res.status(500).json({ error: 'DB error' });
  }
});

// create doctor (admin)
app.post('/doctors', async (req, res) => {
  try {
    const { name, specialization } = req.body;
    const result = await pool.query(
      'INSERT INTO doctors (name, specialization) VALUES ($1, $2) RETURNING *',
      [name, specialization || null]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('Error creating doctor:', err);
    res.status(500).json({ error: 'Failed to create doctor' });
  }
});

// list doctors
app.get('/doctors', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM doctors ORDER BY id');
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching doctors:', err);
    res.status(500).json({ error: 'Failed to fetch doctors' });
  }
});

// delete doctor + its slots + their bookings
app.delete('/doctors/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const doctorId = req.params.id;
    await client.query('BEGIN');

    const doctorResult = await client.query(
      'SELECT id FROM doctors WHERE id = $1 FOR UPDATE',
      [doctorId]
    );
    if (doctorResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Doctor not found' });
    }

    const slotsResult = await client.query(
      'SELECT id FROM slots WHERE doctor_id = $1',
      [doctorId]
    );
    const slotIds = slotsResult.rows.map((r) => r.id);

    if (slotIds.length > 0) {
      await client.query(
        'DELETE FROM bookings WHERE slot_id = ANY($1::int[])',
        [slotIds]
      );
      await client.query('DELETE FROM slots WHERE doctor_id = $1', [doctorId]);
    }

    await client.query('DELETE FROM doctors WHERE id = $1', [doctorId]);

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error deleting doctor:', err);
    res.status(500).json({ error: 'Failed to delete doctor' });
  } finally {
    client.release();
  }
});

// create slot (admin) – always start as AVAILABLE
app.post('/slots', async (req, res) => {
  try {
    const { doctor_id, start_time, max_patients } = req.body;
    const result = await pool.query(
      'INSERT INTO slots (doctor_id, start_time, max_patients, status) VALUES ($1, $2, $3, $4) RETURNING *',
      [doctor_id, start_time, max_patients || 1, 'AVAILABLE']
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('Error creating slot:', err);
    res.status(500).json({ error: 'Failed to create slot' });
  }
});

// list slots with doctor info + current booking count
app.get('/slots', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        s.*,
        d.name AS doctor_name,
        d.specialization,
        COALESCE(
          (
            SELECT COUNT(*)::int
            FROM bookings b
            WHERE b.slot_id = s.id
              AND b.status IN ('PENDING', 'CONFIRMED')
          ),
          0
        ) AS current_count
      FROM slots s
      JOIN doctors d ON s.doctor_id = d.id
      ORDER BY s.start_time
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching slots:', err);
    res.status(500).json({ error: 'Failed to fetch slots' });
  }
});


// delete slot + its bookings
app.delete('/slots/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const slotId = req.params.id;
    await client.query('BEGIN');

    const slotResult = await client.query(
      'SELECT id FROM slots WHERE id = $1 FOR UPDATE',
      [slotId]
    );
    if (slotResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Slot not found' });
    }

    await client.query('DELETE FROM bookings WHERE slot_id = $1', [slotId]);
    await client.query('DELETE FROM slots WHERE id = $1', [slotId]);

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error deleting slot:', err);
    res.status(500).json({ error: 'Failed to delete slot' });
  } finally {
    client.release();
  }
});

// create booking with concurrency check + close full slot
app.post('/bookings', async (req, res) => {
  const client = await pool.connect();
  try {
    const { slot_id, patient_name } = req.body;

    await client.query('BEGIN');

    const slotResult = await client.query(
      'SELECT id, max_patients, status FROM slots WHERE id = $1 FOR UPDATE',
      [slot_id]
    );

    if (slotResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Slot not found' });
    }

    const slot = slotResult.rows[0];

    if (slot.status !== 'AVAILABLE') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Slot not available' });
    }

    const bookingCountResult = await client.query(
      'SELECT COUNT(*)::int AS count FROM bookings WHERE slot_id = $1 AND status IN ($2, $3)',
      [slot_id, 'PENDING', 'CONFIRMED']
    );

    const currentCount = bookingCountResult.rows[0].count;

    if (currentCount >= slot.max_patients) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Slot fully booked' });
    }

    const bookingResult = await client.query(
      'INSERT INTO bookings (slot_id, patient_name, status) VALUES ($1, $2, $3) RETURNING *',
      [slot_id, patient_name, 'CONFIRMED']
    );

    // recompute count and close slot if full
    const newCountResult = await client.query(
      'SELECT COUNT(*)::int AS count FROM bookings WHERE slot_id = $1 AND status IN ($2, $3)',
      [slot_id, 'PENDING', 'CONFIRMED']
    );
    const newCount = newCountResult.rows[0].count;

    if (newCount >= slot.max_patients) {
      await client.query(
        'UPDATE slots SET status = $1 WHERE id = $2',
        ['FULL', slot_id]
      );
    }

    await client.query('COMMIT');
    res.status(201).json(bookingResult.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error creating booking:', err);
    res.status(500).json({ error: 'Failed to create booking' });
  } finally {
    client.release();
  }
});

// list bookings
app.get('/bookings', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT b.*, s.start_time, d.name AS doctor_name
      FROM bookings b
      JOIN slots s ON b.slot_id = s.id
      JOIN doctors d ON s.doctor_id = d.id
      ORDER BY b.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching bookings:', err);
    res.status(500).json({ error: 'Failed to fetch bookings' });
  }
});

// delete (cancel) booking AND reopen slot if there is capacity
app.delete('/bookings/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const bookingId = req.params.id;

    await client.query('BEGIN');

    // find booking and its slot
    const bookingResult = await client.query(
      'SELECT id, slot_id FROM bookings WHERE id = $1 FOR UPDATE',
      [bookingId]
    );
    if (bookingResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Booking not found' });
    }

    const { slot_id: slotId } = bookingResult.rows[0];

    // delete booking
    await client.query('DELETE FROM bookings WHERE id = $1', [bookingId]);

    // check how many active bookings are left
    const countResult = await client.query(
      'SELECT COUNT(*)::int AS count FROM bookings WHERE slot_id = $1 AND status IN ($2, $3)',
      [slotId, 'PENDING', 'CONFIRMED']
    );
    const remaining = countResult.rows[0].count;

    // get max_patients for this slot
    const slotResult = await client.query(
      'SELECT max_patients FROM slots WHERE id = $1',
      [slotId]
    );
    const maxPatients = slotResult.rows[0].max_patients;

    // if remaining < max_patients, mark it AVAILABLE so it shows again on Home
    if (remaining < maxPatients) {
      await client.query(
        'UPDATE slots SET status = $1 WHERE id = $2',
        ['AVAILABLE', slotId]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error deleting booking:', err);
    res.status(500).json({ error: 'Failed to delete booking' });
  } finally {
    client.release();
  }
});


const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});

module.exports = { app, pool };
