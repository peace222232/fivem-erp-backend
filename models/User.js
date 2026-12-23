import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { BRANCH_CODES, userBranches } from '../utils/branches.js';

// Accounts = everything Staff can do, plus invoice approval, payments and exchange rates.
export const ROLES = ['Admin', 'Staff', 'Accounts'];

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: [true, 'Name is required'], trim: true, maxlength: 80 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true, minlength: 6, select: false },
    role: { type: String, enum: { values: ROLES, message: 'Role must be Admin, Staff or Accounts' }, default: 'Staff' },
    isActive: { type: Boolean, default: true },
    // The branch this login may enter: one for Staff and Accounts (Admin enters all of them whatever is stored here).
    branches: {
      type: [{ type: String, enum: { values: BRANCH_CODES, message: 'Unknown branch' } }],
      default: ['MUM'],
    },
    // Set when the password changes; logins made before it stop working.
    passwordChangedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

userSchema.pre('save', async function hashPassword(next) {
  if (!this.isModified('password')) return next();
  this.password = await bcrypt.hash(this.password, 12);
  if (!this.isNew) this.passwordChangedAt = new Date(Date.now() - 1000);
  next();
});

userSchema.methods.matchPassword = function matchPassword(plain) {
  return bcrypt.compare(plain, this.password);
};

userSchema.methods.toSafeJSON = function toSafeJSON() {
  return { id: this._id, name: this.name, email: this.email, role: this.role, isActive: this.isActive, branches: userBranches(this) };
};

export default mongoose.model('User', userSchema);
