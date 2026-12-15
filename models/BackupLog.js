import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

export const BACKUP_KINDS = ['nightly', 'manual', 'before-restore'];

// One line per backup or restore, shown on the Backups page. Never itself backed up or restored.
const backupLogSchema = new mongoose.Schema(
  {
    action: { type: String, enum: ['backup', 'restore'], required: true },
    kind: { type: String, enum: [...BACKUP_KINDS, null], default: null },
    status: { type: String, enum: ['ok', 'failed'], required: true },
    fileName: { type: String, default: '' },
    fileId: { type: String, default: '' },
    size: { type: Number, default: 0 },
    records: { type: Number, default: 0 },
    removedOld: { type: Number, default: 0 },
    error: { type: String, default: '' },
    by: { type: ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

backupLogSchema.index({ createdAt: -1 });

export default mongoose.model('BackupLog', backupLogSchema);
