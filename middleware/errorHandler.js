import mongoose from 'mongoose';

const FIELD_LABELS = {
  partyCode: 'Party Code',
  consigneeCode: 'Consignee Code',
  vesselCode: 'Vessel Code',
  agentCode: 'Agent Code',
  employeeCode: 'Employee Code',
  bookingNo: 'Booking No',
  refNo: 'Ref No',
  doNo: 'DO No',
  carrierCode: 'Carrier Code',
  containerNo: 'Container No',
  email: 'Email',
  code: 'Code',
  description: 'Description',
};

export function notFound(req, _res, next) {
  const err = new Error(`Route not found: ${req.method} ${req.originalUrl}`);
  err.statusCode = 404;
  next(err);
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, _req, res, _next) {
  let status = err.statusCode || 500;
  let message = err.message || 'Server error';
  let details = err.details;

  if (err instanceof mongoose.Error.ValidationError) {
    status = 400;
    details = Object.values(err.errors).map((e) => e.message);
    message = details.join(', ');
  } else if (err instanceof mongoose.Error.CastError) {
    status = 400;
    message = `Invalid ${err.path}`;
  } else if (err.code === 11000) {
    status = 409;
    const field = Object.keys(err.keyValue || {})[0];
    message = `${FIELD_LABELS[field] || field} "${err.keyValue?.[field]}" already exists`;
  }

  if (status >= 500) console.error(err);
  res.status(status).json({
    message: status >= 500 && process.env.NODE_ENV === 'production' ? 'Server error' : message,
    ...(details ? { details } : {}),
  });
}
