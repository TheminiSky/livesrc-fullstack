'use strict';

class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details || null;
    this.expose = true;
  }
}
class BadRequest extends AppError {
  constructor(message, details) { super(400, 'BAD_REQUEST', message || '请求参数有误', details); }
}
class NotFound extends AppError {
  constructor(message) { super(404, 'NOT_FOUND', message || '资源不存在'); }
}
class Conflict extends AppError {
  constructor(message, details) { super(409, 'CONFLICT', message || '资源冲突', details); }
}
class UpstreamError extends AppError {
  constructor(message, details) { super(502, 'UPSTREAM_ERROR', message || '上游数据源错误', details); }
}
class PayloadTooLarge extends AppError {
  constructor(message) { super(413, 'PAYLOAD_TOO_LARGE', message || '内容过大'); }
}
class Unauthorized extends AppError {
  constructor(message) { super(401, 'UNAUTHORIZED', message || '需要登录'); }
}
class Forbidden extends AppError {
  constructor(message) { super(403, 'FORBIDDEN', message || '无权访问'); }
}

function serialize(err, requestId) {
  const known = err instanceof AppError;
  const status = known ? err.status : 500;
  const body = {
    ok: false,
    error: {
      code: known ? err.code : 'INTERNAL_ERROR',
      message: known ? err.message : '服务器内部错误',
      requestId: requestId || null
    }
  };
  if (known && err.details) body.error.details = err.details;
  return { status, body };
}

module.exports = { AppError, BadRequest, NotFound, Conflict, UpstreamError, PayloadTooLarge, Unauthorized, Forbidden, serialize };
