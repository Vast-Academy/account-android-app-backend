require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const connectDB = require('./config/database');

const app = express();

// Middleware
app.use(cors());
app.use(bodyParser.json({ limit: '2mb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '2mb' }));

// Warm connection on cold start without crashing lambda on transient errors
connectDB().catch(() => {});

// Ensure MongoDB connection is ready before serving API routes
app.use('/api', async (req, res, next) => {
  try {
    await connectDB();
    return next();
  } catch (error) {
    return res.status(503).json({
      success: false,
      message: 'Database temporarily unavailable',
    });
  }
});

// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/messages', require('./routes/messages'));
app.use('/api/users', require('./routes/users'));
app.use('/api/ledger', require('./routes/ledger'));
app.use('/api/media', require('./routes/media'));
app.use('/api/internal', require('./routes/internal'));

// Health Check
app.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'Account App Backend API is running'
  });
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  const statusCode = Number(err?.status || err?.statusCode) || 500;
  res.status(statusCode).json({
    success: false,
    message: statusCode === 413 ? 'Payload too large' : (err?.message || 'Something went wrong!'),
  });
});

const PORT = process.env.PORT || 5000;

// For local development
if (process.env.NODE_ENV !== 'production') {
  app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
  });
}

// Export for Vercel serverless
module.exports = app;
