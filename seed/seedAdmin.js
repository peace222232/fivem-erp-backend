// Creates the first Admin login from ADMIN_NAME / ADMIN_EMAIL / ADMIN_PASSWORD in .env.
// Safe to run more than once: it does nothing if that email already exists.
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import User from '../models/User.js';

const { ADMIN_NAME = 'Administrator', ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;

async function run() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD in .env first');
  }
  if (ADMIN_PASSWORD.length < 6) throw new Error('ADMIN_PASSWORD must be at least 6 characters');

  await connectDB();
  const existing = await User.findOne({ email: ADMIN_EMAIL.toLowerCase() });
  if (existing) {
    console.log(`Admin ${ADMIN_EMAIL} already exists - nothing to do.`);
  } else {
    await User.create({ name: ADMIN_NAME, email: ADMIN_EMAIL, password: ADMIN_PASSWORD, role: 'Admin' });
    console.log(`Admin ${ADMIN_EMAIL} created.`);
  }
}

run()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
