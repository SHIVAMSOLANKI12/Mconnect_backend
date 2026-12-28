/**
 * Wraps an async Express route handler so rejected promises forward to next(err).
 * @param {import("express").RequestHandler} fn
 * @returns {import("express").RequestHandler}
 */
export function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
