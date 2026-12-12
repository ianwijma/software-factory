// WebSocket close codes. Kept apart from protocol.ts so the browser can import
// them without bundling Zod (the browser does not validate anything).

/** WebSocket close code the CLI uses when the token is missing or wrong. */
export const CLOSE_UNAUTHORIZED = 4401;
/** The socket did not authenticate in time. The token may still be valid: reconnect. */
export const CLOSE_AUTH_TIMEOUT = 4408;
/** The first message was not valid JSON, not a valid message, or too large. The token may still be valid: reconnect. */
export const CLOSE_BAD_MESSAGE = 4400;
