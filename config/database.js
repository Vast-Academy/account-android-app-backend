const mongoose = require('mongoose');

let connectPromise = null;

const connectDB = async () => {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }
  if (!connectPromise) {
    connectPromise = mongoose
      .connect(process.env.MONGODB_URI, {
        maxPoolSize: 10,
        serverSelectionTimeoutMS: 15000,
        connectTimeoutMS: 15000,
        socketTimeoutMS: 30000,
      })
      .then(conn => {
        console.log('MongoDB Connected Successfully');
        return conn;
      })
      .catch(error => {
        console.error('MongoDB Connection Error:', error.message);
        throw error;
      })
      .finally(() => {
        connectPromise = null;
      });
  }
  return connectPromise;
};

module.exports = connectDB;
