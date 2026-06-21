// routes/_helpers.js
// Tiny helpers shared by the route modules: an async wrapper that funnels
// errors to the error middleware, a typed HTTP error, and input validation for
// connection descriptors.

import { CONNECTION_TYPES, isLocalFileType } from '@map/shared';

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const httpError = (status, message, details) => new HttpError(status, message, details);

// Wrap an async route handler so thrown/rejected errors hit the error handler.
export const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const KNOWN_TYPES = new Set(CONNECTION_TYPES.map((c) => c.type));

// Validate a source/target descriptor from a request body.
export function validateDescriptor(descriptor, side) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw httpError(400, `${side} must be an object like { "type": "csv", "path": "..." }`);
  }
  const type = String(descriptor.type || '').toLowerCase();
  if (!KNOWN_TYPES.has(type)) {
    throw httpError(400, `${side}.type "${descriptor.type}" is not supported`, {
      supported: [...KNOWN_TYPES],
    });
  }
  if (isLocalFileType(type) && !descriptor.path) {
    throw httpError(400, `${side} of type "${type}" requires a "path"`);
  }
  return { ...descriptor, type };
}
