/**
 * A callback of an external service that does not belong to the current attempt to authenticate:
 * its state is missing, forged, or of another session or an earlier attempt.
 */
export class InvalidCallbackError extends Error {}
